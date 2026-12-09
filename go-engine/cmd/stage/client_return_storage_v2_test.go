package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func storageReturnFixture(t *testing.T) (*engine.Engine, *stage, string, *session) {
	t.Helper()
	chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	t.Cleanup(cancel)
	e, err := engine.New(ctx, chrome, []byte("<!doctype html><title>Versioned storage return</title>"), 2, 1,
		engine.WithStorageCodec(codec), engine.WithBrowserIdleTimeout(20*time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { e.Close() })
	s := &stage{engine: e, sessions: map[string]*session{}}
	if err = s.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.shutdownSessions)
	reply := clientCall(s, "open", map[string]any{"url": engine.FixtureURL, "mode": "dom"}, clientTestSecret)
	var opened struct {
		ID string `json:"session_id"`
	}
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &opened) != nil || opened.ID == "" {
		t.Fatalf("fixture open: HTTP %d", reply.Code)
	}
	s.mu.Lock()
	st := s.sessions[opened.ID]
	s.mu.Unlock()
	tab := st.tabs[st.active]
	_, err = tab.Evaluate("(()=>{localStorage.setItem('supported-marker','kept');document.cookie='supported_cookie=kept; Path=/; Secure; SameSite=Lax';document.cookie='partitioned_cookie=kept; Path=/; Secure; SameSite=None; Partitioned';return new Promise((resolve,reject)=>{const r=indexedDB.open('return-unsupported',1);r.onupgradeneeded=()=>r.result.createObjectStore('records',{keyPath:'id'});r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result,tx=db.transaction('records','readwrite');tx.objectStore('records').put({id:'retained',revision:1});tx.oncomplete=()=>{db.close();resolve(true)};tx.onerror=()=>reject(tx.error)}})})()")
	if err != nil {
		t.Fatal("seed real mixed browser state", err)
	}
	state := returnFixtureState(t, st)
	hasIDB, hasPartitioned, hasOrdinary := false, false, false
	for _, origin := range state.Origins {
		hasIDB = hasIDB || (len(origin.IndexedDB) > 0 && string(origin.IndexedDB) != "[]")
	}
	for _, cookie := range state.Cookies {
		hasPartitioned = hasPartitioned || len(cookie.PartitionKey) > 0
		hasOrdinary = hasOrdinary || cookie.Name == "supported_cookie"
	}
	if !hasIDB || !hasPartitioned || !hasOrdinary {
		t.Fatal("fixture did not create IndexedDB, partitioned cookies and ordinary state")
	}
	return e, s, opened.ID, st
}

func returnFixtureState(t *testing.T, st *session) engine.StorageState {
	t.Helper()
	state, err := st.browser.StorageState()
	if err != nil {
		t.Fatal("export fixture storage", err)
	}
	return state
}

func returnFixtureJSON(t *testing.T, state engine.StorageState) []byte {
	t.Helper()
	raw, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func assertReturnFixtureAlive(t *testing.T, s *stage, id string, st *session, expected engine.StorageState) {
	t.Helper()
	s.mu.Lock()
	registered := s.sessions[id] == st
	s.mu.Unlock()
	if !registered || st.closed || !st.browser.Alive() {
		t.Fatal("rejected/cancelled return closed or deregistered its live server session")
	}
	if !bytes.Equal(returnFixtureJSON(t, expected), returnFixtureJSON(t, returnFixtureState(t, st))) {
		t.Fatal("rejected/cancelled return changed the original browser data")
	}
}

type versionedReturnReply struct {
	Token string              `json:"return_token"`
	State engine.StorageState `json:"storageState"`
}

func prepareVersionedFixtureReturn(t *testing.T, s *stage, id string) versionedReturnReply {
	t.Helper()
	reply := clientCall(s, "prepare-return", map[string]any{"session_id": id, "storageTransferVersion": 2}, clientTestSecret)
	var prepared versionedReturnReply
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &prepared) != nil || prepared.Token == "" {
		t.Fatalf("versioned full return was not prepared: HTTP %d %s", reply.Code, reply.Body.String())
	}
	if prepared.State.StorageVersion != engine.StorageTransferVersion || engine.ClientStorageTransferable(prepared.State) == nil {
		t.Fatal("versioned transfer did not retain the rich state")
	}
	return prepared
}

