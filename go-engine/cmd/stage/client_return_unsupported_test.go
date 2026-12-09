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

func unsupportedReturnFixture(t *testing.T) (*engine.Engine, *stage, string, *session) {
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
	e, err := engine.New(ctx, chrome, []byte("<!doctype html><title>Explicit return consent</title>"), 2, 1,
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
		t.Fatal("fixture did not create both unsupported storage types and ordinary state")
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

type explicitReturnReply struct {
	Token string              `json:"return_token"`
	State engine.StorageState `json:"storageState"`
}

func explicitFixtureReturn(t *testing.T, s *stage, id string) explicitReturnReply {
	t.Helper()
	reply := clientCall(s, "prepare-return", map[string]any{"session_id": id, "discardUnsupportedStorage": true}, clientTestSecret)
	var prepared explicitReturnReply
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &prepared) != nil || prepared.Token == "" {
		t.Fatalf("explicit manual return was not prepared: HTTP %d %s", reply.Code, reply.Body.String())
	}
	if err := engine.ClientStorageTransferable(prepared.State); err != nil {
		t.Fatal("explicit transfer still contains unsupported state", err)
	}
	return prepared
}

func TestClientReturnUnsupportedStorageConsent(t *testing.T) {
	e, s, id, st := unsupportedReturnFixture(t)
	original := returnFixtureState(t, st)
	reply := clientCall(s, "prepare-return", map[string]any{"session_id": id}, clientTestSecret)
	if reply.Code != 409 {
		t.Fatalf("default return did not refuse unsupported state: HTTP %d", reply.Code)
	}
	assertReturnFixtureAlive(t, s, id, st, original)

	// A string or number cannot be mistaken for explicit boolean consent.
	for _, invalid := range []any{"true", 1} {
		reply = clientCall(s, "prepare-return", map[string]any{"session_id": id, "discardUnsupportedStorage": invalid}, clientTestSecret)
		if reply.Code != 400 {
			t.Errorf("malformed consent accepted: HTTP %d", reply.Code)
		}
	}
	reply = clientCall(s, "prepare-return", map[string]any{"session_id": id, "discardUnsupportedStorage": true, "idleMs": 1}, clientTestSecret)
	if reply.Code < 400 || reply.Code >= 500 {
		t.Fatalf("automatic return accepted manual data-loss consent: HTTP %d", reply.Code)
	}
	assertReturnFixtureAlive(t, s, id, st, original)

	prepared := explicitFixtureReturn(t, s, id)
	expected := engine.StorageState{Cookies: []engine.StorageCookie{}, Origins: append([]engine.StorageOrigin(nil), original.Origins...)}
	for _, cookie := range original.Cookies {
		if len(cookie.PartitionKey) == 0 {
			expected.Cookies = append(expected.Cookies, cookie)
		}
	}
	for i := range expected.Origins {
		expected.Origins[i].IndexedDB = nil
	}
	if !bytes.Equal(returnFixtureJSON(t, expected), returnFixtureJSON(t, prepared.State)) {
		t.Fatal("explicit transfer changed ordinary cookies/localStorage or retained unsupported state")
	}
	assertReturnFixtureAlive(t, s, id, st, original)

	// A pending explicit ticket must not let a default or idle caller inherit
	// consent merely because a prepared transfer already exists.
	for _, request := range []map[string]any{
		{"session_id": id},
		{"session_id": id, "discardUnsupportedStorage": false},
		{"session_id": id, "idleMs": 1},
		{"session_id": id, "idleMs": 1, "discardUnsupportedStorage": true},
	} {
		reply = clientCall(s, "prepare-return", request, clientTestSecret)
		if reply.Code < 400 || reply.Code >= 500 {
			t.Errorf("pending explicit ticket leaked to a different consent/idle mode: HTTP %d", reply.Code)
		}
	}
	assertReturnFixtureAlive(t, s, id, st, original)
	reply = clientCall(s, "cancel-return", map[string]any{"session_id": id, "return_token": prepared.Token}, clientTestSecret)
	if reply.Code != 200 || st.returning != nil {
		t.Fatal("cancel did not release the pending return ticket")
	}
	assertReturnFixtureAlive(t, s, id, st, original)
	reply = clientCall(s, "prepare-return", map[string]any{"session_id": id}, clientTestSecret)
	if reply.Code != 409 {
		t.Fatal("cancelled consent authorized a later default return")
	}

	prepared = explicitFixtureReturn(t, s, id)
	reply = clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": prepared.Token}, clientTestSecret)
	if reply.Code != 200 || !st.closed || st.browser.Alive() {
		t.Fatalf("explicit supported-state transfer did not close the old context: HTTP %d", reply.Code)
	}
	deadline := time.Now().Add(3 * time.Second)
	for e.BrowserRunning() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if e.BrowserRunning() {
		t.Fatal("successful explicit return kept idle Chromium running")
	}

	// Re-import the actual returned payload into a fresh browser context. This
	// proves regular state survives; the unsupported state was omitted only
	// after the explicit manual request.
	reply = clientCall(s, "open", map[string]any{"url": engine.FixtureURL, "mode": "dom", "storageState": prepared.State}, clientTestSecret)
	var reopened struct {
		ID string `json:"session_id"`
	}
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &reopened) != nil || reopened.ID == "" {
		t.Fatalf("reopen supported state: HTTP %d", reply.Code)
	}
	fresh := s.sessions[reopened.ID]
	actual := returnFixtureState(t, fresh)
	exactBeforeEmptyNormalization := bytes.Equal(returnFixtureJSON(t, expected), returnFixtureJSON(t, actual))
	if err := engine.ClientStorageTransferable(actual); err != nil {
		t.Fatal("reopened payload recreated unsupported state", err)
	}
	// The native codec exports indexedDB:[] for an empty origin, while the
	// explicitly filtered payload omits it. Compare their equivalent empty
	// representation only after proving no unsupported data was recreated.
	for i := range actual.Origins {
		if len(actual.Origins[i].IndexedDB) > 0 {
			t.Logf("native empty IndexedDB representation before comparison: %s", actual.Origins[i].IndexedDB)
		}
		actual.Origins[i].IndexedDB = nil
	}
	if !bytes.Equal(returnFixtureJSON(t, expected), returnFixtureJSON(t, actual)) {
		t.Fatal("regular cookies/localStorage did not survive the explicit return payload")
	}
	if !exactBeforeEmptyNormalization {
		t.Log("verified re-export differs only by empty IndexedDB representation; ordinary cookies/localStorage match exactly")
	}
	if raw, err := fresh.tabs[fresh.active].Evaluate("localStorage.getItem('supported-marker')==='kept'&&document.cookie.includes('supported_cookie=kept')"); err != nil || raw != "true" {
		t.Fatal("read returned ordinary state", err)
	}
	reply = clientCall(s, "expire", map[string]any{"session_id": reopened.ID}, clientTestSecret)
	if reply.Code != 200 || fresh.browser.Alive() {
		t.Fatal("owned reopened context did not close")
	}
}

