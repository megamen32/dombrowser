package engine

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
)

func ownershipFrameTarget(t *testing.T, id target.ID) *frameTarget {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	ready := make(chan struct{})
	close(ready)
	return &frameTarget{id: id, ctx: ctx, cancel: cancel, ready: ready}
}

func ownershipFrameTab(t *testing.T) (*Tab, *frameTarget, *frameTarget, cdp.FrameID) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	h := newFrameRegistry()
	main := ownershipFrameTarget(t, "root")
	parent := ownershipFrameTarget(t, "outer")
	managed := ownershipFrameTarget(t, "nested")
	h.main, h.mainID = main, "root"
	h.targets[main.id], h.targets[parent.id], h.targets[managed.id] = main, parent, managed
	h.docs["root"] = &frameDocument{id: "root", target: main}
	h.docs["outer"] = &frameDocument{id: "outer", parent: "root", target: parent}
	h.docs["nested"] = &frameDocument{id: "nested", parent: "outer", url: "https://root.example.com/nested"}
	return &Tab{ctx: ctx, frames: h, session: &Session{}}, parent, managed, "nested"
}

func ownershipContextCreated(t *testing.T, tab *Tab, ref *frameTarget, frame cdp.FrameID, id runtime.ExecutionContextID, unique string) {
	t.Helper()
	aux, err := json.Marshal(map[string]any{"frameId": frame, "isDefault": true})
	if err != nil {
		t.Fatal(err)
	}
	tab.onFrameTargetEvent(ref, &runtime.EventExecutionContextCreated{Context: &runtime.ExecutionContextDescription{ID: id, UniqueID: unique, AuxData: aux}})
}

func ownershipContextDestroyed(tab *Tab, ref *frameTarget, _ runtime.ExecutionContextID, unique string) {
	tab.onFrameTargetEvent(ref, &runtime.EventExecutionContextDestroyed{ExecutionContextUniqueID: unique})
}

func assertFrameOwner(t *testing.T, tab *Tab, frame cdp.FrameID, owner *frameTarget, execution runtime.ExecutionContextID, unique string) {
	t.Helper()
	tab.frames.mu.Lock()
	defer tab.frames.mu.Unlock()
	d := tab.frames.docs[frame]
	if d == nil {
		t.Errorf("live frame %s was removed", frame)
		return
	}
	if d.target != owner || d.execution != execution || d.unique != unique {
		t.Errorf("frame %s owner/context changed: owner=%p exec=%d unique=%q; want owner=%p exec=%d unique=%q", frame, d.target, d.execution, d.unique, owner, execution, unique)
	}
}

// Real CDP trace: the managed nested target publishes its live context first;
// an older ancestor context arrives later, then that obsolete context dies.
func TestFrameOwnerSurvivesLateAncestorContext(t *testing.T) {
	tab, parent, managed, frame := ownershipFrameTab(t)
	ownershipContextCreated(t, tab, managed, frame, 7, "managed-live")
	h := tab.frames
	h.mu.Lock()
	h.initMirrorLocked()
	d := h.docs[frame]
	d.token = "managed-recorder"
	liveDocument := *d
	state := &frameState{doc: liveDocument, token: d.token, parentToken: "root-recorder", parentNodeID: 42, rootID: frameIDBase, nodes: map[int64]int64{1: frameIDBase}}
	h.mirror.rootToken = "root-recorder"
	h.mirror.states[frame] = state
	h.mu.Unlock()

	ownershipContextCreated(t, tab, parent, frame, 4, "obsolete-ancestor")
	assertFrameOwner(t, tab, frame, managed, 7, "managed-live")
	ownershipContextDestroyed(tab, parent, 4, "obsolete-ancestor")
	assertFrameOwner(t, tab, frame, managed, 7, "managed-live")
	tab.onFrameTargetEvent(parent, &runtime.EventExecutionContextsCleared{})
	assertFrameOwner(t, tab, frame, managed, 7, "managed-live")
	if !tab.frameCurrent(liveDocument) {
		t.Error("late ancestor events invalidated the live managed document")
	}
	h.mu.Lock()
	retained := h.mirror.states[frame] == state && h.docs[frame] != nil && h.docs[frame].token == "managed-recorder"
	h.mu.Unlock()
	if !retained {
		t.Error("late ancestor events discarded the managed recorder or mirror")
	}
	if ids := tab.frameReadyIDs(); len(ids) != 1 || ids[0] != 42 {
		t.Errorf("live nested frame disappeared from mirror readiness: %v", ids)
	}
}

