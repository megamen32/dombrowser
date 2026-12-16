package engine

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/accessibility"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/dom"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

const maxSemanticFrames = 15

//go:embed response-drain.js
var responseDrain string

type frameTarget struct {
	ctx             context.Context
	cancel          context.CancelFunc
	client          *chromedp.Target
	bootstrap       cdp.Session
	ready           chan struct{}
	id              target.ID
	retired         bool                  // protected by frameRegistry.mu
	viewerTabScript page.ScriptIdentifier // protected by Session.viewerTabMu
}
type frameDocument struct {
	id        cdp.FrameID
	parent    cdp.FrameID
	key       string
	url       string
	unique    string
	token     string
	execution runtime.ExecutionContextID
	target    *frameTarget
}

func (d frameDocument) handle() string {
	if d.execution == 0 || d.unique == "" {
		return ""
	}
	return string(d.id) + ":" + d.unique + ":" + d.token
}

type frameRegistry struct {
	mu          sync.Mutex
	main        *frameTarget
	mainID      cdp.FrameID
	targets     map[target.ID]*frameTarget
	attaching   map[target.ID]chan struct{}
	docs        map[cdp.FrameID]*frameDocument
	contexts    map[*frameTarget]map[runtime.ExecutionContextID]*frameExecution
	removing    map[cdp.FrameID]bool
	nextContext uint64
	nextAlias   uint64
	mirror      frameMirror
}
type nativeCall struct {
	tab *Tab
	doc frameDocument
}
type nativeCallKey struct{}

func nativeExecutionContext(ctx context.Context) runtime.ExecutionContextID {
	if v, ok := ctx.Value(nativeCallKey{}).(nativeCall); ok {
		return v.doc.execution
	}
	return 0
}
func nativeInputTarget(ctx context.Context, c *chromedp.Target) *chromedp.Target {
	if v, ok := ctx.Value(nativeCallKey{}).(nativeCall); ok && v.tab.frames != nil {
		return v.tab.frames.main.client
	}
	return c
}

func newFrameRegistry() *frameRegistry {
	return &frameRegistry{targets: map[target.ID]*frameTarget{}, attaching: map[target.ID]chan struct{}{}, docs: map[cdp.FrameID]*frameDocument{}, contexts: map[*frameTarget]map[runtime.ExecutionContextID]*frameExecution{}, removing: map[cdp.FrameID]bool{}}
}
func (h *frameRegistry) documentLocked(id cdp.FrameID, main bool) *frameDocument {
	if d := h.docs[id]; d != nil {
		return d
	}
	if id == "" || (!main && len(h.docs) >= maxSemanticFrames+1) {
		return nil
	}
	d := &frameDocument{id: id}
	if main {
		h.mainID = id
	} else {
		h.nextAlias++
		d.key = strconv.FormatUint(h.nextAlias, 10)
	}
	h.docs[id] = d
	return d
}
func (h *frameRegistry) snapshot(handle string) (frameDocument, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if handle == "" {
		if d := h.docs[h.mainID]; d != nil && d.execution != 0 {
			return *d, nil
		}
	} else {
		for _, d := range h.docs {
			if d.handle() == handle {
				return *d, nil
			}
		}
	}
	return frameDocument{}, errors.New("stale frame document; read browser_snapshot again")
}
func (t *Tab) frameCurrent(d frameDocument) bool {
	h := t.frames
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.docs[d.id]
	return t.ctx.Err() == nil && now != nil && now.unique == d.unique && now.token == d.token && now.execution == d.execution && now.target == d.target && h.frameTargetCurrentLocked(now.target)
}
func (t *Tab) withNativeTarget(frameID string, fn func(context.Context, *chromedp.Target) error) error {
	return t.withTab(func() error {
		d, err := t.frames.snapshot(frameID)
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(d.target.ctx, timeout)
		defer cancel()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-d.target.ready:
		}
		if !t.frameCurrent(d) {
			return errors.New("stale frame document")
		}
		return fn(context.WithValue(ctx, nativeCallKey{}, nativeCall{t, d}), d.target.client)
	})
}
func (t *Tab) documentContext(ctx context.Context, d frameDocument) context.Context {
	return context.WithValue(ctx, nativeCallKey{}, nativeCall{t, d})
}

