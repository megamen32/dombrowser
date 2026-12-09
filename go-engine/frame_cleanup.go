package engine

import (
	"context"
	"fmt"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/chromedp"
)

type frameCleanup struct {
	frame         cdp.FrameID
	identity, key string
}

func (s *frameState) identity() string {
	return fmt.Sprintf("%d:%s:%s:%d", s.epoch, s.doc.unique, s.token, s.generation)
}
func (h *frameRegistry) discardFrameStateLocked(s *frameState) {
	if h.mirror.cleanup == nil {
		h.mirror.cleanup = map[string]frameCleanup{}
	}
	if len(h.mirror.cleanup) >= 32 {
		h.mirror.cleanupAll = true
	} else {
		h.mirror.cleanup[s.resourceKey] = frameCleanup{frame: s.doc.id, identity: s.identity(), key: s.resourceKey}
	}
	select {
	case h.mirror.cleanupWake <- struct{}{}:
	default:
	}
}
func (h *frameRegistry) cancelFrameQueueLocked(id cdp.FrameID) {
	q := h.mirror.queues[id]
	if q == nil {
		return
	}
	q.cancel()
	delete(h.mirror.queues, id)
	for {
		select {
		case p := <-q.jobs:
			h.mirror.pendingBytes -= len(p.raw)
		default:
			return
		}
	}
}
func (t *Tab) processFrameCleanup() {
	h := t.frames
	for {
		select {
		case <-t.ctx.Done():
			return
		case <-h.mirror.cleanupWake:
		}
		for {
			h.mu.Lock()
			all := h.mirror.cleanupAll
			h.mirror.cleanupAll = false
			var item frameCleanup
			for key, next := range h.mirror.cleanup {
				item = next
				delete(h.mirror.cleanup, key)
				break
			}
			if all {
				clear(h.mirror.cleanup)
				clear(h.mirror.states)
				clear(h.mirror.reverse)
				h.mirror.epoch++
				h.mirror.rootToken = ""
				h.mirror.cleaning = true
			}
			epoch := h.mirror.epoch
			h.mu.Unlock()
			if !all && item.key == "" {
				break
			}
			runner := t.session.frameRunner
			if all {
				if runner != nil {
					_, _ = runner.invoke(t.ctx, "resetFrameTab", t.frameTabKey(), epoch)
				}
				if t.rewriter != nil {
					_, _ = t.rewriter.invoke(t.ctx, "releaseRewritePrefix", t.resourceToken+":")
				}
				h.mu.Lock()
				h.mirror.cleaning = false
				h.mu.Unlock()
				t.mirror.drop()
				// A rapid create/remove burst may fill the cleanup queue. Rebuild the
				// bounded semantic view after dropping all abandoned per-document indexes.
				_ = t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
					_, err := evalPageJSON(ctx, c, "(()=>{if(globalThis.rrweb?.record?.takeFullSnapshot){rrweb.record.takeFullSnapshot();return true}return false})()")
					return err
				}))
			} else {
				if runner != nil {
					_, _ = runner.invoke(t.ctx, "releaseFrameDocument", t.frameTabKey(), string(item.frame), item.identity)
				}
				if t.rewriter != nil {
					t.rewriter.release(item.key)
				}
			}
		}
	}
}
func (t *Tab) releaseAllFrameHelpers() {
	runner := t.session.frameRunner
	if runner == nil || t.frames.main.client == nil {
		return
	}
	key := t.frameTabKey()
	rewriter := t.rewriter
	prefix := t.resourceToken + ":"
	// The page is closed, but the shared trusted target may still serve other
	// contexts. Release only this tab's helper state on that existing generation.
	go func() {
		ctx, cancel := context.WithTimeout(runner.root, 2*time.Second)
		defer cancel()
		_, _ = runner.invoke(ctx, "releaseFrameTab", key)
		if rewriter != nil {
			_, _ = rewriter.invoke(ctx, "releaseRewritePrefix", prefix)
		}
	}()
}
