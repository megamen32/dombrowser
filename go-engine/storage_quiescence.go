package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// StorageQuiescence holds the source page lifecycle frozen while a final native
// storage snapshot is validated and its browser context is disposed. A caller
// rejecting the transfer must Resume; a sealed disposal retry keeps it frozen.
type StorageQuiescence struct {
	session         *Session
	tabs            []quiescentPage
	startup         *storageStartupLease
	resumePending   bool // protected by Session.mu; retry incomplete native resumption
	recorders       []*quiescentRecorder
	recorderTargets map[*frameTarget]struct{}
	recorderGroup   string
}
type quiescentPage struct {
	tab     *Tab
	visible bool
	world   runtime.ExecutionContextID
}

// QuiesceStorage waits for each page's freeze event before returning. Freeze
// handlers finish before that event promise resolves; native codec readwrite
// transactions then read behind any IDB writes those handlers already issued.
func (s *Session) QuiesceStorage() (*StorageQuiescence, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.contextClosed() {
		return nil, ErrClosed
	}
	startup, err := s.pages.armStorage(s)
	if err != nil {
		return nil, err
	}
	lease := &StorageQuiescence{session: s, startup: startup}
	fail := func(err error) (*StorageQuiescence, error) {
		rollbackErr := lease.resumeLocked()
		if rollbackErr != nil {
			return lease, errors.Join(err, rollbackErr)
		}
		return nil, err
	}
	if s.pendingRequestsLocked() != 0 {
		return fail(errors.New("page requests are still active; retry storage transfer after they complete"))
	}
	if err := s.returnWorkersLocked(); err != nil {
		return fail(err)
	}
	for tab := range s.tabs {
		if tab.ctx.Err() != nil {
			return fail(ErrClosed)
		}
		client := chromedp.FromContext(tab.ctx).Target
		ctx, stop := context.WithTimeout(startup.ctx, timeout)
		world, err := cdp.Call(ctx, client, page.CreateIsolatedWorld, page.CreateIsolatedWorldParams{FrameID: cdp.FrameID(client.TargetID), WorldName: "DOMBrowser storage quiescence"})
		visible := false
		if err == nil {
			yes := true
			result, callErr := cdp.Call(ctx, client, runtime.Evaluate, runtime.EvaluateParams{
				ContextID: world.ExecutionContextID, ReturnByValue: &yes,
				Expression: "(()=>{const old=globalThis.__dombrowserStorageFreeze;if(old)document.removeEventListener('freeze',old.listener);let resolve;const promise=new Promise(r=>resolve=r);const listener=()=>resolve(true);document.addEventListener('freeze',listener,{once:true});globalThis.__dombrowserStorageFreeze={promise,listener};return document.visibilityState==='visible'})()",
			})
			err = callErr
			if err == nil && (result.ExceptionDetails != nil || result.Result == nil || json.Unmarshal(result.Result.Value, &visible) != nil) {
				err = errors.New("source freeze listener could not be installed")
			}
		}
		if err == nil {
			// A timed-out lifecycle command may have reached Chrome. Include that
			// page in rollback before sending it, so every partial lease is resumed.
			lease.tabs = append(lease.tabs, quiescentPage{tab: tab, visible: visible, world: world.ExecutionContextID})
			_, err = cdp.Call(ctx, client, page.SetWebLifecycleState, page.SetWebLifecycleStateParams{State: page.SetWebLifecycleStateStateFrozen})
		}
		if err == nil {
			err = awaitStorageFreeze(ctx, client, world.ExecutionContextID)
		}
		stop()
		if err != nil {
			return fail(fmt.Errorf("source could not be paused for storage transfer: %w", err))
		}
	}
	// Own recorder teardown is fallible JavaScript too. Complete it while the
	// source is retained, before strict listener checks and storage capture.
	if err := lease.pauseRecordersLocked(); err != nil {
		return fail(err)
	}
	// Freeze handlers can create page state that the versioned payload does
	// not carry. Refuse before the final snapshot and resume the same source.
	if err := s.validateReturnPageStateLocked(); err != nil {
		return fail(err)
	}
	// Page lifecycle freezes the frame tree and its dedicated workers. The
	// browser-generation startup lease holds future independent workers before
	// script fetch/execution. Existing registrations remain unsupported.
	if err := s.returnRegistrationsLocked(); err != nil {
		return fail(err)
	}
	if err := s.returnWorkersLocked(); err != nil {
		return fail(err)
	}
	if s.pendingRequestsLocked() != 0 {
		return fail(errors.New("page requests are still active; retry storage transfer after they complete"))
	}
	if err := startup.check(); err != nil {
		return fail(err)
	}
	return lease, nil
}
func awaitStorageFreeze(ctx context.Context, client *chromedp.Target, world runtime.ExecutionContextID) error {
	yes := true
	result, err := cdp.Call(ctx, client, runtime.Evaluate, runtime.EvaluateParams{
		ContextID: world, Expression: "globalThis.__dombrowserStorageFreeze.promise", AwaitPromise: &yes, ReturnByValue: &yes,
	})
	if err != nil {
		return err
	}
	var frozen bool
	if result.ExceptionDetails != nil || result.Result == nil || json.Unmarshal(result.Result.Value, &frozen) != nil || !frozen {
		return errors.New("source freeze was not confirmed")
	}
	return nil
}

