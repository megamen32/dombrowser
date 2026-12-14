package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

const frameIDBase int64 = 1000000000

func WithFrameDOM(bundle []byte) Option {
	return func(e *Engine) error {
		if len(bundle) == 0 || len(bundle) > 65536 {
			return errors.New("invalid frame DOM helper")
		}
		e.frameSource = append([]byte(nil), bundle...)
		return nil
	}
}
func newFrameRunner(root context.Context, source []byte, withRewrite bool) (*resourceRewriter, error) {
	r := &resourceRewriter{root: root, slot: make(chan struct{}, 1)}
	ctx, cancel := context.WithTimeout(root, timeout)
	defer cancel()
	check := "typeof remapFrameEventJSON==='function' && typeof resetFrameTab==='function' && typeof releaseFrameDocument==='function' && typeof releaseFrameTab==='function'"
	if withRewrite {
		check += " && typeof releaseRewriteIndex==='function' && typeof releaseRewritePrefix==='function'"
	}
	ok, err := chromedp.Run(ctx, chromedp.Evaluate[bool](string(source)+"\n;"+check))
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errors.New("frame remapper or cleanup helper missing")
	}
	return r, nil
}

type frameMirror struct {
	epoch uint64
	// nextState is never reset with snapshots: delayed cleanup must not match a rebuilt state.
	nextState    uint64
	rootToken    string
	states       map[cdp.FrameID]*frameState
	reverse      map[int64]frameNode
	queues       map[cdp.FrameID]*frameQueue
	pendingBytes int
	cleanupOnce  sync.Once
	cleanupWake  chan struct{}
	cleanup      map[string]frameCleanup
	cleanupAll   bool
	cleaning     bool
}
type frameState struct {
	doc          frameDocument
	token        string
	epoch        uint64
	generation   uint64
	parentToken  string
	parentNodeID int64
	rootID       int64
	nodes        map[int64]int64
	resourceKey  string
}
type frameNode struct {
	doc     frameDocument
	localID int64
	epoch   uint64
}
type framePacket struct {
	doc        frameDocument
	raw, token string
	epoch      uint64
}
type frameQueue struct {
	ctx    context.Context
	cancel context.CancelFunc
	jobs   chan framePacket
}
type rootRecord struct {
	doc        frameDocument
	raw, token string
}