func TestClientReturnUnsupportedStorageDrift(t *testing.T) {
	for name, mutation := range map[string]string{
		"indexeddb":          "new Promise((resolve,reject)=>{const r=indexedDB.open('return-unsupported',1);r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result,tx=db.transaction('records','readwrite');tx.objectStore('records').put({id:'retained',revision:2});tx.oncomplete=()=>{db.close();resolve(true)};tx.onerror=()=>reject(tx.error)}})",
		"partitioned_cookie": "document.cookie='partitioned_cookie=changed; Path=/; Secure; SameSite=None; Partitioned';true",
	} {
		t.Run(name, func(t *testing.T) {
			_, s, id, st := unsupportedReturnFixture(t)
			original := returnFixtureState(t, st)
			prepared := explicitFixtureReturn(t, s, id)
			if _, err := st.tabs[st.active].Evaluate(mutation); err != nil {
				t.Fatal("simulate autonomous unsupported-state mutation", err)
			}
			changed := returnFixtureState(t, st)
			if bytes.Equal(returnFixtureJSON(t, original), returnFixtureJSON(t, changed)) {
				t.Fatal("fixture did not mutate the full original state")
			}
			reply := clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": prepared.Token}, clientTestSecret)
			if reply.Code != 409 || !strings.Contains(reply.Body.String(), "storage changed during transfer") {
				t.Fatalf("unsupported-data mutation did not reject commit: HTTP %d %s", reply.Code, reply.Body.String())
			}
			assertReturnFixtureAlive(t, s, id, st, changed)
			if st.returning != nil {
				t.Fatal("failed commit kept its outdated ticket")
			}
		})
	}
}
