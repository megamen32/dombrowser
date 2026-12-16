package engine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// CommittedRetirement keeps the exact native tab and browser storage namespace
// after its application document is retired. Only the durable journal owner may
// release that carrier, after the final destination has verified its bytes.
type CommittedRetirement struct {
	mu            sync.Mutex
	lease         *StorageQuiescence
	tab           *Tab
	target        target.ID
	loader        cdp.LoaderID
	carrier       cdp.LoaderID
	attempted     bool
	retired       bool
	detached      bool
	finalRevision uint64
	finalCaptured bool
	trace         *committedTrace
}
type RetirementEvidence struct {
	Version               int    `json:"version"`
	SourceTarget          string `json:"source_target"`
	SourceLoader          string `json:"source_loader"`
	CarrierLoader         string `json:"carrier_loader"`
	SourceRetired         bool   `json:"source_retired"`
	NativeRequestRevision uint64 `json:"native_request_revision"`
	StorageScopes         int    `json:"storage_scopes"`
	NativeAdmissionDigest string `json:"native_admission_digest"`
	NetworkDisconnected   bool   `json:"network_disconnected,omitempty"`
}

func (s *Session) QuiesceCommittedStorage() (*StorageQuiescence, error) {
	return s.quiesceStorage(true, "")
}

func (s *Session) QuiesceManualSwitch(url string) (*StorageQuiescence, error) {
	return s.quiesceStorage(true, url)
}
func (q *StorageQuiescence) Disconnected() bool { return q != nil && q.disconnected }

// BeginCommittedRetirement is called only after the baseline commit receipt has
// been fsynced. From here Resume is forbidden even when a native reply is lost.
func (q *StorageQuiescence) BeginCommittedRetirement() (*CommittedRetirement, error) {
	if q == nil || q.session == nil {
		return nil, ErrClosed
	}
	s := q.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if !q.committed || s.committedNetwork == nil || s.contextClosed() {
		return nil, errors.New("committed storage retirement was not negotiated")
	}
	if q.retirement != nil {
		return q.retirement, nil
	}
	if len(q.tabs) != 1 || len(s.tabs) != 1 {
		return nil, errors.New("one native tab is required for committed retirement")
	}
	if err := q.startup.seal(); err != nil {
		return nil, err
	}
	t := q.tabs[0].tab
	ctx, cancel := s.contextTimeout()
	defer cancel()
	c := chromedp.FromContext(t.ctx).Target
	tree, err := cdp.Call(ctx, c, page.GetFrameTree, cdp.Empty{})
	if err != nil {
		return nil, err
	}
	if tree.FrameTree == nil || tree.FrameTree.Frame == nil || tree.FrameTree.Frame.ID != cdp.FrameID(c.TargetID) {
		return nil, errors.New("native source document identity is unavailable")
	}
	r := &CommittedRetirement{lease: q, tab: t, target: c.TargetID, loader: tree.FrameTree.Frame.LoaderID}
	q.retirement = r
	s.committedNetwork.mu.Lock()
	s.committedNetwork.retirement = r
	s.committedNetwork.mu.Unlock()
	if q.disconnected {
		return r, nil
	}
	r.trace, err = s.committedNetwork.beginTrace(q)
	if err != nil {
		return r, err
	}
	return r, nil
}