func (h *frameRegistry) initMirrorLocked() {
	if h.mirror.states == nil {
		h.mirror.states = map[cdp.FrameID]*frameState{}
		h.mirror.reverse = map[int64]frameNode{}
		h.mirror.queues = map[cdp.FrameID]*frameQueue{}
		h.mirror.cleanupWake = make(chan struct{}, 1)
		h.mirror.cleanup = map[string]frameCleanup{}
	}
}
func (h *frameRegistry) removeMirrorLocked(id cdp.FrameID) {
	if h.mirror.states == nil {
		return
	}
	for fid, state := range h.mirror.states {
		isChild := fid == id
		for d := h.docs[fid]; !isChild && d != nil && d.parent != ""; d = h.docs[d.parent] {
			if d.parent == id {
				isChild = true
			}
		}
		if !isChild {
			continue
		}
		h.discardFrameStateLocked(state)
		for _, global := range state.nodes {
			delete(h.mirror.reverse, global)
		}
		delete(h.mirror.states, fid)
	}
}
func (t *Tab) frameReadyIDs() []int64 {
	if t.frames == nil {
		return nil
	}
	h := t.frames
	h.mu.Lock()
	defer h.mu.Unlock()
	out := []int64{}
	for _, s := range h.mirror.states {
		d := h.docs[s.doc.id]
		if s.rootID > 0 && s.parentToken == h.mirror.rootToken && d != nil && d.unique == s.doc.unique && d.execution != 0 && d.target == s.doc.target && d.token == s.doc.token && h.frameTargetCurrentLocked(d.target) {
			out = append(out, s.parentNodeID)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}
func (t *Tab) frameTabKey() string { return string(t.frames.main.client.TargetID) }
func (t *Tab) closeFrames() {
	h := t.frames
	if h == nil {
		return
	}
	h.mu.Lock()
	refs := []*frameTarget{}
	for _, q := range h.mirror.queues {
		q.cancel()
	}
	clear(h.mirror.states)
	clear(h.mirror.reverse)
	clear(h.mirror.queues)
	for _, ref := range h.targets {
		ref.retired = true
		if ref != h.main {
			refs = append(refs, ref)
		}
	}
	clear(h.docs)
	clear(h.targets)
	clear(h.contexts)
	clear(h.removing)
	h.mu.Unlock()
	for _, ref := range refs {
		ref.cancel()
	}
	t.releaseAllFrameHelpers()
}

func (t *Tab) acceptRecorderBinding(ref *frameTarget, p *runtime.EventBindingCalled) {
	h := t.frames
	h.mu.Lock()
	candidate := h.contexts[ref][p.ExecutionContextID]
	if candidate == nil {
		h.mu.Unlock()
		return
	}
	id, unique := candidate.frame, candidate.unique
	d := h.docs[id]
	selected := d != nil && d.target == ref && d.execution == p.ExecutionContextID && d.unique == unique
	var doc frameDocument
	if selected {
		doc = *d
	}
	h.mu.Unlock()
	var envelope struct {
		Event        json.RawMessage `json:"event"`
		Token        string          `json:"token"`
		ContextToken string          `json:"contextToken"`
	}
	if len(p.Payload) > maxHistoryBytes || json.Unmarshal([]byte(p.Payload), &envelope) != nil {
		return
	}
	if len(envelope.ContextToken) > 0 && len(envelope.ContextToken) <= 128 {
		h.mu.Lock()
		if h.contexts[ref][p.ExecutionContextID] == candidate && h.docs[id] != nil {
			// A candidate may become authoritative only after its old OOPIF
			// retires. Preserve its recorder identity without changing the
			// currently selected document or accepting inactive events.
			candidate.token = envelope.ContextToken
			current := h.docs[id]
			if current.target == ref && current.execution == p.ExecutionContextID && current.unique == unique {
				changed := current.token != "" && current.token != envelope.ContextToken
				if changed {
					h.removeMirrorLocked(id)
					if id == h.mainID {
						h.mirror.epoch++
						h.mirror.rootToken = ""
						for _, old := range h.mirror.states {
							h.discardFrameStateLocked(old)
						}
						clear(h.mirror.states)
						clear(h.mirror.reverse)
						t.mirror.drop()
					}
				}
				current.token = envelope.ContextToken
			}
		}
		h.mu.Unlock()
		return
	}
	if !selected {
		return
	}
	raw := string(envelope.Event)
	if raw == "" {
		// Legacy custom events are only accepted from the root document.
		if doc.id != h.mainID {
			return
		}
		raw = p.Payload
	}
	if len(envelope.Token) > 128 || (envelope.Token != "" && envelope.Token != doc.token) {
		return
	}
	if doc.id == h.mainID {
		t.enqueueMirror(rootRecord{doc: doc, raw: raw, token: envelope.Token})
	} else if t.session.frameRunner != nil && envelope.Token != "" {
		t.enqueueFrame(framePacket{doc: doc, raw: raw, token: envelope.Token})
	}
}

func (t *Tab) enqueueFrame(p framePacket) {
	h := t.frames
	h.mu.Lock()
	h.initMirrorLocked()
	if t.ctx.Err() != nil || len(p.raw) > maxHistoryBytes || h.mirror.pendingBytes+len(p.raw) > 16*1024*1024 {
		h.removeMirrorLocked(p.doc.id)
		h.mu.Unlock()
		return
	}
	p.epoch = h.mirror.epoch
	q := h.mirror.queues[p.doc.id]
	if q == nil {
		if !t.helperOwner.beginWorker() {
			h.mu.Unlock()
			return
		}
		ctx, cancel := context.WithCancel(t.ctx)
		q = &frameQueue{ctx: ctx, cancel: cancel, jobs: make(chan framePacket, 64)}
		h.mirror.queues[p.doc.id] = q
		go t.processFrame(q)
	}
	select {
	case q.jobs <- p:
		h.mirror.pendingBytes += len(p.raw)
	default:
		h.removeMirrorLocked(p.doc.id)
	}
	h.mu.Unlock()
}
func (t *Tab) processFrame(q *frameQueue) {
	defer t.helperOwner.endWorker()
	for {
		select {
		case <-q.ctx.Done():
			return
		case p := <-q.jobs:
			t.acceptFrame(q.ctx, p)
			t.frames.mu.Lock()
			t.frames.mirror.pendingBytes -= len(p.raw)
			t.frames.mu.Unlock()
		}
	}
}
func (t *Tab) resetFrameRoot(raw, token string) {
	h := t.frames
	runner := t.session.frameRunner
	if runner == nil {
		t.mirror.add(raw)
		return
	}
	h.mu.Lock()
	h.initMirrorLocked()
	h.mirror.cleanupOnce.Do(func() {
		if t.helperOwner.beginWorker() {
			go t.processFrameCleanup()
		}
	})
	for _, old := range h.mirror.states {
		h.discardFrameStateLocked(old)
	}
	h.mirror.epoch++
	epoch := h.mirror.epoch
	h.mirror.rootToken = ""
	clear(h.mirror.states)
	clear(h.mirror.reverse)
	h.mu.Unlock()
	_, err := runner.invoke(t.ctx, "resetFrameTab", t.frameTabKey(), epoch)
	h.mu.Lock()
	if h.mirror.epoch == epoch && t.ctx.Err() == nil {
		if err == nil {
			h.mirror.rootToken = token
		}
		t.mirror.add(raw)
	}
	h.mu.Unlock()
	if err == nil {
		go t.refreshFrameSnapshots(epoch)
	}
}
func (t *Tab) refreshFrameSnapshots(epoch uint64, ancestor ...cdp.FrameID) {
	timer := time.NewTimer(100 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-t.ctx.Done():
		return
	case <-timer.C:
	}
	h := t.frames
	h.mu.Lock()
	if h.mirror.epoch != epoch {
		h.mu.Unlock()
		return
	}
	docs := []frameDocument{}
	for id, d := range h.docs {
		if id == h.mainID || d.execution == 0 {
			continue
		}
		if len(ancestor) > 0 {
			found := false
			for cur := d; cur != nil && cur.parent != ""; cur = h.docs[cur.parent] {
				if cur.parent == ancestor[0] {
					found = true
					break
				}
			}
			if !found {
				continue
			}
		}
		docs = append(docs, *d)
	}
	h.mu.Unlock()
	for _, d := range docs {
		if !t.frameCurrent(d) {
			continue
		}
		ctx, cancel := context.WithTimeout(d.target.ctx, 3*time.Second)
		if d.target.client != nil {
			_, _ = evalPageJSON(t.documentContext(ctx, d), d.target.client, `(()=>{if(globalThis.__mirrorDocumentId&&globalThis.rrweb?.record?.takeFullSnapshot){rrweb.record.takeFullSnapshot();return true}return false})()`)
		}
		cancel()
	}
}
func (t *Tab) framePacketCurrent(p framePacket) bool {
	h := t.frames
	h.mu.Lock()
	defer h.mu.Unlock()
	d := h.docs[p.doc.id]
	return t.ctx.Err() == nil && h.mirror.epoch == p.epoch && h.mirror.rootToken != "" && !h.mirror.cleaning && !h.mirror.cleanupAll && d != nil && d.unique == p.doc.unique && d.token == p.doc.token && d.execution == p.doc.execution && d.target == p.doc.target
}
func (t *Tab) frameParentRef(caller context.Context, p framePacket) (string, int64, error) {
	parent, err := t.frameParent(p.doc)
	if err != nil {
		return "", 0, err
	}
	ctx, cancel := context.WithTimeout(caller, 3*time.Second)
	defer cancel()
	select {
	case <-ctx.Done():
		return "", 0, ctx.Err()
	case <-parent.target.ready:
	}
	obj, err := t.frameOwner(ctx, p.doc, parent)
	if err != nil {
		return "", 0, err
	}
	defer cdp.Call(ctx, parent.target.client, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: obj})
	raw, err := invokeNode(t.documentContext(ctx, parent), parent.target.client, obj, `function(){
  let w=this.ownerDocument.defaultView;
  while(w&&!w.__mirrorDocumentId&&w!==w.parent){try{void w.parent.document;w=w.parent}catch{break}}
  return {token:w?.__mirrorDocumentId,id:w?.rrweb?.record?.mirror?.getId(this)};
 }`)
	if err != nil {
		return "", 0, err
	}
	var ref struct {
		Token string
		ID    int64
	}
	if err = json.Unmarshal(raw, &ref); err != nil {
		return "", 0, err
	}
	return ref.Token, ref.ID, nil
}
func (t *Tab) acceptFrame(caller context.Context, p framePacket) {
	var head struct {
		Type int `json:"type"`
	}
	if json.Unmarshal([]byte(p.raw), &head) != nil || (head.Type != 2 && head.Type != 3 && head.Type != 5) || !t.framePacketCurrent(p) {
		return
	}
	h := t.frames
	runner := t.session.frameRunner
	h.mu.Lock()
	state := h.mirror.states[p.doc.id]
	h.mu.Unlock()
	if head.Type == 2 {
		// The token belongs to this exact execution context, not a document that
		// used to occupy the same iframe.
		ctx, cancel := context.WithTimeout(caller, 3*time.Second)
		tokenRaw, err := evalPageJSON(t.documentContext(ctx, p.doc), p.doc.target.client, "({token:globalThis.__mirrorDocumentId,url:location.href})")
		cancel()
		var actual struct{ Token, URL string }
		if err != nil || json.Unmarshal(tokenRaw, &actual) != nil || actual.Token != p.token {
			return
		}
		p.doc.url = actual.URL
		var parentToken string
		var parentID int64
		for i := 0; i < 50 && t.framePacketCurrent(p); i++ {
			token, local, err := t.frameParentRef(caller, p)
			if err == nil && local > 0 {
				h.mu.Lock()
				if token == h.mirror.rootToken {
					parentID = local
				} else {
					for _, candidate := range h.mirror.states {
						if candidate.token == token && candidate.epoch == p.epoch {
							parentID = candidate.nodes[local]
							break
						}
					}
				}
				h.mu.Unlock()
				if parentID > 0 {
					parentToken = token
					break
				}
			}
			timer := time.NewTimer(40 * time.Millisecond)
			select {
			case <-caller.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		}
		if parentID == 0 || !t.framePacketCurrent(p) {
			return
		}
		h.mu.Lock()
		state = h.mirror.states[p.doc.id]
		if state == nil || state.token != p.token || state.epoch != p.epoch || state.parentNodeID != parentID {
			h.removeMirrorLocked(p.doc.id)
			h.mirror.nextState++
			state = &frameState{doc: p.doc, token: p.token, epoch: p.epoch, generation: h.mirror.nextState, parentToken: parentToken, parentNodeID: parentID, nodes: map[int64]int64{}, resourceKey: fmt.Sprintf("%s:%d:%s:%d", t.helperResourceKey(), p.epoch, p.token, h.mirror.nextState)}
			h.mirror.states[p.doc.id] = state
		}
		h.mu.Unlock()
	}
	if state == nil || state.token != p.token || state.epoch != p.epoch || !t.framePacketCurrent(p) {
		return
	}
	// Admitted work can finish after this generation's first cleanup. Requeue
	// its immutable keys on every stale exit, including helper errors.
	defer func() {
		h.mu.Lock()
		if h.mirror.states[p.doc.id] != state {
			h.discardFrameStateLocked(state)
		}
		h.mu.Unlock()
	}()
	raw := p.raw
	if t.rewriter != nil && (head.Type == 2 || head.Type == 3) {
		var err error
		raw, err = t.rewriter.rewrite(caller, raw, p.doc.url, t.resourcePrefix(), state.resourceKey, head.Type == 2)
		if err != nil {
			return
		}
	}
	h.mu.Lock()
	current := h.mirror.states[p.doc.id] == state
	h.mu.Unlock()
	if !current {
		return
	}
	identity := state.identity()
	transformed, err := runner.invoke(caller, "remapFrameEventJSON", raw, t.frameTabKey(), string(p.doc.id), identity, p.epoch, state.parentNodeID)
	if err != nil {
		return
	}
	var result struct {
		Event  json.RawMessage `json:"event"`
		RootID int64           `json:"rootId"`
		Added  [][2]int64      `json:"added"`
	}
	if len(transformed) > maxHistoryBytes || json.Unmarshal([]byte(transformed), &result) != nil || len(result.Event) == 0 || string(result.Event) == "null" {
		return
	}
	h.mu.Lock()
	d := h.docs[p.doc.id]
	if h.mirror.epoch == p.epoch && h.mirror.states[p.doc.id] == state && d != nil && d.unique == p.doc.unique && d.token == p.doc.token && d.execution == p.doc.execution && t.ctx.Err() == nil {
		state.rootID = result.RootID
		for _, pair := range result.Added {
			state.nodes[pair[0]] = pair[1]
			h.mirror.reverse[pair[1]] = frameNode{doc: p.doc, localID: pair[0], epoch: p.epoch}
		}
		t.mirror.add(string(result.Event))
	}
	h.mu.Unlock()
	if head.Type == 2 {
		go t.refreshFrameSnapshots(p.epoch, p.doc.id)
	}
}

const mirrorWindowExpression = `(()=>{let w=window;while(!w.__mirrorDocumentId&&w!==w.parent){try{void w.parent.document;w=w.parent}catch{break}}return w})()`
const mirrorNodeExpression = `(()=>{let w=window;while(!w.__mirrorDocumentId&&w!==w.parent){try{void w.parent.document;w=w.parent}catch{break}}return w.rrweb?.record?.mirror?.getNode(%d)})()`

func (t *Tab) resolveMirrorNode(id int64) (string, int64, error) {
	if id < 1 || id > 2147483647 {
		return "", 0, errors.New("invalid DOM node")
	}
	handle := ""
	local := id
	if id >= frameIDBase {
		h := t.frames
		h.mu.Lock()
		entry, ok := h.mirror.reverse[id]
		if ok {
			d := h.docs[entry.doc.id]
			ok = entry.epoch == h.mirror.epoch && d != nil && d.unique == entry.doc.unique && d.token == entry.doc.token && d.execution == entry.doc.execution
		}
		h.mu.Unlock()
		if !ok {
			return "", 0, errors.New("stale frame DOM node; read browser_snapshot again")
		}
		handle, local = entry.doc.handle(), entry.localID
	}
	// Root rrweb also records same-origin descendants. Resolve the real owner
	// document so native actions use that frame's viewport and focus semantics.
	owner := ""
	err := t.withNativeTarget(handle, func(ctx context.Context, c *chromedp.Target) error {
		r, err := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: fmt.Sprintf(mirrorNodeExpression, local), ContextID: nativeExecutionContext(ctx)})
		if err != nil {
			return err
		}
		if r.Result == nil || r.Result.ObjectID == "" {
			return errors.New("stale DOM node")
		}
		defer cdp.Call(ctx, c, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: r.Result.ObjectID})
		raw, err := invokeNode(ctx, c, r.Result.ObjectID, `function(){return this.ownerDocument?.defaultView?.__dombrowserContextToken||this.defaultView?.__dombrowserContextToken||''}`)
		if err != nil {
			return err
		}
		return json.Unmarshal(raw, &owner)
	})
	if err != nil {
		return "", 0, err
	}
	if owner != "" {
		h := t.frames
		h.mu.Lock()
		found := false
		for _, d := range h.docs {
			if d.token == owner && d.execution != 0 {
				handle = d.handle()
				if d.id == h.mainID {
					handle = ""
				}
				found = true
				break
			}
		}
		h.mu.Unlock()
		if !found {
			return "", 0, errors.New("DOM owner frame is unavailable")
		}
	}
	return handle, local, nil
}
