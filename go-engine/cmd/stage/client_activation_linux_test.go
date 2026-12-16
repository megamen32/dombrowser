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

func TestLocalCookieLifetime(t *testing.T) {
	const now = 1800000000
	for _, tt := range []struct{ expiry, want float64 }{
		{-1, -1}, {now + 5.125, now + 5.125}, {now + 730*86400, now + 400*86400},
	} {
		if got := nativeCookieExpiry(tt.expiry, now); got != tt.want {
			t.Errorf("expiry %v: got %v, want %v", tt.expiry, got, tt.want)
		}
	}
}

type activationAckGate struct {
	blockNavigation atomic.Bool
	calls           atomic.Int32
	dropped         atomic.Bool
	heldACK         atomic.Bool
	sourceCommitted atomic.Bool
	redirect        bool
	redirected      atomic.Bool
	released        atomic.Bool
	applicationSID  string
	mu              sync.Mutex
	awaiting        map[string]bool
}

func (g *activationAckGate) serve(w http.ResponseWriter, r *http.Request) {
	endpoint, err := url.Parse(r.URL.Query().Get("upstream"))
	if err != nil || endpoint.Scheme != "ws" || endpoint.Hostname() != "127.0.0.1" || !strings.HasPrefix(endpoint.Path, "/devtools/browser/") {
		http.Error(w, "invalid owned endpoint", 400)
		return
	}
	up, _, err := (&websocket.Dialer{HandshakeTimeout: 5 * time.Second}).DialContext(r.Context(), endpoint.String(), nil)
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
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer down.Close()
		var held []byte
		heldKind := websocket.TextMessage
		seenRedirect := false
		for {
			kind, data, err := up.ReadMessage()
			if err != nil {
				return
			}
			var reply struct {
				ID     json.Number `json:"id"`
				SID    string      `json:"sessionId"`
				Method string      `json:"method"`
				Params struct {
					Frame struct {
						URL    string `json:"url"`
						Parent string `json:"parentId"`
					} `json:"frame"`
				} `json:"params"`
			}
			if json.Unmarshal(data, &reply) == nil && reply.ID != "" {
				key := reply.SID + "/" + string(reply.ID)
				g.mu.Lock()
				drop := g.awaiting[key]
				delete(g.awaiting, key)
				g.mu.Unlock()
				if drop {
					if !g.redirect {
						g.dropped.Store(true)
						continue
					}
					g.heldACK.Store(true)
					held, heldKind = append([]byte(nil), data...), kind
					if seenRedirect {
						if down.WriteMessage(heldKind, held) != nil {
							return
						}
						held = nil
						g.released.Store(true)
					}
					continue
				}
			}
			g.mu.Lock()
			sid := g.applicationSID
			g.mu.Unlock()
			if g.redirect && reply.Method == "Page.frameNavigated" && reply.SID == sid && reply.Params.Frame.Parent == "" {
				if reply.Params.Frame.URL == engine.FixtureURL {
					g.sourceCommitted.Store(true)
				}
				if reply.Params.Frame.URL == engine.NextURL {
					seenRedirect = true
					g.redirected.Store(true)
				}
			}
			if down.WriteMessage(kind, data) != nil {
				return
			}
			if seenRedirect && held != nil {
				if down.WriteMessage(heldKind, held) != nil {
					return
				}
				held = nil
				g.released.Store(true)
			}
		}
	}()
	for {
		kind, data, err := down.ReadMessage()
		if err != nil {
			break
		}
		var command struct {
			ID     json.Number `json:"id"`
			SID    string      `json:"sessionId"`
			Method string      `json:"method"`
			Params struct {
				URL string `json:"url"`
			} `json:"params"`
		}
		if json.Unmarshal(data, &command) == nil && command.Method == "Page.navigate" && command.Params.URL == engine.FixtureURL {
			if g.blockNavigation.Load() {
				data = []byte(strings.Replace(string(data), engine.FixtureURL, engine.FixtureURL+"/blocked", 1))
				g.calls.Add(1)
			} else if g.calls.Add(1) == 1 {
				g.mu.Lock()
				g.awaiting[command.SID+"/"+string(command.ID)] = true
				g.applicationSID = command.SID
				g.mu.Unlock()
			}
		}
		if up.WriteMessage(kind, data) != nil {
			break
		}
	}
	_ = up.Close()
	<-done
}