func (t *Tab) onFrameTargetEvent(ref *frameTarget, event any) {
	if t.ctx == nil || t.ctx.Err() != nil || ref == nil {
		return
	}
	t.session.committedNetwork.frameEvent(t, ref, event)
	// Native completion remains authoritative even if this frame owner was
	// retired between request start and completion. Do not retain a finished
	// request forever merely because its document is no longer current.
	terminalActivity := false
	switch event.(type) {
	case *network.EventLoadingFinished, *network.EventLoadingFailed:
		t.trackActivity(event)
		terminalActivity = true
	}
	h := t.frames
	h.mu.Lock()
	live := h.frameTargetCurrentLocked(ref)
	refresh := false
	if !live {
		refresh = h.retireFrameTargetLocked(ref)
	}
	epoch := h.mirror.epoch
	h.mu.Unlock()
	if !live {
		if refresh {
			go t.refreshFrameSnapshots(epoch)
		}
		return
	}
	if !terminalActivity {
		t.trackActivity(event)
	}
	if ref == t.frames.main {
		t.captureResourceEvent(event)
	} else {
		select {
		case <-ref.ready:
			if ref.client != nil {
				t.captureResourceEventOn(ref.ctx, ref.client, event)
			}
		default:
		}
	}
	switch p := event.(type) {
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
		main := ref == h.main
		if main {
			main = aux.FrameID == cdp.FrameID(chromedp.FromContext(ref.ctx).Target.TargetID)
		}
		h.mu.Lock()
		refresh := false
		if h.frameTargetCurrentLocked(ref) {
			if d := h.documentLocked(aux.FrameID, main); d != nil {
				refresh = h.setFrameContextLocked(ref, aux.FrameID, p.Context.ID, p.Context.UniqueID)
			}
		}
		epoch := h.mirror.epoch
		h.mu.Unlock()
		t.storageFrameReady(ref, aux.FrameID)
		if refresh {
			go t.refreshFrameSnapshots(epoch)
		}
	case *runtime.EventExecutionContextDestroyed:
		h.mu.Lock()
		refresh := h.destroyFrameContextLocked(ref, p.ExecutionContextUniqueID)
		epoch := h.mirror.epoch
		h.mu.Unlock()
		if refresh {
			go t.refreshFrameSnapshots(epoch)
		}
	case *runtime.EventExecutionContextsCleared:
		h.mu.Lock()
		refresh := h.clearFrameContextsLocked(ref)
		epoch := h.mirror.epoch
		h.mu.Unlock()
		if refresh {
			go t.refreshFrameSnapshots(epoch)
		}
	case *page.EventDomContentEventFired:
		go t.ensureRecorderDocument(ref)
	case *page.EventFrameAttached:
		h.mu.Lock()
		refresh := false
		if h.frameTargetCurrentLocked(ref) {
			if d := h.documentLocked(p.FrameID, false); d != nil {
				d.parent = p.ParentFrameID
				delete(h.removing, p.FrameID)
				refresh = h.selectFrameContextsLocked()
			}
		}
		epoch := h.mirror.epoch
		h.mu.Unlock()
		if refresh {
			go t.refreshFrameSnapshots(epoch)
		}
	case *page.EventFrameNavigated:
		if p.Frame == nil {
			return
		}
		t.observeStorageFrame(ref, p.Frame)
		h.mu.Lock()
		refresh := false
		if h.frameTargetCurrentLocked(ref) {
			d := h.documentLocked(p.Frame.ID, ref == h.main && p.Frame.ID == h.mainID)
			if d != nil {
				// A top-level document commit replaces the entire previous tree.
				// Chrome may clear its contexts without detaching each descendant.
				if ref == h.main && d.id == h.mainID {
					for id, child := range h.docs {
						if child.parent == d.id {
							h.removeDocumentLocked(id)
						}
					}
				}
				d.url = p.Frame.URL
				if p.Frame.ParentID != "" {
					d.parent = p.Frame.ParentID
				}
				delete(h.removing, p.Frame.ID)
				refresh = h.selectFrameContextsLocked()
			}
		}
		epoch := h.mirror.epoch
		h.mu.Unlock()
		if refresh {
			go t.refreshFrameSnapshots(epoch)
		}
	case *page.EventFrameDetached:
		h.mu.Lock()
		if h.frameTargetCurrentLocked(ref) {
			if p.Reason != page.FrameDetachedReasonRemove {
				delete(h.removing, p.FrameID)
			} else if h.hasDedicatedFrameOwnerLocked(h.docs[p.FrameID], ref) {
				// The ancestor can finish removing its old in-process view
				// after the live OOPIF has taken ownership. Keep that owner;
				// if the frame really disappears, target/context retirement
				// removes it once no surviving candidate remains.
				h.removing[p.FrameID] = true
			} else {
				h.removeDocumentLocked(p.FrameID)
			}
		}
		h.mu.Unlock()
	case *runtime.EventBindingCalled:
		if p.Name == mirrorBinding {
			t.acceptRecorderBinding(ref, p)
		} else if p.Name == "__domBrowserDevice" && ref == h.main && p.Payload == "microphone" {
			t.microphoneRequests.Add(1)
		} else if p.Name == viewerFocusBinding && ref == h.main && (p.Payload == "0" || p.Payload == "1") {
			t.session.nativeTabFocus(t, p.Payload == "1")
		}
	case *fetch.EventRequestPaused:
		go func() {
			select {
			case <-ref.ctx.Done():
				return
			case <-ref.ready:
			}
			t.answerOn(ref.ctx, ref.client, p)
		}()
	case *target.EventAttachedToTarget:
		// Noopener startup retains its original control session for child
		// policy. Chromedp may briefly autoattach the same child while starting
		// this managed session; that duplicate must not claim its lifecycle.
		if t.bootstrap != nil && ref == h.main {
			return
		}
		if t.session.pages.observeFrameStartup(t.session, ref, p) {
			return
		}
		if p.TargetInfo != nil && p.TargetInfo.Type == "iframe" {
			copy := *p
			info := *p.TargetInfo
			copy.TargetInfo = &info
			go t.attachFrame(ref, &copy)
		}
	}
}
func (h *frameRegistry) removeDocumentLocked(id cdp.FrameID) {
	for fid, d := range h.docs {
		if fid != id && d.parent == id {
			h.removeDocumentLocked(fid)
		}
	}
	if d := h.docs[id]; d != nil {
		h.cancelFrameQueueLocked(id)
		h.removeFrameContextsLocked(id)
		h.removeMirrorLocked(id)
		delete(h.docs, id)
	}
}
func (t *Tab) forgetFrameTarget(id target.ID) {
	h := t.frames
	h.mu.Lock()
	ref := h.targets[id]
	refresh := false
	if ref != nil && ref != h.main {
		refresh = h.retireFrameTargetLocked(ref)
	}
	epoch := h.mirror.epoch
	h.mu.Unlock()
	if refresh {
		go t.refreshFrameSnapshots(epoch)
	}
	if ref != nil && ref != h.main {
		ref.cancel()
	}
}

