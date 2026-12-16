package engine

import (
	"context"
	"errors"
	"sort"
	"sync"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// pageGuard is bound to one Chromium generation. Its reservation lock is
// independent of Session.mu: window.open may synchronously wait for a paused
// child while the opener's trusted input action still holds Session.mu.
type pageGuard struct {
	workerURL     string
	bootstrap     *bootstrapTransport
	root          context.Context
	mu            sync.Mutex
	explicit      map[cdp.BrowserContextID]*pagePermit
	owners        map[cdp.BrowserContextID]*pageOwner
	storageLeases map[cdp.BrowserContextID]*storageStartupLease
	startups      map[target.ID]*storageStartup
}
type pagePermit struct{ claimed bool }
type pageOwner struct {
	session *Session
	tabs    map[target.ID]*Tab
	pending int
}
type pageReservation struct {
	guard    *pageGuard
	owner    *pageOwner
	released bool
}

func (g *pageGuard) addSession(s *Session) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.owners[s.id] = &pageOwner{session: s, tabs: map[target.ID]*Tab{}}
}
func (g *pageGuard) closeSession(s *Session) {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if owner := g.owners[s.id]; owner != nil && owner.session == s {
		delete(g.owners, s.id)
	}
}
func (s *Session) expectPage() func() {
	g := s.pages
	if g == nil {
		return func() {}
	}
	permit := &pagePermit{}
	g.mu.Lock()
	g.explicit[s.id] = permit
	g.mu.Unlock()
	return func() {
		g.mu.Lock()
		if g.explicit[s.id] == permit {
			delete(g.explicit, s.id)
		}
		g.mu.Unlock()
	}
}
func (g *pageGuard) claimExplicit(info *target.Info) bool {
	if info.OpenerID != "" || (info.URL != "" && info.URL != "about:blank") {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	p := g.explicit[info.BrowserContextID]
	if p == nil || p.claimed || g.owners[info.BrowserContextID] == nil {
		return false
	}
	p.claimed = true
	return true
}
func (g *pageGuard) reserve(s *Session, opener target.ID) (*pageReservation, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	owner := g.owners[s.id]
	if owner == nil || owner.session != s || g.root.Err() != nil {
		return nil, ErrClosed
	}
	if opener != "" && owner.tabs[opener] == nil {
		return nil, errors.New("popup opener is not managed")
	}
	if len(owner.tabs)+owner.pending >= s.engine.maxTabs {
		return nil, errors.New("tab limit reached")
	}
	owner.pending++
	return &pageReservation{guard: g, owner: owner}, nil
}
func (r *pageReservation) release() {
	g := r.guard
	g.mu.Lock()
	defer g.mu.Unlock()
	if !r.released {
		r.owner.pending--
		r.released = true
	}
}
func (r *pageReservation) publishGuard(tab *Tab) bool {
	g := r.guard
	g.mu.Lock()
	defer g.mu.Unlock()
	if r.released {
		return false
	}
	r.owner.pending--
	r.released = true
	if g.owners[tab.session.id] != r.owner || g.root.Err() != nil {
		return false
	}
	r.owner.tabs[tab.frames.main.id] = tab
	return true
}
func (g *pageGuard) dropTab(tab *Tab) {
	if g == nil || tab.frames == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if owner := g.owners[tab.session.id]; owner != nil && owner.session == tab.session {
		delete(owner.tabs, tab.frames.main.id)
	}
}

func (e *Engine) startTargetGuard() error {
	g := &pageGuard{root: e.root, bootstrap: e.bootstrap, explicit: map[cdp.BrowserContextID]*pagePermit{}, owners: map[cdp.BrowserContextID]*pageOwner{}, storageLeases: map[cdp.BrowserContextID]*storageStartupLease{}, startups: map[target.ID]*storageStartup{}}
	g.workerURL = e.workerURL
	e.pages = g
	if err := chromedp.ListenBrowser(g.root, func(ev any) {
		switch p := ev.(type) {
		case *target.EventAttachedToTarget:
			// Manual Chromedp sessions also emit this event; never detach those.
			if p.TargetInfo == nil || (p.TargetInfo.Type != "page" && p.TargetInfo.Type != "service_worker" && p.TargetInfo.Type != "shared_worker") || !p.WaitingForDebugger {
				return
			}
			copy := *p
			info := *p.TargetInfo
			copy.TargetInfo = &info
			g.observeStartup(&copy)
		case *fetch.EventRequestPaused:
			g.observeStartupRequest(p)
		case *target.EventTargetDestroyed:
			g.forgetStartup(p.TargetID, nil)
			go g.forgetPage(p.TargetID)
		}
	}); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(g.root, timeout)
	defer cancel()
	browser := chromedp.FromContext(g.root).Browser
	flat := true
	// One browser-level owner covers noopener pages and independent workers.
	// Child iframe instrumentation retains its per-page autoattach configuration.
	if _, err := cdp.Call(ctx, browser, target.SetAutoAttach, target.SetAutoAttachParams{AutoAttach: true, WaitForDebuggerOnStart: true, Flatten: &flat, Filter: target.Filter{{Type: "page"}, {Type: "service_worker"}, {Type: "shared_worker"}, {Exclude: true}}}); err != nil {
		return err
	}
	// Install before any worker URLLoaderFactory is created. A later enable
	// cannot fence a shared worker whose main script is already fetching.
	// Chromium classifies initial service/shared-worker loads as Other, while
	// imported scripts use Script. Matching only Script misses the initial GET.
	if _, err := cdp.Call(ctx, browser, fetch.Enable, fetch.EnableParams{Patterns: []*fetch.RequestPattern{
		{URLPattern: "*", ResourceType: network.ResourceTypeScript},
		{URLPattern: "*", ResourceType: network.ResourceTypeOther},
	}}); err != nil {
		return err
	}
	_, err := cdp.Call(ctx, browser, target.SetDiscoverTargets, target.SetDiscoverTargetsParams{Discover: true})
	return err
}
func (g *pageGuard) detach(event *target.EventAttachedToTarget) error {
	ctx, cancel := context.WithTimeout(g.root, timeout)
	defer cancel()
	_, err := cdp.Call(ctx, chromedp.FromContext(g.root).Browser, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: event.SessionID})
	return err
}
func (g *pageGuard) reject(event *target.EventAttachedToTarget) {
	if !event.TargetInfo.CanAccessOpener {
		ctx, cancel := context.WithTimeout(g.root, timeout)
		defer cancel()
		_, _ = cdp.Call(ctx, chromedp.FromContext(g.root).Browser, target.CloseTarget, target.CloseTargetParams{TargetID: event.TargetInfo.TargetID})
		return
	}
	// Closing a target while window.open still waits for its startup can stall
	// the opener. First quarantine this already-created target, then release its
	// startup wait and close it. No recorder, resource cache or session slot is
	// allocated, and its application cannot execute or issue a request.
	ctx, cancel := chromedp.NewContext(g.root, chromedp.WithTargetID(event.TargetInfo.TargetID))
	defer cancel()
	timer := time.AfterFunc(timeout, cancel)
	err := initializePausedTarget(ctx)
	timer.Stop()
	client := chromedp.FromContext(ctx).Target
	if err != nil || client == nil {
		return
	}
	call, stop := context.WithTimeout(ctx, timeout)
	defer stop()
	if _, err = cdp.Call(call, client, emulation.SetScriptExecutionDisabled, emulation.SetScriptExecutionDisabledParams{Value: true}); err != nil {
		return
	}
	if err = chromedp.Listen(ctx, func(ev any) {
		if p, ok := ev.(*fetch.EventRequestPaused); ok {
			go func() {
				c, done := context.WithTimeout(ctx, timeout)
				defer done()
				_, _ = cdp.Call(c, client, fetch.FailRequest, fetch.FailRequestParams{RequestID: p.RequestID, ErrorReason: network.ErrorReasonBlockedByClient})
			}()
		}
	}); err != nil {
		return
	}
	if _, err = cdp.Call(call, client, fetch.Enable, fetch.EnableParams{}); err != nil {
		return
	}
	if _, err = cdp.Call(call, client, page.StopLoading, cdp.Empty{}); err != nil {
		return
	}
	if _, err = cdp.Call(call, client, runtime.RunIfWaitingForDebugger, cdp.Empty{}); err != nil {
		return
	}
	g.detach(event)
	_, _ = cdp.Call(call, chromedp.FromContext(g.root).Browser, target.CloseTarget, target.CloseTargetParams{TargetID: event.TargetInfo.TargetID})
}
func (g *pageGuard) guardPage(event *target.EventAttachedToTarget) {
	info := event.TargetInfo
	g.mu.Lock()
	owner := g.owners[info.BrowserContextID]
	g.mu.Unlock()
	if owner == nil || info.OpenerID == "" || (info.URL != "" && !owner.session.AllowsURL(info.URL)) {
		g.reject(event)
		return
	}
	s := owner.session
	reservation, err := g.reserve(s, info.OpenerID)
	if err != nil {
		g.reject(event)
		return
	}
	defer reservation.release()
	var bootstrap *popupBootstrap
	if !info.CanAccessOpener {
		bootstrap, err = g.startNoopener(s, event)
		if err != nil {
			g.reject(event)
			return
		}
	}
	// Ownership and capacity are reserved, but no public tab is published yet.
	// Session fields used during instrumentation are immutable for this launch.
	tab, err := s.instrumentPage(info.TargetID, bootstrap)
	if err != nil {
		if bootstrap != nil {
			bootstrap.close()
		}
		g.reject(event)
		return
	}
	if !reservation.publishGuard(tab) {
		tab.closeUnpublished()
		g.reject(event)
		return
	}
	ctx, cancel := context.WithTimeout(tab.ctx, timeout)
	_, err = cdp.Call(ctx, tab.frames.main.client, runtime.RunIfWaitingForDebugger, cdp.Empty{})
	cancel()
	if err != nil {
		g.dropTab(tab)
		g.reject(event)
		tab.closeUnpublished()
		return
	}
	if bootstrap == nil {
		if err = g.detach(event); err != nil {
			g.dropTab(tab)
			tab.closeUnpublished()
			return
		}
	}
	// The opener can now finish window.open and release its action lock.
	s.mu.Lock()
	if !s.contextClosed() && tab.ctx.Err() == nil {
		s.tabs[tab] = struct{}{}
		s.tabsNotifyLocked()
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	g.dropTab(tab)
	tab.closeUnpublished()
}
func (t *Tab) closeUnpublished() {
	t.cancel()
	t.closeFrames()
	t.mirror.close()
	t.releaseAssets()
}

// A page may close itself (OAuth completion), without a viewer close command.
func (g *pageGuard) forgetPage(id target.ID) {
	g.mu.Lock()
	var tab *Tab
	for _, owner := range g.owners {
		if owner.tabs[id] != nil {
			tab = owner.tabs[id]
			delete(owner.tabs, id)
			break
		}
	}
	g.mu.Unlock()
	if tab == nil {
		return
	}
	s := tab.session
	s.mu.Lock()
	if _, ok := s.tabs[tab]; ok {
		delete(s.tabs, tab)
		s.tabsNotifyLocked()
	}
	tab.closeUnpublished()
	s.mu.Unlock()
}

// ID identifies a managed tab inside its authenticated session. It is not a
// viewer capability and does not authorize access to any browser target.
func (t *Tab) ID() string {
	if t.frames == nil || t.frames.main == nil {
		return ""
	}
	return string(t.frames.main.id)
}

// Tabs includes only fully initialized, published pages. The stage merges IDs
// into its existing order and keeps the original active selection.
func (s *Session) Tabs() []*Tab {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]*Tab, 0, len(s.tabs))
	if s.contextClosed() {
		return out
	}
	for tab := range s.tabs {
		if tab.ctx.Err() == nil {
			out = append(out, tab)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID() < out[j].ID() })
	return out
}
func (s *Session) tabsNotifyLocked() {
	if s.tabsChanged != nil {
		close(s.tabsChanged)
	}
	s.tabsChanged = make(chan struct{})
}
func (s *Session) TabsSignal() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.tabsChanged == nil {
		s.tabsChanged = make(chan struct{})
	}
	return s.tabsChanged
}
