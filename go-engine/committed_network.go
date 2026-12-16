package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// CommittedStorageTransferVersion retires the application before the final
// supported-data snapshot. It deliberately does not promise live-realm rollback.
const CommittedStorageTransferVersion = 1

// committedNetwork retains browser-owned request identities across destruction
// of the renderer document. Its synchronous transport observer records admission
// before any subsequent CDP reply can be used as a drain barrier.
type committedNetwork struct {
	session       *Session
	control       *bootstrapControl
	mu            sync.Mutex
	frames        map[cdp.FrameID]bool
	tabs          map[*Tab]bool
	requests      map[fetch.RequestID]*committedRequest
	trusted       map[string]int
	revision      uint64
	working       int
	err           error
	closed        bool
	retirement    *CommittedRetirement
	history       map[fetch.RequestID]*committedRequest
	nextAdmission uint64
	renderer      map[committedAdmission]map[target.SessionID]int
	producers     map[string]*committedProducer
	current       map[target.SessionID]map[string]string
	trace         *committedTrace
	rendererRoots map[string]committedAdmission
}
type committedRequest struct {
	method         string
	complete       bool
	serial         uint64
	frame          cdp.FrameID
	network        string
	url            string
	owned          bool
	resolved       bool
	redirect       bool
	ignored        bool
	redirectedFrom fetch.RequestID
	root           fetch.RequestID
	parent         *committedRequest
	successor      fetch.RequestID
}

// EnableCommittedStorageTransfer must run before the first application target.
// Chromium creates the browser Fetch interception when its URLLoaderFactory is
// created; enabling it after a document starts would leave an unobserved tail.
func (s *Session) EnableCommittedStorageTransfer(version int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if version != CommittedStorageTransferVersion {
		return errors.New("unsupported committed storage transfer version")
	}
	if s.contextClosed() {
		return ErrClosed
	}
	if s.committedNetwork != nil {
		return nil
	}
	if len(s.tabs) != 0 {
		return errors.New("committed storage transfer must be negotiated before application startup")
	}
	n := &committedNetwork{session: s, frames: map[cdp.FrameID]bool{}, tabs: map[*Tab]bool{}, requests: map[fetch.RequestID]*committedRequest{}, trusted: map[string]int{}, history: map[fetch.RequestID]*committedRequest{}, renderer: map[committedAdmission]map[target.SessionID]int{}, rendererRoots: map[string]committedAdmission{}, producers: map[string]*committedProducer{}, current: map[target.SessionID]map[string]string{}}
	ctx, cancel := s.contextTimeout()
	defer cancel()
	browser := chromedp.FromContext(s.root).Browser
	attached, err := cdp.Call(ctx, browser, target.AttachToBrowserTarget, cdp.Empty{})
	if err != nil {
		return err
	}
	control, err := s.pages.bootstrap.control(attached.SessionID, func() { n.fail(errors.New("committed request observation overflowed")) })
	if err != nil {
		_, _ = cdp.Call(ctx, browser, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: attached.SessionID})
		return err
	}
	n.control = control
	control.setObserver(n.observe)
	_, err = cdp.Call(ctx, control, fetch.Enable, fetch.EnableParams{Patterns: []*fetch.RequestPattern{{URLPattern: "*", RequestStage: fetch.RequestStageRequest}, {URLPattern: "*", RequestStage: fetch.RequestStageResponse}}})
	if err != nil {
		control.close()
		_, _ = cdp.Call(ctx, browser, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: attached.SessionID})
		return err
	}
	s.committedNetwork = n
	wire := s.pages.bootstrap
	wire.mu.Lock()
	if wire.committedNetworks == nil {
		wire.committedNetworks = map[*committedNetwork]bool{}
	}
	wire.committedNetworks[n] = true
	wire.mu.Unlock()
	return nil
}

