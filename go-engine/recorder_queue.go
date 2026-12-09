package engine

import (
	"encoding/json"
	"sync"
)

// Keep expensive CSS rewriting out of Chromedp's synchronous event listener.
// The bounded queue is per tab; overflow invalidates the history and waits
// for a fresh full snapshot instead of delivering a corrupted delta stream.
type recorderQueue struct {
	mu       sync.Mutex
	pending  []rootRecord
	bytes    int
	revision uint64
	wake     chan struct{}
}

func (t *Tab) enqueueMirror(p rootRecord) {
	if t.ctx.Err() != nil {
		return
	}
	q := t.recorderQueue
	if q == nil {
		var h struct {
			Type int `json:"type"`
		}
		if json.Unmarshal([]byte(p.raw), &h) != nil {
			return
		}
		if h.Type == 2 {
			t.resetFrameRoot(p.raw, p.token)
		} else {
			t.mirror.add(p.raw)
		}
		return
	}
	q.mu.Lock()
	if len(p.raw) > maxHistoryBytes || q.bytes+len(p.raw) > 16*1024*1024 || len(q.pending) >= 256 {
		q.pending = nil
		q.bytes = 0
		q.revision++
		t.mirror.drop()
		q.mu.Unlock()
		return
	}
	q.pending = append(q.pending, p)
	q.bytes += len(p.raw)
	q.mu.Unlock()
	select {
	case q.wake <- struct{}{}:
	default:
	}
}
func (t *Tab) processMirror() {
	defer t.helperOwner.endWorker()
	q := t.recorderQueue
	resetIndex := true
	if t.rewriter != nil && t.helperOwner == nil {
		defer t.rewriter.release(t.helperResourceKey())
	}
	var base string
	var seen uint64
	for {
		select {
		case <-t.ctx.Done():
			return
		case <-q.wake:
		}
		for {
			q.mu.Lock()
			if len(q.pending) == 0 {
				q.mu.Unlock()
				break
			}
			packet := q.pending[0]
			q.pending[0] = rootRecord{}
			q.pending = q.pending[1:]
			q.bytes -= len(packet.raw)
			rev := q.revision
			q.mu.Unlock()
			if !t.frameCurrent(packet.doc) {
				continue
			}
			raw := packet.raw
			if rev != seen {
				resetIndex = true
				seen = rev
			}
			var head struct {
				Type *int `json:"type"`
				Data struct {
					Href string `json:"href"`
				} `json:"data"`
			}
			if json.Unmarshal([]byte(raw), &head) != nil || head.Type == nil {
				continue
			}
			if *head.Type == 4 {
				base = head.Data.Href
				resetIndex = true
			}
			if t.rewriter != nil && (*head.Type == 2 || *head.Type == 3) {
				var err error
				raw, err = t.rewriter.rewrite(t.ctx, raw, base, t.resourcePrefix(), t.helperResourceKey(), resetIndex)
				if err != nil {
					q.mu.Lock()
					if rev == q.revision {
						q.pending = nil
						q.bytes = 0
						q.revision++
						t.mirror.drop()
					}
					q.mu.Unlock()
					continue
				}
				resetIndex = false
			}
			q.mu.Lock()
			valid := rev == q.revision
			q.mu.Unlock()
			if valid && t.frameCurrent(packet.doc) {
				if *head.Type == 2 {
					t.resetFrameRoot(raw, packet.token)
				} else {
					t.mirror.add(raw)
				}
			}
		}
	}
}
