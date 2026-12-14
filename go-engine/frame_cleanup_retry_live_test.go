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
	// Stale accepted-frame work can requeue the retired key while the leaf
	// rebuilds. Defer only that key's cleanup side effect during setup.
	_, err = s.frameRunner.invoke(ctx, "(function(key){const p={original:releaseRewriteIndex,key,deferred:0};globalThis.__cleanupRetryIndexHold=p;releaseRewriteIndex=function(...a){if(a[0]===p.key){p.deferred++;return 'held for fixture setup'}return p.original(...a)};return 'ready'})", oldKey)
	if err != nil {
		t.Fatal("hold exact old index during fixture rebuild", err)
	}
	defer func() {
		restoreCtx, restoreCancel := context.WithTimeout(context.Background(), time.Second)
		defer restoreCancel()
		_, _ = s.frameRunner.invoke(restoreCtx, "(function(){const p=globalThis.__cleanupRetryIndexHold;if(p){releaseRewriteIndex=p.original;delete globalThis.__cleanupRetryIndexHold}return 'restored'})")
	}()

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
	_, err = s.frameRunner.invoke(ctx, "(function(tab,frame,identity){const original=releaseFrameDocument;globalThis.__cleanupRetryProbe={original,calls:0,realCalls:0,indexRelease:null};releaseFrameDocument=function(...args){if(args[0]===tab&&args[1]===frame&&args[2]===identity){const p=globalThis.__cleanupRetryProbe;p.calls++;if(!globalThis.__cleanupRetryIndexHold&&releaseRewriteIndex===p.indexRelease)p.realCalls++}return original(...args)};return 'ready'})", tab.frameTabKey(), string(queued.frame), queued.identity)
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
	// The held real rewrite slot prevents a late release from slipping
	// between removing setup's barrier and starting the measured retry.
	restoredJSON, err := s.frameRunner.invoke(ctx, "(function(){const p=globalThis.__cleanupRetryIndexHold;releaseRewriteIndex=p.original;delete globalThis.__cleanupRetryIndexHold;const probe=globalThis.__cleanupRetryProbe;probe.calls=0;probe.realCalls=0;probe.indexRelease=p.original;return JSON.stringify({deferred:p.deferred,restored:releaseRewriteIndex===p.original,held:!!globalThis.__cleanupRetryIndexHold})})")
	if err != nil {
		t.Fatal("remove fixture barrier before real cleanup retry", err)
	}
	var setup struct {
		Deferred int
		Restored bool
		Held     bool
	}
	if err := json.Unmarshal([]byte(restoredJSON), &setup); err != nil || !setup.Restored || setup.Held {
		t.Fatal("fixture setup barrier was not fully removed", err)
	}
	t.Logf("deferred %d old-key releases during rebuild; real release restored", setup.Deferred)
	h.mu.Lock()
	h.mirror.cleanup[queued.key] = queued
	select {
	case h.mirror.cleanupWake <- struct{}{}:
	default:
	}
	h.mu.Unlock()
	// Re-entry into this exact helper proves that the previous real rewrite
	// release completed with an error. Keep its slot blocked until that
	// observation; elapsed wall time alone cannot establish a failed attempt.
	retried := false
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		raw, err := s.frameRunner.invoke(ctx, "(function(){const p=globalThis.__cleanupRetryProbe;return JSON.stringify({calls:p.calls,realCalls:p.realCalls})})")
		if err != nil {
			t.Fatal("observe cleanup retry", err)
		}
		var attempts struct{ Calls, RealCalls int }
		if err := json.Unmarshal([]byte(raw), &attempts); err != nil {
			t.Fatal("decode cleanup retry count", err)
		}
		if attempts.Calls >= 2 {
			if attempts.RealCalls != attempts.Calls {
				t.Fatal("setup barrier was active during a measured cleanup attempt")
			}
			retried = true
			t.Logf("observed %d exact old-generation releases with the real index helper restored and rewrite slot still held", attempts.Calls)
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !retried {
		t.Fatal("cleanup did not retry its exact old-generation release after the blocked rewrite attempt")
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

// A full reset has two separately bounded helper operations. A healthy helper
// may consume most of its own deadline without leaving the next helper an
// already-expiring context and permanently fencing the recorder.
func TestFrameCleanupFullResetHasIndependentDeadlines(t *testing.T) {
	s, tab := controlledFrameTab(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	deadline := time.Now().Add(5 * time.Second)
	for {
		batch, err := tab.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if batch.Ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("fixture root recorder was not ready")
		}
		time.Sleep(20 * time.Millisecond)
	}
	_, err := s.frameRunner.invoke(ctx, "(function(key,prefix){const p={reset:resetFrameTab,release:releaseRewritePrefix,resets:0,prefixes:0};globalThis.__fullResetDeadlineProbe=p;const delay=()=>{const end=performance.now()+600;while(performance.now()<end){}};resetFrameTab=function(...a){if(a[0]===key){delay();const result=p.reset(...a);p.resets++;return result}return p.reset(...a)};releaseRewritePrefix=function(...a){if(a[0]===prefix){delay();const result=p.release(...a);p.prefixes++;return result}return p.release(...a)};return 'ready'})", tab.frameTabKey(), tab.helperResourceKey()+":")
	if err != nil {
		t.Fatal("install bounded full-reset helper phases", err)
	}
	defer func() {
		restoreCtx, restoreCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer restoreCancel()
		_, _ = s.frameRunner.invoke(restoreCtx, "(function(){const p=globalThis.__fullResetDeadlineProbe;if(p){resetFrameTab=p.reset;releaseRewritePrefix=p.release;delete globalThis.__fullResetDeadlineProbe}return 'restored'})")
	}()
	h := tab.frames
	h.mu.Lock()
	h.mirror.cleanupAll = true
	select {
	case h.mirror.cleanupWake <- struct{}{}:
	default:
	}
	h.mu.Unlock()
	var phases struct{ Resets, Prefixes int }
	completed := false
	deadline = time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		readCtx, readCancel := context.WithTimeout(s.root, 3*time.Second)
		raw, err := chromedp.Run(readCtx, chromedp.Evaluate[string]("JSON.stringify({Resets:globalThis.__fullResetDeadlineProbe.resets,Prefixes:globalThis.__fullResetDeadlineProbe.prefixes})"))
		readCancel()
		if err != nil || json.Unmarshal([]byte(raw), &phases) != nil {
			t.Fatal("observe completed full-reset helper phases", err)
		}
		h.mu.Lock()
		cleaning := h.mirror.cleaning
		h.mu.Unlock()
		if phases.Resets > 0 && phases.Prefixes > 0 && !cleaning {
			completed = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !completed {
		t.Fatalf("full reset never cleared its cleaning fence after healthy bounded phases: resets=%d prefixes=%d", phases.Resets, phases.Prefixes)
	}
	t.Logf("full reset completed with individually bounded 600ms phases: resets=%d prefixes=%d", phases.Resets, phases.Prefixes)
	if err := tab.run(chromedp.Func(func(ctx context.Context, client *chromedp.Target) error {
		_, err := evalPageJSON(ctx, client, "document.querySelector('h1').textContent='live-after-full-reset';true")
		return err
	})); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		batch, err := tab.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(batch.Events)
		if strings.Contains(string(raw), "live-after-full-reset") {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("recorder did not recover after the full reset")
}