const activationApplication = `<!doctype html><meta charset=utf-8><title>Deferred application</title><body><p id=state>Active</p><script>
globalThis.__activationFirst={local:localStorage.getItem('seed'),session:sessionStorage.getItem('seed'),cookie:document.cookie};
globalThis.__activationRuns=Number(localStorage.getItem('runs')||0)+1;localStorage.setItem('runs',String(__activationRuns));
globalThis.__activationHeap={kept:true};localStorage.setItem('activation-first-readback',JSON.stringify(__activationFirst));
document.cookie='activated=once; Path=/; Secure; SameSite=Lax';
globalThis.__activationReady=new Promise((resolve,reject)=>{const r=indexedDB.open('activation-only',1);r.onupgradeneeded=()=>r.result.createObjectStore('records');r.onerror=()=>reject(r.error);r.onsuccess=()=>{const d=r.result,t=d.transaction('records','readwrite');t.objectStore('records').put('once','marker');t.oncomplete=()=>{d.close();globalThis.__activationDone=true;resolve(true)};t.onerror=()=>reject(t.error)}});
</script>`
const activationRedirectApplication = `<!doctype html><meta charset=utf-8><title>Native redirect destination</title><script>
globalThis.__activationRedirectFirst={local:localStorage.getItem('seed'),session:sessionStorage.getItem('seed'),cookie:document.cookie,runs:localStorage.getItem('runs')};
globalThis.__activationRedirectHeap={kept:true};
</script>`