// Retire sends one genuine native navigation. Retries inspect that same target;
// they never replay terminal handlers after an ambiguous command response.
func (r *CommittedRetirement) Retire() error {
	if r == nil {
		return ErrClosed
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.lease.disconnected && !r.lease.session.connection.isOffline() {
		return errors.New("profile reconnected before retirement")
	}
	if !r.lease.disconnected && r.trace == nil && !r.attempted {
		trace, err := r.lease.session.committedNetwork.beginTrace(r.lease)
		r.trace = trace
		if err != nil {
			return err
		}
	}
	if !r.lease.disconnected && (r.trace == nil || !r.trace.started) {
		return errors.New("native terminal trace is not available")
	}
	if r.trace != nil && r.trace.err != nil {
		return r.trace.err
	}
	if r.retired && r.detached {
		if r.lease.disconnected {
			return nil
		}
		return r.trace.markRetired(r)
	}
	s := r.lease.session
	if s.root.Err() != nil {
		return ErrClosed
	}
	c := chromedp.FromContext(r.tab.ctx).Target
	ctx, cancel := context.WithTimeout(s.root, timeout)
	defer cancel()
	if !r.attempted {
		r.attempted = true
		// Frozen tasks cannot deliver a terminal event. Native activation followed
		// by native navigation lets all browser-selected handlers run normally.
		if _, err := cdp.Call(ctx, c, page.SetWebLifecycleState, page.SetWebLifecycleStateParams{State: page.SetWebLifecycleStateStateActive}); err != nil {
			return fmt.Errorf("committed source activation is pending: %w", err)
		}
		result, err := cdp.Call(ctx, c, page.Navigate, page.NavigateParams{URL: "about:blank"})
		if err != nil {
			return fmt.Errorf("committed source retirement is pending: %w", err)
		}
		if result.ErrorText != "" {
			return fmt.Errorf("native terminal navigation failed: %s", result.ErrorText)
		}
	}
	if !r.retired {
		tick := time.NewTicker(20 * time.Millisecond)
		defer tick.Stop()
		for {
			tree, err := cdp.Call(ctx, c, page.GetFrameTree, cdp.Empty{})
			if err != nil {
				return err
			}
			if tree.FrameTree != nil && tree.FrameTree.Frame != nil {
				f := tree.FrameTree.Frame
				if f.ID != cdp.FrameID(r.target) {
					return errors.New("committed retirement changed its native tab namespace")
				}
				if f.URL == "about:blank" && f.LoaderID != r.loader && len(tree.FrameTree.ChildFrames) == 0 {
					r.carrier = f.LoaderID
					break
				}
			}
			select {
			case <-ctx.Done():
				return errors.New("native source document retirement is pending")
			case <-tick.C:
			}
		}
		// The previous document must not remain executable through back/forward
		// history. This does not close the native sessionStorage namespace.
		if _, err := cdp.Call(ctx, c, page.ResetNavigationHistory, cdp.Empty{}); err != nil {
			return err
		}
		r.retired = true
	}
	if !r.detached {
		// Detach the original inspection session without cancelling its context:
		// chromedp cancellation would close this exact tab. The retained Tab is
		// still owned by Session.Close after final journal/destination ACK.
		_, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: c.SessionID})
		if err != nil {
			return fmt.Errorf("native carrier inspector detach is pending: %w", err)
		}
		r.detached = true
	}
	if r.lease.disconnected {
		return nil
	}
	return r.trace.markRetired(r)
}

// For a manual switch the per-profile listener provides a physical network
// boundary. A retired page can enqueue requests that never reach the wire.
func (r *CommittedRetirement) networkBarrier() (uint64, error) {
	s := r.lease.session
	if !r.lease.disconnected {
		return s.committedNetwork.traceBarrier(r.trace)
	}
	if !r.retired || !r.detached || !s.connection.isOffline() {
		return 0, errors.New("retired profile is not disconnected")
	}
	if err := s.returnWorkersModeLocked(true); err != nil {
		return 0, err
	}
	return s.committedNetwork.requestBarrier(true)
}

