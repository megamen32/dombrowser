package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"
)

func TestServerOpenPendingRetryAndPayloadConflict(t *testing.T) {
	s, instance := serverOpenTestStage(t)
	id := serverOpenTestID()
	body := map[string]any{"open_operation_id": id, "url": "about:blank", "mode": "dom"}
	raw, _ := json.Marshal(body)
	digest := sha256.Sum256(raw)
	op := &clientOpenOperation{id: id, url: "about:blank", digest: hex.EncodeToString(digest[:]), serverOnly: true, expires: time.Now().Add(time.Hour)}
	s.clientOpens = map[string]*clientOpenOperation{id: op}
	for i := 0; i < 2; i++ {
		code, got := serverOpenRequest(t, s, instance, "open-server", body)
		if code != 202 || got["opening"] != true || got["open_payload_digest"] != op.digest {
			t.Fatalf("pending retry changed its owner: status=%d body=%v", code, got)
		}
	}
	body["mode"] = "pixels"
	code, got := serverOpenRequest(t, s, instance, "open-server", body)
	if code != 409 || got["code"] != "open_operation_conflict" {
		t.Fatalf("payload change accepted: status=%d body=%v", code, got)
	}
	code, got = serverOpenRequest(t, s, instance, "abort-server-open", map[string]any{"open_operation_id": id})
	if code != 202 || got["abort_pending"] != true || got["closed"] == true {
		t.Fatalf("pending creation claimed disposed: status=%d body=%v", code, got)
	}
	if s.pending != 0 || len(s.sessions) != 0 || len(s.clientOpens) != 1 || !op.abortRequested {
		t.Fatal("retry allocated work or lost its pending abort")
	}
}

func TestServerOpenMissingNativeOwnerIsNotClosed(t *testing.T) {
	s, instance := serverOpenTestStage(t)
	id := serverOpenTestID()
	op := &clientOpenOperation{id: id, serverOnly: true, sessionID: "unavailable-original-session", ready: true, expires: time.Now().Add(time.Hour)}
	s.clientOpens = map[string]*clientOpenOperation{id: op}
	for _, operation := range []string{"open-server-status", "abort-server-open", "open-server-status"} {
		code, got := serverOpenRequest(t, s, instance, operation, map[string]any{"open_operation_id": id})
		if code != 503 && code != 202 {
			t.Fatalf("missing owner had a terminal result: status=%d body=%v", code, got)
		}
		if got["closed"] == true || got["alive"] == true || op.aborted {
			t.Fatal("missing owner was relabeled as disposed or live")
		}
	}
}

func TestServerOpenOwnerCannotEnterTransferProtocol(t *testing.T) {
	s, _ := serverOpenTestStage(t)
	st := &session{adapterOwned: true}
	s.sessions["ordinary"] = st
	if locked, err := s.lockClient("ordinary"); err == nil {
		locked.mu.Unlock()
		t.Fatal("ordinary native owner was accepted as a Local handoff")
	}
	locked, err := s.lockAdapterClient("ordinary")
	if err != nil {
		t.Fatalf("ordinary status/disposal owner was rejected: %v", err)
	}
	locked.mu.Unlock()
	id := serverOpenTestID()
	op := &clientOpenOperation{id: id, serverOnly: true, ready: true, aborted: true, expires: time.Now().Add(time.Hour)}
	s.clientOpens = map[string]*clientOpenOperation{id: op}
	if _, code, err := s.openOperationStatus(clientRequest{OpenOperationID: id}); err == nil || code != 409 {
		t.Fatal("ordinary intent was exposed through a deferred-activation route")
	}
	other := serverOpenTestID() + "x"
	legacy := &clientOpenOperation{id: other, expires: time.Now().Add(time.Hour)}
	if _, code, err := s.serverOpenReplyLocked(legacy); err == nil || code != 409 {
		t.Fatal("Local transfer intent was exposed as an ordinary server session")
	}
}
