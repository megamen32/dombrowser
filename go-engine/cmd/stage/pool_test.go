package main

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func TestPoolConfigAndStatus(t *testing.T) {
	env := map[string]string{}
	get := func(k string) string { return env[k] }
	read := func(string) ([]byte, error) { return []byte(strings.Repeat("s", 32)), nil }
	cfg, err := poolConfigFromEnv(get, read)
	if err != nil || cfg.enabled() {
		t.Fatalf("standalone config %+v %v", cfg, err)
	}
	if cfg.serveStatus(httptest.NewRecorder(), httptest.NewRequest("GET", "/internal/pool/status", nil), nil) {
		t.Fatal("standalone exposes pool route")
	}
	env["DOM_MIRROR_ROUTE_ID"] = "a-m"
	if _, err := poolConfigFromEnv(get, read); err == nil {
		t.Fatal("route accepted without dedicated pool credential")
	}
	delete(env, "DOM_MIRROR_ROUTE_ID")
	env["DOM_POOL_SECRET_FILE"] = "test.pool"
	if _, err := poolConfigFromEnv(get, read); err == nil {
		t.Fatal("pool credential accepted without route")
	}
	env["DOM_MIRROR_ROUTE_ID"] = "a-m"
	cfg, err = poolConfigFromEnv(get, read)
	if err != nil || !cfg.enabled() {
		t.Fatalf("worker config %+v %v", cfg, err)
	}
	if id := cfg.newSessionID(); !strings.HasPrefix(id, "a-m~") || !engine.ValidCapability(id, 32) {
		t.Fatalf("invalid session id %q", id)
	}
	if _, err := poolConfigFromEnv(get, func(string) ([]byte, error) { return nil, errors.New("private file error") }); err == nil || strings.Contains(err.Error(), "private file error") {
		t.Fatal("config must reject failed credential read without exposing contents")
	}
	if _, err := poolConfigFromEnv(get, func(string) ([]byte, error) { return []byte("short"), nil }); err == nil {
		t.Fatal("weak credential accepted")
	}
	if cfg.validateMCPSecret(strings.Repeat("s", 32)) == nil || cfg.validateMCPSecret(strings.Repeat("m", 32)) != nil {
		t.Fatal("pool/MCP credential separation was not enforced")
	}
	calls := 0
	capacity := func() engine.BrowserCapacity {
		calls++
		zero := 0
		return engine.BrowserCapacity{Sessions: 2, Pending: 1, AvailableSlots: 3, MCPAvailableSlots: &zero, SessionLimit: 16, OwnerLimit: 5}
	}
	for _, tc := range []struct {
		method, auth string
		status       int
	}{{"GET", "", 401}, {"GET", "Pool wrong", 401}, {"POST", "Pool " + strings.Repeat("s", 32), 405}, {"GET", "Pool " + strings.Repeat("s", 32), 200}} {
		r := httptest.NewRequest(tc.method, "/internal/pool/status", nil)
		r.Header.Set("Authorization", tc.auth)
		w := httptest.NewRecorder()
		if !cfg.serveStatus(w, r, capacity) || w.Code != tc.status {
			t.Fatalf("status=%d want%d", w.Code, tc.status)
		}
		if tc.status == 200 {
			var v map[string]any
			if json.Unmarshal(w.Body.Bytes(), &v) != nil || v["version"] != float64(1) || v["routeId"] != "a-m" || v["kind"] != "mcp" || v["availableSlots"] != float64(3) || v["mcpAvailableSlots"] != float64(0) {
				t.Fatalf("wrong gateway contract: %s", w.Body)
			}
		}
	}
	if calls != 1 {
		t.Fatalf("unauthorized requests sampled capacity %d times", calls)
	}
}

func TestPoolStatusInstanceChangesAcrossWorkerStarts(t *testing.T) {
	env := map[string]string{"DOM_MIRROR_ROUTE_ID": "stable-m", "DOM_POOL_SECRET_FILE": "test.pool"}
	get := func(k string) string { return env[k] }
	read := func(string) ([]byte, error) { return []byte(strings.Repeat("s", 32)), nil }
	first, err := poolConfigFromEnv(get, read)
	if err != nil {
		t.Fatal(err)
	}
	second, err := poolConfigFromEnv(get, read)
	if err != nil {
		t.Fatal(err)
	}
	instance := func(cfg poolConfig) string {
		r := httptest.NewRequest("GET", "/internal/pool/status", nil)
		r.Header.Set("Authorization", "Pool "+strings.Repeat("s", 32))
		w := httptest.NewRecorder()
		if !cfg.serveStatus(w, r, func() engine.BrowserCapacity { return engine.BrowserCapacity{} }) {
			t.Fatal("missing pool status")
		}
		var value map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &value); err != nil {
			t.Fatal(err)
		}
		id, _ := value["instanceId"].(string)
		if len(id) < 16 {
			t.Fatalf("pool status lacks a per-start instance identity: %s", w.Body)
		}
		return id
	}
	id := instance(first)
	if instance(first) != id {
		t.Fatal("same worker changed its instance identity between probes")
	}
	if instance(second) == id {
		t.Fatal("new worker reused its previous instance identity")
	}
}

func TestPoolStatusDoesNotAdvertisePoisonedTransferJournal(t *testing.T) {
	f := newTransferFixture(t, 2)
	env := map[string]string{"DOM_MIRROR_ROUTE_ID": "a-m", "DOM_POOL_SECRET_FILE": "test.pool"}
	cfg, err := poolConfigFromEnv(func(k string) string { return env[k] }, func(string) ([]byte, error) { return []byte(strings.Repeat("s", 32)), nil })
	if err != nil {
		t.Fatal(err)
	}
	cfg.transferJournalID = f.store.JournalID()
	s := &stage{pool: cfg, transfers: f.store, sessions: map[string]*session{}}
	sample := func() map[string]any {
		r := httptest.NewRequest("GET", "/internal/pool/status", nil)
		r.Header.Set("Authorization", "Pool "+strings.Repeat("s", 32))
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("pool status %d", w.Code)
		}
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	if got := sample(); got["committedStorageTransferVersion"] != float64(1) {
		t.Fatalf("healthy journal was not advertised: %v", got)
	}
	f.store.mu.Lock()
	f.store.failed = errors.New("uncertain fsync result")
	f.store.mu.Unlock()
	if got := sample(); got["committedStorageTransferVersion"] != nil || got["transferJournalId"] != nil {
		t.Fatalf("poisoned journal still advertises recoverable transfers: %v", got)
	}
}
