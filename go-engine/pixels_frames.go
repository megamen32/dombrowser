package engine

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/runtime"
)

type framePixelView struct {
	docs   map[cdp.FrameID]frameDocument
	ready  map[cdp.FrameID]bool
	owner  map[cdp.FrameID]int64
	native map[cdp.FrameID][][2]any
	root   cdp.FrameID
}

// The session lock is already held by PixelRegions. Snapshot registry metadata,
// then perform CDP work without holding the registry lock. A graphical child
// keeps its outer iframe's existing JPEG until semantic/native rendering is ready.
func (t *Tab) framePixelPolicy(ctx context.Context, generation uint64) (semantic, fallback []int64) {
	semantic, fallback = []int64{}, []int64{}
	ctx, cancel := context.WithTimeout(ctx, 750*time.Millisecond)
	defer cancel()
	if t.frames == nil {
		return semantic, fallback
	}
	h := t.frames
	h.mu.Lock()
	snapshot := framePixelView{docs: map[cdp.FrameID]frameDocument{}, ready: map[cdp.FrameID]bool{}, owner: map[cdp.FrameID]int64{}, native: map[cdp.FrameID][][2]any{}, root: h.mainID}
	for id, d := range h.docs {
		if d.execution != 0 && d.target != nil {
			snapshot.docs[id] = *d
		}
	}
	for id, state := range h.mirror.states {
		d, ok := snapshot.docs[id]
		snapshot.ready[id] = ok && state.rootID > 0 && state.doc.unique == d.unique && state.epoch == h.mirror.epoch
		snapshot.owner[id] = state.parentNodeID
	}
	for id := range snapshot.docs {
		recorder := id
		for depth := 0; recorder != snapshot.root && depth < maxSemanticFrames+1; depth++ {
			if h.mirror.states[recorder] != nil {
				break
			}
			d, ok := snapshot.docs[recorder]
			if !ok || d.parent == "" {
				break
			}
			recorder = d.parent
		}
		for global, ready := range t.nativeMedia {
			if ready.generation != generation {
				continue
			}
			if global < frameIDBase && recorder == snapshot.root {
				snapshot.native[id] = append(snapshot.native[id], [2]any{global, ready.src})
				continue
			}
			if node, ok := h.mirror.reverse[global]; ok && node.doc.id == recorder && node.epoch == h.mirror.epoch {
				snapshot.native[id] = append(snapshot.native[id], [2]any{node.localID, ready.src})
			}
		}
	}
	h.mu.Unlock()
	root, ok := snapshot.docs[snapshot.root]
	if !ok {
		return semantic, fallback
	}
	var inspect func(frameDocument, int) bool
	inspect = func(doc frameDocument, depth int) bool {
		if depth > maxSemanticFrames || ctx.Err() != nil || !t.frameCurrent(doc) {
			return true
		}
		localSemantic, localFallback := []int64{}, []int64{}
		for _, child := range snapshot.docs {
			if child.parent != doc.id {
				continue
			}
			owner, recorded, err := t.framePixelOwner(ctx, child, doc)
			if err != nil {
				return true
			}
			bad := inspect(child, depth+1)
			if bad {
				localFallback = append(localFallback, owner)
			} else if recorded || snapshot.ready[child.id] {
				localSemantic = append(localSemantic, owner)
			}
		}
		args, _ := json.Marshal(map[string]any{"whole": false, "resourceMode": false, "frameMode": true, "semanticIds": localSemantic, "fallbackIds": localFallback, "nativeMedia": snapshot.native[doc.id]})
		call, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		stop := context.AfterFunc(doc.target.ctx, cancel)
		defer stop()
		select {
		case <-call.Done():
			return true
		case <-doc.target.ready:
		}
		yes := true
		result, err := cdp.Call(call, doc.target.client, runtime.Evaluate, runtime.EvaluateParams{Expression: "(" + t.session.engine.pixelGeometry + ")(" + string(args) + ")", ContextID: doc.execution, ReturnByValue: &yes, Timeout: 800})
		if err != nil || result.Result == nil || result.ExceptionDetails != nil || !t.frameCurrent(doc) {
			return true
		}
		var geometry pixelGeometry
		if json.Unmarshal(result.Result.Value, &geometry) != nil {
			return true
		}
		return len(geometry.Regions) > 0
	}
	for _, child := range snapshot.docs {
		if child.parent != root.id {
			continue
		}
		owner, recorded, err := t.framePixelOwner(ctx, child, root)
		if err != nil {
			if owner = snapshot.owner[child.id]; owner > 0 {
				fallback = append(fallback, owner)
			}
			continue
		}
		if inspect(child, 1) {
			fallback = append(fallback, owner)
		} else if recorded || snapshot.ready[child.id] {
			semantic = append(semantic, owner)
		}
	}
	return semantic, fallback
}
func (t *Tab) framePixelOwner(ctx context.Context, child, parent frameDocument) (id int64, recorded bool, err error) {
	call, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	stop := context.AfterFunc(parent.target.ctx, cancel)
	defer stop()
	select {
	case <-call.Done():
		return 0, false, call.Err()
	case <-parent.target.ready:
	}
	owner, err := t.frameOwner(call, child, parent)
	if err != nil {
		return 0, false, err
	}
	defer cdp.Call(call, parent.target.client, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: owner})
	raw, err := invokeNode(t.documentContext(call, parent), parent.target.client, owner, `function(){let w=this.ownerDocument.defaultView;while(!w.__mirrorDocumentId&&w!==w.parent){try{void w.parent.document;w=w.parent}catch{break}}const mirror=w.rrweb?.record?.mirror;return {id:mirror?.getId(this)||0,recorded:Boolean(this.contentDocument&&mirror?.getId(this.contentDocument)>0)}}`)
	if err != nil {
		return 0, false, err
	}
	var result struct {
		ID       int64
		Recorded bool
	}
	if json.Unmarshal(raw, &result) != nil || result.ID <= 0 {
		return 0, false, errors.New("frame owner is not mirrored")
	}
	return result.ID, result.Recorded, nil
}
