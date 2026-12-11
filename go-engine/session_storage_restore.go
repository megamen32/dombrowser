package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// NewTabWithSessionStorage creates one unpublished, scriptless native target,
// fills its own tab namespace, verifies it, and adopts that same target. No
// application document runs before this method returns. It never navigates or
// mutates an existing source tab and never installs a later restore replay.
func (s *Session) NewTabWithSessionStorage(state SessionStorageState) (result *Tab, resultErr error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.contextClosed() {
		return nil, ErrClosed
	}
	if s.sessionStorageVersion != SessionStorageTransferVersion || len(s.tabs) != 0 {
		return nil, errors.New("sessionStorage restore requires a newly negotiated tab")
	}
	if err := ValidateNativeSessionStorageRestore(state, s.public); err != nil {
		return nil, err
	}
	if len(state.Origins) == 0 {
		return s.newTabLocked("")
	}
	reservation, err := s.pages.reserve(s, "")
	if err != nil {
		return nil, err
	}
	defer reservation.release()
	// The guard's explicit permit only accepts an openerless about:blank target
	// in this exact owned browser context. Keep it through instrumentation.
	defer s.expectPage()()
	ctx, stop := s.contextTimeout()
	created, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, target.CreateTarget, target.CreateTargetParams{URL: "about:blank", BrowserContextID: s.id})
	stop()
	if err != nil {
		return nil, err
	}
	id := created.TargetID
	published := false
	defer func() {
		if !published {
			resultErr = errors.Join(resultErr, s.closeSessionStorageTarget(id))
		}
	}()
	for _, origin := range state.Origins {
		scope := sessionStorageScope(origin)
		scope.nativeKey, err = sessionStorageNativeKey(scope)
		if err != nil {
			return nil, err
		}
		if err = s.restoreTabSessionStorageScope(id, scope, origin.Entries); err != nil {
			return nil, err
		}
		s.rememberOrigin(scope.Origin, false)
		s.rememberStorageScope(scope)
	}
	// Only this internally created and verified target receives a known
	// baseline. Adopting an arbitrary popup still has an unknown namespace.
	tab, err := s.instrumentPage(id, nil, &state)
	if err != nil {
		return nil, err
	}
	historyCtx, historyStop := context.WithTimeout(tab.ctx, timeout)
	_, err = cdp.Call(historyCtx, tab.frames.main.client, page.ResetNavigationHistory, cdp.Empty{})
	historyStop()
	if err != nil {
		tab.closeUnpublished()
		return nil, err
	}
	if !reservation.publishGuard(tab) {
		tab.closeUnpublished()
		return nil, ErrClosed
	}
	s.tabs[tab] = struct{}{}
	s.tabsNotifyLocked()
	published = true
	return tab, nil
}

func (s *Session) restoreTabSessionStorageScope(id target.ID, scope StorageOrigin, entries []StorageEntry) error {
	m, urls, err := storageScopeDocuments(scope)
	if err != nil {
		return err
	}
	untrust := s.committedNetwork.trust(urls)
	defer untrust()
	root := &storageScopeTarget{ready: make(chan struct{}), frames: make(map[cdp.FrameID]storageScopeFrame)}
	// This control context must detach, not close the native target that will
	// become the destination application tab after all scopes have been seeded.
	root.ctx, root.cancel = chromedp.NewContext(s.root, chromedp.WithTargetID(id), chromedp.WithDetachOnCancel(), chromedp.WithListener(func(event any) { m.event(root, event) }))
	m.root = root
	m.ctx, m.stop = context.WithTimeout(root.ctx, 30*time.Second)
	defer m.close()
	if err := initializeWithDeadline(root.ctx, root.cancel, func() error { return initializePausedTarget(root.ctx) }); err != nil {
		close(root.ready)
		return err
	}
	root.client = chromedp.FromContext(root.ctx).Target
	close(root.ready)
	if err := m.configure(root); err != nil {
		return err
	}
	if _, err := cdp.Call(m.ctx, root.client, page.Navigate, page.NavigateParams{URL: urls[0]}); err != nil {
		return err
	}
	expected := append([]StorageEntry(nil), entries...)
	sortSessionStorageEntries(expected)
	err = m.visit(scope, urls[len(urls)-1], func(ctx context.Context, client *chromedp.Target, execution runtime.ExecutionContextID) error {
		raw, err := json.Marshal(expected)
		if err != nil {
			return err
		}
		_, err = storageEval(ctx, client, "(()=>{const entries="+string(raw)+";const area=sessionStorage,clear=Storage.prototype.clear,set=Storage.prototype.setItem;clear.call(area);for(const entry of entries)set.call(area,entry.name,entry.value);return true})()", execution)
		if err != nil {
			return err
		}
		actual, err := readNativeSessionStorage(ctx, client, scope.nativeKey)
		if err != nil {
			return err
		}
		sortSessionStorageEntries(actual)
		if !sameStorageEntries(expected, actual) {
			return errors.New("restored sessionStorage did not match its source")
		}
		return nil
	})
	if err != nil {
		return err
	}
	// Destroy only our scriptless helper documents. The top-level native target
	// and its sessionStorage namespace survive until application navigation.
	if _, err := cdp.Call(m.ctx, root.client, page.Navigate, page.NavigateParams{URL: "about:blank"}); err != nil {
		return err
	}
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for {
		tree, err := cdp.Call(m.ctx, root.client, page.GetFrameTree, cdp.Empty{})
		if err != nil {
			return err
		}
		if tree.FrameTree != nil && tree.FrameTree.Frame != nil && tree.FrameTree.Frame.URL == "about:blank" && len(tree.FrameTree.ChildFrames) == 0 {
			return nil
		}
		select {
		case <-m.ctx.Done():
			return fmt.Errorf("sessionStorage helper cleanup did not finish: %w", m.ctx.Err())
		case <-tick.C:
		}
	}
}
func sortSessionStorageEntries(entries []StorageEntry) {
	// nameKey uses big-endian UTF-16 code units, matching JavaScript ordering.
	sort.Slice(entries, func(i, j int) bool { return entries[i].nameKey() < entries[j].nameKey() })
}
func (s *Session) closeSessionStorageTarget(id target.ID) error {
	ctx, stop := s.contextTimeout()
	browser := chromedp.FromContext(s.root).Browser
	_, closeErr := cdp.Call(ctx, browser, target.CloseTarget, target.CloseTargetParams{TargetID: id})
	stop()
	verify, cancel := s.contextTimeout()
	defer cancel()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for {
		targets, err := cdp.Call(verify, browser, target.GetTargets, target.GetTargetsParams{})
		if err != nil {
			return errors.Join(closeErr, err)
		}
		present := false
		for _, info := range targets.TargetInfos {
			if info.TargetID == id {
				present = true
				break
			}
		}
		if !present {
			return nil
		}
		select {
		case <-verify.Done():
			return errors.Join(closeErr, errors.New("sessionStorage target cleanup was not confirmed"), verify.Err())
		case <-tick.C:
		}
	}
}
