package engine

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// A real rewrite-slot timeout must not lose the old generation's cleanup.
// Keep its replacement active throughout the retry and use the generated
// resource helper plus a live recorder mutation to check the resulting state.
func TestFrameCleanupRetriesTimedOutRewriteRelease(t *testing.T) {
	s, tab := controlledFrameTab(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	h := tab.frames
	waitState := func(previous *frameState, imageID int64) *frameState {
		t.Helper()
		deadline := time.Now().Add(6 * time.Second)
		for time.Now().Before(deadline) {
			h.mu.Lock()
			var found *frameState
			for id, d := range h.docs {
				state := h.mirror.states[id]
				if d.url == "https://root.example.com/nested" && state != nil && state != previous &&
					state.rootID > 0 && state.doc.unique == d.unique && state.doc.target == d.target &&
					state.doc.token == d.token && (imageID == 0 || state.nodes[imageID] > 0) {
					found = state
					break
				}
			}
			h.mu.Unlock()
			if found != nil {
				return found
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("live nested recorder did not publish the required image snapshot")
		return nil
	}
	initial := waitState(nil, 0)
	h.mu.Lock()
	doc := *h.docs[initial.doc.id]
	h.mu.Unlock()
	evaluate := func(script string) json.RawMessage {
		t.Helper()
		var result json.RawMessage
		err := tab.withNativeTarget(doc.handle(), func(ctx context.Context, client *chromedp.Target) error {
			var err error
			result, err = evalPageJSON(ctx, client, script)
			return err
		})
		if err != nil {
			t.Fatal("nested frame evaluation", err)
		}
		return result
	}
	rawID := evaluate("(()=>{const image=document.createElement('img');image.id='retry-cleanup-image';image.src='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';document.body.append(image);rrweb.record.takeFullSnapshot();return rrweb.record.mirror.getId(image)})()")
	var imageID int64
	if err := json.Unmarshal(rawID, &imageID); err != nil || imageID <= 0 {
		t.Fatal("fixture recorder did not assign the image identity", err)
	}
	old := waitState(nil, imageID)
	h.mu.Lock()
	doc = *h.docs[old.doc.id]
	oldKey, oldIdentity := old.resourceKey, old.identity()
	h.mu.Unlock()
	imageDelta, err := json.Marshal(map[string]any{
		"type": 3, "timestamp": 1,
		"data": map[string]any{
			"source": 0, "adds": []any{}, "removes": []any{}, "texts": []any{},
			"attributes": []any{map[string]any{"id": imageID, "attributes": map[string]any{"src": "./retry-after.png"}}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	assertImageIndex := func(key string) {
		t.Helper()
		raw, err := tab.rewriter.rewrite(ctx, string(imageDelta), doc.url, tab.resourcePrefix(), key, false)
		if err != nil || !strings.Contains(raw, resourceURL(tab.resourcePrefix(), "https://root.example.com/retry-after.png")) {
			t.Fatalf("actual image rewrite index is missing: %v %s", err, raw)
		}
	}
	indexExists := func(key string) bool {
		t.Helper()
		raw, err := s.frameRunner.invoke(ctx, "(function(key){return JSON.stringify(rewriteIndices.has(key))})", key)
		if err != nil {
			t.Fatal("read actual trusted rewrite index", err)
		}
		return raw == "true"
	}
	assertImageIndex(oldKey)

	h.mu.Lock()
	if h.mirror.states[doc.id] != old || h.mirror.cleanupAll {
		h.mu.Unlock()
		t.Fatal("fixture generation changed before discard")
	}
	h.removeMirrorLocked(doc.id)
	queued, ok := h.mirror.cleanup[oldKey]
	delete(h.mirror.cleanup, oldKey)
	h.mu.Unlock()
	if !ok || queued.identity != oldIdentity {
		t.Fatal("discard did not queue the old generation's actual cleanup")
	}

	// Rebuild only this leaf. Its live ancestor, V8 context and recorder remain
	// unchanged, while the old resource index is deliberately awaiting cleanup.
	evaluate("rrweb.record.takeFullSnapshot();true")
	rebuilt := waitState(old, imageID)
	h.mu.Lock()
	current := h.docs[doc.id]
	sameDocument := current != nil && current.unique == doc.unique && current.token == doc.token && current.target == doc.target
	newKey, newIdentity := rebuilt.resourceKey, rebuilt.identity()
	h.mu.Unlock()
	if !sameDocument || oldKey == newKey || oldIdentity == newIdentity {
		t.Fatal("fixture did not rebuild the same live document as a distinct generation")
	}
	assertImageIndex(newKey)
	if !indexExists(oldKey) {
		t.Fatal("old index disappeared before the controlled cleanup attempt")
	}

	// This private trusted helper wrapper observes entry to the production
	// worker's exact old-generation release. It does not inject a failure or
	// dictate the number of retries.
	_, err = s.frameRunner.invoke(ctx, "(function(tab,frame,identity){const original=releaseFrameDocument;globalThis.__cleanupRetryProbe={original,calls:0};releaseFrameDocument=function(...args){if(args[0]===tab&&args[1]===frame&&args[2]===identity)globalThis.__cleanupRetryProbe.calls++;return original(...args)};return 'ready'})", tab.frameTabKey(), string(queued.frame), queued.identity)
	if err != nil {
		t.Fatal("install private cleanup observation", err)
	}
	defer func() {
		restoreCtx, restoreCancel := context.WithTimeout(context.Background(), time.Second)
		defer restoreCancel()
		_, _ = s.frameRunner.invoke(restoreCtx, "(function(){const p=globalThis.__cleanupRetryProbe;if(p){releaseFrameDocument=p.original;delete globalThis.__cleanupRetryProbe}return 'restored'})")
	}()
	select {
	case tab.rewriter.slot <- struct{}{}:
	case <-ctx.Done():
		t.Fatal("acquire actual rewrite slot", ctx.Err())
	}
	held := true
	defer func() {
		if held {
			<-tab.rewriter.slot
		}
	}()
	h.mu.Lock()
	h.mirror.cleanup[queued.key] = queued
	select {
	case h.mirror.cleanupWake <- struct{}{}:
	default:
	}
	h.mu.Unlock()
	attempted := false
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		calls, err := s.frameRunner.invoke(ctx, "(function(){return String(globalThis.__cleanupRetryProbe.calls)})")
		if err != nil {
			t.Fatal("observe cleanup attempt", err)
		}
		if calls != "0" {
			attempted = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !attempted {
		t.Fatal("cleanup worker did not attempt the queued old helper release")
	}
	// The production release deadline is one second. Start this hold only
	// after observing its helper phase, so the real slot wait must time out.
	select {
	case <-time.After(1500 * time.Millisecond):
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if !indexExists(oldKey) {
		t.Fatal("held rewrite slot did not prevent the original release")
	}
	<-tab.rewriter.slot
	held = false
	released := false
	deadline = time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if !indexExists(oldKey) {
			released = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !released {
		t.Fatal("timed-out cleanup was lost: old rewrite index survived after its slot became available")
	}
	assertImageIndex(newKey)
	evaluate("document.querySelector('#state').textContent='live-after-cleanup-retry';true")
	deadline = time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		batch, err := tab.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(batch.Events)
		if strings.Contains(string(raw), "live-after-cleanup-retry") {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("replacement recorder stopped publishing after old cleanup retried")
}