func TestClientReturnStorageV2Negotiation(t *testing.T) {
	e, s, id, st := storageReturnFixture(t)
	original := returnFixtureState(t, st)
	reply := clientCall(s, "prepare-return", map[string]any{"session_id": id}, clientTestSecret)
	if reply.Code != 409 {
		t.Fatalf("unnegotiated adapter accepted rich state: HTTP %d", reply.Code)
	}
	assertReturnFixtureAlive(t, s, id, st, original)
	for _, invalid := range []any{"2", true, 1, 3} {
		reply = clientCall(s, "prepare-return", map[string]any{"session_id": id, "storageTransferVersion": invalid}, clientTestSecret)
		if reply.Code != 400 {
			t.Errorf("malformed/unsupported codec version accepted: HTTP %d", reply.Code)
		}
	}
	reply = clientCall(s, "prepare-return", map[string]any{"session_id": id, "discardUnsupportedStorage": true}, clientTestSecret)
	if reply.Code != 400 {
		t.Fatal("obsolete discard flag was accepted")
	}
	assertReturnFixtureAlive(t, s, id, st, original)
	prepared := prepareVersionedFixtureReturn(t, s, id)
	if !bytes.Equal(returnFixtureJSON(t, original), returnFixtureJSON(t, prepared.State)) {
		t.Fatal("v2 preparation changed or omitted actual IndexedDB, partitioned cookies or ordinary state")
	}
	assertReturnFixtureAlive(t, s, id, st, original)
	for _, request := range []map[string]any{
		{"session_id": id},
		{"session_id": id, "idleMs": 1},
		{"session_id": id, "idleMs": 1, "storageTransferVersion": 2},
	} {
		reply = clientCall(s, "prepare-return", request, clientTestSecret)
		if reply.Code != 409 {
			t.Errorf("pending v2 ticket leaked to another version/idle mode: HTTP %d", reply.Code)
		}
	}
	again := prepareVersionedFixtureReturn(t, s, id)
	if again.Token != prepared.Token || !bytes.Equal(returnFixtureJSON(t, again.State), returnFixtureJSON(t, prepared.State)) {
		t.Fatal("repeated v2 preparation did not retain the exact token and full state")
	}
	reply = clientCall(s, "cancel-return", map[string]any{"session_id": id, "return_token": prepared.Token}, clientTestSecret)
	if reply.Code != 200 || st.returning != nil {
		t.Fatal("cancel did not release a pre-commit ticket")
	}
	assertReturnFixtureAlive(t, s, id, st, original)
	reply = clientCall(s, "prepare-return", map[string]any{"session_id": id}, clientTestSecret)
	if reply.Code != 409 {
		t.Fatal("cancelled negotiation authorized a legacy return")
	}

	// The same versioned representation is safe for idle preparation. Ownership
	// remains native until the staged client has restored and acknowledged it.
	st.mu.Lock()
	st.last = time.Now().Add(-time.Second)
	st.mu.Unlock()
	reply = clientCall(s, "prepare-return", map[string]any{"session_id": id, "idleMs": 1, "storageTransferVersion": 2}, clientTestSecret)
	var idle versionedReturnReply
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &idle) != nil || idle.Token == "" {
		t.Fatalf("v2 idle preparation rejected preserved rich state: HTTP %d %s", reply.Code, reply.Body.String())
	}
	if !bytes.Equal(returnFixtureJSON(t, original), returnFixtureJSON(t, idle.State)) {
		t.Fatal("idle v2 payload omitted data")
	}
	assertReturnFixtureAlive(t, s, id, st, original)
	reply = clientCall(s, "cancel-return", map[string]any{"session_id": id, "return_token": idle.Token}, clientTestSecret)
	if reply.Code != 200 {
		t.Fatal("idle preparation could not be cancelled before commit")
	}
	prepared = prepareVersionedFixtureReturn(t, s, id)
	reply = clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": prepared.Token}, clientTestSecret)
	if reply.Code != 200 || !st.closed || st.browser.Alive() {
		t.Fatalf("v2 committed return did not close: HTTP %d", reply.Code)
	}
	deadline := time.Now().Add(3 * time.Second)
	for e.BrowserRunning() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if e.BrowserRunning() {
		t.Fatal("committed return retained idle Chromium")
	}
	reply = clientCall(s, "open", map[string]any{"url": engine.FixtureURL, "mode": "dom", "storageTransferVersion": 2, "storageState": prepared.State}, clientTestSecret)
	var reopened struct {
		ID string `json:"session_id"`
	}
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &reopened) != nil || reopened.ID == "" {
		t.Fatalf("reopen full v2 state: HTTP %d", reply.Code)
	}
	fresh := s.sessions[reopened.ID]
	if !bytes.Equal(returnFixtureJSON(t, original), returnFixtureJSON(t, returnFixtureState(t, fresh))) {
		t.Fatal("full IndexedDB/cookie/localStorage snapshot changed on native reimport")
	}
	raw, err := fresh.tabs[fresh.active].Evaluate(`(async()=>{
 const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('return-unsupported');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
 const tx=db.transaction('records','readonly'),record=await new Promise((resolve,reject)=>{const r=tx.objectStore('records').get('retained');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});db.close();
 return record.revision===1&&localStorage.getItem('supported-marker')==='kept'&&document.cookie.includes('supported_cookie=kept')&&document.cookie.includes('partitioned_cookie=kept');
 })()`)
	if err != nil || raw != "true" {
		t.Fatal("actual reopened page did not read full transferred state", err)
	}
	reply = clientCall(s, "expire", map[string]any{"session_id": reopened.ID}, clientTestSecret)
	if reply.Code != 200 || fresh.browser.Alive() {
		t.Fatal("owned reopened context did not close")
	}
}

