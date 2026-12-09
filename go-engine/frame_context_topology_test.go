package engine

import (
	"context"
	"sync/atomic"
	"testing"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
)

func TestFrameOwnerReselectsAfterLateTopology(t *testing.T) {
	for _, event := range []string{"attached", "navigated", "tree"} {
		for _, ancestor := range []bool{false, true} {
			name := event + "/leaf-link"
			if ancestor {
				name = event + "/ancestor-link"
			}
			t.Run(name, func(t *testing.T) {
				tab, near, _, frame := ownershipFrameTab(t)
				far := ownershipFrameTarget(t, "far")
				h := tab.frames
				h.mu.Lock()
				h.targets[far.id] = far
				h.docs["far"] = &frameDocument{id: "far", parent: h.mainID, target: far}
				h.docs["outer"].parent = "far"
				h.docs[frame].parent = ""
				topologyFrame := frame
				if ancestor {
					topologyFrame = "between"
					h.docs["between"] = &frameDocument{id: "between"}
					h.docs[frame].parent = topologyFrame
				}
				h.mu.Unlock()

				// Neither candidate can be ranked yet: Runtime arrived before
				// the Page event that supplies the missing ancestor link.
				ownershipContextCreated(t, tab, near, frame, 7, "near-live")
				tab.onFrameTargetEvent(near, &runtime.EventBindingCalled{Name: mirrorBinding, ExecutionContextID: 7, Payload: `{"contextToken":"near-recorder"}`})
				ownershipContextCreated(t, tab, far, frame, 4, "far-late")
				assertFrameOwner(t, tab, frame, far, 4, "far-late")
				h.mu.Lock()
				obsolete := *h.docs[frame]
				h.mu.Unlock()

				switch event {
				case "attached":
					tab.onFrameTargetEvent(near, &page.EventFrameAttached{FrameID: topologyFrame, ParentFrameID: "outer"})
				case "navigated":
					tab.onFrameTargetEvent(near, &page.EventFrameNavigated{Frame: &cdp.Frame{ID: topologyFrame, ParentID: "outer", URL: "https://frames.example.net/live"}})
				case "tree":
					tab.seedFrameTree(near, &page.FrameTree{Frame: &cdp.Frame{ID: topologyFrame, ParentID: "outer", URL: "https://frames.example.net/live"}}, "")
				}
				// No further Runtime event is needed to choose the nearer
				// renderer, even when only an ancestor's link was updated.
				assertFrameOwner(t, tab, frame, near, 7, "near-live")
				h.mu.Lock()
				token := h.docs[frame].token
				h.mu.Unlock()
				if token != "near-recorder" {
					t.Errorf("topology promotion lost the candidate recorder token: %q", token)
				}
				if tab.frameCurrent(obsolete) {
					t.Error("farther candidate retained a current native document")
				}
				if _, err := h.snapshot(obsolete.handle()); err == nil {
					t.Error("farther candidate retained a usable AX handle")
				}
			})
		}
	}
}

// Cancel exactly between the event's initial liveness check and the later
// context mutation, without relying on goroutine scheduling or sleeps.
type frameCancelOnSecondCheck struct {
	context.Context
	cancel context.CancelFunc
	checks atomic.Int32
}

func (c *frameCancelOnSecondCheck) Err() error {
	if c.checks.Add(1) >= 2 {
		c.cancel()
	}
	return c.Context.Err()
}

func TestFrameOwnerRejectsContextRetiredDuringEvent(t *testing.T) {
	tab, parent, _, _ := ownershipFrameTab(t)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	parent.ctx = &frameCancelOnSecondCheck{Context: ctx, cancel: cancel}
	h := tab.frames
	h.mu.Lock()
	aliases := h.nextAlias
	h.mu.Unlock()
	ownershipContextCreated(t, tab, parent, "late-unknown", 11, "retired-context")
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.docs["late-unknown"] != nil || h.nextAlias != aliases {
		t.Error("context retired after initial check still created an orphan frame document or alias")
	}
	if len(h.contexts[parent]) != 0 {
		t.Error("context retired after initial check still registered an execution candidate")
	}
}

func TestFrameOwnerRejectsRetiredFrameTree(t *testing.T) {
	tab, parent, _, _ := ownershipFrameTab(t)
	parent.cancel()
	h := tab.frames
	h.mu.Lock()
	aliases := h.nextAlias
	h.mu.Unlock()
	tab.seedFrameTree(parent, &page.FrameTree{
		Frame:       &cdp.Frame{ID: "retired-tree", ParentID: "outer", URL: "https://frames.example.net/stale"},
		ChildFrames: []*page.FrameTree{{Frame: &cdp.Frame{ID: "retired-child", URL: "https://root.example.com/stale"}}},
	}, "")
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.docs["retired-tree"] != nil || h.docs["retired-child"] != nil || h.nextAlias != aliases {
		t.Error("retired frame-tree result created orphan documents or consumed frame aliases")
	}
}
