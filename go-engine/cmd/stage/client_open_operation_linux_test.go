//go:build linux

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// This proxy drops only a completed, successful HTTP publication. The owned
// native session has really been prepared/disposed before its response is lost.
type openPublicationProxy struct {
	stage                       *stage
	dropOpen, dropAbort         atomic.Bool
	opensDropped, abortsDropped atomic.Int32
}

func (p *openPublicationProxy) serve(w http.ResponseWriter, r *http.Request) {
	recorded := httptest.NewRecorder()
	p.stage.ServeHTTP(recorded, r)
	drop := false
	if recorded.Code == http.StatusOK {
		if r.URL.Path == "/internal/client/open" && p.dropOpen.CompareAndSwap(true, false) {
			p.opensDropped.Add(1)
			drop = true
		}
		if r.URL.Path == "/internal/client/abort-open" && p.dropAbort.CompareAndSwap(true, false) {
			p.abortsDropped.Add(1)
			drop = true
		}
	}
	if drop {
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			_ = conn.Close()
		}
		return
	}
	for key, values := range recorded.Header() {
		for _, value := range values {
			w.Header().Add(key, value)
		}
	}
	w.WriteHeader(recorded.Code)
	_, _ = w.Write(recorded.Body.Bytes())
}
func postOperationHTTP(base, op string, body []byte) (int, []byte, error) {
	request, err := http.NewRequest("POST", base+"/internal/client/"+op, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	request.Header.Set("Authorization", "Engine "+clientTestSecret)
	request.Header.Set("Content-Type", "application/json")
	response, err := (&http.Client{Timeout: 30 * time.Second}).Do(request)
	if err != nil {
		return 0, nil, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	return response.StatusCode, data, err
}
func operationIdentity(args map[string]any) map[string]any {
	result := map[string]any{}
	for _, name := range []string{"open_operation_id", "source_instance", "storage_scope", "owner_capability_digest"} {
		result[name] = args[name]
	}
	return result
}
func decodeOperationReply(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var reply map[string]any
	if err := json.Unmarshal(body, &reply); err != nil {
		t.Fatal("decode native operation reply", err)
	}
	return reply
}
func requireAbortedOperation(t *testing.T, code int, body []byte, id any, expiry int64) {
	t.Helper()
	reply := decodeOperationReply(t, body)
	if code != 200 || reply["open_operation_id"] != id || reply["activation_state"] != "aborted" || reply["closed"] != true {
		t.Fatalf("exact prepared operation was not confirmed disposed: HTTP %d %s", code, body)
	}
	if expiry != 0 && reply["open_expires_at"] != float64(expiry) {
		t.Fatal("operation recovery extended its original native lifetime")
	}
}
func TestClientDeferredOpenPublicationRecoveryLive(t *testing.T) {
	s, _ := deferredActivationFixture(t, false, false)
	proxy := &openPublicationProxy{stage: s}
	proxy.dropOpen.Store(true)
	host := httptest.NewServer(http.HandlerFunc(proxy.serve))
	defer host.Close()
	args := deferredActivationRequest()
	body, err := json.Marshal(args)
	if err != nil {
		t.Fatal(err)
	}
	if code, _, err := postOperationHTTP(host.URL, "open", body); err == nil || proxy.opensDropped.Load() != 1 {
		t.Fatalf("successful native open HTTP publication was not lost: code=%d error=%v", code, err)
	}
	status := clientCall(s, "open-status", map[string]any{"open_operation_id": args["open_operation_id"]}, clientTestSecret)
	var opened deferredOpenReply
	if status.Code != 200 || json.Unmarshal(status.Body.Bytes(), &opened) != nil || opened.ID == "" || opened.State != "prepared" || !opened.Verified {
		t.Fatalf("lost successful open could not recover its exact native owner: HTTP %d %s", status.Code, status.Body.String())
	}
	digest := sha256.Sum256(body)
	if opened.Digest != hex.EncodeToString(digest[:]) {
		t.Fatal("native open digest did not cover the exact received HTTP JSON bytes")
	}
	s.mu.Lock()
	original := s.sessions[opened.ID]
	count := len(s.sessions)
	s.mu.Unlock()
	if original == nil || count != 1 {
		t.Fatal("lost open publication lost or duplicated the native owner")
	}
	code, replayed, err := postOperationHTTP(host.URL, "open", body)
	if err != nil {
		t.Fatal(err)
	}
	var duplicate deferredOpenReply
	if code != 200 || json.Unmarshal(replayed, &duplicate) != nil || duplicate.ID != opened.ID || duplicate.Token != opened.Token || duplicate.Digest != opened.Digest || duplicate.Expires != opened.Expires {
		t.Fatalf("identical open replay replaced or extended the prepared owner: HTTP %d %s", code, replayed)
	}
	s.mu.Lock()
	same := s.sessions[opened.ID] == original
	count = len(s.sessions)
	s.mu.Unlock()
	if !same || count != 1 {
		t.Fatal("same open operation created another native copy")
	}
	if value, err := original.tabs[original.active].Evaluate("typeof globalThis.__activationRuns==='undefined'"); err != nil || value != "true" {
		t.Fatal("operation recovery executed application code", value, err)
	}
	// Even semantically equivalent JSON has a different raw publication digest.
	changed := append(append([]byte(nil), body...), '\n')
	code, conflict, err := postOperationHTTP(host.URL, "open", changed)
	if err != nil || code != 409 || !strings.Contains(string(conflict), "open_operation_conflict") {
		t.Fatal("same operation accepted changed wire bytes", code, err)
	}

	proxy.dropAbort.Store(true)
	identity, err := json.Marshal(operationIdentity(args))
	if err != nil {
		t.Fatal(err)
	}
	if code, _, err := postOperationHTTP(host.URL, "abort-open", identity); err == nil || proxy.abortsDropped.Load() != 1 {
		t.Fatalf("successful native disposal HTTP publication was not lost: code=%d error=%v", code, err)
	}
	status = clientCall(s, "open-status", map[string]any{"open_operation_id": args["open_operation_id"]}, clientTestSecret)
	requireAbortedOperation(t, status.Code, status.Body.Bytes(), args["open_operation_id"], opened.Expires)
	s.mu.Lock()
	receipt, hasReceipt := s.activationAborts[opened.ID]
	count = len(s.sessions)
	s.mu.Unlock()
	if !hasReceipt || !receipt.expires.After(time.Now().Add(11*time.Hour)) {
		t.Fatal("native abort acknowledgement expires before the 12-hour frontend recovery window")
	}
	if count != 0 || original.browser.Alive() {
		t.Fatal("confirmed abort left its native browser context published")
	}
	// The lost response is retried after actual disposal, without changing clocks
	// or deadlines. The 12-hour receipt bound above is checked independently.
	time.Sleep(30 * time.Millisecond)
	code, aborted, err := postOperationHTTP(host.URL, "abort-open", identity)
	if err != nil {
		t.Fatal(err)
	}
	requireAbortedOperation(t, code, aborted, args["open_operation_id"], opened.Expires)
	lateNative := clientCall(s, "abort-prepared", map[string]any{"session_id": opened.ID, "activation_token": opened.Token}, clientTestSecret)
	if lateNative.Code != 200 || decodeOperationReply(t, lateNative.Body.Bytes())["closed"] != true {
		t.Fatal("lost native abort receipt could not be replayed", lateNative.Code)
	}
	// A confirmed unknown-ID tombstone is the only negative proof that also
	// prevents an in-flight HTTP request arriving after cancellation from opening.
	late := deferredActivationRequest()
	tombstone := clientCall(s, "abort-open", operationIdentity(late), clientTestSecret)
	requireAbortedOperation(t, tombstone.Code, tombstone.Body.Bytes(), late["open_operation_id"], 0)
	tombstoneExpiry := int64(decodeOperationReply(t, tombstone.Body.Bytes())["open_expires_at"].(float64))
	lateOpen := clientCall(s, "open", late, clientTestSecret)
	requireAbortedOperation(t, lateOpen.Code, lateOpen.Body.Bytes(), late["open_operation_id"], tombstoneExpiry)
	s.mu.Lock()
	count = len(s.sessions)
	s.mu.Unlock()
	if count != 0 {
		t.Fatal("late open crossed its atomic abort tombstone")
	}
	native, err := s.engine.Open()
	if err != nil {
		t.Fatal("confirmed disposal did not release native admission", err)
	}
	if err = native.Close(); err != nil {
		t.Fatal(err)
	}
	t.Log("Real native preparation and disposal survived total HTTP response loss; exact wire digest, fixed recovery expiry, and atomic late-open tombstone were preserved.")
}

func TestClientDeferredOpenAbortDuringCreationLive(t *testing.T) {
	s, _ := deferredActivationFixture(t, false, false)
	args := deferredActivationRequest()
	opened := make(chan *httptest.ResponseRecorder, 1)
	go func() { opened <- clientCall(s, "open", args, clientTestSecret) }()
	var operation *clientOpenOperation
	for until := time.Now().Add(3 * time.Second); ; {
		s.mu.Lock()
		operation = s.clientOpens[args["open_operation_id"].(string)]
		s.mu.Unlock()
		if operation != nil {
			operation.mu.Lock()
			ready := operation.ready
			operation.mu.Unlock()
			if ready {
				t.Fatal("native creation finished before the in-flight cancellation boundary was observed")
			}
			break
		}
		if time.Now().After(until) {
			t.Fatal("open operation was not registered before native creation")
		}
		time.Sleep(time.Millisecond)
	}
	pending := clientCall(s, "abort-open", operationIdentity(args), clientTestSecret)
	pendingBody := decodeOperationReply(t, pending.Body.Bytes())
	if pending.Code != 202 || pendingBody["abort_pending"] != true || pendingBody["closed"] == true {
		t.Fatalf("in-flight abort claimed disposal before native construction settled: HTTP %d %s", pending.Code, pending.Body.String())
	}
	select {
	case reply := <-opened:
		requireAbortedOperation(t, reply.Code, reply.Body.Bytes(), args["open_operation_id"], 0)
	case <-time.After(15 * time.Second):
		t.Fatal("cancelled native construction did not settle to its exact disposed operation")
	}
	status := clientCall(s, "open-status", map[string]any{"open_operation_id": args["open_operation_id"]}, clientTestSecret)
	requireAbortedOperation(t, status.Code, status.Body.Bytes(), args["open_operation_id"], 0)
	s.mu.Lock()
	count := len(s.sessions)
	s.mu.Unlock()
	if count != 0 {
		t.Fatal("cancelled in-flight open published a live provisional destination")
	}
	native, err := s.engine.Open()
	if err != nil {
		t.Fatal("settled in-flight abort left native admission charged", err)
	}
	if err = native.Close(); err != nil {
		t.Fatal(err)
	}
}
