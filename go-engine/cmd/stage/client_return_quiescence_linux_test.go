//go:build linux

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	engine "github.com/megamen32/dombrowser/go-engine"
)

// This gate holds the final export helper's close, after its real IDB read and
// before commit-return can close the source. It never rewrites storage results.
type returnSnapshotGate struct {
	armed         atomic.Bool
	entered       chan struct{}
	release       chan struct{}
	enterOnce     sync.Once
	releaseOnce   sync.Once
	mu            sync.Mutex
	endpoint      string
	up            *websocket.Conn
	writeMu       sync.Mutex
	cookieArmed   atomic.Bool
	cookieEntered chan struct{}
	cookieOnce    sync.Once
	cookieKind    int
	cookieData    []byte
}

func (g *returnSnapshotGate) unblock() {
	g.releaseOnce.Do(func() { close(g.release) })
	_ = g.releaseCookie()
}
func (g *returnSnapshotGate) writeUp(kind int, data []byte) error {
	g.writeMu.Lock()
	defer g.writeMu.Unlock()
	return g.up.WriteMessage(kind, data)
}
func (g *returnSnapshotGate) releaseCookie() error {
	g.mu.Lock()
	kind, data := g.cookieKind, g.cookieData
	g.cookieData = nil
	g.mu.Unlock()
	if data == nil {
		return nil
	}
	return g.writeUp(kind, data)
}
func (g *returnSnapshotGate) serve(w http.ResponseWriter, r *http.Request) {
	endpoint := r.URL.Query().Get("upstream")
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "ws" || u.Hostname() != "127.0.0.1" || !strings.HasPrefix(u.Path, "/devtools/browser/") {
		http.Error(w, "invalid owned endpoint", 400)
		return
	}
	up, _, err := (&websocket.Dialer{HandshakeTimeout: 5 * time.Second}).DialContext(r.Context(), endpoint, nil)
	if err != nil {
		http.Error(w, "owned Chrome unavailable", 502)
		return
	}
	defer up.Close()
	down, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer down.Close()
	g.mu.Lock()
	g.endpoint = endpoint
	g.up = up
	g.mu.Unlock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer down.Close()
		for {
			kind, data, err := up.ReadMessage()
			if err != nil || down.WriteMessage(kind, data) != nil {
				return
			}
		}
	}()
	for {
		kind, data, err := down.ReadMessage()
		if err != nil {
			break
		}
		var message struct {
			Method string `json:"method"`
		}
		if json.Unmarshal(data, &message) == nil && message.Method == "Target.closeTarget" && g.armed.CompareAndSwap(true, false) {
			g.enterOnce.Do(func() { close(g.entered) })
			<-g.release
		}
		if message.Method == "Fetch.fulfillRequest" && g.cookieArmed.CompareAndSwap(true, false) {
			// Test-only gate: Chrome parses a genuine Set-Cookie response only after release.
			var raw map[string]json.RawMessage
			_ = json.Unmarshal(data, &raw)
			var params map[string]json.RawMessage
			_ = json.Unmarshal(raw["params"], &params)
			var headers []map[string]string
			_ = json.Unmarshal(params["responseHeaders"], &headers)
			headers = append(headers, map[string]string{"name": "Set-Cookie", "value": "late-return-cookie=committed; Path=/; Secure; SameSite=Lax"})
			params["responseHeaders"], _ = json.Marshal(headers)
			raw["params"], _ = json.Marshal(params)
			data, _ = json.Marshal(raw)
			g.mu.Lock()
			g.cookieKind = kind
			g.cookieData = data
			g.mu.Unlock()
			g.cookieOnce.Do(func() { close(g.cookieEntered) })
			continue
		}
		if g.writeUp(kind, data) != nil {
			break
		}
	}
	_ = up.Close()
	<-done
}

type returnNativeCDP struct {
	conn    *websocket.Conn
	id      int
	session string
}