func (r *CommittedRetirement) FinalState() (StorageState, SessionStorageState, RetirementEvidence, error) {
	var state StorageState
	ss := SessionStorageState{Version: SessionStorageTransferVersion, Origins: []SessionStorageOrigin{}}
	var evidence RetirementEvidence
	if r == nil {
		return state, ss, evidence, ErrClosed
	}
	if err := r.Retire(); err != nil {
		return state, ss, evidence, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.lease.session
	if r.trace != nil {
		if err := r.trace.finish(); err != nil {
			return state, ss, evidence, err
		}
	}
	before, err := r.networkBarrier()
	if err != nil {
		return state, ss, evidence, err
	}
	if err := r.lease.startup.check(); err != nil {
		return state, ss, evidence, err
	}
	state, err = s.StorageState()
	if err != nil {
		return state, ss, evidence, err
	}
	scopes, err := s.observedStorageScopes()
	if err != nil {
		return state, ss, evidence, err
	}
	sort.Slice(scopes, func(i, j int) bool { return storageScopeIdentity(scopes[i]) < storageScopeIdentity(scopes[j]) })
	for _, scope := range scopes {
		var entries []StorageEntry
		err = s.readRetiredScope(r.target, scope, func(ctx context.Context, c *chromedp.Target, execution runtime.ExecutionContextID) error {
			// visit has verified this exact storage partition, including restored scopes without a native key.
			raw, e := storageEval(ctx, c, `Array.from({length:sessionStorage.length},(_,i)=>{const k=sessionStorage.key(i);return [k,sessionStorage.getItem(k)]})`, execution)
			if e != nil {
				return e
			}
			var pairs [][]json.RawMessage
			if e = json.Unmarshal(raw, &pairs); e != nil {
				return e
			}
			entries, e = decodeSessionEntries(pairs)
			return e
		})
		if err != nil {
			return state, ss, evidence, err
		}
		if len(entries) > 0 {
			ss.Origins = append(ss.Origins, SessionStorageOrigin{Origin: scope.Origin, Partition: scope.Partition, Entries: entries})
		}
	}
	if err = ValidateSessionStorageState(ss, s.public); err != nil {
		return state, ss, evidence, err
	}
	after, err := r.networkBarrier()
	if err != nil {
		return state, ss, evidence, err
	}
	if before != after {
		return state, ss, evidence, errors.New("native terminal requests changed during final capture; retry retained carrier")
	}
	if err = r.lease.startup.check(); err != nil {
		return state, ss, evidence, err
	}
	r.finalRevision = after
	r.finalCaptured = true
	evidence = RetirementEvidence{Version: CommittedStorageTransferVersion, SourceTarget: string(r.target), SourceLoader: string(r.loader), CarrierLoader: string(r.carrier), SourceRetired: true, NativeRequestRevision: after, StorageScopes: len(scopes), NetworkDisconnected: r.lease.disconnected}
	if r.trace != nil {
		evidence.NativeAdmissionDigest = r.trace.digest
	}
	return state, ss, evidence, nil
}

// ValidateFinal is called again before carrier disposal. A newly admitted
// source response invalidates that exact generation; it is never silently lost.
func (r *CommittedRetirement) ValidateFinal() error {
	if r == nil {
		return ErrClosed
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.finalCaptured || !r.retired || !r.detached {
		return errors.New("authoritative final native storage is not available")
	}
	revision, err := r.networkBarrier()
	if err != nil {
		return err
	}
	if revision != r.finalRevision {
		return errors.New("native source changed after final generation capture")
	}
	return r.lease.startup.check()
}

// Read each historical partition in the same native top-level tab. No clear,
// setItem, snapshot restoration or application script runs in this read path.
func (s *Session) readRetiredScope(id target.ID, scope StorageOrigin, work func(context.Context, *chromedp.Target, runtime.ExecutionContextID) error) error {
	m, urls, err := storageScopeDocuments(scope)
	if err != nil {
		return err
	}
	untrust := s.committedNetwork.trust(urls)
	defer untrust()
	root := &storageScopeTarget{ready: make(chan struct{}), frames: make(map[cdp.FrameID]storageScopeFrame)}
	root.ctx, root.cancel = chromedp.NewContext(s.root, chromedp.WithTargetID(id), chromedp.WithDetachOnCancel(), chromedp.WithListener(func(event any) { m.event(root, event) }))
	m.root = root
	m.ctx, m.stop = context.WithTimeout(root.ctx, 30*time.Second)
	defer m.close()
	if err = initializeWithDeadline(root.ctx, root.cancel, func() error { return initializePausedTarget(root.ctx) }); err != nil {
		close(root.ready)
		return err
	}
	root.client = chromedp.FromContext(root.ctx).Target
	close(root.ready)
	if root.client.TargetID != id {
		return errors.New("native storage reader changed top-level namespace")
	}
	if err = m.configure(root); err != nil {
		return err
	}
	if _, err = cdp.Call(m.ctx, root.client, page.Navigate, page.NavigateParams{URL: urls[0]}); err != nil {
		return err
	}
	if err = m.visit(scope, urls[len(urls)-1], work); err != nil {
		return err
	}
	if _, err = cdp.Call(m.ctx, root.client, page.Navigate, page.NavigateParams{URL: "about:blank"}); err != nil {
		return err
	}
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for {
		tree, e := cdp.Call(m.ctx, root.client, page.GetFrameTree, cdp.Empty{})
		if e != nil {
			return e
		}
		if tree.FrameTree != nil && tree.FrameTree.Frame != nil && tree.FrameTree.Frame.URL == "about:blank" && len(tree.FrameTree.ChildFrames) == 0 {
			return nil
		}
		select {
		case <-m.ctx.Done():
			return errors.New("native storage reader cleanup is pending")
		case <-tick.C:
		}
	}
}

// CommittedDestinationIdentity binds a live activated page to its native target,
// frame, loader and current execution document; no application getter supplies
// this proof. A same-document navigation intentionally keeps this identity.
func (t *Tab) CommittedDestinationIdentity() (string, error) {
	var identity string
	err := t.withTab(func() error {
		document, err := t.frames.snapshot("")
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(t.ctx, timeout)
		defer cancel()
		client := chromedp.FromContext(t.ctx).Target
		tree, err := cdp.Call(ctx, client, page.GetFrameTree, cdp.Empty{})
		if err != nil {
			return err
		}
		if tree.FrameTree == nil || tree.FrameTree.Frame == nil || tree.FrameTree.Frame.ID != document.id || tree.FrameTree.Frame.LoaderID == "" || document.unique == "" || !t.frameCurrent(document) {
			return errors.New("activated native document identity is pending")
		}
		frame := tree.FrameTree.Frame
		digest := sha256.Sum256([]byte(string(client.TargetID) + "\n" + string(frame.ID) + "\n" + string(frame.LoaderID) + "\n" + document.unique))
		identity = hex.EncodeToString(digest[:])
		return nil
	})
	return identity, err
}