func (n *committedNetwork) fail(err error) {
	n.mu.Lock()
	n.err = errors.Join(n.err, err)
	n.mu.Unlock()
}
func (n *committedNetwork) addTab(t *Tab) {
	if n == nil {
		return
	}
	n.mu.Lock()
	n.tabs[t] = true
	if c := chromedp.FromContext(t.ctx); c != nil && c.Target != nil {
		n.frames[cdp.FrameID(c.Target.TargetID)] = true
	}
	n.mu.Unlock()
}
func (n *committedNetwork) frameEvent(t *Tab, ref *frameTarget, event any) {
	if n == nil {
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	switch e := event.(type) {
	case *network.EventLoadingFailed:
		// Chromium can cancel a read before Fetch delivers a response pause.
		if e.Canceled && e.RequestID != "" {
			for _, r := range n.requests {
				if r.owned && r.resolved && r.network == string(e.RequestID) && r.method == "GET" && !r.redirect {
					r.complete = true
					n.revision++
				}
			}
		}
	case *page.EventFrameAttached:
		n.frames[e.FrameID] = true
	case *page.EventFrameNavigated:
		if e.Frame != nil {
			n.frames[e.Frame.ID] = true
		}
	case *page.EventJavascriptDialogOpening:
		if n.retirement != nil && n.retirement.tab == t && e.Type == page.DialogTypeBeforeunload {
			n.working++
			go func() {
				ctx, cancel := context.WithTimeout(n.session.root, timeout)
				defer cancel()
				_, err := cdp.Call(ctx, ref.client, page.HandleJavaScriptDialog, page.HandleJavaScriptDialogParams{Accept: true})
				n.mu.Lock()
				n.working--
				if err != nil {
					n.err = errors.Join(n.err, err)
				}
				n.mu.Unlock()
			}()
		}
	}
}
func (n *committedNetwork) trust(urls []string) func() {
	if n == nil {
		return func() {}
	}
	n.mu.Lock()
	for _, u := range urls {
		n.trusted[u]++
	}
	n.mu.Unlock()
	return func() {
		n.mu.Lock()
		defer n.mu.Unlock()
		for _, u := range urls {
			n.trusted[u]--
			if n.trusted[u] == 0 {
				delete(n.trusted, u)
			}
		}
	}
}

// Called only by the raw transport reader: record, then return immediately.
// Continuations execute separately, so a paused request cannot deadlock that
// reader. Unknown ownership remains counted until native inspection settles it.
// Chrome may report a second, failed response when a media player closes
// after its headers were already continued. Match the exact completed read.
func lateMediaFailure(r *committedRequest, e fetch.EventRequestPaused) bool {
	return r != nil && r.owned && r.resolved && r.complete && !r.redirect &&
		e.ResourceType == network.ResourceTypeMedia && e.ResponseErrorReason != "" && e.ResponseStatusCode == 0 &&
		r.network != "" && r.network == string(e.NetworkID) && r.frame == e.FrameID &&
		e.Request != nil && r.method == "GET" && e.Request.Method == r.method && e.Request.URL == r.url
}

func abortedInterception(r *committedRequest, e fetch.EventRequestPaused) bool {
	return r != nil && !r.redirect && e.ResponseErrorReason == network.ErrorReasonAborted && e.ResponseStatusCode == 0 &&
		r.network != "" && r.network == string(e.NetworkID) && r.frame == e.FrameID &&
		e.Request != nil && r.method == e.Request.Method && r.url == e.Request.URL
}

func (n *committedNetwork) observe(method string, raw []byte) {
	if method == "Tracing.tracingComplete" {
		n.mu.Lock()
		trace := n.trace
		n.mu.Unlock()
		if trace != nil {
			trace.observe(raw)
		}
		return
	}
	if method != "Fetch.requestPaused" {
		return
	}
	var event fetch.EventRequestPaused
	if err := json.Unmarshal(raw, &event); err != nil {
		n.fail(err)
		return
	}
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return
	}
	response := event.ResponseStatusCode != 0 || event.ResponseErrorReason != ""
	r := n.requests[event.RequestID]
	if !response {
		if r != nil || n.history[event.RequestID] != nil {
			n.err = errors.Join(n.err, errors.New("committed request identity repeated"))
		}
		r = &committedRequest{method: event.Request.Method, frame: event.FrameID, network: string(event.NetworkID), url: event.Request.URL, owned: n.frames[event.FrameID], resolved: n.frames[event.FrameID]}
		if n.trusted[event.Request.URL] > 0 {
			r.resolved = true
			r.owned = false
			r.ignored = true
		}
		r.root = event.RequestID
		if event.RedirectedRequestID != "" {
			r.redirectedFrom = event.RedirectedRequestID
			r.parent = n.history[event.RedirectedRequestID]
			if r.parent == nil {
				r.parent = n.requests[event.RedirectedRequestID]
			}
			if r.parent != nil {
				r.root = r.parent.root
				if r.parent.successor != "" && r.parent.successor != event.RequestID {
					n.err = errors.Join(n.err, errors.New("native redirect parent produced multiple successors"))
				}
				r.parent.successor = event.RequestID
			}
			delete(n.requests, event.RedirectedRequestID)
		}
		n.requests[event.RequestID] = r
		if !r.ignored {
			if len(n.history) >= committedInventoryLimit {
				n.err = errors.Join(n.err, errors.New("native request history capacity reached"))
			} else {
				if n.history[event.RequestID] == nil {
					n.nextAdmission++
					r.serial = n.nextAdmission
					n.history[event.RequestID] = r
				}
			}
		}
	} else if r == nil && lateMediaFailure(n.history[event.RequestID], event) {
		r = n.history[event.RequestID]
	} else if r == nil || r.frame != event.FrameID || r.network != string(event.NetworkID) {
		n.err = errors.Join(n.err, errors.New("committed response lost its native request identity"))
	}
	if r == nil || !r.ignored {
		n.revision++
		n.working++
	}
	n.mu.Unlock()
	go n.continueEvent(event, response, r)
}

