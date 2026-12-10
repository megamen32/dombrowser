package main

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func transferTestStage(t *testing.T, store *transferStore) *stage {
	t.Helper()
	s := &stage{transfers: store, transferInstance: "native-test-instance", sessions: map[string]*session{}}
	if err := s.configureClient(strings.Repeat("transfer-client-", 3)); err != nil {
		t.Fatal(err)
	}
	return s
}
func transferAPIRequest(t *testing.T, s *stage, op string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "/internal/client/"+op, bytes.NewReader(raw))
	r.Header.Set("Authorization", "Engine "+strings.Repeat("transfer-client-", 3))
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	if !s.clientHTTP(w, r) {
		t.Fatal("adapter did not handle private transfer operation")
	}
	return w
}
func transferAPIEnvelope(r transferRecord) map[string]any {
	return map[string]any{"committedStorageTransferVersion": 1, "transfer_id": r.ID, "transfer_journal_id": r.JournalID, "commit_token": r.CommitToken, "baseline_digest": r.BaselineDigest, "source_instance": r.Binding.SourceInstance, "storage_scope": r.Binding.StorageScope, "owner_capability_digest": r.Binding.OwnerCapabilityDigest, "transfer_revision": r.Revision}
}

func TestClientTransferCommitReplyRecoveryAndOwnerFence(t *testing.T) {
	f := newTransferFixture(t, 3)
	r := f.prepare(1, "to-local")
	s := transferTestStage(t, f.store)
	a := transferAPIEnvelope(r)
	w := transferAPIRequest(t, s, "commit-transfer", a, nil)
	if w.Code != 200 {
		t.Fatalf("durable commit returned %d: %s", w.Code, w.Body.String())
	}
	var first map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &first); err != nil {
		t.Fatal(err)
	}
	if first["transfer_phase"] != "committed" || first["baseline_digest"] != r.BaselineDigest {
		t.Fatalf("commit receipt lacks exact lineage: %v", first)
	}
	f.reopen()
	s.transfers = f.store
	w = transferAPIRequest(t, s, "commit-transfer", a, nil)
	if w.Code != 200 {
		t.Fatalf("lost ACK recovery returned %d", w.Code)
	}
	var retry map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &retry)
	if retry["commit_token"] != first["commit_token"] || retry["commit_revision"] != first["commit_revision"] {
		t.Fatalf("replay minted a new commit: %v", retry)
	}
	a["storage_scope"] = "other-partition"
	w = transferAPIRequest(t, s, "transfer-status", a, nil)
	if w.Code != 409 || strings.Contains(w.Body.String(), "storageState") {
		t.Fatalf("wrong owner observed snapshot: %d %s", w.Code, w.Body.String())
	}
}
func TestClientTransferBaselineCannotUseLegacyActivationOrAbort(t *testing.T) {
	f := newTransferFixture(t, 3)
	r := f.prepare(1, "to-go")
	owner := transferTestOwner(r)
	copy := transferNativeCopy{OperationID: r.ID, SessionID: "baseline-session", ActivationToken: "baseline-ticket", InstanceID: "native-test-instance"}
	if _, err := f.store.SetBaseline(owner, copy); err != nil {
		t.Fatal(err)
	}
	s := transferTestStage(t, f.store)
	for _, op := range []string{"activate", "activation-status", "abort-prepared"} {
		w := transferAPIRequest(t, s, op, map[string]any{"session_id": copy.SessionID, "activation_token": copy.ActivationToken}, nil)
		if w.Code != 409 {
			t.Fatalf("legacy %s bypassed baseline lineage fence: %d %s", op, w.Code, w.Body.String())
		}
	}
	w := transferAPIRequest(t, s, "abort-open", map[string]any{"open_operation_id": r.ID, "source_instance": r.Binding.SourceInstance, "storage_scope": r.Binding.StorageScope, "owner_capability_digest": r.Binding.OwnerCapabilityDigest}, nil)
	if w.Code != 409 {
		t.Fatalf("legacy abort-open created a false cancellation: %d %s", w.Code, w.Body.String())
	}
}
func TestClientTransferWrongJournalCannotCommit(t *testing.T) {
	f := newTransferFixture(t, 2)
	r := f.prepare(1, "to-local")
	s := transferTestStage(t, f.store)
	w := transferAPIRequest(t, s, "commit-transfer", transferAPIEnvelope(r), map[string]string{"X-DOMBrowser-Transfer-Journal": "cst1-replacement"})
	if w.Code != 503 {
		t.Fatalf("replacement journal status=%d body=%s", w.Code, w.Body.String())
	}
	got, err := f.store.Status(r.ID, r.Binding)
	if err != nil || got.Phase != "prepared" {
		t.Fatalf("wrong journal mutated the commit: %+v %v", got, err)
	}
}
func TestClientTransferNoJournalFailsClosed(t *testing.T) {
	s := transferTestStage(t, nil)
	w := transferAPIRequest(t, s, "transfer-status", map[string]any{"committedStorageTransferVersion": 1, "transfer_id": "op-1800000000001-00000000-0000-4000-8000-000000000001"}, nil)
	if w.Code != 503 {
		t.Fatalf("unconfigured transfer status=%d %s", w.Code, w.Body.String())
	}
}

