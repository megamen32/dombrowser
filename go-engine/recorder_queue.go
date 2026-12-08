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
	pending  []string
	bytes    int
	revision uint64
	wake     chan struct{}
}

func (t *Tab) enqueueMirror(payload string) {
	q := t.recorderQueue
	if q == nil {
		t.mirror.add(payload)
		return
	}
	q.mu.Lock()
	if len(payload) > maxHistoryBytes || q.bytes+len(payload) > 16*1024*1024 || len(q.pending) >= 256 {
		q.pending = nil
		q.bytes = 0
		q.revision++
		t.mirror.drop()
		q.mu.Unlock()
		return
	}
	q.pending = append(q.pending, payload)
	q.bytes += len(payload)
	q.mu.Unlock()
	select {
	case q.wake <- struct{}{}:
	default:
	}
}
func (t *Tab) processMirror() {
	q := t.recorderQueue
	resetIndex := true
	defer t.session.engine.rewriter.release(t.resourceToken)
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
			raw := q.pending[0]
			q.pending[0] = ""
			q.pending = q.pending[1:]
			q.bytes -= len(raw)
			rev := q.revision
			q.mu.Unlock()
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
			if *head.Type == 2 || *head.Type == 3 {
				var err error
				raw, err = t.session.engine.rewriter.rewrite(t.ctx, raw, base, t.resourcePrefix(), t.resourceToken, resetIndex)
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
			if rev == q.revision {
				t.mirror.add(raw)
			}
			q.mu.Unlock()
		}
	}
}