func (n *committedNetwork) resolve(r *committedRequest, ctx context.Context) {
	n.mu.Lock()
	known := r.resolved
	if n.frames[r.frame] {
		r.owned = true
		r.resolved = true
		known = true
	}
	n.mu.Unlock()
	if known {
		return
	}
	browser := chromedp.FromContext(n.session.root).Browser
	info, err := cdp.Call(ctx, browser, target.GetTargetInfo, target.GetTargetInfoParams{TargetID: target.ID(r.frame)})
	if err == nil && info.TargetInfo != nil {
		n.mu.Lock()
		r.owned = info.TargetInfo.BrowserContextID == n.session.id
		r.resolved = true
		if !r.owned {
			for id, owned := range n.history {
				if owned == r {
					delete(n.history, id)
					break
				}
			}
		}
		if r.owned {
			n.frames[r.frame] = true
		}
		n.mu.Unlock()
		return
	}
	// Same-process subframes are not Target entries. Query the actual inspected
	// frame trees, including native frames whose request has not continued yet.
	n.mu.Lock()
	tabs := make([]*Tab, 0, len(n.tabs))
	for t := range n.tabs {
		tabs = append(tabs, t)
	}
	n.mu.Unlock()
	for _, t := range tabs {
		c := chromedp.FromContext(t.ctx)
		if c == nil || c.Target == nil {
			continue
		}
		tree, e := cdp.Call(ctx, c.Target, page.GetFrameTree, cdp.Empty{})
		if e != nil {
			continue
		}
		var visit func(*page.FrameTree)
		visit = func(node *page.FrameTree) {
			if node == nil || node.Frame == nil {
				return
			}
			n.mu.Lock()
			n.frames[node.Frame.ID] = true
			n.mu.Unlock()
			for _, child := range node.ChildFrames {
				visit(child)
			}
		}
		visit(tree.FrameTree)
	}
	n.mu.Lock()
	if n.frames[r.frame] {
		r.owned = true
		r.resolved = true
	}
	n.mu.Unlock()
}