func (t *Tab) configureFrameTarget(ctx context.Context, c cdp.Session) error {
	if err := t.enableSessionStorageObserver(ctx, c); err != nil {
		return err
	}
	if err := t.enableLifecycleObserver(ctx, c); err != nil {
		return err
	}
	if err := t.seedCommittedRenderer(ctx, c); err != nil {
		return err
	}
	controlOwned := false
	if t.bootstrap != nil && t.frames != nil {
		select {
		case <-t.frames.main.ready:
			controlOwned = c == t.frames.main.client
		default:
		}
	}
	if err := t.applyEnvironment(ctx, c); err != nil {
		return err
	}
	if _, err := cdp.Call(ctx, c, network.Enable, resourceNetworkParams()); err != nil {
		return err
	}
	if !controlOwned && (!t.session.public || t.session.allowedOrigins != nil) {
		if _, err := cdp.Call(ctx, c, fetch.Enable, fetch.EnableParams{}); err != nil {
			return err
		}
	}
	recorder := ""
	if t.session.engine.recorder != "" && (!t.session.public || t.rewriter != nil) {
		if _, err := cdp.Call(ctx, c, runtime.AddBinding, runtime.AddBindingParams{Name: mirrorBinding}); err != nil {
			return err
		}
		recorder = t.session.engine.recorder
		if len(t.session.engine.frameSource) > 0 {
			recorder = "globalThis.__dombrowserFrameDOM=true;\n" + recorder
		}
	}
	script := lifecycleSource(recorder)
	if t.session.public && t.session.sessionStorageVersion != 0 {
		if _, err := cdp.Call(ctx, c, runtime.AddBinding, runtime.AddBindingParams{Name: "__domBrowserDevice"}); err != nil {
			return err
		}
		// A service worker can keep writing after the page is frozen and cannot move to Local.
		script = "delete Navigator.prototype.serviceWorker;\n" + responseDrain + "\n" + script
	}
	if _, err := cdp.Call(ctx, c, page.AddScriptToEvaluateOnNewDocument, page.AddScriptToEvaluateOnNewDocumentParams{Source: script}); err != nil {
		return err
	}
	if err := t.armLifecycleRecorder(c, script); err != nil {
		return err
	}
	if controlOwned {
		// The original popup session is the only owner of paused children.
		// Remove Chromedp's temporary default autoattach on the managed page.
		flat := true
		_, err := cdp.Call(ctx, c, target.SetAutoAttach, target.SetAutoAttachParams{AutoAttach: false, WaitForDebuggerOnStart: false, Flatten: &flat})
		return err
	}
	// Pause child frames and independent workers at their initiating frame.
	// Only iframe instrumentation creates a second managed session; workers
	// retain this original waiter to fence their initial script fetch.
	flat := false
	filter := target.Filter{{Type: "iframe"}, {Type: "service_worker"}, {Type: "shared_worker"}}
	if t.session.committedNetwork != nil {
		filter = append(filter, target.Filter{{Type: "worker"}}...)
	}
	filter = append(filter, target.Filter{{Exclude: true}}...)
	_, err := cdp.Call(ctx, c, target.SetAutoAttach, target.SetAutoAttachParams{AutoAttach: true, WaitForDebuggerOnStart: true, Flatten: &flat, Filter: filter})
	return err
}
func (t *Tab) attachFrame(parent *frameTarget, event *target.EventAttachedToTarget) {
	h := t.frames
	id := event.TargetInfo.TargetID
	if event.TargetInfo.BrowserContextID != "" && event.TargetInfo.BrowserContextID != t.session.id {
		return
	}
	h.mu.Lock()
	if h.targets[id] != nil {
		h.mu.Unlock()
		// Chromium may create another bootstrap session for the same target
		// after navigation. Existing managed instrumentation remains active.
		t.resumeBootstrap(parent, event)
		return
	}
	if pending := h.attaching[id]; pending != nil {
		h.mu.Unlock()
		select {
		case <-pending:
			t.resumeBootstrap(parent, event)
		case <-t.ctx.Done():
		}
		return
	}
	if len(h.targets)+len(h.attaching) >= maxSemanticFrames+1 {
		h.mu.Unlock()
		t.session.stateMu.Lock()
		t.session.storageOverflow = true
		t.session.stateMu.Unlock()
		t.resumeBootstrap(parent, event)
		return
	}
	if t.sessionStorage != nil && !event.WaitingForDebugger {
		t.sessionStorage.fail(errors.New("sessionStorage iframe was not observed before execution"))
	}
	pending := make(chan struct{})
	h.attaching[id] = pending
	h.mu.Unlock()
	ref := &frameTarget{id: id, ready: make(chan struct{})}
	ctx, cancel := chromedp.NewContext(t.ctx, chromedp.WithTargetID(id), chromedp.WithDetachOnCancel(), chromedp.WithListener(func(ev any) { t.onFrameTargetEvent(ref, ev) }))
	ref.ctx, ref.cancel = ctx, cancel
	// Chromedp starts its target event loop with the context of the first Do.
	// Keep that context alive for the iframe lifetime; a short-lived first Do
	// would silently stop all child events after setup.
	timer := time.AfterFunc(timeout, cancel)
	err := initializePausedTarget(ctx)
	timer.Stop()
	if err == nil {
		ref.client = chromedp.FromContext(ctx).Target
	}
	close(ref.ready)
	call, cancelCall := context.WithTimeout(ctx, timeout)
	if err == nil {
		tree, e := cdp.Call(call, ref.client, page.GetFrameTree, cdp.Empty{})
		if e == nil && tree.FrameTree != nil {
			t.seedFrameTree(ref, tree.FrameTree, "")
		}
		err = t.configureFrameTarget(call, ref.client)
	}
	// Attach may occur after the frame was created. Seed the current document
	// too; the init script itself has an idempotence guard.
	if err == nil && t.session.engine.recorder != "" && len(t.session.engine.frameSource) > 0 {
		err = t.evaluateRecorder(call, ref.client, "globalThis.__dombrowserFrameDOM=true;\n"+t.session.engine.recorder)
		if missingDefaultContext(err) {
			err = nil
		}
	}
	h.mu.Lock()
	delete(h.attaching, id)
	close(pending)
	refresh := false
	if err == nil && t.ctx.Err() == nil {
		h.targets[id] = ref
	} else {
		refresh = h.retireFrameTargetLocked(ref)
	}
	epoch := h.mirror.epoch
	h.mu.Unlock()
	if refresh {
		go t.refreshFrameSnapshots(epoch)
	}
	if err == nil {
		_, _ = cdp.Call(call, ref.client, runtime.RunIfWaitingForDebugger, cdp.Empty{})
	}
	cancelCall()
	t.resumeBootstrap(parent, event)
	if err != nil {
		t.sessionStorage.fail(errors.New("sessionStorage frame instrumentation did not complete"))
		cancel()
	}
}
func (t *Tab) resumeBootstrap(parent *frameTarget, event *target.EventAttachedToTarget) {
	ctx, cancel := context.WithTimeout(parent.ctx, timeout)
	defer cancel()
	select {
	case <-ctx.Done():
		return
	case <-parent.ready:
	}
	// Resume through the session that actually paused this target. A popup
	// may still be using its original session while its managed target starts.
	// Both paths keep the iframe paused until interception/scripts are installed.
	var client cdp.Session
	if parent.bootstrap != nil {
		client = parent.bootstrap
	} else if parent.client != nil {
		client = parent.client
	}
	if client == nil {
		return
	}
	_ = resumeAttachedSession(ctx, client, event.SessionID)
	_, _ = cdp.Call(ctx, client, target.DetachFromTarget, target.DetachFromTargetParams{SessionID: event.SessionID})
}

