package engine

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/chromedp/chromedp"
)

const mirrorBinding = "__dombrowserRecord"
const maxHistoryBytes = 16_000_000
const maxHistoryEvents = 2048
const recorderInit = `
;(()=>{
 const recordedDocument=document, key='__dombrowserRecorderController';
 const descriptor=Object.getOwnPropertyDescriptor, define=Object.defineProperty, apply=Reflect.apply;
 if(descriptor(recordedDocument,key))return;
 const add=EventTarget.prototype.addEventListener, remove=EventTarget.prototype.removeEventListener;
 const ready=descriptor(Document.prototype,'readyState').get;
 const record=rrweb.record, recordReceiver=rrweb, stringify=JSON.stringify;
 const randomUUID=globalThis.crypto?.randomUUID, cryptoReceiver=globalThis.crypto;
 const random=Math.random, now=Date.now;
 let token='', binding, stopRecorder=null, paused=false, busy=false, failed=false;
 let ownsRecorder=true;
 if(window.top!==window){
  // rrweb probes native prototypes with blank iframes. In an opaque sandbox
  // each probe would start its own recorder and recursively create more probes.
  if(!globalThis.__dombrowserFrameDOM||location.href==='about:blank')ownsRecorder=false;
  else{try{if(window.parent.document)ownsRecorder=false}catch{}}
 }
 function epoch(){
  token=randomUUID?apply(randomUUID,cryptoReceiver,[]):random().toString(36)+now().toString(36);
  binding=globalThis.__dombrowserRecord;
  globalThis.__dombrowserContextToken=token;
  if(ownsRecorder){globalThis.__mirrorDocumentId=token;globalThis.__mirrorEmit=emit;}
  apply(binding,globalThis,[stringify({contextToken:token})]);
 }
 function emit(event){apply(binding,globalThis,[stringify({event,token})]);}
 const config={emit,maskInputOptions:{password:true},recordCanvas:false,recordCrossOriginIframes:false,
  inlineStylesheet:true,inlineImages:false,recordAfter:'DOMContentLoaded',
  sampling:{mousemove:false,mouseInteraction:false,scroll:40,input:'all'}};
 function start(){
  if(document!==recordedDocument||paused||busy||stopRecorder||!ownsRecorder)return;
  if(apply(ready,recordedDocument,[])==='loading')return;
  apply(remove,recordedDocument,['readystatechange',start]);
  busy=true;
  try{
   const next=apply(record,recordReceiver,[config]);
   if(typeof next!=='function')throw Error('owned recorder did not start');
   stopRecorder=next;failed=false;
  }catch(error){failed=true;throw error}finally{busy=false}
 }
 function pause(){
  paused=true;
  apply(remove,recordedDocument,['readystatechange',start]);
  if(stopRecorder){
   busy=true;
   try{apply(stopRecorder,undefined,[]);stopRecorder=null;failed=false}
   catch(error){failed=true;throw error}finally{busy=false}
  }
 }
 function resume(){
  if(failed&&stopRecorder)pause();
  paused=false;
  apply(add,recordedDocument,['readystatechange',start]);
  start();
 }
 function control(action){
  if(document!==recordedDocument)return {version:1,sameDocument:false};
  if(!busy){
   if(action==='pause')pause();
   else if(action==='resume')resume();
   else if(action==='rebind'){pause();epoch();resume();}
  }
  return {version:1,sameDocument:true,owned:ownsRecorder,running:!!stopRecorder,paused,busy,failed,ready:apply(ready,recordedDocument,[])};
 }
 define(recordedDocument,key,{value:control,writable:false,configurable:false,enumerable:false});
 globalThis.__dombrowserRecorderDocument=recordedDocument;
 globalThis.__dombrowserRecorderInstalled=true;
 globalThis.__dombrowserStopRecorder=()=>control('pause');
 epoch();
 if(ownsRecorder){apply(add,recordedDocument,['readystatechange',start]);start();}
})();`

type Option func(*Engine) error

