package engine

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// Observe admission to the real rewriter without changing its implementation.
type staleRewriteCallContext struct {
	context.Context
	entered chan struct{}
	once    sync.Once
}

func (c *staleRewriteCallContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.entered) })
	return c.Context.Done()
}

func TestFrameCleanupAfterStaleRewrite(t *testing.T) {
	s, tab := controlledFrameTab(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	h := tab.frames
	waitState := func(previous *frameState) *frameState {
		t.Helper()
		deadline := time.Now().Add(6 * time.Second)
		for time.Now().Before(deadline) {
			h.mu.Lock()
			var found *frameState
			for id, d := range h.docs {
				state := h.mirror.states[id]
				if d.url == "https://root.example.com/nested" && state != nil && state != previous &&
					state.rootID > 0 && state.doc.unique == d.unique && state.doc.token == d.token {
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
		t.Fatal("live nested recorder did not publish its frame state")
		return nil
	}
	indexExists := func(key string) bool {
		t.Helper()
		raw, err := s.frameRunner.invoke(ctx, `(function(key){return JSON.stringify(rewriteIndices.has(key))})`, key)
		if err != nil {
			t.Fatal("read actual trusted rewrite index", err)
		}
		return raw == "true"
	}
	old := waitState(nil)
	h.mu.Lock()
	doc := *h.docs[old.doc.id]
	epoch := h.mirror.epoch
	h.mu.Unlock()
	if !indexExists(old.resourceKey) {
		t.Fatal("the actual snapshot did not build its resource index")
	}
	var textID int64
	if err := tab.withNativeTarget(doc.handle(), func(ctx context.Context, client *chromedp.Target) error {
		raw, err := evalPageJSON(ctx, client, `rrweb.record.mirror.getId(document.querySelector('#state').firstChild)`)
		if err != nil {
			return err
		}
		return json.Unmarshal(raw, &textID)
	}); err != nil || textID <= 0 {
		t.Fatal("fixture recorder text identity", err)
	}
	delta, err := json.Marshal(map[string]any{
		"type": 3, "timestamp": 1,
		"data": map[string]any{
			"source": 0, "adds": []any{}, "removes": []any{}, "attributes": []any{},
			"texts": []any{map[string]any{"id": textID, "value": "obsolete-frame-mutation"}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Keep an admitted, real frame event waiting at the rewrite slot. An
	// ancestor retirement may finish this generation's cleanup before that
	// event gets to recreate the index; force that valid delivery order.
	tab.rewriter.slot <- struct{}{}
	held := true
	defer func() {
		if held {
			<-tab.rewriter.slot
		}
	}()
	call := &staleRewriteCallContext{Context: ctx, entered: make(chan struct{})}
	done := make(chan struct{})
	go func() {
		tab.acceptFrame(call, framePacket{doc: doc, raw: string(delta), token: doc.token, epoch: epoch})
		close(done)
	}()
	select {
	case <-call.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("frame event did not reach the rewrite admission point")
	}
	h.mu.Lock()
	if h.mirror.states[doc.id] != old {
		h.mu.Unlock()
		t.Fatal("fixture generation changed before its deliberate retirement")
	}
	h.removeMirrorLocked(doc.id)
	queued, ok := h.mirror.cleanup[old.resourceKey]
	delete(h.mirror.cleanup, old.resourceKey)
	h.mu.Unlock()
	if !ok {
		t.Fatal("retirement did not enqueue the old generation")
	}
	// The frame runner shares the same trusted target. Deliver the exact
	// cleanup calls there while the admitted event is still held at its slot.
	raw, err := s.frameRunner.invoke(ctx, `(function(tab,frame,identity,key){
		releaseFrameDocument(tab,frame,identity);
		releaseRewriteIndex(key);
		return JSON.stringify(rewriteIndices.has(key));
	})`, tab.frameTabKey(), string(queued.frame), queued.identity, queued.key)
	if err != nil || raw != "false" {
		t.Fatalf("old cleanup did not complete before the stale rewrite: %v %s", err, raw)
	}
	<-tab.rewriter.slot
	held = false
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("admitted frame event did not finish")
	}

	tab.refreshFrameSnapshots(epoch)
	current := waitState(old)
	deadline := time.Now().Add(3 * time.Second)
	for indexExists(old.resourceKey) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if indexExists(old.resourceKey) {
		t.Error("completed stale frame work recreated an abandoned resource index without another cleanup")
	}
	if !indexExists(current.resourceKey) {
		t.Error("cleanup removed the replacement generation's resource index")
	}
	batch, err := tab.Mirror(0, 0)
	if err != nil {
		t.Fatal(err)
	}
	events, _ := json.Marshal(batch.Events)
	if strings.Contains(string(events), "obsolete-frame-mutation") {
		t.Error("stale frame work was published to the mirror")
	}
}