type AXDocument struct {
	Key     string
	FrameID string
	Nodes   []*accessibility.Node
}

func (t *Tab) AXDocuments() ([]AXDocument, error) {
	out := []AXDocument{}
	err := t.withTab(func() error {
		h := t.frames
		h.mu.Lock()
		docs := make([]frameDocument, 0, len(h.docs))
		for _, d := range h.docs {
			if d.execution != 0 && d.target != nil {
				docs = append(docs, *d)
			}
		}
		h.mu.Unlock()
		sort.Slice(docs, func(i, j int) bool {
			if docs[i].key == "" {
				return true
			}
			if docs[j].key == "" {
				return false
			}
			a, _ := strconv.Atoi(docs[i].key)
			b, _ := strconv.Atoi(docs[j].key)
			return a < b
		})
		for _, d := range docs {
			ctx, cancel := context.WithTimeout(d.target.ctx, timeout)
			select {
			case <-ctx.Done():
				cancel()
				continue
			case <-d.target.ready:
			}
			if d.target.client == nil {
				cancel()
				continue
			}
			r, err := cdp.Call(ctx, d.target.client, accessibility.GetFullAXTree, accessibility.GetFullAXTreeParams{FrameID: d.id})
			cancel()
			if err != nil || !t.frameCurrent(d) {
				continue
			}
			handle := d.handle()
			if d.key == "" {
				handle = ""
			}
			out = append(out, AXDocument{Key: d.key, FrameID: handle, Nodes: r.Nodes})
		}
		if len(out) == 0 {
			return errors.New("no available accessibility document")
		}
		return nil
	})
	return out, err
}