func (n *committedNetwork) continueEvent(event fetch.EventRequestPaused, response bool, r *committedRequest) {
	ctx, cancel := context.WithTimeout(n.session.root, timeout)
	defer cancel()
	if r != nil && !response {
		n.resolve(r, ctx)
	}
	var err error
	if response && event.ResponseErrorReason == "" {
		_, err = cdp.Call(ctx, n.control, fetch.ContinueResponse, fetch.ContinueResponseParams{RequestID: event.RequestID})
	} else {
		_, err = cdp.Call(ctx, n.control, fetch.ContinueRequest, fetch.ContinueRequestParams{RequestID: event.RequestID})
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if r == nil || !r.ignored {
		n.working--
	}
	if err != nil {
		if lateMediaFailure(r, event) && interceptionGone(err) {
			return
		}
		if abortedInterception(r, event) && interceptionGone(err) {
			r.complete = true
			delete(n.requests, event.RequestID)
			return
		}
		n.err = errors.Join(n.err, fmt.Errorf("native committed request continuation: %w", err))
		return
	}
	if response {
		if r != nil {
			r.complete = true
		}
		// A redirect response is not a terminal completion. Even when Location is
		// omitted from protocol metadata, keep its factory admission pending until
		// the native RedirectedRequestID successor or a native failure is observed.
		redirect := event.ResponseErrorReason == "" && (event.ResponseStatusCode == 301 || event.ResponseStatusCode == 302 || event.ResponseStatusCode == 303 || event.ResponseStatusCode == 307 || event.ResponseStatusCode == 308)

		if redirect && r != nil {
			r.redirect = true
		} else {
			delete(n.requests, event.RequestID)
		}
	}
}

func (n *committedNetwork) barrier() (uint64, error) {
	return n.requestBarrier(false)
}

func (n *committedNetwork) requestBarrier(disconnected bool) (uint64, error) {
	if n == nil {
		return 0, errors.New("committed request observation was not negotiated")
	}
	ctx, cancel := n.session.contextTimeout()
	defer cancel()
	// This native browser command reply follows every earlier event on the same
	// transport. Admission was recorded synchronously, not on a delayed channel.
	_, err := cdp.Call(ctx, n.control, target.GetTargets, target.GetTargetsParams{})
	if err != nil {
		return 0, err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed || n.err != nil {
		return 0, errors.Join(ErrClosed, n.err)
	}
	if n.working != 0 {
		return 0, errors.New("native terminal request continuation is pending")
	}
	// Chrome need not send a completion after its document and socket are
	// gone. Keep the original request record; do not infer a write outcome.
	if disconnected {
		return n.revision, nil
	}
	for _, r := range n.requests {
		if (r.owned || !r.resolved) && (!r.complete || r.redirect) {
			return 0, errors.New("native terminal request completion is pending")
		}
	}
	return n.revision, nil
}

func (n *committedNetwork) close() {
	if n == nil {
		return
	}
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return
	}
	n.closed = true
	retirement, trace := n.retirement, n.trace
	n.mu.Unlock()
	if retirement != nil {
		retirement.mu.Lock()
		defer retirement.mu.Unlock()
	}
	if trace != nil {
		trace.cleanup()
	}
	wire := n.session.pages.bootstrap
	wire.mu.Lock()
	delete(wire.committedNetworks, n)
	wire.mu.Unlock()
	ctx, cancel := context.WithTimeout(n.session.root, timeout)
	defer cancel()
	_, _ = cdp.Call(ctx, n.control, fetch.Disable, cdp.Empty{})
	_, _ = cdp.Call(ctx, chromedp.FromContext(n.session.root).Browser, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: n.control.session})
	n.control.close()
}
