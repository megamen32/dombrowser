//go:build linux

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	engine "github.com/megamen32/dombrowser/go-engine"
)

// This subprocess is used only as the test-owned Chrome executable. It
// forwards Chrome's real DevTools traffic through a loopback test proxy, which
// can lose a disposal command after all storage validation has completed.
func TestClientReturnDisposalProxyProcess(t *testing.T) {
	proxy := os.Getenv("DOM_RETURN_DISPOSAL_PROXY")
	if proxy == "" {
		return
	}
	start := 0
	for i, arg := range os.Args {
		if arg == "--" {
			start = i + 1
			break
		}
	}
	if start == 0 || start >= len(os.Args) {
		os.Exit(2)
	}
	// Linux ties Pdeathsig to the creating OS thread, not merely its process.
	// Keep that thread alive until the owned browser exits.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	cmd := exec.Command(os.Args[start], os.Args[start+1:]...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	cmd.Stdout = io.Discard
	stderr, err := cmd.StderrPipe()
	if err != nil {
		os.Exit(3)
	}
	if err = cmd.Start(); err != nil {
		os.Exit(4)
	}
	scanner := bufio.NewScanner(stderr)
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	reported := false
	for scanner.Scan() {
		// chromedp closes this process-output pipe after the DevTools URL.
		// Keep draining Chrome, but never write into that closed pipe.
		if reported {
			continue
		}
		line := scanner.Text()
		const prefix = "DevTools listening on "
		if at := strings.Index(line, prefix); at >= 0 {
			endpoint := strings.TrimSpace(line[at+len(prefix):])
			line = prefix + proxy + "?upstream=" + url.QueryEscape(endpoint)
			reported = true
		}
		fmt.Fprintln(os.Stderr, line)
	}
	if err = cmd.Wait(); err != nil {
		os.Exit(5)
	}
	os.Exit(0)
}

type clientDisposalGate struct {
	blocked atomic.Bool
	calls   atomic.Int32
	entered chan struct{}
	once    sync.Once
}

func (g *clientDisposalGate) serve(w http.ResponseWriter, r *http.Request) {
	upstream, err := url.Parse(r.URL.Query().Get("upstream"))
	if err != nil || upstream.Scheme != "ws" || upstream.Hostname() != "127.0.0.1" ||
		!strings.HasPrefix(upstream.Path, "/devtools/browser/") {
		http.Error(w, "invalid owned endpoint", 400)
		return
	}
	dialer := websocket.Dialer{HandshakeTimeout: 5 * time.Second}
	up, _, err := dialer.DialContext(r.Context(), upstream.String(), nil)
	if err != nil {
		http.Error(w, "owned Chrome unavailable: "+strings.ReplaceAll(err.Error(), upstream.String(), "<owned endpoint>"), 502)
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
		if json.Unmarshal(data, &message) == nil &&
			message.Method == "Target.disposeBrowserContext" && g.blocked.Load() {
			g.calls.Add(1)
			g.once.Do(func() { close(g.entered) })
			// A lost request has no response. Leave unrelated CDP traffic
			// responsive so the real disposal deadline alone determines failure.
			continue
		}
		if err := up.WriteMessage(kind, data); err != nil {
			break
		}
	}
	_ = up.Close()
	<-done
}

