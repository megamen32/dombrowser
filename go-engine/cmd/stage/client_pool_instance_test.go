package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func TestClientPoolInstanceMismatchCannotCreateAbortTombstone(t *testing.T) {
	cfg, err := poolConfigFromEnv(func(name string) string {
		if name == "DOM_MIRROR_ROUTE_ID" {
			return "stable-m"
		}
		if name == "DOM_POOL_SECRET_FILE" {
			return "private.pool"
		}
		return ""
	}, func(string) ([]byte, error) { return []byte(strings.Repeat("p", 32)), nil })
	if err != nil {
		t.Fatal(err)
	}
	s := &stage{pool: cfg}
	secret := strings.Repeat("e", 32)
	if err := s.configureClient(secret); err != nil {
		t.Fatal(err)
	}
	body := `{"open_operation_id":"stable-operation-before-restart","source_instance":"source","storage_scope":"scope","owner_capability_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`
	call := func(instance string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/internal/client/abort-open", strings.NewReader(body))
		req.Header.Set("Authorization", "Engine "+secret)
		if instance != "" {
			req.Header.Set("X-DOMBrowser-Worker-Instance", instance)
		}
		reply := httptest.NewRecorder()
		if !s.clientHTTP(reply, req) {
			t.Fatal("missing client route")
		}
		return reply
	}
	reply := call("previous-worker-instance")
	if reply.Code != 503 || len(s.clientOpens) != 0 {
		t.Fatalf("replacement process accepted an old owner's abort: status=%d ledger=%d body=%s", reply.Code, len(s.clientOpens), reply.Body)
	}
	statusReq := httptest.NewRequest("GET", "/internal/pool/status", nil)
	statusReq.Header.Set("Authorization", "Pool "+strings.Repeat("p", 32))
	status := httptest.NewRecorder()
	cfg.serveStatus(status, statusReq, func() engine.BrowserCapacity { return engine.BrowserCapacity{} })
	var info map[string]any
	if err := json.Unmarshal(status.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	instance, _ := info["instanceId"].(string)
	if instance == "" {
		t.Fatal("missing current instance")
	}
	if reply = call(instance); reply.Code != 200 || len(s.clientOpens) != 1 {
		t.Fatalf("current process request rejected: %d %s", reply.Code, reply.Body)
	}
	if reply = call(""); reply.Code != 200 {
		t.Fatalf("legacy direct request rejected: %d %s", reply.Code, reply.Body)
	}
}
