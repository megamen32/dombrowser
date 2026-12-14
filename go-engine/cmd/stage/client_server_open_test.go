package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func serverOpenTestStage(t *testing.T) (*stage, string) {
	t.Helper()
	pool, err := poolConfigFromEnv(func(key string) string {
		switch key {
		case "DOM_MIRROR_ROUTE_ID":
			return "server-m"
		case "DOM_POOL_SECRET_FILE":
			return "owned-pool"
		}
		return ""
	}, func(string) ([]byte, error) { return []byte(strings.Repeat("p", 32)), nil })
	if err != nil {
		t.Fatal(err)
	}
	return &stage{clientEnabled: true, clientKey: sha256.Sum256([]byte("Engine " + strings.Repeat("e", 32))), pool: pool,
		modes: &displayModes{dom: true, screen: true}, sessions: map[string]*session{}}, pool.instanceID
}
func serverOpenTestID() string {
	return fmt.Sprintf("op-%013d-11111111-2222-4333-8444-555555555555", time.Now().Add(-time.Second).UnixMilli())
}
func serverOpenRequest(t *testing.T, s *stage, instance, operation string, body map[string]any) (int, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodPost, "/internal/client/"+operation, strings.NewReader(string(raw)))
	r.Header.Set("Authorization", "Engine "+strings.Repeat("e", 32))
	if instance != "" {
		r.Header.Set("X-DOMBrowser-Worker-Instance", instance)
	}
	w := httptest.NewRecorder()
	if !s.clientHTTP(w, r) {
		t.Fatal("private client route was not handled")
	}
	var result map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &result)
	return w.Code, result
}
func TestServerOpenAbortBeforeAllocationIsPermanent(t *testing.T) {
	s, instance := serverOpenTestStage(t)
	id := serverOpenTestID()
	code, got := serverOpenRequest(t, s, instance, "abort-server-open", map[string]any{"open_operation_id": id})
	if code != 200 || got["server_only"] != true || got["closed"] != true || got["open_state"] != "aborted" {
		t.Fatalf("known unallocated open must return an explicit ordinary abort tombstone: status=%d body=%v", code, got)
	}
	for i := 0; i < 2; i++ {
		code, got = serverOpenRequest(t, s, instance, "open-server", map[string]any{"open_operation_id": id, "url": "about:blank", "mode": "dom"})
		if code != 200 || got["closed"] != true {
			t.Fatalf("aborted identity was not retained: status=%d body=%v", code, got)
		}
	}
	if s.pending != 0 || len(s.sessions) != 0 || len(s.clientOpens) != 1 {
		t.Fatal("tombstone retry allocated native work")
	}
	if got["activation_token"] != nil || got["deferredActivationVersion"] != nil || got["source_instance"] != nil {
		t.Fatal("ordinary launch exposed a transfer protocol")
	}
}
func TestServerOpenHTTPRejectsInvalidOrUnownedIntent(t *testing.T) {
	for _, tc := range []struct {
		name, instance, op string
		body               map[string]any
		status             int
	}{
		{"missing_instance", "", "open-server", map[string]any{"open_operation_id": serverOpenTestID(), "url": "about:blank"}, 503},
		{"wrong_instance", "wrong-native-instance", "open-server", map[string]any{"open_operation_id": serverOpenTestID(), "url": "about:blank"}, 503},
		{"disabled_scramjet", "current", "open-server", map[string]any{"open_operation_id": serverOpenTestID(), "url": "about:blank", "mode": "scramjet"}, 403},
		{"unrelated_transfer_field", "current", "open-server", map[string]any{"open_operation_id": serverOpenTestID(), "source_instance": ""}, 400},
		{"unknown_status", "current", "open-server-status", map[string]any{"open_operation_id": serverOpenTestID()}, 404},
		{"status_cannot_contain_launch_fields", "current", "open-server-status", map[string]any{"open_operation_id": serverOpenTestID(), "url": "about:blank"}, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, instance := serverOpenTestStage(t)
			if tc.instance != "current" {
				instance = tc.instance
			}
			code, got := serverOpenRequest(t, s, instance, tc.op, tc.body)
			if code != tc.status {
				t.Fatalf("status=%d want=%d body=%v", code, tc.status, got)
			}
			if s.pending != 0 || len(s.sessions) != 0 || len(s.clientOpens) != 0 {
				t.Fatal("rejected/status request allocated work")
			}
			if got["closed"] == true {
				t.Fatal("unknown native outcome claimed closed")
			}
		})
	}
}
func TestServerOpenDisabledDisplayNeverReserves(t *testing.T) {
	s, instance := serverOpenTestStage(t)
	s.modes = &displayModes{screen: true}
	code, got := serverOpenRequest(t, s, instance, "open-server", map[string]any{"open_operation_id": serverOpenTestID(), "url": "about:blank", "mode": "dom"})
	if code != 403 || s.pending != 0 || len(s.clientOpens) != 0 {
		t.Fatalf("disabled display accepted or reserved: status=%d body=%v", code, got)
	}
}
func TestServerOpenCannotUseLocalTransferOperation(t *testing.T) {
	s, instance := serverOpenTestStage(t)
	code, got := serverOpenRequest(t, s, instance, "open", map[string]any{"url": "invalid-public-url", "mode": "dom"})
	if code != 403 {
		t.Fatalf("disabled Local creation route must reject before any allocation or URL work: status=%d body=%v", code, got)
	}
	if s.pending != 0 || len(s.clientOpens) != 0 {
		t.Fatal("disabled Local route reserved work")
	}
}