func transferTestPreparedFinal(t *testing.T) (*transferFixture, transferRecord) {
	t.Helper()
	f := newTransferFixture(t, 3)
	r := f.prepare(1, "to-go")
	owner := transferTestOwner(r)
	baseline := transferNativeCopy{OperationID: r.ID, SessionID: "baseline-session", ActivationToken: "baseline-ticket", InstanceID: "native-test-instance"}
	var err error
	if _, err = f.store.SetBaseline(owner, baseline); err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	r, err = f.store.Finalize(owner, f.id(2), json.RawMessage(` {"tail":"accepted-final"} `), json.RawMessage(`{"source_retired":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.ConfirmBaselineDisposed(owner, baseline); err != nil {
		t.Fatal(err)
	}
	r, err = f.store.BeginDestination(owner, f.id(3), "native-test-instance")
	if err != nil {
		t.Fatal(err)
	}
	r, err = f.store.BindDestination(owner, 1, transferNativeCopy{OperationID: f.id(3), SessionID: "final-session", ActivationToken: "final-ticket", InstanceID: "native-test-instance", Generation: 1})
	if err != nil {
		t.Fatal(err)
	}
	return f, r
}
func TestClientTransferPendingRetainsAcceptedSnapshot(t *testing.T) {
	f, r := transferTestPreparedFinal(t)
	s := transferTestStage(t, f.store)
	a := transferAPIEnvelope(r)
	w := transferAPIRequest(t, s, "transfer-status", a, nil)
	if w.Code != 503 {
		t.Fatalf("missing inert native copy status=%d", w.Code)
	}
	var got map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if got["final_payload_json"] != ` {"tail":"accepted-final"} ` || got["alive"] == true || got["storage_verified"] == true {
		t.Fatalf("pending status lost accepted bytes or claimed liveness: %v", got)
	}
	a["owner_capability_digest"] = strings.Repeat("b", 64)
	w = transferAPIRequest(t, s, "transfer-status", a, nil)
	if w.Code != 409 || strings.Contains(w.Body.String(), "accepted-final") {
		t.Fatalf("wrong owner observed accepted bytes: %d %s", w.Code, w.Body.String())
	}
	a = transferAPIEnvelope(r)
	w = transferAPIRequest(t, s, "transfer-status", a, map[string]string{"X-DOMBrowser-Transfer-Journal": "cst1-replacement"})
	if w.Code != 503 || strings.Contains(w.Body.String(), "accepted-final") {
		t.Fatalf("wrong journal exposed accepted bytes: %d %s", w.Code, w.Body.String())
	}
}
func TestClientTransferDeadTargetCannotAcknowledgeCachedActivation(t *testing.T) {
	f, r := transferTestPreparedFinal(t)
	owner := transferTestOwner(r)
	var err error
	r, err = f.store.BeginActivation(owner, 1, r.FinalDigest)
	if err != nil {
		t.Fatal(err)
	}
	r, err = f.store.ConfirmActivated(owner, 1, r.Destination)
	if err != nil {
		t.Fatal(err)
	}
	s := transferTestStage(t, f.store)
	a := transferAPIEnvelope(r)
	a["final_operation_id"] = r.FinalOperationID
	a["final_payload_digest"] = r.FinalDigest
	a["final_generation"] = 1
	a["destination_proof"] = map[string]any{"alive": true, "final_payload_digest": r.FinalDigest, "storage_scope": r.Binding.StorageScope, "source_instance": "old-live-document", "document_id": "cached-document"}
	w := transferAPIRequest(t, s, "ack-transfer", a, nil)
	if w.Code != 503 {
		t.Fatalf("cached alive receipt authorized cleanup: %d %s", w.Code, w.Body.String())
	}
	got, err := f.store.Status(r.ID, r.Binding)
	if err != nil || got.Phase != "activated" || !got.PayloadRetained {
		t.Fatalf("dead target consumed durable snapshot: %+v %v", got, err)
	}
}