func deferredActivationFixture(t *testing.T, lostAck, redirect bool) (*stage, *activationAckGate) {
	t.Helper()
	chrome, codecPath, rrwebPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE"), os.Getenv("RRWEB_BUNDLE")
	if chrome == "" || codecPath == "" || rrwebPath == "" {
		t.Skip("set CHROME_BIN, STORAGE_CODEC_BUNDLE, RRWEB_BUNDLE")
	}
	read := func(path string) []byte {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	gate := &activationAckGate{awaiting: map[string]bool{}, redirect: redirect}
	if lostAck || redirect {
		proxy := httptest.NewServer(http.HandlerFunc(gate.serve))
		t.Cleanup(proxy.Close)
		binary, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		quote := func(value string) string { return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'" }
		wrapper := filepath.Join(t.TempDir(), "chrome-with-activation-ack-gate")
		script := "#!/bin/sh\nexec " + quote(binary) + " -test.run=^TestClientReturnDisposalProxyProcess$ -- " + quote(chrome) + " \"$@\"\n"
		if err = os.WriteFile(wrapper, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("DOM_RETURN_DISPOSAL_PROXY", "ws"+strings.TrimPrefix(proxy.URL, "http")+"/cdp")
		chrome = wrapper
	}
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	t.Cleanup(cancel)
	application := activationApplication
	if redirect {
		next, _ := json.Marshal(engine.NextURL)
		application = strings.Replace(application, "</script>", "location.replace("+string(next)+");</script>", 1)
	}
	e, err := engine.New(ctx, chrome, []byte(application), 1, 1, engine.WithNextFixture([]byte(activationRedirectApplication)), engine.WithStorageCodec(read(codecPath)), engine.WithRecorder(read(rrwebPath)), engine.WithBrowserIdleTimeout(20*time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	s := &stage{engine: e, sessions: map[string]*session{}, preview: true, viewPage: []byte("<!doctype html>"), sockets: make(chan struct{}, 2), admission: engine.AdmissionConfig{SessionLimit: 1, OwnerLimit: 1}}
	if err = s.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.shutdownSessions)
	return s, gate
}
func deferredActivationRequest() map[string]any {
	return map[string]any{"open_operation_id": token(), "source_instance": "source-" + token(), "storage_scope": "scope-" + token(), "owner_capability_digest": strings.Repeat("a", 64), "url": engine.FixtureURL, "mode": "dom", "deferredActivationVersion": 1, "storageTransferVersion": 2,
		"storageState":                  map[string]any{"storageVersion": 2, "cookies": []any{map[string]any{"name": "before", "value": "kept", "domain": "demo.invalid", "path": "/", "expires": -1, "httpOnly": false, "secure": true, "sameSite": "Lax"}}, "origins": []any{map[string]any{"origin": "https://demo.invalid", "localStorage": []any{map[string]any{"name": "seed", "value": "local-kept"}}, "indexedDB": []any{}}}},
		"sessionStorageTransferVersion": 1, "sessionStorage": map[string]any{"version": 1, "origins": []any{map[string]any{"origin": "https://demo.invalid", "entries": []any{map[string]any{"name": "seed", "value": "session-kept"}}}}}}
}

type deferredOpenReply struct {
	ID        string                      `json:"session_id"`
	Token     string                      `json:"activation_token"`
	State     string                      `json:"activation_state"`
	Version   int                         `json:"deferredActivationVersion"`
	Verified  bool                        `json:"storage_verified"`
	Session   *engine.SessionStorageState `json:"sessionStorage"`
	Operation string                      `json:"open_operation_id"`
	Digest    string                      `json:"open_payload_digest"`
	Expires   int64                       `json:"open_expires_at"`
}

func openDeferredFixture(t *testing.T, s *stage, args map[string]any) deferredOpenReply {
	t.Helper()
	reply := clientCall(s, "open", args, clientTestSecret)
	var opened deferredOpenReply
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &opened) != nil || opened.ID == "" || opened.Token == "" || opened.State != "prepared" || opened.Version != 1 || !opened.Verified || opened.Session == nil || len(opened.Session.Origins) != 1 || opened.Operation != args["open_operation_id"] || len(opened.Digest) != 64 || opened.Expires < time.Now().Add(11*time.Hour).UnixMilli() {
		t.Fatalf("verified inert destination was not prepared: HTTP %d %s", reply.Code, reply.Body.String())
	}
	return opened
}
func awaitNativeActivation(t *testing.T, s *stage, opened deferredOpenReply) {
	t.Helper()
	args := map[string]any{"session_id": opened.ID, "activation_token": opened.Token}
	for until := time.Now().Add(6 * time.Second); ; {
		r := clientCall(s, "activation-status", args, clientTestSecret)
		var reply deferredOpenReply
		if r.Code == 200 && json.Unmarshal(r.Body.Bytes(), &reply) == nil && reply.State == "activated" {
			return
		}
		if time.Now().After(until) {
			t.Fatalf("actual native application commit was not reconciled: HTTP %d %s", r.Code, r.Body.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
}
func TestClientDeferredActivationBlockedLive(t *testing.T) {
	s, gate := deferredActivationFixture(t, true, false)
	gate.blockNavigation.Store(true)
	opened := openDeferredFixture(t, s, deferredActivationRequest())
	args := map[string]any{"session_id": opened.ID, "activation_token": opened.Token}
	for _, op := range []string{"activate", "activation-status"} {
		r := clientCall(s, op, args, clientTestSecret)
		var result struct {
			State  string `json:"activation_state"`
			Closed bool   `json:"closed"`
		}
		if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &result) != nil || result.State != "aborted" || !result.Closed || gate.calls.Load() != 1 {
			t.Fatalf("%s: expected confirmed disposal, got %d %s", op, r.Code, r.Body.String())
		}
	}
}

func TestClientDeferredActivationNativeLive(t *testing.T) {
	for _, mode := range []string{"ordinary", "lost_native_ack", "first_script_redirect"} {
		t.Run(mode, func(t *testing.T) {
			lost, redirect := mode == "lost_native_ack", mode == "first_script_redirect"
			s, gate := deferredActivationFixture(t, lost, redirect)
			args := deferredActivationRequest()
			opened := openDeferredFixture(t, s, args)
			st := s.sessions[opened.ID]
			tab := st.tabs[st.active]
			if info, err := tab.Info(); err != nil || info.URL != "about:blank" {
				t.Fatal("prepared copy already navigated application", info.URL, err)
			}
			if value, err := tab.Evaluate("typeof globalThis.__activationRuns==='undefined'"); err != nil || value != "true" {
				t.Fatal("application first script ran before Local retirement", value, err)
			}
			before, err := st.browser.StorageState()
			if err != nil {
				t.Fatal(err)
			}
			for _, origin := range before.Origins {
				if len(origin.IndexedDB) > 0 && string(origin.IndexedDB) != "[]" {
					t.Fatal("application IndexedDB ran before activation")
				}
				for _, entry := range origin.LocalStorage {
					if entry.Name == "runs" {
						t.Fatal("application storage writes ran before activation")
					}
				}
			}
			if lost && gate.calls.Load() != 0 {
				t.Fatal("application navigation was sent during preparation")
			}
			replay := openDeferredFixture(t, s, args)
			if replay.ID != opened.ID || replay.Token != opened.Token || replay.Digest != opened.Digest || replay.Expires != opened.Expires || s.sessions[opened.ID] != st {
				t.Fatal("same operation replay created or extended another copy")
			}
			changed := map[string]any{}
			for k, v := range args {
				changed[k] = v
			}
			changed["url"] = engine.NextURL
			conflict := clientCall(s, "open", changed, clientTestSecret)
			if conflict.Code != 409 || !strings.Contains(conflict.Body.String(), "open_operation_conflict") {
				t.Fatal("same operation accepted a changed native payload", conflict.Code)
			}

			viewer := signViewToken(s.clientViewKey, opened.ID, "control")
			hello := func() int {
				r := httptest.NewRequest("POST", "/view-api/hello", strings.NewReader("{}"))
				r.Header.Set("Authorization", "View "+viewer)
				w := httptest.NewRecorder()
				s.ServeHTTP(w, r)
				return w.Code
			}
			if code := hello(); code != 404 {
				t.Fatalf("provisional viewer hello was usable: HTTP %d", code)
			}
			r := httptest.NewRequest("POST", "/api/action", strings.NewReader(`{"kind":"new"}`))
			r.Header.Set("X-DOMBrowser-Stage", "1")
			r.AddCookie(&http.Cookie{Name: cookie, Value: opened.ID})
			w := httptest.NewRecorder()
			s.ServeHTTP(w, r)
			if w.Code != 401 {
				t.Fatalf("provisional cookie API was usable: HTTP %d", w.Code)
			}
			host := httptest.NewServer(s)
			defer host.Close()
			dialer := websocket.Dialer{Subprotocols: []string{viewerProtocol, "view." + viewer}, HandshakeTimeout: 2 * time.Second}
			conn, response, err := dialer.Dial("ws"+strings.TrimPrefix(host.URL, "http")+"/view-api/ws", http.Header{"Origin": []string{host.URL}})
			if conn != nil {
				conn.Close()
			}
			if err == nil || response == nil || response.StatusCode != 404 {
				t.Fatal("provisional native viewer WebSocket was usable", err)
			}
			response.Body.Close()
			refused := clientCall(s, "expire", map[string]any{"session_id": opened.ID}, clientTestSecret)
			if refused.Code != 409 || !st.browser.Alive() {
				t.Fatal("ordinary expire discarded the provisional copy")
			}
			activateArgs := map[string]any{"session_id": opened.ID, "activation_token": opened.Token}
			first := clientCall(s, "activate", activateArgs, clientTestSecret)
			if lost {
				if first.Code != 503 || !gate.dropped.Load() {
					t.Fatalf("actual application navigate ACK was not lost as injected: HTTP %d", first.Code)
				}
			} else if redirect && first.Code == 503 {
				if !gate.heldACK.Load() {
					t.Fatalf("redirect failed without the injected native ACK hold: HTTP %d %s", first.Code, first.Body.String())
				}
			} else if first.Code != 200 {
				t.Fatalf("native application activation failed: HTTP %d %s", first.Code, first.Body.String())
			}
			if redirect {
				t.Logf("redirect native ACK boundary initialHTTP=%d held=%t sourceCommitted=%t redirectCommitted=%t released=%t calls=%d", first.Code, gate.heldACK.Load(), gate.sourceCommitted.Load(), gate.redirected.Load(), gate.released.Load(), gate.calls.Load())
			}
			awaitNativeActivation(t, s, opened)
			if redirect {
				for until := time.Now().Add(5 * time.Second); ; {
					if gate.sourceCommitted.Load() && gate.redirected.Load() && gate.released.Load() {
						break
					}
					if time.Now().After(until) {
						t.Fatalf("actual A/B commits and held reply release were not proven: held=%t source=%t redirect=%t released=%t", gate.heldACK.Load(), gate.sourceCommitted.Load(), gate.redirected.Load(), gate.released.Load())
					}
					time.Sleep(20 * time.Millisecond)
				}
			}
			if code := hello(); code != 200 {
				t.Fatalf("committed native application viewer was unavailable: HTTP %d", code)
			}
			if redirect {
				if info, err := tab.Info(); err != nil || info.URL != engine.NextURL {
					t.Fatal("first script did not commit its native replacement", info.URL, err)
				}
				readback := `(()=>{const f=globalThis.__activationRedirectFirst;globalThis.__activationRedirectOriginal=__activationRedirectHeap;return f&&f.local==='local-kept'&&f.session==='session-kept'&&f.cookie.includes('before=kept')&&f.cookie.includes('activated=once')&&f.runs==='1'})()`
				if value, err := tab.Evaluate(readback); err != nil || value != "true" {
					t.Fatal("actual B first script did not see the original native state", value, err)
				}
			} else {
				for until := time.Now().Add(4 * time.Second); ; {
					value, err := tab.Evaluate("globalThis.__activationDone===true")
					if err == nil && value == "true" {
						break
					}
					if time.Now().After(until) {
						t.Fatal("real activated IndexedDB write did not finish", value, err)
					}
					time.Sleep(20 * time.Millisecond)
				}
				if value, err := tab.Evaluate("(()=>{globalThis.__activationOriginal=__activationHeap;return true})()"); err != nil || value != "true" {
					t.Fatal("retain actual activated heap", value, err)
				}
			}
			condition := `(()=>{const first=JSON.parse(localStorage.getItem('activation-first-readback'));return localStorage.getItem('runs')==='1'&&first.local==='local-kept'&&first.session==='session-kept'&&first.cookie.includes('before=kept')})()`
			if value, err := tab.Evaluate(condition); err != nil || value != "true" {
				t.Fatal("first actual application script did not see verified original state", value, err)
			}
			duplicate := clientCall(s, "activate", activateArgs, clientTestSecret)
			if duplicate.Code != 200 {
				t.Fatal("same activation did not recover idempotently", duplicate.Code)
			}
			if value, err := tab.Evaluate(condition); err != nil || value != "true" {
				t.Fatal("activation retry replayed navigation/storage", value, err)
			}
			if !redirect {
				if value, err := tab.Evaluate("__activationOriginal===__activationHeap"); err != nil || value != "true" {
					t.Fatal("activation retry replaced the live application heap", value, err)
				}
			} else {
				if value, err := tab.Evaluate("__activationRedirectOriginal===__activationRedirectHeap"); err != nil || value != "true" {
					t.Fatal("activation retry replaced the actual B document heap", value, err)
				}
			}
			if (lost || redirect) && gate.calls.Load() != 1 {
				t.Fatal("native activation sent more than one application navigation", gate.calls.Load())
			}
			aborted := clientCall(s, "abort-prepared", activateArgs, clientTestSecret)
			if aborted.Code == 200 || !st.browser.Alive() {
				t.Fatal("dispatched native application was aborted")
			}
			t.Log("Verified inert cookie/localStorage/sessionStorage copy; all viewer/action gates held until actual native application commit; first-script state and one navigation survived retry.")
		})
	}
}

func TestClientDeferredActivationAbortAfterTabLossLive(t *testing.T) {
	s, _ := deferredActivationFixture(t, false, false)
	opened := openDeferredFixture(t, s, deferredActivationRequest())
	s.mu.Lock()
	st := s.sessions[opened.ID]
	s.mu.Unlock()
	st.tabs[st.active].Close()
	if !st.browser.Alive() {
		t.Fatal("tab loss did not leave a context to dispose")
	}
	args := map[string]any{"session_id": opened.ID, "activation_token": opened.Token}
	for i := 0; i < 2; i++ {
		if reply := clientCall(s, "abort-prepared", args, clientTestSecret); reply.Code != 200 {
			t.Fatalf("abort after tab loss: HTTP %d", reply.Code)
		}
	}
	if st.browser.Alive() || s.capacity().Sessions != 0 {
		t.Fatal("undispatched context still occupies a slot")
	}
}

func TestClientDeferredActivationRejectsNativeLossLive(t *testing.T) {
	s, _ := deferredActivationFixture(t, false, false)
	args := deferredActivationRequest()
	opened := openDeferredFixture(t, s, args)
	activation := map[string]any{"session_id": opened.ID, "activation_token": opened.Token}
	first := clientCall(s, "activate", activation, clientTestSecret)
	if first.Code != 200 {
		t.Fatalf("activation liveness baseline failed: HTTP %d %s", first.Code, first.Body.String())
	}
	awaitNativeActivation(t, s, opened)
	s.mu.Lock()
	original := s.sessions[opened.ID]
	s.mu.Unlock()
	if original == nil {
		t.Fatal("activated native owner missing before fault")
	}
	// Dispose the real owned context without updating the stage registration.
	// This models recovery after a successful activation ACK is lost and its
	// destination disappears before the stage reaper publishes terminal metadata.
	if err := original.browser.Close(); err != nil {
		t.Fatal("native context loss was not confirmed", err)
	}
	for _, operation := range []string{"activation-status", "activate"} {
		reply := clientCall(s, operation, activation, clientTestSecret)
		var result struct {
			ID    string `json:"session_id"`
			State string `json:"activation_state"`
		}
		if reply.Code != 503 || json.Unmarshal(reply.Body.Bytes(), &result) != nil || result.ID != opened.ID || result.State != "activated" {
			t.Fatalf("dead activated destination was reported usable or replayable by %s: HTTP %d %s", operation, reply.Code, reply.Body.String())
		}
	}
	status := clientCall(s, "open-status", map[string]any{"open_operation_id": args["open_operation_id"]}, clientTestSecret)
	if status.Code != 503 {
		t.Fatalf("operation recovery accepted an unavailable activated destination: HTTP %d %s", status.Code, status.Body.String())
	}
	abort := clientCall(s, "abort-prepared", activation, clientTestSecret)
	if abort.Code == 200 {
		t.Fatal("native loss made dispatched activation abortable")
	}
	s.mu.Lock()
	same := s.sessions[opened.ID] == original
	count := len(s.sessions)
	s.mu.Unlock()
	if !same || count != 1 || original.browser.Alive() {
		t.Fatal("activation recovery replaced, revived, or forgot its historical native owner")
	}
	state, err := original.activation.native.Status()
	if state != "activated" || err == nil {
		t.Fatal("historical activation became reusable after native loss", state, err)
	}
}
