package engine

import (
	"context"
	"testing"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
)

func TestFrameTreeKeepsDeferredRemoval(t *testing.T) {
	for _, lifetime := range []string{"registered-owner-retirement", "attaching-setup-failure"} {
		t.Run(lifetime, func(t *testing.T) {
			tab, parent, managed, frame := ownershipFrameTab(t)
			h := tab.frames
			var pending chan struct{}
			if lifetime == "attaching-setup-failure" {
				// attachFrame receives Runtime events and its frame-tree reply
				// before configuration succeeds and the ref enters targets.
				h.mu.Lock()
				delete(h.targets, managed.id)
				pending = make(chan struct{})
				h.attaching[managed.id] = pending
				h.mu.Unlock()
			}
			ownershipContextCreated(t, tab, managed, frame, 7, "managed-live")
			queueContext, cancelQueue := context.WithCancel(context.Background())
			t.Cleanup(cancelQueue)
			h.mu.Lock()
			h.initMirrorLocked()
			queue := &frameQueue{ctx: queueContext, cancel: cancelQueue, jobs: make(chan framePacket, 1)}
			queue.jobs <- framePacket{raw: "{}"}
			h.mirror.queues[frame] = queue
			h.mirror.pendingBytes = 2
			h.mu.Unlock()

			// GetFrameTree was captured before the ancestor reports removal,
			// but its asynchronous result arrives after that newer event.
			staleTree := &page.FrameTree{Frame: &cdp.Frame{ID: frame, ParentID: "outer", URL: "https://root.example.com/nested"}}
			tab.onFrameTargetEvent(parent, &page.EventFrameDetached{FrameID: frame, Reason: page.FrameDetachedReasonRemove})
			assertFrameOwner(t, tab, frame, managed, 7, "managed-live")
			h.mu.Lock()
			marked := h.removing[frame]
			h.mu.Unlock()
			if !marked {
				t.Fatal("ancestor removal was not deferred while the dedicated owner remained live")
			}
			tab.seedFrameTree(managed, staleTree, "")
			h.mu.Lock()
			marked = h.removing[frame]
			h.mu.Unlock()
			if !marked {
				t.Error("unversioned frame-tree reply erased the newer deferred removal")
			}

			if pending == nil {
				tab.forgetFrameTarget(managed.id)
			} else {
				// This is the attachment failure branch after GetFrameTree:
				// release the in-flight slot and retire its unregistered ref.
				h.mu.Lock()
				delete(h.attaching, managed.id)
				close(pending)
				h.retireFrameTargetLocked(managed)
				h.mu.Unlock()
				managed.cancel()
			}
			h.mu.Lock()
			retained := h.docs[frame] != nil || h.mirror.queues[frame] != nil ||
				h.mirror.pendingBytes != 0 || h.removing[frame] ||
				len(h.contexts[managed]) != 0 || h.attaching[managed.id] != nil
			h.mu.Unlock()
			if retained || queueContext.Err() == nil {
				t.Error("owner retirement retained a removed document, queue, pending bytes, or lifecycle slot")
			}
		})
	}
}

func TestFrameTreeRemovalAllowsFreshLifecycle(t *testing.T) {
	for _, event := range []string{"attached", "navigated"} {
		t.Run(event, func(t *testing.T) {
			tab, parent, managed, frame := ownershipFrameTab(t)
			ownershipContextCreated(t, tab, managed, frame, 7, "managed-live")
			tab.onFrameTargetEvent(parent, &page.EventFrameDetached{FrameID: frame, Reason: page.FrameDetachedReasonRemove})
			switch event {
			case "attached":
				tab.onFrameTargetEvent(parent, &page.EventFrameAttached{FrameID: frame, ParentFrameID: "outer"})
			case "navigated":
				tab.onFrameTargetEvent(managed, &page.EventFrameNavigated{Frame: &cdp.Frame{ID: frame, ParentID: "outer", URL: "https://root.example.com/current"}})
			}
			tab.frames.mu.Lock()
			marked := tab.frames.removing[frame]
			tab.frames.mu.Unlock()
			if marked {
				t.Error("current lifecycle event failed to supersede the deferred removal")
			}
			assertFrameOwner(t, tab, frame, managed, 7, "managed-live")
		})
	}
}
