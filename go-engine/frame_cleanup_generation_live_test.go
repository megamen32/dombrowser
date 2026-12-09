package engine

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// Parent-owner changes discard descendant mirror state even when the child's
// V8 document and recorder token survive. Run the real generated helpers after
// a real nested recorder has rebuilt, with its old cleanup deliberately delayed.
func TestFrameCleanupPreservesRebuiltDescendant(t *testing.T) {
	s, tab := controlledFrameTab(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	h := tab.frames
	waitState := func(previous *frameState, textID, imageID int64) *frameState {
		t.Helper()
		deadline := time.Now().Add(8 * time.Second)
		for time.Now().Before(deadline) {
			h.mu.Lock()
			var found *frameState
			for id, d := range h.docs {
				state := h.mirror.states[id]
				if d.url != "https://root.example.com/nested" || state == nil || state == previous || state.rootID == 0 {
					continue
				}
				if state.doc.unique != d.unique || state.doc.target != d.target || state.doc.token != d.token {
					continue
				}
				if textID > 0 && (state.nodes[textID] == 0 || state.nodes[imageID] == 0) {
					continue
				}
				found = state
				break
			}
			h.mu.Unlock()
			if found != nil {
				return found
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("live nested recorder did not publish the required mirror state")
		return nil
	}
	initial := waitState(nil, 0, 0)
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
	rawIDs := evaluate(`(()=>{
		const image=document.createElement('img');
		image.id='cleanup-image';image.src='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
		document.body.append(image);
		rrweb.record.takeFullSnapshot();
		return {text:rrweb.record.mirror.getId(document.querySelector('#state').firstChild),
			image:rrweb.record.mirror.getId(image)};
	})()`)
	var ids struct {
		Text  int64 `json:"text"`
		Image int64 `json:"image"`
	}
	if err := json.Unmarshal(rawIDs, &ids); err != nil || ids.Text <= 0 || ids.Image <= 0 {
		t.Fatal("fixture recorder did not assign text/image identities", err)
	}
	old := waitState(nil, ids.Text, ids.Image)
	h.mu.Lock()
	doc = *h.docs[old.doc.id]
	parent := h.docs[doc.parent]
	if parent == nil || h.mirror.states[parent.id] == nil || h.mirror.cleanupAll {
		h.mu.Unlock()
		t.Fatal("fixture has no stable mirrored ancestor")
	}
	parentID := parent.id
	parentKey := h.mirror.states[parentID].resourceKey
	epoch := h.mirror.epoch
	h.removeMirrorLocked(parentID)
	queued, ok := h.mirror.cleanup[old.resourceKey]
	parentCleanup, parentOK := h.mirror.cleanup[parentKey]
	// Hold only the cleanup generated for these test-owned documents. The
	// production worker cannot dequeue it while this mutation lock is held.
	for key, item := range h.mirror.cleanup {
		if item.frame == parentID || item.frame == doc.id {
			delete(h.mirror.cleanup, key)
		}
	}
	h.mu.Unlock()
	if !ok || !parentOK || queued.identity == "" || queued.key == "" {
		t.Fatal("ancestor discard did not queue the descendant's real cleanup")
	}

	// The ancestor's own cleanup is already complete; only the unchanged
	// descendant has a delayed release. This also ensures the ancestor's new
	// node mapping is available when the real child snapshot is attached.
	if _, err := s.frameRunner.invoke(ctx, "releaseFrameDocument", tab.frameTabKey(), string(parentCleanup.frame), parentCleanup.identity); err != nil {
		t.Fatal("ancestor helper cleanup", err)
	}
	tab.rewriter.release(parentCleanup.key)
	tab.refreshFrameSnapshots(epoch)
	rebuilt := waitState(old, 0, 0)
	h.mu.Lock()
	current := h.docs[doc.id]
	sameDocument := current != nil && current.unique == doc.unique && current.token == doc.token && current.target == doc.target
	rootID := rebuilt.rootID
	globalTextID := rebuilt.nodes[ids.Text]
	newIdentity, newKey := rebuilt.identity(), rebuilt.resourceKey
	parentNodeID := rebuilt.parentNodeID
	h.mu.Unlock()
	if !sameDocument {
		t.Fatal("fixture replaced the descendant document instead of rebuilding its mirror")
	}

	// Execute release and the next mutation in one helper turn, so an
	// unrelated full snapshot cannot accidentally heal the broken old order.
	delta, err := json.Marshal(map[string]any{
		"type": 3, "timestamp": 1,
		"data": map[string]any{
			"source": 0, "adds": []any{}, "removes": []any{}, "attributes": []any{},
			"texts": []any{map[string]any{"id": ids.Text, "value": "after queued cleanup"}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	transformed, err := s.frameRunner.invoke(ctx, `(function(raw,key,frame,oldIdentity,newIdentity,epoch,parentId){
		releaseFrameDocument(key,frame,oldIdentity);
		return remapFrameEventJSON(raw,key,frame,newIdentity,epoch,parentId);
	})`, string(delta), tab.frameTabKey(), string(doc.id), queued.identity, newIdentity, epoch, parentNodeID)
	if err != nil {
		t.Fatal("delayed helper cleanup", err)
	}
	var mapped struct {
		Event json.RawMessage `json:"event"`
		Root  int64           `json:"rootId"`
	}
	if err := json.Unmarshal([]byte(transformed), &mapped); err != nil {
		t.Fatal(err)
	}
	if len(mapped.Event) == 0 || string(mapped.Event) == "null" || mapped.Root != rootID {
		t.Error("queued cleanup deleted the rebuilt helper; its next mutation lost the ready frame root")
	} else {
		var event struct {
			Data struct {
				Texts []struct {
					ID int64 `json:"id"`
				} `json:"texts"`
			} `json:"data"`
		}
		if err := json.Unmarshal(mapped.Event, &event); err != nil || len(event.Data.Texts) != 1 || event.Data.Texts[0].ID != globalTextID {
			t.Error("rebuilt helper did not preserve the descendant's node mapping")
		}
	}

	imageDelta, err := json.Marshal(map[string]any{
		"type": 3, "timestamp": 2,
		"data": map[string]any{
			"source": 0, "adds": []any{}, "removes": []any{}, "texts": []any{},
			"attributes": []any{map[string]any{"id": ids.Image, "attributes": map[string]any{"src": "./after.png"}}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Prove that the actual rebuilt snapshot indexed this image before
	// delivering cleanup. A missing fixture index must not masquerade as the bug.
	beforeRelease, err := tab.rewriter.rewrite(ctx, string(imageDelta), doc.url, tab.resourcePrefix(), newKey, false)
	if err != nil || !strings.Contains(beforeRelease, resourceURL(tab.resourcePrefix(), "https://root.example.com/after.png")) {
		t.Fatalf("rebuilt snapshot did not index the fixture image before cleanup: %v %s", err, beforeRelease)
	}
	rewritten, err := tab.rewriter.invoke(ctx, `(function(raw,base,prefix,oldKey,newKey){
		releaseRewriteIndex(oldKey);
		return rewriteEventJSON(raw,base,prefix,newKey,false);
	})`, string(imageDelta), doc.url, tab.resourcePrefix(), queued.key, newKey)
	if err != nil {
		t.Fatal("delayed rewrite cleanup", err)
	}
	if !strings.Contains(rewritten, resourceURL(tab.resourcePrefix(), "https://root.example.com/after.png")) {
		t.Errorf("queued cleanup deleted the rebuilt rewrite index; its next image mutation was not rewritten: %s", rewritten)
	}
	if t.Failed() {
		return
	}

	// The actual child recorder and the Go mirror must still carry subsequent
	// page mutations after the delayed releases have been delivered.
	evaluate(`document.querySelector('#state').textContent='live-after-queued-cleanup';true`)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		batch, err := tab.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(batch.Events)
		if strings.Contains(string(raw), "live-after-queued-cleanup") {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("live descendant mutations stopped after delayed cleanup")
}