func returnDisposalFixture(t *testing.T, mixed bool) (*engine.Engine, *stage, string, *session, *clientDisposalGate) {
	t.Helper()
	chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	gate := &clientDisposalGate{entered: make(chan struct{})}
	proxy := httptest.NewServer(http.HandlerFunc(gate.serve))
	t.Cleanup(proxy.Close)
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	quote := func(value string) string { return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'" }
	wrapper := filepath.Join(t.TempDir(), "chrome-with-owned-disposal-gate")
	script := "#!/bin/sh\nexec " + quote(binary) + " -test.run=^TestClientReturnDisposalProxyProcess$ -- " + quote(chrome) + " \"$@\"\n"
	if err := os.WriteFile(wrapper, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DOM_RETURN_DISPOSAL_PROXY", "ws"+strings.TrimPrefix(proxy.URL, "http")+"/cdp")
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	t.Cleanup(cancel)
	e, err := engine.New(ctx, wrapper, []byte("<!doctype html><title>Sealed return</title><p>Owned storage</p>"), 1, 1, engine.WithBrowserIdleTimeout(20*time.Millisecond), engine.WithStorageCodec(codec))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	s := &stage{engine: e, sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: 1, OwnerLimit: 1}}
	if err := s.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.shutdownSessions)
	t.Cleanup(func() { gate.blocked.Store(false) })
	w := clientCall(s, "open", map[string]any{"url": engine.FixtureURL, "mode": "dom"}, clientTestSecret)
	var opened struct {
		ID string `json:"session_id"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &opened) != nil || opened.ID == "" {
		t.Fatalf("owned fixture open: HTTP %d %s", w.Code, w.Body.String())
	}
	st := s.sessions[opened.ID]
	if _, err := st.tabs[st.active].Evaluate("localStorage.setItem('saved-return','still-retained');document.cookie='return-cookie=still-retained; Path=/; Secure; SameSite=Lax';true"); err != nil {
		t.Fatal(err)
	}
	if mixed {
		_, err := st.tabs[st.active].Evaluate("(()=>{document.cookie='isolated-return=retained; Path=/; Secure; SameSite=None; Partitioned';return new Promise((resolve,reject)=>{const r=indexedDB.open('sealed-return',1);r.onupgradeneeded=()=>r.result.createObjectStore('records',{keyPath:'id'});r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result,tx=db.transaction('records','readwrite');tx.objectStore('records').put({id:'retained',revision:1});tx.oncomplete=()=>{db.close();resolve(true)};tx.onerror=()=>reject(tx.error)}})})()")
		if err != nil {
			t.Fatal("seed real rich state for v2 transfer", err)
		}
		state := returnFixtureState(t, st)
		hasIDB, hasPartitioned := false, false
		for _, origin := range state.Origins {
			hasIDB = hasIDB || (len(origin.IndexedDB) > 0 && string(origin.IndexedDB) != "[]")
		}
		for _, cookie := range state.Cookies {
			hasPartitioned = hasPartitioned || len(cookie.PartitionKey) > 0
		}
		if !hasIDB || !hasPartitioned {
			t.Fatal("versioned fixture did not create both rich storage types")
		}
	}
	return e, s, opened.ID, st, gate
}

func TestClientReturnRetainsSealedTicketDuringDisposal(t *testing.T) {
	for _, finish := range []string{"commit_retry", "reaper"} {
		t.Run(finish, func(t *testing.T) {
			mixed := finish == "reaper"
			e, s, id, st, gate := returnDisposalFixture(t, mixed)
			// Exercise legacy ordinary and v2 rich payloads through the same
			// sealed retry/receipt lifecycle, without dropping any data.
			prepare := map[string]any{"session_id": id}
			if mixed {
				prepare["storageTransferVersion"] = 2
			}
			original := returnFixtureState(t, st)
			prepared := clientCall(s, "prepare-return", prepare, clientTestSecret)
			var payload struct {
				Token string              `json:"return_token"`
				State engine.StorageState `json:"storageState"`
			}
			if prepared.Code != 200 || json.Unmarshal(prepared.Body.Bytes(), &payload) != nil || payload.Token == "" ||
				!bytes.Contains(prepared.Body.Bytes(), []byte("still-retained")) {
				t.Fatal("prepare did not export the actual owned cookie and localStorage")
			}
			if !bytes.Equal(returnFixtureJSON(t, original), returnFixtureJSON(t, payload.State)) {
				t.Fatal("prepared transfer omitted actual browser storage")
			}
			args := map[string]any{"session_id": id, "return_token": payload.Token}
			gate.blocked.Store(true)
			done := make(chan *httptest.ResponseRecorder, 1)
			go func() { done <- clientCall(s, "commit-return", args, clientTestSecret) }()
			t.Cleanup(func() { gate.blocked.Store(false) })
			select {
			case <-gate.entered:
			case <-time.After(6 * time.Second):
				t.Fatal("validated commit never reached actual CDP context disposal")
			}
			if st.browser.Alive() {
				t.Fatal("disposal gate was reached without locally sealing the browser handle")
			}
			var failed *httptest.ResponseRecorder
			select {
			case failed = <-done:
			case <-time.After(18 * time.Second):
				t.Fatal("actual disposal deadline did not finish")
			}
			if failed.Code != 503 {
				t.Errorf("unconfirmed disposal must remain retryable: HTTP %d", failed.Code)
			}
			if gate.calls.Load() != 1 {
				t.Errorf("unexpected actual disposal attempts before retry: %d", gate.calls.Load())
			}
			s.mu.Lock()
			registered := s.sessions[id] == st
			s.mu.Unlock()
			if !registered || st.closed || s.returnCommitted(id, payload.Token) {
				t.Fatal("unconfirmed disposal dropped its handle or published a success receipt")
			}
			if extra, err := e.Open(); err == nil {
				_ = extra.Close()
				t.Fatal("unconfirmed disposal released real engine admission")
			}
			assertPayload := func(label string) {
				t.Helper()
				again := clientCall(s, "prepare-return", prepare, clientTestSecret)
				if again.Code != 200 || !bytes.Equal(again.Body.Bytes(), prepared.Body.Bytes()) {
					t.Errorf("%s lost the sealed original token or transfer payload: HTTP %d", label, again.Code)
				}
			}
			assertPayload("timed-out commit")
			cancel := clientCall(s, "cancel-return", args, clientTestSecret)
			if cancel.Code != 409 {
				t.Errorf("cancel pretended to reverse disposal already in progress: HTTP %d", cancel.Code)
			}
			assertPayload("cancel refusal")
			// Avoid sleeping through ticket expiry. Drive only its clock field;
			// the next authenticated request exercises real expiry handling.
			st.mu.Lock()
			if st.returning != nil {
				st.returning.Expires = time.Now().Add(-time.Minute)
			} else {
				t.Error("timed-out disposal discarded the prepared return")
			}
			st.mu.Unlock()
			assertPayload("expired preparation clock")
			otherRequest := map[string]any{"session_id": id}
			if !mixed {
				otherRequest["storageTransferVersion"] = 2
			}
			otherMode := clientCall(s, "prepare-return", otherRequest, clientTestSecret)
			if otherMode.Code != 409 {
				t.Errorf("sealed return leaked across codec versions: HTTP %d", otherMode.Code)
			}
			automatic := clientCall(s, "prepare-return", map[string]any{"session_id": id, "idleMs": 1}, clientTestSecret)
			if automatic.Code != 409 {
				t.Errorf("sealed manual return leaked to idle mode: HTTP %d", automatic.Code)
			}
			assertPayload("mode rejection")
			gate.blocked.Store(false)
			if finish == "reaper" {
				s.reapSessions()
			}
			committed := clientCall(s, "commit-return", args, clientTestSecret)
			if committed.Code != 200 || !bytes.Contains(committed.Body.Bytes(), []byte(`"closed":true`)) {
				t.Fatalf("%s could not recover the original sealed ticket: HTTP %d", finish, committed.Code)
			}
			again := clientCall(s, "commit-return", args, clientTestSecret)
			if again.Code != 200 || !bytes.Equal(again.Body.Bytes(), committed.Body.Bytes()) {
				t.Fatal("lost successful commit could not recover the same receipt")
			}
			s.mu.Lock()
			registered = s.sessions[id] == st
			s.mu.Unlock()
			if registered || !st.closed || !s.returnCommitted(id, payload.Token) {
				t.Fatal("confirmed disposal did not atomically publish receipt and retire session")
			}
			wrong := clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": "unrelated-ticket"}, clientTestSecret)
			if wrong.Code == 200 {
				t.Fatal("receipt accepted an unrelated capability")
			}
			deadline := time.Now().Add(3 * time.Second)
			for e.BrowserRunning() && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if e.BrowserRunning() {
				t.Fatal("confirmed sealed return kept idle Chromium running")
			}
			t.Logf("%s preserved exact prepared state through real disposal timeout, cancellation and expiry; original receipt recovered", finish)
		})
	}
}