// WithRecorder installs the same pinned rrweb browser bundle as the Node engine.
// The injected code runs on the target, not in the Go HTTP process.
func WithRecorder(bundle []byte) Option {
	return func(e *Engine) error {
		if len(bundle) == 0 || len(bundle) > 2*1024*1024 {
			return errors.New("invalid rrweb bundle")
		}
		e.recorder = "if(typeof globalThis.__dombrowserRecord==='function'&&!Object.getOwnPropertyDescriptor(document,'" + recorderControllerProperty + "')){\n" + string(bundle) + "\n" + recorderInit + "\n}"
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

// MirrorBatch separates the delivered cursor from the available history count.
// Cursor advances only past Events. Total is metadata and does not decode history.
type MirrorBatch struct {
	Generation uint64            `json:"generation"`
	Cursor     int               `json:"cursor"`
	Total      int               `json:"total"`
	Reset      bool              `json:"reset"`
	Ready      bool              `json:"ready"`
	More       bool              `json:"more"`
	Events     []json.RawMessage `json:"events"`
}

// HistoryStats accounts for logical replay data and the compact retained payload.
// StoredBytes excludes transient wire batches and the shared compressor scratch.
type HistoryStats struct {
	Events       int  `json:"events"`
	LogicalBytes int  `json:"logical_bytes"`
	StoredBytes  int  `json:"stored_bytes"`
	Ready        bool `json:"ready"`
}

type historyEvent struct {
	data       []byte
	logical    int
	compressed bool
}

// A compressor is shared between histories, not retained per tab. Resetting its
// destination before pooling prevents its output buffer from remaining live.
var historyCompressors = sync.Pool{New: func() any {
	z, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
	return z
}}

func compactHistoryEvent(raw []byte) historyEvent {
	event := historyEvent{logical: len(raw)}
	if len(raw) >= 4096 {
		var out bytes.Buffer
		z := historyCompressors.Get().(*gzip.Writer)
		z.Reset(&out)
		_, writeErr := z.Write(raw)
		closeErr := z.Close()
		z.Reset(io.Discard)
		historyCompressors.Put(z)
		if writeErr == nil && closeErr == nil && out.Len() < len(raw) {
			// Copy into an exact-size slice; never retain the growable buffer.
			event.data = make([]byte, out.Len())
			copy(event.data, out.Bytes())
			event.compressed = true
			return event
		}
	}
	event.data = make([]byte, len(raw))
	copy(event.data, raw)
	return event
}

func (e historyEvent) decode() (json.RawMessage, error) {
	if !e.compressed {
		raw := make(json.RawMessage, len(e.data))
		copy(raw, e.data)
		return raw, nil
	}
	if e.logical < 0 || e.logical > maxHistoryBytes {
		return nil, errors.New("invalid history event size")
	}
	r, err := gzip.NewReader(bytes.NewReader(e.data))
	if err != nil {
		return nil, err
	}
	defer r.Close()
	// Allocate only the recorded logical size and verify both its length and
	// checksum. A corrupt entry must reset the stream, never skip a mutation.
	raw := make(json.RawMessage, e.logical)
	if _, err := io.ReadFull(r, raw); err != nil {
		return nil, err
	}
	var extra [1]byte
	if n, err := io.ReadFull(r, extra[:]); n != 0 || err != io.EOF {
		return nil, errors.New("invalid compressed history event")
	}
	return raw, nil
}

type history struct {
	mu          sync.Mutex
	generation  uint64
	meta        historyEvent
	events      []historyEvent
	bytes       int
	storedBytes int
	ready       bool
	closed      bool
	changed     chan struct{}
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
	h.storedBytes = 0
	h.ready = false
}

func (h *history) drop() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.invalidate()
	h.meta = historyEvent{}
}

func (h *history) close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.closed = true
	h.invalidate()
	h.meta = historyEvent{}
}

func (h *history) append(event historyEvent) {
	h.events = append(h.events, event)
	h.bytes += event.logical
	h.storedBytes += len(event.data)
}

func (h *history) add(payload string) {
	if len(payload) > maxHistoryBytes {
		// Dropping one delta while keeping the rest would corrupt replay.
		h.drop()
		return
	}
	var head struct {
		Type *int `json:"type"`
	}
	raw := []byte(payload)
	if json.Unmarshal(raw, &head) != nil || head.Type == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	defer h.notify()
	switch *head.Type {
	case 4:
		h.invalidate()
		h.meta = compactHistoryEvent(raw)
	case 2:
		h.invalidate()
		if h.meta.data != nil {
			h.append(h.meta)
		}
		h.append(compactHistoryEvent(raw))
		h.ready = true
	case 3, 5, 6:
		if !h.ready {
			return
		}
		// Check the logical cap before spending work on compression.
		if h.bytes+len(raw) > maxHistoryBytes || len(h.events) >= maxHistoryEvents {
			h.invalidate()
			return
		}
		h.append(compactHistoryEvent(raw))
	default:
		return
	}
	if h.bytes > maxHistoryBytes || len(h.events) > maxHistoryEvents {
		h.invalidate()
	}
}

func (h *history) status() MirrorBatch {
	h.mu.Lock()
	defer h.mu.Unlock()
	return MirrorBatch{Generation: h.generation, Cursor: len(h.events), Total: len(h.events), Ready: h.ready}
}

func (h *history) stats() HistoryStats {
	h.mu.Lock()
	defer h.mu.Unlock()
	stored := h.storedBytes
	if !h.ready {
		// While waiting for a full snapshot, metadata is held separately.
		stored += len(h.meta.data)
	}
	return HistoryStats{Events: len(h.events), LogicalBytes: h.bytes, StoredBytes: stored, Ready: h.ready}
}

func (h *history) read(generation uint64, cursor int) MirrorBatch {
	return h.readLimit(generation, cursor, maxHistoryBytes)
}