func (t *Tab) frameParent(d frameDocument) (frameDocument, error) {
	h := t.frames
	h.mu.Lock()
	defer h.mu.Unlock()
	p := h.docs[d.parent]
	if p == nil || p.execution == 0 || p.target == nil {
		return frameDocument{}, errors.New("frame parent is unavailable")
	}
	return *p, nil
}
func (t *Tab) frameOwner(ctx context.Context, child, parent frameDocument) (runtime.RemoteObjectID, error) {
	if !t.frameCurrent(child) || !t.frameCurrent(parent) {
		return "", errors.New("stale frame document")
	}
	r, err := cdp.Call(ctx, parent.target.client, dom.GetFrameOwner, dom.GetFrameOwnerParams{FrameID: child.id})
	if err != nil {
		return "", err
	}
	obj, err := cdp.Call(ctx, parent.target.client, dom.ResolveNode, dom.ResolveNodeParams{BackendNodeID: r.BackendNodeID, ExecutionContextID: parent.execution})
	if err != nil {
		return "", err
	}
	if obj.Object == nil || obj.Object.ObjectID == "" {
		return "", fmt.Errorf("frame has no owner element")
	}
	return obj.Object.ObjectID, nil
}

func (t *Tab) withOptionalNativeTarget(handles []string, fn func(context.Context, *chromedp.Target) error) error {
	if len(handles) > 1 {
		return errors.New("one frame document is required")
	}
	handle := ""
	if len(handles) == 1 {
		handle = handles[0]
	}
	return t.withNativeTarget(handle, fn)
}

