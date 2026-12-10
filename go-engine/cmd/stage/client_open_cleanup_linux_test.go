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

// This owned proxy injects explicit protocol errors; it does not claim Chrome
// naturally failed. Real GetBrowserContexts still proves the exact failed
// context remains allocated, and the recovery goes through the actual reaper.
type clientOpenCleanupGate struct {
	mode         string
	blocked      atomic.Bool
	restoreFault atomic.Bool
	disposals    atomic.Int32
	present      atomic.Bool
	mu           sync.Mutex
	context      string
	pending      map[int64]string
}

func (g *clientOpenCleanupGate) serve(w http.ResponseWriter, r *http.Request) {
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
	var writeMu sync.Mutex
	write := func(kind int, data []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return down.WriteMessage(kind, data)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer down.Close()
		for {
			kind, data, err := up.ReadMessage()
			if err != nil {
				return
			}
			var reply struct {
				ID     int64 `json:"id"`
				Result struct {
					Context  string   `json:"browserContextId"`
					Contexts []string `json:"browserContextIds"`
				} `json:"result"`
			}
			if json.Unmarshal(data, &reply) == nil && reply.ID != 0 {
				g.mu.Lock()
				method := g.pending[reply.ID]
				delete(g.pending, reply.ID)
				if method == "Target.createBrowserContext" && g.context == "" {
					g.context = reply.Result.Context
				}
				if method == "Target.getBrowserContexts" && g.restoreFault.Load() {
					for _, id := range reply.Result.Contexts {
						if id == g.context && id != "" {
							g.present.Store(true)
						}
					}
				}
				g.mu.Unlock()
			}
			if write(kind, data) != nil {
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
			ID        int64  `json:"id"`
			SessionID string `json:"sessionId"`
			Method    string `json:"method"`
			Params    struct {
				Context    string `json:"browserContextId"`
				Expression string `json:"expression"`
			} `json:"params"`
		}
		inject := false
		if json.Unmarshal(data, &message) == nil {
			g.mu.Lock()
			owned := g.context
			g.mu.Unlock()
			matchesRestore := g.mode == "session_storage" && message.Method == "DOMStorage.getDOMStorageItems" ||
				g.mode == "persistent_import" && message.Method == "Runtime.evaluate" && strings.Contains(message.Params.Expression, "await codec.restore(state)")
			if owned != "" && matchesRestore && g.restoreFault.CompareAndSwap(false, true) {
				inject = true
			}
			if owned != "" && message.Method == "Target.disposeBrowserContext" && message.Params.Context == owned && g.restoreFault.Load() && g.blocked.Load() {
				g.disposals.Add(1)
				inject = true
			}
			if inject {
				reply := map[string]any{"id": message.ID, "error": map[string]any{"code": -32000, "message": "explicit owned restore/disposal test fault"}}
				if message.SessionID != "" {
					reply["sessionId"] = message.SessionID
				}
				encoded, _ := json.Marshal(reply)
				if write(websocket.TextMessage, encoded) != nil {
					break
				}
				continue
			}
			if message.Method == "Target.createBrowserContext" || message.Method == "Target.getBrowserContexts" {
				g.mu.Lock()
				g.pending[message.ID] = message.Method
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

func TestClientOpenRetainsFailedNativeCleanupLive(t *testing.T) {
	for _, mode := range []string{"persistent_import", "session_storage"} {
		t.Run(mode, func(t *testing.T) {
			chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
			if chrome == "" || codecPath == "" {
				t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
			}
			codec, err := os.ReadFile(codecPath)
			if err != nil {
				t.Fatal(err)
			}
			gate := &clientOpenCleanupGate{mode: mode, pending: map[int64]string{}}
			gate.blocked.Store(true)
			proxy := httptest.NewServer(http.HandlerFunc(gate.serve))
			t.Cleanup(proxy.Close)
			binary, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			quote := func(value string) string { return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'" }
			wrapper := filepath.Join(t.TempDir(), "chrome-with-owned-open-cleanup-gate")
			script := "#!/bin/sh\nexec " + quote(binary) + " -test.run=^TestClientReturnDisposalProxyProcess$ -- " + quote(chrome) + " \"$@\"\n"
			if err = os.WriteFile(wrapper, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("DOM_RETURN_DISPOSAL_PROXY", "ws"+strings.TrimPrefix(proxy.URL, "http")+"/cdp")
			ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
			t.Cleanup(cancel)
			e, err := engine.New(ctx, wrapper, []byte("<!doctype html><title>Cleanup admission</title>"), 1, 1,
				engine.WithStorageCodec(codec), engine.WithBrowserIdleTimeout(20*time.Millisecond))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(e.Close)
			s := &stage{engine: e, sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: 1, OwnerLimit: 1}}
			if err = s.configureClient(clientTestSecret); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(s.shutdownSessions)
			t.Cleanup(func() { gate.blocked.Store(false) })
			args := map[string]any{"url": engine.FixtureURL, "mode": "dom"}
			if mode == "persistent_import" {
				args["storageTransferVersion"] = 2
				args["storageState"] = map[string]any{"storageVersion": 2, "cookies": []any{}, "origins": []any{
					map[string]any{"origin": "https://demo.invalid", "localStorage": []any{map[string]any{"name": "orphan", "value": "kept"}}, "indexedDB": []any{}},
				}}
			} else {
				args["sessionStorageTransferVersion"] = 1
				args["sessionStorage"] = map[string]any{"version": 1, "origins": []any{
					map[string]any{"origin": "https://demo.invalid", "entries": []any{map[string]any{"name": "orphan", "value": "kept"}}},
				}}
			}
			failed := clientCall(s, "open", args, clientTestSecret)
			if failed.Code != 503 || strings.Contains(failed.Body.String(), "session_id") {
				t.Fatalf("failed native restore was published: HTTP %d %s", failed.Code, failed.Body.String())
			}
			if !gate.restoreFault.Load() || gate.disposals.Load() == 0 || !gate.present.Load() {
				t.Fatalf("owned restore/disposal fault was not established: restore=%v disposals=%d nativePresent=%v", gate.restoreFault.Load(), gate.disposals.Load(), gate.present.Load())
			}
			ordinary := map[string]any{"url": engine.FixtureURL, "mode": "dom"}
			blocked := clientCall(s, "open", ordinary, clientTestSecret)
			if blocked.Code != 503 {
				t.Fatalf("unconfirmed native disposal released admission: HTTP %d", blocked.Code)
			}
			gate.blocked.Store(false)
			s.reapSessions()
			reopened := clientCall(s, "open", ordinary, clientTestSecret)
			var opened struct {
				ID string `json:"session_id"`
			}
			if reopened.Code != 200 || json.Unmarshal(reopened.Body.Bytes(), &opened) != nil || opened.ID == "" {
				t.Fatalf("unpublished failed context stayed charged after native disposal recovered: HTTP %d %s", reopened.Code, reopened.Body.String())
			}
			t.Log("Exact failed native context stayed charged during disposal fault; actual reaper confirmed disposal and restored admission.")
		})
	}
}