func TestFrameOwnerPromotesSurvivingAncestor(t *testing.T) {
	for _, loss := range []string{"target-forgotten", "context-destroyed", "contexts-cleared"} {
		t.Run(loss, func(t *testing.T) {
			tab, parent, managed, frame := ownershipFrameTab(t)
			ownershipContextCreated(t, tab, parent, frame, 4, "ancestor-old")
			ownershipContextCreated(t, tab, managed, frame, 7, "managed-live")
			// A genuine migration back into the parent process has a surviving
			// parent context. It must remain available while the OOPIF retires.
			ownershipContextCreated(t, tab, parent, frame, 8, "ancestor-return")
			tab.onFrameTargetEvent(parent, &runtime.EventBindingCalled{Name: mirrorBinding, ExecutionContextID: 8, Payload: `{"contextToken":"ancestor-return-token"}`})
			assertFrameOwner(t, tab, frame, managed, 7, "managed-live")
			switch loss {
			case "target-forgotten":
				tab.forgetFrameTarget(managed.id)
			case "context-destroyed":
				ownershipContextDestroyed(tab, managed, 7, "managed-live")
			case "contexts-cleared":
				tab.onFrameTargetEvent(managed, &runtime.EventExecutionContextsCleared{})
			}
			assertFrameOwner(t, tab, frame, parent, 8, "ancestor-return")
			tab.frames.mu.Lock()
			d := tab.frames.docs[frame]
			retainedToken := d != nil && d.token == "ancestor-return-token"
			tab.frames.mu.Unlock()
			if !retainedToken {
				t.Error("promoted ancestor lost its already-received recorder token")
			}

			// A later OOPIF generation becomes authoritative again. Events
			// from the retired connection cannot destroy its replacement.
			managed.cancel()
			next := ownershipFrameTarget(t, managed.id)
			tab.frames.mu.Lock()
			tab.frames.targets[next.id] = next
			tab.frames.mu.Unlock()
			ownershipContextCreated(t, tab, next, frame, 11, "managed-next")
			assertFrameOwner(t, tab, frame, next, 11, "managed-next")
			ownershipContextDestroyed(tab, managed, 7, "managed-live")
			tab.onFrameTargetEvent(managed, &runtime.EventExecutionContextsCleared{})
			ownershipContextCreated(t, tab, managed, frame, 12, "retired-late")
			assertFrameOwner(t, tab, frame, next, 11, "managed-next")
		})
	}
}

func TestFrameOwnerRejectsAncestorDetachForLiveOOPIF(t *testing.T) {
	tab, parent, managed, frame := ownershipFrameTab(t)
	ownershipContextCreated(t, tab, managed, frame, 7, "managed-live")
	// The ancestor can finish removing its old same-process document after
	// the same frame has become a live managed OOPIF.
	tab.onFrameTargetEvent(parent, &page.EventFrameDetached{FrameID: frame, Reason: page.FrameDetachedReasonRemove})
	assertFrameOwner(t, tab, frame, managed, 7, "managed-live")

	// Removal reported by the active owner still retires the document.
	tab.onFrameTargetEvent(managed, &page.EventFrameDetached{FrameID: frame, Reason: page.FrameDetachedReasonRemove})
	tab.frames.mu.Lock()
	retained := tab.frames.docs[frame] != nil
	tab.frames.mu.Unlock()
	if retained {
		t.Error("active-owner frame removal retained the deleted document")
	}
}

func TestFrameOwnerFinishesDeferredAncestorRemoval(t *testing.T) {
	tab, parent, managed, frame := ownershipFrameTab(t)
	ownershipContextCreated(t, tab, managed, frame, 7, "managed-live")
	h := tab.frames
	queueContext, cancelQueue := context.WithCancel(context.Background())
	t.Cleanup(cancelQueue)
	h.mu.Lock()
	h.initMirrorLocked()
	queue := &frameQueue{ctx: queueContext, cancel: cancelQueue, jobs: make(chan framePacket, 1)}
	queue.jobs <- framePacket{raw: "{}"}
	h.mirror.queues[frame] = queue
	h.mirror.pendingBytes = 2
	h.mu.Unlock()

	tab.onFrameTargetEvent(parent, &page.EventFrameDetached{FrameID: frame, Reason: page.FrameDetachedReasonRemove})
	assertFrameOwner(t, tab, frame, managed, 7, "managed-live")
	// Once the target retires, there is no surviving context to promote.
	// The ancestor's real removal must finish rather than retain ghost slots.
	tab.forgetFrameTarget(managed.id)
	h.mu.Lock()
	retained := h.docs[frame] != nil || h.mirror.queues[frame] != nil || h.mirror.pendingBytes != 0
	h.mu.Unlock()
	if retained || queueContext.Err() == nil {
		t.Error("deferred removal retained its document, queue, or pending bytes")
	}
}

func TestFrameOwnerIgnoresRetiredReferenceRemoval(t *testing.T) {
	tab, _, retired, frame := ownershipFrameTab(t)
	ownershipContextCreated(t, tab, retired, frame, 7, "managed-old")
	next := ownershipFrameTarget(t, retired.id)
	tab.frames.mu.Lock()
	tab.frames.targets[next.id] = next
	tab.frames.mu.Unlock()
	retired.cancel()
	ownershipContextCreated(t, tab, next, frame, 11, "managed-new")
	tab.onFrameTargetEvent(retired, &page.EventFrameDetached{FrameID: frame, Reason: page.FrameDetachedReasonRemove})
	assertFrameOwner(t, tab, frame, next, 11, "managed-new")
}