func (t *Tab) seedFrameTree(ref *frameTarget, tree *page.FrameTree, parent cdp.FrameID) {
	if tree == nil || tree.Frame == nil {
		return
	}
	h := t.frames
	h.mu.Lock()
	if !h.frameTargetCurrentLocked(ref) {
		h.mu.Unlock()
		return
	}
	d := h.documentLocked(tree.Frame.ID, ref == h.main && tree.Frame.ID == h.mainID)
	refresh := false
	if d != nil {
		d.url = tree.Frame.URL
		if tree.Frame.ParentID != "" {
			d.parent = tree.Frame.ParentID
		} else if parent != "" {
			d.parent = parent
		}
		// This unversioned snapshot may predate a Remove event. Only live
		// Attached/Navigated events can supersede a deferred removal.
		refresh = h.selectFrameContextsLocked()
	}
	epoch := h.mirror.epoch
	h.mu.Unlock()
	t.observeStorageFrame(ref, tree.Frame)
	if refresh {
		go t.refreshFrameSnapshots(epoch)
	}
	for _, child := range tree.ChildFrames {
		t.seedFrameTree(ref, child, tree.Frame.ID)
	}
}

// A target paused before its first document has no default V8 context.
// Chromedp has already created its Target/event loop when evaluating "self"
// reports this exact error. Finish the remaining domain setup without running
// site script, then let the owner install Fetch and init scripts before resume.
func initializePausedTarget(ctx context.Context) error {
	err := chromedp.Do(ctx)
	if err == nil {
		return nil
	}
	if !missingDefaultContext(err) {
		return err
	}
	c := chromedp.FromContext(ctx).Target
	if c == nil {
		return err
	}
	if _, err = cdp.Call(ctx, c, page.Enable, page.EnableParams{}); err != nil {
		return err
	}
	if _, err = cdp.Call(ctx, c, dom.Enable, dom.EnableParams{}); err != nil {
		return err
	}
	_, err = cdp.Call(ctx, c, page.SetLifecycleEventsEnabled, page.SetLifecycleEventsEnabledParams{Enabled: true})
	return err
}
func missingDefaultContext(err error) bool {
	var protocol *cdproto.Error
	return errors.As(err, &protocol) && protocol.Code == -32000 && protocol.Message == "Cannot find default execution context"
}

// Only the short-lived autoattach bootstrap uses nested protocol messages.
// Chromedp owns the lasting flat session. The ack is awaited before detaching
// so no target is left paused after its controls have been installed.
func resumeAttachedSession(ctx context.Context, parent cdp.Session, session target.SessionID) error {
	events, stop := parent.Subscribe(target.ReceivedMessageFromTarget.Method)
	defer stop()
	err := parent.Call(ctx, "Target.sendMessageToTarget", map[string]any{"sessionId": session, "message": `{"id":1,"method":"Runtime.runIfWaitingForDebugger","params":{}}`}, nil)
	if err != nil {
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case raw, ok := <-events:
			if !ok {
				return errors.New("bootstrap session closed")
			}
			var ev target.EventReceivedMessageFromTarget
			if json.Unmarshal(raw, &ev) != nil || ev.SessionID != session {
				continue
			}
			var reply struct {
				ID    int            `json:"id"`
				Error *cdproto.Error `json:"error"`
			}
			if json.Unmarshal([]byte(ev.Message), &reply) != nil || reply.ID != 1 {
				continue
			}
			if reply.Error != nil {
				return reply.Error
			}
			return nil
		}
	}
}