func TestClientReturnStorageV2Drift(t *testing.T) {
	for name, mutation := range map[string]string{
		"indexeddb":          "new Promise((resolve,reject)=>{const r=indexedDB.open('return-unsupported',1);r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result,tx=db.transaction('records','readwrite');tx.objectStore('records').put({id:'retained',revision:2});tx.oncomplete=()=>{db.close();resolve(true)};tx.onerror=()=>reject(tx.error)}})",
		"partitioned_cookie": "document.cookie='partitioned_cookie=changed; Path=/; Secure; SameSite=None; Partitioned';true",
	} {
		t.Run(name, func(t *testing.T) {
			_, s, id, st := storageReturnFixture(t)
			original := returnFixtureState(t, st)
			prepared := prepareVersionedFixtureReturn(t, s, id)
			if _, err := st.tabs[st.active].Evaluate(mutation); err != nil {
				t.Fatal("simulate autonomous rich-state mutation", err)
			}
			changed := returnFixtureState(t, st)
			if bytes.Equal(returnFixtureJSON(t, original), returnFixtureJSON(t, changed)) {
				t.Fatal("fixture did not mutate the full original state")
			}
			reply := clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": prepared.Token}, clientTestSecret)
			if reply.Code != 409 || !strings.Contains(reply.Body.String(), "storage changed during transfer") {
				t.Fatalf("rich-state mutation did not reject commit: HTTP %d %s", reply.Code, reply.Body.String())
			}
			assertReturnFixtureAlive(t, s, id, st, changed)
			if st.returning != nil {
				t.Fatal("failed commit kept its outdated ticket")
			}
		})
	}
}