func (c *returnNativeCDP) call(t *testing.T, method string, params any) json.RawMessage {
	t.Helper()
	c.id++
	message := map[string]any{"id": c.id, "method": method, "params": params}
	if c.session != "" {
		message["sessionId"] = c.session
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := c.conn.WriteJSON(message); err != nil {
		t.Fatal(err)
	}
	_ = c.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		var reply struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if err := c.conn.ReadJSON(&reply); err != nil {
			t.Fatal(err)
		}
		if reply.ID != c.id {
			continue
		}
		if len(reply.Error) > 0 {
			t.Fatalf("owned CDP %s failed: %s", method, reply.Error)
		}
		return reply.Result
	}
}
func (c *returnNativeCDP) evaluate(t *testing.T, expression string, await bool) json.RawMessage {
	t.Helper()
	raw := c.call(t, "Runtime.evaluate", map[string]any{"expression": expression, "awaitPromise": await, "returnByValue": true})
	var result struct {
		Result struct {
			Value json.RawMessage `json:"value"`
		} `json:"result"`
		Exception json.RawMessage `json:"exceptionDetails"`
	}
	if json.Unmarshal(raw, &result) != nil || len(result.Exception) > 0 {
		t.Fatal("owned native expression failed")
	}
	return result.Result.Value
}
func returnQuiescenceFixture(t *testing.T) (*stage, string, *session, *returnSnapshotGate, *returnNativeCDP) {
	t.Helper()
	chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	gate := &returnSnapshotGate{entered: make(chan struct{}), release: make(chan struct{}), cookieEntered: make(chan struct{})}
	proxy := httptest.NewServer(http.HandlerFunc(gate.serve))
	t.Cleanup(proxy.Close)
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	quote := func(v string) string { return "'" + strings.ReplaceAll(v, "'", "'\\''") + "'" }
	wrapper := filepath.Join(t.TempDir(), "chrome-with-owned-snapshot-gate")
	script := "#!/bin/sh\nexec " + quote(binary) + " -test.run=^TestClientReturnDisposalProxyProcess$ -- " + quote(chrome) + " \"$@\"\n"
	if err := os.WriteFile(wrapper, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DOM_RETURN_DISPOSAL_PROXY", "ws"+strings.TrimPrefix(proxy.URL, "http")+"/cdp")
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	t.Cleanup(cancel)
	e, err := engine.New(ctx, wrapper, []byte("<!doctype html><title>Quiescent storage</title><p>Owned page</p>"), 1, 1, engine.WithStorageCodec(codec))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	s := &stage{engine: e, sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: 1, OwnerLimit: 1}}
	if err := s.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.shutdownSessions)
	w := clientCall(s, "open", map[string]any{"url": engine.FixtureURL, "mode": "dom", "storageTransferVersion": 2}, clientTestSecret)
	var opened struct {
		ID string `json:"session_id"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &opened) != nil || opened.ID == "" {
		t.Fatalf("owned fixture open HTTP %d", w.Code)
	}
	st := s.sessions[opened.ID]
	_, err = st.tabs[st.active].Evaluate("new Promise((resolve,reject)=>{const r=indexedDB.open('return-quiescence',1);r.onupgradeneeded=()=>r.result.createObjectStore('records',{keyPath:'id'});r.onerror=()=>reject(r.error);r.onsuccess=()=>{globalThis.returnDB=r.result;const tx=returnDB.transaction('records','readwrite');tx.objectStore('records').put({id:'counter',value:1});tx.oncomplete=()=>resolve(true);tx.onerror=()=>reject(tx.error)}})")
	if err != nil {
		t.Fatal(err)
	}
	gate.mu.Lock()
	endpoint := gate.endpoint
	gate.mu.Unlock()
	conn, _, err := (&websocket.Dialer{HandshakeTimeout: 5 * time.Second}).DialContext(ctx, endpoint, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	native := &returnNativeCDP{conn: conn}
	var targets struct {
		Targets []struct {
			ID   string `json:"targetId"`
			URL  string `json:"url"`
			Type string `json:"type"`
		} `json:"targetInfos"`
	}
	if json.Unmarshal(native.call(t, "Target.getTargets", map[string]any{}), &targets) != nil {
		t.Fatal("owned targets")
	}
	targetID := ""
	for _, v := range targets.Targets {
		if v.Type == "page" && v.URL == engine.FixtureURL {
			targetID = v.ID
		}
	}
	if targetID == "" {
		t.Fatal("owned source target not found")
	}
	var attached struct {
		Session string `json:"sessionId"`
	}
	if json.Unmarshal(native.call(t, "Target.attachToTarget", map[string]any{"targetId": targetID, "flatten": true}), &attached) != nil || attached.Session == "" {
		t.Fatal("owned source attach")
	}
	native.session = attached.Session
	t.Cleanup(gate.unblock)
	return s, opened.ID, st, gate, native
}
func prepareQuiescenceReturn(t *testing.T, s *stage, id string) string {
	t.Helper()
	reply := clientCall(s, "prepare-return", map[string]any{"session_id": id, "storageTransferVersion": 2}, clientTestSecret)
	var payload struct {
		Token string `json:"return_token"`
	}
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &payload) != nil || payload.Token == "" {
		t.Fatalf("owned return prepare HTTP %d: %s", reply.Code, reply.Body.String())
	}
	return payload.Token
}
func TestClientReturnQuiescesAfterFinalSnapshot(t *testing.T) {
	s, id, _, gate, native := returnQuiescenceFixture(t)
	ticket := prepareQuiescenceReturn(t, s, id)
	gate.armed.Store(true)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": ticket}, clientTestSecret)
	}()
	select {
	case <-gate.entered:
	case <-time.After(8 * time.Second):
		t.Fatal("final native export did not reach its helper close")
	}
	native.evaluate(t, "globalThis.lateReturnWrite=false;setTimeout(()=>{const tx=returnDB.transaction('records','readwrite');tx.objectStore('records').put({id:'counter',value:2});tx.oncomplete=()=>{globalThis.lateReturnWrite=true}},0);true", false)
	wrote := false
	deadline := time.Now().Add(300 * time.Millisecond)
	for time.Now().Before(deadline) {
		if string(native.evaluate(t, "globalThis.lateReturnWrite", false)) == "true" {
			wrote = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	gate.unblock()
	var reply *httptest.ResponseRecorder
	select {
	case reply = <-done:
	case <-time.After(8 * time.Second):
		t.Fatal("return did not finish after releasing owned snapshot gate")
	}
	if reply.Code != 200 {
		t.Fatalf("quiescent unchanged snapshot should close successfully: HTTP %d %s", reply.Code, reply.Body.String())
	}
	if wrote {
		t.Fatal("source committed a new IndexedDB record after its final snapshot, then acknowledged the stale prepared payload")
	}
	t.Log("real page timer remained paused from the final native snapshot through confirmed disposal")
}
func TestClientReturnReadsFreezeTransactionAndResumes(t *testing.T) {
	s, id, st, _, native := returnQuiescenceFixture(t)
	native.call(t, "Page.bringToFront", map[string]any{})
	visibility := string(native.evaluate(t, "document.visibilityState", false))
	if visibility != `"visible"` {
		t.Fatal("owned source could not be made visible for rollback assertion")
	}
	native.evaluate(t, "document.addEventListener('freeze',()=>{const tx=returnDB.transaction('records','readwrite');tx.objectStore('records').put({id:'counter',value:2});tx.commit()},{once:true});true", false)
	prepared := clientCall(s, "prepare-return", map[string]any{"session_id": id, "storageTransferVersion": 2}, clientTestSecret)
	var payload struct {
		Token string          `json:"return_token"`
		State json.RawMessage `json:"storageState"`
	}
	if prepared.Code != 200 || json.Unmarshal(prepared.Body.Bytes(), &payload) != nil || payload.Token == "" {
		t.Fatalf("prepare with native freeze transaction: HTTP %d %s", prepared.Code, prepared.Body.String())
	}
	// The controlled database has one plain-object record. Its versioned graph
	// must already carry the native freeze-handler commit before Local restore.
	if !strings.Contains(string(payload.State), `"name":"return-quiescence"`) || !strings.Contains(string(payload.State), `["value",2]`) {
		t.Fatal("prepare did not read behind the accepted native freeze-event transaction")
	}
	ticket := payload.Token
	// An explicit native write bypasses paused page timers. The final reread
	// must still catch it and resume the exact source with record 3 intact.
	native.evaluate(t, "(()=>{const tx=returnDB.transaction('records','readwrite');tx.objectStore('records').put({id:'counter',value:3});tx.commit();return true})()", false)
	reply := clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": ticket}, clientTestSecret)
	if reply.Code != 409 {
		t.Fatalf("post-prepare native transaction must change the final snapshot and preserve the source: HTTP %d", reply.Code)
	}
	if !st.browser.Alive() {
		t.Fatal("drift closed the source")
	}
	value := native.evaluate(t, "new Promise((resolve,reject)=>{const tx=returnDB.transaction('records','readonly'),r=tx.objectStore('records').get('counter');r.onerror=()=>reject(r.error);r.onsuccess=()=>setTimeout(()=>resolve(r.result.value),0)})", true)
	if string(value) != "3" {
		t.Fatalf("source transaction or resumed timer lost: %s", value)
	}
	if st.returning != nil {
		t.Fatal("rejected drift retained a stale return ticket")
	}
	if after := string(native.evaluate(t, "document.visibilityState", false)); after != visibility {
		t.Fatalf("rejected transfer changed source visibility: before %s after %s", visibility, after)
	}
	t.Log("prepare captured native freeze-event record 2; final drift rejection resumed the same source with record 3")
}

func TestClientReturnDoesNotDiscardHeldGETCookie(t *testing.T) {
	s, id, st, gate, native := returnQuiescenceFixture(t)
	// The source must finish an already-issued native response before it can
	// prepare a frozen snapshot. A new page fetch cannot dispatch once frozen.
	native.call(t, "Page.setBypassCSP", map[string]any{"enabled": true})
	if err := st.tabs[st.active].Navigate(engine.FixtureURL); err != nil {
		t.Fatal(err)
	}
	gate.cookieArmed.Store(true)
	native.evaluate(t, "globalThis.heldReturnHeap={};globalThis.heldReturnOriginal=heldReturnHeap;globalThis.heldReturnFetch=fetch(location.href,{cache:'no-store'}).then(r=>r.text());true", false)
	select {
	case <-gate.cookieEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("owned GET did not reach actual response gate")
	}
	reply := clientCall(s, "prepare-return", map[string]any{"session_id": id, "storageTransferVersion": 2}, clientTestSecret)
	if reply.Code != 409 || !st.browser.Alive() || st.returning != nil {
		t.Fatalf("held GET must refuse preparation and preserve the same source: HTTP %d %s", reply.Code, reply.Body.String())
	}
	if err := gate.releaseCookie(); err != nil {
		t.Fatal(err)
	}
	native.evaluate(t, "globalThis.heldReturnFetch.then(()=>new Promise(resolve=>setTimeout(()=>resolve(heldReturnHeap===heldReturnOriginal),0)))", true)
	if string(native.evaluate(t, "heldReturnHeap===heldReturnOriginal", false)) != "true" {
		t.Fatal("refusal replaced the source heap")
	}
	if !strings.Contains(string(native.evaluate(t, "document.cookie", false)), "late-return-cookie=committed") {
		t.Fatal("refusal lost the genuine pending response cookie")
	}
	t.Log("held ordinary GET refused preparation; the original source retained its native Set-Cookie and running callbacks")
}
