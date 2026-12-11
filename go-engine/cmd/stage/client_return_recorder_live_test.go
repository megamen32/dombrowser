package main

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

// A preparation can fail before a transferable snapshot exists. Its incomplete
// native rollback must remain owned until the same recorder/page resumes.
func TestClientReturnRetainsFailedRecorderRollback(t *testing.T) {
	chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	recorderPath := os.Getenv("RRWEB_BUNDLE")
	if recorderPath == "" {
		recorderPath = "../../../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs"
	}
	bundle, err := os.ReadFile(recorderPath)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte("<!doctype html><title>Retained recorder rollback</title><h1>Original source</h1>"), 1, 1, engine.WithStorageCodec(codec), engine.WithRecorder(bundle))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, sockets: make(chan struct{}, 4)}
	if err = s.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	opened := clientCall(s, "open", map[string]any{"url": engine.FixtureURL, "storageTransferVersion": 2}, clientTestSecret)
	var open struct {
		ID string `json:"session_id"`
	}
	if opened.Code != 200 || json.Unmarshal(opened.Body.Bytes(), &open) != nil || open.ID == "" {
		t.Fatalf("open HTTP %d: %s", opened.Code, opened.Body.String())
	}
	st := s.sessions[open.ID]
	tab := st.tabs[st.active]
	evaluate := func(code string) string {
		t.Helper()
		value, err := tab.Evaluate(code)
		if err != nil {
			t.Fatal(err)
		}
		return string(value)
	}
	until := time.Now().Add(5 * time.Second)
	for {
		if evaluate("Boolean(document.__dombrowserRecorderController?.('state').running)") == "true" && st.browser.PendingWrites() == 0 {
			break
		}
		if time.Now().After(until) {
			t.Fatal("owned recorder fixture did not become ready")
		}
		time.Sleep(20 * time.Millisecond)
	}
	evaluate(`globalThis.__rollbackHeap={kept:true};globalThis.__rollbackHeapOriginal=__rollbackHeap;
 globalThis.__rollbackNode=document.querySelector('h1');localStorage.setItem('rollback-source','kept');
 globalThis.__rollbackCleanupAttempts=0;globalThis.__allowRecorderCleanup=false;
 globalThis.__rollbackRemoveDescriptor=Object.getOwnPropertyDescriptor(window,'removeEventListener');
 const savedRemove=window.removeEventListener;
 window.removeEventListener=function(){const result=Reflect.apply(savedRemove,this,arguments);if(!__allowRecorderCleanup){__rollbackCleanupAttempts++;throw Error('held owned recorder cleanup')}return result};true`)
	reply := clientCall(s, "prepare-return", map[string]any{"session_id": open.ID, "storageTransferVersion": 2}, clientTestSecret)
	if reply.Code != 409 {
		t.Fatalf("failed native rollback was accepted HTTP %d: %s", reply.Code, reply.Body.String())
	}
	st.mu.Lock()
	pending := st.returning
	st.mu.Unlock()
	if pending == nil || !pending.resuming || pending.quiescence == nil || pending.Token != "" {
		t.Fatal("pre-capture failure lost its exact resume owner or issued a transferable ticket")
	}
	originalLease := pending.quiescence
	cancelled := clientCall(s, "cancel-return", map[string]any{"session_id": open.ID, "return_token": "no-ticket-was-issued"}, clientTestSecret)
	if cancelled.Code != 503 {
		t.Fatalf("unconfirmed native resume acknowledged cancellation HTTP %d: %s", cancelled.Code, cancelled.Body.String())
	}
	st.mu.Lock()
	retained := st.returning == pending && pending.quiescence == originalLease && pending.resuming
	st.mu.Unlock()
	if !retained || !st.browser.Alive() {
		t.Fatal("retry discarded the pending native source lease")
	}
	if evaluate("__rollbackCleanupAttempts>=2&&__rollbackHeap===__rollbackHeapOriginal&&document.querySelector('h1')===__rollbackNode&&localStorage.getItem('rollback-source')==='kept'") != "true" {
		t.Fatal("failed rollback replaced or changed original source")
	}
	evaluate(`__allowRecorderCleanup=true;if(__rollbackRemoveDescriptor)Object.defineProperty(window,'removeEventListener',__rollbackRemoveDescriptor);else delete window.removeEventListener;true`)
	status := clientCall(s, "status", map[string]any{"session_id": open.ID}, clientTestSecret)
	if status.Code != 200 {
		t.Fatalf("resume retry HTTP %d: %s", status.Code, status.Body.String())
	}
	st.mu.Lock()
	cleared := st.returning == nil
	st.mu.Unlock()
	if !cleared {
		t.Fatal("confirmed retry did not retire the exact pending resume handle")
	}
	if evaluate("(()=>{const r=document.__dombrowserRecorderController('state');return r.running&&!r.paused&&!r.failed&&__rollbackHeap===__rollbackHeapOriginal&&document.querySelector('h1')===__rollbackNode})()") != "true" {
		t.Fatal("same source recorder did not resume")
	}
	if evaluate("new Promise(resolve=>setTimeout(()=>resolve(true),0))") != "true" {
		t.Fatal("same source task queue remained frozen")
	}
	evaluate("document.querySelector('h1').textContent='Recorded after retained rollback';true")
	until = time.Now().Add(5 * time.Second)
	for {
		batch, err := tab.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(batch.Events)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "Recorded after retained rollback") {
			break
		}
		if time.Now().After(until) {
			t.Fatal("recovered recorder did not deliver native DOM mutation")
		}
		time.Sleep(25 * time.Millisecond)
	}
}
