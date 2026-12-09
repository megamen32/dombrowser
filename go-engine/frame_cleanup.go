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
	h.queueFrameCleanupLocked(frameCleanup{frame: s.doc.id, identity: s.identity(), key: s.resourceKey})
}
func (h *frameRegistry) queueFrameCleanupLocked(item frameCleanup) {
	if h.mirror.cleanup == nil {
		h.mirror.cleanup = map[string]frameCleanup{}
	}
	if _, queued := h.mirror.cleanup[item.key]; queued || len(h.mirror.cleanup) < 32 {
		h.mirror.cleanup[item.key] = item
	} else {
		h.mirror.cleanupAll = true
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
	retryDelay := 100 * time.Millisecond
	for {
		select {
		case <-t.ctx.Done():
			return
		case <-h.mirror.cleanupWake:
		}
		for {
			if t.ctx.Err() != nil {
				return
			}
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
				if !h.mirror.cleaning {
					clear(h.mirror.states)
					clear(h.mirror.reverse)
					h.mirror.epoch++
					h.mirror.rootToken = ""
					h.mirror.cleaning = true
				}
			}
			epoch := h.mirror.epoch
			h.mu.Unlock()
			if !all && item.key == "" {
				break
			}
			runner := t.session.frameRunner
			var releaseErr error
			releaseCtx, releaseCancel := context.WithTimeout(t.ctx, time.Second)
			if all {
				if runner != nil {
					_, releaseErr = runner.invoke(releaseCtx, "resetFrameTab", t.frameTabKey(), epoch)
				}
				if releaseErr == nil && t.rewriter != nil {
					_, releaseErr = t.rewriter.invoke(releaseCtx, "releaseRewritePrefix", t.resourceToken+":")
				}
			} else {
				if runner != nil {
					_, releaseErr = runner.invoke(releaseCtx, "releaseFrameDocument", t.frameTabKey(), string(item.frame), item.identity)
				}
				if releaseErr == nil && t.rewriter != nil {
					releaseErr = t.rewriter.release(item.key)
				}
			}
			releaseCancel()
			if releaseErr != nil {
				h.mu.Lock()
				if all {
					h.mirror.cleanupAll = true
				} else {
					// Keep any copy queued by work completing during this attempt.
					// The map and its full-reset fallback stay bounded.
					h.queueFrameCleanupLocked(item)
				}
				h.mu.Unlock()
				timer := time.NewTimer(retryDelay)
				select {
				case <-t.ctx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
				retryDelay = min(retryDelay*2, time.Second)
				continue
			}
			retryDelay = 100 * time.Millisecond
			if all {
				h.mu.Lock()
				h.mirror.cleaning = false
				h.mu.Unlock()
				t.mirror.drop()
				// A rapid create/remove burst may fill the cleanup queue. Rebuild
				// only after both trusted helpers confirm their reset.
				_ = t.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
					_, err := evalPageJSON(ctx, c, "(()=>{if(globalThis.rrweb?.record?.takeFullSnapshot){rrweb.record.takeFullSnapshot();return true}return false})()")
					return err
				}))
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
