package engine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"strings"
	"sync"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/storage"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// These documents are constructed locally and fulfilled before network access.
// Recreating the complete ancestor chain gives Chromium the original native
// partition, including the same-site A -> B -> A ancestor bit.
func (s *Session) withStorageScope(scope StorageOrigin, work func(context.Context, *chromedp.Target, runtime.ExecutionContextID) error) error {
	m, urls, err := storageScopeDocuments(scope)
	if err != nil {
		return err
	}
	untrust := s.committedNetwork.trust(urls)
	defer untrust()
	defer s.expectPage()()
	root := &storageScopeTarget{ready: make(chan struct{}), frames: make(map[cdp.FrameID]storageScopeFrame)}
	root.ctx, root.cancel = chromedp.NewContext(s.root, chromedp.WithExistingBrowserContext(s.id), chromedp.WithListener(func(ev any) { m.event(root, ev) }))
	m.root = root
	m.ctx, m.stop = context.WithTimeout(root.ctx, 30*time.Second)
	defer m.close()
	if err := initializeWithDeadline(root.ctx, root.cancel, func() error { return chromedp.Do(root.ctx) }); err != nil {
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
	return m.visit(scope, urls[len(urls)-1], work)
}

func storageScopeDocuments(scope StorageOrigin) (*storageScopeTargets, []string, error) {
	site, err := storageSchemefulSite(scope.Origin)
	if err != nil {
		return nil, nil, err
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, nil, err
	}
	token := hex.EncodeToString(nonce[:])
	origins := []string{scope.Origin}
	if p := scope.Partition; p != nil {
		top, err := storageSchemefulSite(p.TopLevelSite)
		if err != nil || top != p.TopLevelSite || !p.HasCrossSiteAncestor {
			return nil, nil, errors.New("invalid storage partition")
		}
		origins = []string{top}
		if top == site {
			scheme, _, _ := strings.Cut(scope.Origin, "://")
			bridge := scheme + "://dombrowser-storage-" + token + ".invalid"
			origins = append(origins, bridge)
		}
		origins = append(origins, scope.Origin)
	}
	urls := make([]string, len(origins))
	for i, origin := range origins {
		urls[i] = fmt.Sprintf("%s/.well-known/dombrowser-storage-transfer/%s/%d", origin, token, i)
	}
	m := &storageScopeTargets{documents: make(map[string][]byte), targets: make(map[target.ID]*storageScopeTarget), changed: make(chan struct{}, 1)}
	if strings.HasPrefix(urls[0], "http://") {
		m.httpUpgrade = "https://" + strings.TrimPrefix(urls[0], "http://")
	}
	for i, url := range urls {
		body := "<!doctype html><meta charset=utf-8><title>Storage transfer</title>"
		if i+1 < len(urls) {
			body += "<iframe src=\"" + html.EscapeString(urls[i+1]) + "\"></iframe>"
		}
		m.documents[url] = []byte(body)
	}
	return m, urls, nil
}

type storageScopeFrame struct {
	url       string
	execution runtime.ExecutionContextID
	unique    string
}

type storageScopeTarget struct {
	ctx    context.Context
	cancel context.CancelFunc
	client *chromedp.Target
	ready  chan struct{}
	frames map[cdp.FrameID]storageScopeFrame
}

type storageScopeTargets struct {
	ctx         context.Context
	stop        context.CancelFunc
	root        *storageScopeTarget
	documents   map[string][]byte
	httpUpgrade string
	mu          sync.Mutex
	targets     map[target.ID]*storageScopeTarget
	changed     chan struct{}
	err         error
	closed      bool
	pending     sync.WaitGroup
}

func (m *storageScopeTargets) signal() {
	select {
	case m.changed <- struct{}{}:
	default:
	}
}
func (m *storageScopeTargets) fail(err error) {
	if err == nil {
		return
	}
	m.mu.Lock()
	if m.err == nil && !m.closed {
		m.err = err
	}
	m.mu.Unlock()
	m.signal()
}
func (m *storageScopeTargets) spawn(work func()) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.pending.Add(1)
	m.mu.Unlock()
	go func() { defer m.pending.Done(); work() }()
}
func (m *storageScopeTargets) close() {
	m.mu.Lock()
	m.closed = true
	children := make([]*storageScopeTarget, 0, len(m.targets))
	for _, ref := range m.targets {
		children = append(children, ref)
	}
	m.mu.Unlock()
	m.stop()
	m.root.cancel()
	for _, ref := range children {
		ref.cancel()
	}
	m.pending.Wait()
}
func (m *storageScopeTargets) configure(ref *storageScopeTarget) error {
	if _, err := cdp.Call(m.ctx, ref.client, network.SetBypassServiceWorker, network.SetBypassServiceWorkerParams{Bypass: true}); err != nil {
		return err
	}
	if _, err := cdp.Call(m.ctx, ref.client, fetch.Enable, fetch.EnableParams{}); err != nil {
		return err
	}
	flat := false
	if _, err := cdp.Call(m.ctx, ref.client, target.SetAutoAttach, target.SetAutoAttachParams{AutoAttach: true, WaitForDebuggerOnStart: true, Flatten: &flat, Filter: target.Filter{{Type: "iframe"}, {Exclude: true}}}); err != nil {
		return err
	}
	// The browser may have announced the document before this managed
	// session attached. Runtime.enable replays contexts, but Page does not
	// replay FrameNavigated, so seed the URL without erasing its context ID.
	tree, err := cdp.Call(m.ctx, ref.client, page.GetFrameTree, cdp.Empty{})
	if err != nil {
		return err
	}
	m.mu.Lock()
	var seed func(*page.FrameTree)
	seed = func(tree *page.FrameTree) {
		if tree == nil || tree.Frame == nil {
			return
		}
		frame := ref.frames[tree.Frame.ID]
		frame.url = tree.Frame.URL
		ref.frames[tree.Frame.ID] = frame
		for _, child := range tree.ChildFrames {
			seed(child)
		}
	}
	seed(tree.FrameTree)
	m.mu.Unlock()
	m.signal()
	return nil
}
func (m *storageScopeTargets) event(ref *storageScopeTarget, ev any) {
	switch p := ev.(type) {
	case *fetch.EventRequestPaused:
		m.spawn(func() {
			select {
			case <-m.ctx.Done():
				return
			case <-ref.ready:
			}
			if ref.client == nil {
				return
			}
			body, owned := m.documents[p.Request.URL]
			if !owned {
				reason := network.ErrorReasonBlockedByClient
				if ref == m.root && p.ResourceType == network.ResourceTypeDocument && p.Request.Method == "GET" && p.Request.URL == m.httpUpgrade {
					// Chrome may upgrade the trusted HTTP root before Fetch sees it.
					// Only this exact nonce-bound URL represents an absent HTTPS
					// helper endpoint: let native HTTPS-upgrade fallback retry HTTP.
					// No request is continued to the network or fulfilled at another
					// origin, and every unrelated URL stays blocked.
					reason = network.ErrorReasonConnectionRefused
				}
				_, err := cdp.Call(m.ctx, ref.client, fetch.FailRequest, fetch.FailRequestParams{RequestID: p.RequestID, ErrorReason: reason})
				m.fail(err)
				return
			}
			_, err := cdp.Call(m.ctx, ref.client, fetch.FulfillRequest, fetch.FulfillRequestParams{
				RequestID: p.RequestID, ResponseCode: 200,
				ResponseHeaders: []*fetch.HeaderEntry{
					{Name: "Content-Type", Value: "text/html; charset=utf-8"},
					{Name: "Cache-Control", Value: "no-store"},
					{Name: "Content-Security-Policy", Value: "default-src 'none'; script-src 'none'; connect-src 'none'; worker-src 'none'; frame-src http: https:"},
				},
				Body: body,
			})
			m.fail(err)
		})
	case *target.EventAttachedToTarget:
		if p.TargetInfo == nil || p.TargetInfo.Type != "iframe" {
			return
		}
		m.spawn(func() { m.attach(ref, p) })
	case *runtime.EventExecutionContextCreated:
		if p.Context == nil {
			return
		}
		var aux struct {
			FrameID   cdp.FrameID
			IsDefault bool
		}
		if json.Unmarshal(p.Context.AuxData, &aux) != nil || !aux.IsDefault || aux.FrameID == "" {
			return
		}
		m.mu.Lock()
		frame := ref.frames[aux.FrameID]
		frame.execution, frame.unique = p.Context.ID, p.Context.UniqueID
		ref.frames[aux.FrameID] = frame
		m.mu.Unlock()
		m.signal()
	case *runtime.EventExecutionContextDestroyed:
		m.mu.Lock()
		for id, frame := range ref.frames {
			if frame.unique == p.ExecutionContextUniqueID {
				frame.execution, frame.unique = 0, ""
				ref.frames[id] = frame
			}
		}
		m.mu.Unlock()
	case *runtime.EventExecutionContextsCleared:
		m.mu.Lock()
		for id, frame := range ref.frames {
			frame.execution, frame.unique = 0, ""
			ref.frames[id] = frame
		}
		m.mu.Unlock()
	case *page.EventFrameNavigated:
		if p.Frame != nil {
			m.mu.Lock()
			frame := ref.frames[p.Frame.ID]
			frame.url = p.Frame.URL
			ref.frames[p.Frame.ID] = frame
			m.mu.Unlock()
			m.signal()
		}
	}
}
func (m *storageScopeTargets) attach(parent *storageScopeTarget, ev *target.EventAttachedToTarget) {
	id := ev.TargetInfo.TargetID
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	ref := m.targets[id]
	first := ref == nil
	if first {
		if len(m.targets) >= 8 {
			m.mu.Unlock()
			m.fail(errors.New("storage helper target limit reached"))
			return
		}
		ref = &storageScopeTarget{ready: make(chan struct{}), frames: make(map[cdp.FrameID]storageScopeFrame)}
		ref.ctx, ref.cancel = chromedp.NewContext(m.root.ctx, chromedp.WithTargetID(id), chromedp.WithDetachOnCancel(), chromedp.WithListener(func(ev any) { m.event(ref, ev) }))
		m.targets[id] = ref
	}
	m.mu.Unlock()
	if first {
		timer := time.AfterFunc(timeout, ref.cancel)
		err := initializePausedTarget(ref.ctx)
		timer.Stop()
		if err == nil {
			ref.client = chromedp.FromContext(ref.ctx).Target
			err = m.configure(ref)
		}
		close(ref.ready)
		if err != nil {
			m.fail(err)
			return
		}
	} else {
		select {
		case <-m.ctx.Done():
			return
		case <-ref.ready:
		}
	}
	if ref.client == nil {
		return
	}
	if _, err := cdp.Call(m.ctx, ref.client, runtime.RunIfWaitingForDebugger, cdp.Empty{}); err != nil {
		m.fail(err)
		return
	}
	select {
	case <-m.ctx.Done():
		return
	case <-parent.ready:
	}
	if parent.client == nil {
		return
	}
	if err := resumeAttachedSession(m.ctx, parent.client, ev.SessionID); err != nil {
		m.fail(err)
		return
	}
	_, err := cdp.Call(m.ctx, parent.client, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: ev.SessionID})
	m.fail(err)
	m.signal()
}
func (m *storageScopeTargets) visit(scope StorageOrigin, url string, work func(context.Context, *chromedp.Target, runtime.ExecutionContextID) error) error {
	tick := time.NewTicker(25 * time.Millisecond)
	defer tick.Stop()
	type candidate struct {
		ref       *storageScopeTarget
		frame     cdp.FrameID
		execution runtime.ExecutionContextID
	}
	for {
		m.mu.Lock()
		err := m.err
		refs := []*storageScopeTarget{m.root}
		for _, ref := range m.targets {
			refs = append(refs, ref)
		}
		var candidates []candidate
		for _, ref := range refs {
			select {
			case <-ref.ready:
				for id, frame := range ref.frames {
					if frame.url == url && frame.execution != 0 && ref.client != nil {
						candidates = append(candidates, candidate{ref, id, frame.execution})
					}
				}
			default:
			}
		}
		m.mu.Unlock()
		if err != nil {
			return err
		}
		for _, c := range candidates {
			// A target may retain an old default context briefly during commit.
			// Confirm both the document URL and the native key before any write.
			where, err := storageEval(m.ctx, c.ref.client, "({url:location.href,origin:location.origin})", c.execution)
			var location struct{ URL, Origin string }
			if err != nil || json.Unmarshal(where, &location) != nil || location.URL != url || location.Origin != scope.Origin {
				continue
			}
			key, err := cdp.Call(m.ctx, c.ref.client, storage.GetStorageKey, storage.GetStorageKeyParams{FrameID: c.frame})
			if err != nil {
				continue
			}
			actual, err := storageScopeFromKey(string(key.StorageKey))
			if err != nil || storageScopeIdentity(actual) != storageScopeIdentity(scope) || (scope.nativeKey != "" && scope.nativeKey != string(key.StorageKey)) {
				return errors.New("native storage partition did not match the requested scope")
			}
			return work(m.ctx, c.ref.client, c.execution)
		}
		select {
		case <-m.ctx.Done():
			return fmt.Errorf("storage helper document did not become ready: %w", m.ctx.Err())
		case <-m.changed:
		case <-tick.C:
		}
	}
}