func (s *Session) returnWorkersLocked() error {
	ctx, stop := s.contextTimeout()
	defer stop()
	result, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, target.GetTargets, target.GetTargetsParams{})
	if err != nil {
		return err
	}
	for _, info := range result.TargetInfos {
		if info.BrowserContextID == s.id && (info.Type == "service_worker" || info.Type == "shared_worker") {
			return errors.New("independent browser workers are still active; retry storage transfer after they stop")
		}
	}
	return nil
}

// Resume attempts every leased page, including partially frozen leases. It is
// harmless after confirmed/local closure, whose tabs and target contexts no
// longer exist. No background goroutine or replacement browser is created.
func (q *StorageQuiescence) Resume() error {
	if q == nil || q.session == nil {
		return nil
	}
	q.session.mu.Lock()
	defer q.session.mu.Unlock()
	return q.resumeLocked()
}
func (q *StorageQuiescence) resumeLocked() error {
	s := q.session
	if !q.startup.release() && !q.resumePending {
		return nil
	}
	q.resumePending = true
	if s.contextClosed() {
		q.resumePending = false
		q.recorders = nil
		q.recorderTargets = nil
		return nil
	}
	var result error
	for _, leased := range q.tabs {
		tab := leased.tab
		if tab.ctx.Err() != nil {
			continue
		}
		// Canceling the transfer's CDP waiter does not finish a renderer freeze
		// handler. After releasing its paused child, settle that same event before
		// Active; otherwise a late freeze can overwrite the rollback.
		client := chromedp.FromContext(tab.ctx).Target
		settle, done := context.WithTimeout(tab.ctx, timeout)
		settleErr := awaitStorageFreeze(settle, client, leased.world)
		done()
		result = errors.Join(result, settleErr)
		// Reattach the same document's captured recorder before application
		// tasks resume. A failed restart remains retryable with its native handle.
		result = errors.Join(result, q.resumeRecordersLocked(tab))
		// An uncertain freeze gets its own fresh resume attempt even if settling
		// timed out. Every leased page is attempted independently.
		ctx, stop := context.WithTimeout(tab.ctx, timeout)
		_, err := cdp.Call(ctx, client, page.SetWebLifecycleState, page.SetWebLifecycleStateParams{State: page.SetWebLifecycleStateStateActive})
		stop()
		if err != nil {
			result = errors.Join(result, err)
		}
	}
	// Freezing hides the page. Restore only pages visible before this lease,
	// after every leased page has had a chance to resume its task queues.
	for _, leased := range q.tabs {
		if !leased.visible || leased.tab.ctx.Err() != nil {
			continue
		}
		result = errors.Join(result, s.restoreStorageVisibilityLocked(leased.tab))
	}
	if result == nil {
		result = q.releaseRecorderObjectsLocked()
	}
	q.resumePending = result != nil
	return result
}

func (s *Session) returnRegistrationsLocked() error {
	scopes, err := s.observedStorageScopes()
	if err != nil {
		return err
	}
	for _, scope := range scopes {
		err = s.withStorageScope(scope, func(ctx context.Context, client *chromedp.Target, execution runtime.ExecutionContextID) error {
			yes := true
			result, err := cdp.Call(ctx, client, runtime.Evaluate, runtime.EvaluateParams{
				ContextID: execution, Expression: "(async()=>!('serviceWorker' in navigator)||(await navigator.serviceWorker.getRegistrations()).length===0)()", AwaitPromise: &yes, ReturnByValue: &yes, Timeout: 5000,
			})
			if err != nil {
				return err
			}
			var empty bool
			if result.ExceptionDetails != nil || result.Result == nil || json.Unmarshal(result.Result.Value, &empty) != nil || !empty {
				return errors.New("independent browser worker registrations are present; storage transfer cannot pause them safely")
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// Seal checks admission under the same lock used by startup events. It retains
// the fence through local closure and uncertain remote disposal; only the
// engine's confirmed-close tail may retire it. Call only after all fallible
// drift/profile checks and immediately before making the return irreversible.
func (q *StorageQuiescence) Seal() error {
	if q == nil || q.session == nil {
		return ErrClosed
	}
	s := q.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.contextClosed() {
		return ErrClosed
	}
	if s.pendingRequestsLocked() != 0 {
		return errors.New("page requests are still active; retry storage transfer after they complete")
	}
	return q.startup.seal()
}