func (h *history) readLimit(generation uint64, cursor, maxBytes int) MirrorBatch {
	h.mu.Lock()
	reset := generation != h.generation || cursor < 0 || cursor > len(h.events)
	if reset {
		cursor = 0
	}
	start := cursor
	size := 0
	for cursor < len(h.events) {
		next := h.events[cursor]
		// A single event may exceed the wire budget. It is still bounded by
		// maxHistoryBytes and must be delivered atomically to make progress.
		if cursor > start && size+next.logical > maxBytes {
			break
		}
		size += next.logical
		cursor++
	}
	batch := MirrorBatch{Generation: h.generation, Cursor: cursor, Total: len(h.events),
		Reset: reset, Ready: h.ready, More: cursor < len(h.events)}
	entries := append([]historyEvent(nil), h.events[start:cursor]...)
	h.mu.Unlock()

	// Decode only this wire batch. Entries are immutable, so snapshotting their
	// slice headers lets the recorder append without waiting for decompression.
	batch.Events = make([]json.RawMessage, 0, len(entries))
	for _, entry := range entries {
		raw, err := entry.decode()
		if err != nil {
			h.mu.Lock()
			if h.generation == batch.Generation {
				h.invalidate()
			}
			batch = MirrorBatch{Generation: h.generation, Total: len(h.events), Reset: true}
			h.mu.Unlock()
			return batch
		}
		batch.Events = append(batch.Events, raw)
	}
	return batch
}

// Mirror preserves the original whole-history API. HTTP transports should use
// MirrorStatus and MirrorLimit to avoid decoding events that will not be sent.
func (t *Tab) Mirror(generation uint64, cursor int) (MirrorBatch, error) {
	return t.MirrorLimit(generation, cursor, maxHistoryBytes)
}

// MirrorLimit decodes at most maxBytes logical bytes, except for one indivisible
// oversized event (at most 16 MB). More and Cursor allow lossless continuation.
func (t *Tab) MirrorLimit(generation uint64, cursor, maxBytes int) (MirrorBatch, error) {
	if maxBytes <= 0 {
		return MirrorBatch{}, errors.New("mirror batch size must be positive")
	}
	if maxBytes > maxHistoryBytes {
		maxBytes = maxHistoryBytes
	}
	return t.readMirror(func() MirrorBatch { return t.mirror.readLimit(generation, cursor, maxBytes) })
}

// MirrorStatus reads generation, ready state and Total without decoding events.
// It keeps the same bounded full-snapshot recovery behavior as Mirror.
func (t *Tab) MirrorStatus() (MirrorBatch, error) {
	return t.readMirror(t.mirror.status)
}

func (t *Tab) MirrorStats() HistoryStats { return t.mirror.stats() }

func (t *Tab) readMirror(read func() MirrorBatch) (MirrorBatch, error) {
	var result MirrorBatch
	if t.session.public && t.rewriter == nil {
		return result, errors.New("public DOM requires the generated resource rewriter")
	}
	err := t.withTab(func() error {
		result = read()
		if !result.Ready && t.session.engine.recorder != "" && time.Since(t.lastRefresh) > time.Second {
			t.lastRefresh = time.Now()
			// An overflow or invalid entry must be replaced with a fresh snapshot.
			ctx, cancel := context.WithTimeout(t.ctx, time.Second)
			defer cancel()
			_, _ = chromedp.Run(ctx, chromedp.Evaluate[bool]("Boolean(globalThis.rrweb?.record?.takeFullSnapshot?.())"))
			result = read()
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

// Initial popup about:blank can keep its Window while Chromium replaces the
// Document. New-document injection then leaves the old recorder attached.
// Rechecking at DOMContentLoaded is idempotent for ordinary navigations.
func (t *Tab) ensureRecorderDocument(ref *frameTarget) {
	if t.session.engine.recorder == "" || (t.session.public && t.rewriter == nil) {
		return
	}
	ctx, cancel := context.WithTimeout(ref.ctx, timeout)
	defer cancel()
	select {
	case <-ctx.Done():
		return
	case <-ref.ready:
	}
	if ref.client == nil {
		return
	}
	// The compatibility marker may be a guest getter. Serialize the entire
	// native operation with preparation, then keep it outside any retained
	// source lease. Waiting for target readiness above must not hold Session.mu.
	s := t.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.contextClosed() || s.pages == nil {
		return
	}
	s.pages.mu.Lock()
	paused := s.pages.storageLeases[s.id] != nil
	s.pages.mu.Unlock()
	if paused {
		return
	}
	current, err := chromedp.Evaluate[bool]("globalThis.__dombrowserRecorderDocument===document")(ctx, ref.client)
	if err != nil || current {
		return
	}
	script := t.session.engine.recorder
	if len(t.session.engine.frameSource) > 0 {
		script = "globalThis.__dombrowserFrameDOM=true;\n" + script
	}
	_ = t.evaluateRecorder(ctx, ref.client, script)
}
