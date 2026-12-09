package engine

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/chromedp"
)

// Exercise both directions of process ownership on the same live iframe.
// Delayed ancestor events must be ignored without preventing a genuine return
// to the parent renderer or a later managed OOPIF generation.
func TestFrameContextOwnerProcessMigrationLive(t *testing.T) {
	_, tab := controlledFrameTab(t)
	waitMirror := func(marker string) MirrorBatch {
		t.Helper()
		var last MirrorBatch
		for until := time.Now().Add(10 * time.Second); time.Now().Before(until); {
			batch, err := tab.Mirror(0, 0)
			if err != nil {
				t.Fatal(err)
			}
			last = batch
			raw, _ := json.Marshal(batch.Events)
			if strings.Contains(string(raw), marker) {
				return batch
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("frame DOM marker %q never arrived (generation=%d total=%d ready=%v)", marker, last.Generation, last.Total, last.Ready)
		return last
	}
	waitField := func(label, url string, managed bool) (cdp.BackendNodeID, string, frameDocument) {
		t.Helper()
		var lastErr error
		for until := time.Now().Add(10 * time.Second); time.Now().Before(until); {
			docs, err := tab.AXDocuments()
			lastErr = err
			if err == nil {
				for _, doc := range docs {
					for _, node := range doc.Nodes {
						if node.Name == nil {
							continue
						}
						var name string
						if json.Unmarshal(node.Name.Value, &name) != nil || name != label {
							continue
						}
						d, err := tab.frames.snapshot(doc.FrameID)
						if err != nil || d.url != url || (d.target != tab.frames.main) != managed {
							continue
						}
						return node.BackendDOMNodeID, doc.FrameID, d
					}
				}
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("frame field %q did not migrate to %s (managed=%v): %v", label, url, managed, lastErr)
		return 0, "", frameDocument{}
	}
	fieldValue := func(handle, selector string) string {
		t.Helper()
		var raw []byte
		err := tab.withNativeTarget(handle, func(ctx context.Context, client *chromedp.Target) error {
			var err error
			raw, err = evalPageJSON(ctx, client, "document.querySelector("+selector+").value")
			return err
		})
		if err != nil {
			t.Fatal("migrated frame evaluation", err)
		}
		var value string
		if err := json.Unmarshal(raw, &value); err != nil {
			t.Fatal(err)
		}
		return value
	}

	initial := waitMirror("Nested confidential content")
	oldDOM := frameMirrorID(t, initial.Events, "field")
	oldNode, oldHandle, oldDoc := waitField("Frame field", "https://frames.example.net/child", true)
	if _, err := tab.Evaluate("document.querySelector('#outer').src='https://root.example.com/replacement'"); err != nil {
		t.Fatal(err)
	}
	sameNode, sameHandle, sameDoc := waitField("Replacement field", "https://root.example.com/replacement", false)
	waitMirror("Replacement document")
	if sameHandle == oldHandle || sameDoc.unique == oldDoc.unique {
		t.Fatal("same-process migration reused an obsolete document identity")
	}
	if err := tab.TypeBackend(sameNode, "parent renderer", true, false, sameHandle); err != nil {
		t.Fatal("same-process frame could not accept input", err)
	}
	if got := fieldValue(sameHandle, "'#replacement'"); got != "parent renderer" {
		t.Fatal("same-process input reached the wrong document", got)
	}
	if err := tab.TypeBackend(oldNode, "stale", true, false, oldHandle); err == nil {
		t.Fatal("old OOPIF AX handle survived migration into the parent")
	}
	if _, err := tab.DOMAction("fill", oldDOM, "stale", "", "", 0, 0); err == nil {
		t.Fatal("old OOPIF DOM ID survived migration into the parent")
	}

	if _, err := tab.Evaluate("document.querySelector('#outer').src='https://frames.example.net/child'"); err != nil {
		t.Fatal(err)
	}
	newNode, newHandle, newDoc := waitField("Frame field", "https://frames.example.net/child", true)
	if newHandle == sameHandle || newHandle == oldHandle || newDoc.unique == oldDoc.unique {
		t.Fatal("new OOPIF generation reused an obsolete document identity")
	}
	ready := false
	for until := time.Now().Add(10 * time.Second); time.Now().Before(until); {
		if _, err := tab.Mirror(0, 0); err != nil {
			t.Fatal(err)
		}
		tab.frames.mu.Lock()
		state := tab.frames.mirror.states[newDoc.id]
		ready = state != nil && state.doc.unique == newDoc.unique && state.rootID > 0
		tab.frames.mu.Unlock()
		if ready {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !ready {
		t.Fatal("new OOPIF generation did not regain a current DOM mirror")
	}
	if err := tab.TypeBackend(newNode, "managed again", true, false, newHandle); err != nil {
		t.Fatal("new OOPIF could not accept input", err)
	}
	if got := fieldValue(newHandle, "'#field'"); got != "managed again" {
		t.Fatal("new OOPIF input reached the wrong document", got)
	}
	if err := tab.TypeBackend(sameNode, "stale", true, false, sameHandle); err == nil {
		t.Fatal("retired same-process AX handle survived the new OOPIF")
	}

	if _, err := tab.Evaluate("document.querySelector('#outer').remove();true"); err != nil {
		t.Fatal(err)
	}
	removed := false
	for until := time.Now().Add(5 * time.Second); time.Now().Before(until); {
		tab.frames.mu.Lock()
		removed = tab.frames.docs[newDoc.id] == nil && tab.frames.mirror.states[newDoc.id] == nil && tab.frames.mirror.queues[newDoc.id] == nil
		tab.frames.mu.Unlock()
		if removed {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !removed {
		t.Fatal("removed OOPIF retained document or mirror state")
	}
	if err := tab.TypeBackend(newNode, "stale", true, false, newHandle); err == nil {
		t.Fatal("removed OOPIF retained a usable AX handle")
	}
}
