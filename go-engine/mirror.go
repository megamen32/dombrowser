package engine

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/chromedp/chromedp"
)

const mirrorBinding = "__dombrowserRecord"
const maxHistoryBytes = 16_000_000
const maxHistoryEvents = 2048
const recorderInit = `
;(()=>{
 if(window.top!==window)return;
 // The preview has bounded explicitly-created tabs. Popups are not yet supported.
 document.addEventListener('click',event=>{
  if(event.target?.closest?.('a[target="_blank"]'))event.preventDefault();
 },true);
 const start=()=>{
  if(document.readyState==='loading')return;
  document.removeEventListener('readystatechange',start);
  rrweb.record({emit:e=>globalThis.__dombrowserRecord(JSON.stringify(e)),
    maskInputOptions:{password:true},recordCanvas:false,recordCrossOriginIframes:false,
    inlineStylesheet:true,inlineImages:false,recordAfter:'DOMContentLoaded',
    sampling:{mousemove:false,mouseInteraction:false,scroll:40,input:'all'}});
 };
 document.addEventListener('readystatechange',start);start();
})();`

type Option func(*Engine) error

// WithRecorder installs the same pinned rrweb browser bundle as the Node engine.
// The injected code runs on the target, not in the Go HTTP process.
func WithRecorder(bundle []byte) Option {
	return func(e *Engine) error {
		if len(bundle) == 0 || len(bundle) > 2*1024*1024 {
			return errors.New("invalid rrweb bundle")
		}
		e.recorder = string(bundle) + "\n" + recorderInit
		return nil
	}
}

func WithNextFixture(body []byte) Option {
	return func(e *Engine) error {
		if len(body) == 0 {
			return errors.New("empty next fixture")
		}
		e.fixtures[NextURL] = append([]byte(nil), body...)
		return nil
	}
}

type MirrorBatch struct {
	Generation uint64            `json:"generation"`
	Cursor     int               `json:"cursor"`
	Reset      bool              `json:"reset"`
	Ready      bool              `json:"ready"`
	Events     []json.RawMessage `json:"events"`
}

type history struct {
	mu         sync.Mutex
	generation uint64
	meta       json.RawMessage
	events     []json.RawMessage
	bytes      int
	ready      bool
	changed    chan struct{}
}

func (h *history) notify() {
	if h.changed != nil {
		close(h.changed)
	}
	h.changed = make(chan struct{})
}

func (h *history) invalidate() {
	h.notify()
	h.generation++
	h.events = nil
	h.bytes = 0
	h.ready = false
}

func (h *history) drop() { h.mu.Lock(); defer h.mu.Unlock(); h.invalidate(); h.meta = nil }

func (h *history) add(payload string) {
	if len(payload) > maxHistoryBytes {
		return
	}
	var head struct {
		Type *int `json:"type"`
	}
	raw := json.RawMessage(payload)
	if json.Unmarshal(raw, &head) != nil || head.Type == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	defer h.notify()
	switch *head.Type {
	case 4:
		h.meta = raw
		h.invalidate()
	case 2:
		h.invalidate()
		if h.meta != nil {
			h.events = append(h.events, h.meta)
			h.bytes = len(h.meta)
		}
		h.events = append(h.events, raw)
		h.bytes += len(raw)
		h.ready = true
	case 3, 5, 6:
		if !h.ready {
			return
		}
		h.events = append(h.events, raw)
		h.bytes += len(raw)
	default:
		return
	}
	if h.bytes > maxHistoryBytes || len(h.events) > maxHistoryEvents {
		h.invalidate()
	}
}

func (h *history) read(generation uint64, cursor int) MirrorBatch {
	h.mu.Lock()
	defer h.mu.Unlock()
	reset := generation != h.generation || cursor < 0 || cursor > len(h.events)
	if reset {
		cursor = 0
	}
	return MirrorBatch{Generation: h.generation, Cursor: len(h.events), Reset: reset, Ready: h.ready,
		Events: append(make([]json.RawMessage, 0, len(h.events)-cursor), h.events[cursor:]...)}
}

func (t *Tab) Mirror(generation uint64, cursor int) (MirrorBatch, error) {
	var result MirrorBatch
	if t.session.public && t.session.engine.rewriter == nil {
		return result, errors.New("public DOM requires the generated resource rewriter")
	}
	err := t.withTab(func() error {
		result = t.mirror.read(generation, cursor)
		if !result.Ready && t.session.engine.recorder != "" && time.Since(t.lastRefresh) > time.Second {
			t.lastRefresh = time.Now()
			// A bounded history that overflows must be replaced with a fresh full snapshot.
			ctx, cancel := context.WithTimeout(t.ctx, time.Second)
			defer cancel()
			_, _ = chromedp.Run(ctx, chromedp.Evaluate[bool]("Boolean(globalThis.rrweb?.record?.takeFullSnapshot?.())"))
			result = t.mirror.read(generation, cursor)
		}
		return nil
	})
	return result, err
}

func (t *Tab) MirrorSignal() <-chan struct{} {
	h := &t.mirror
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.changed == nil {
		h.changed = make(chan struct{})
	}
	return h.changed
}
func (t *Tab) MirrorGeneration() uint64 {
	h := &t.mirror
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.generation
}
