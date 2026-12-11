package main

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

func TestClientCommittedReturnMissingCarrierCannotClaimClosed(t *testing.T) {
	f := newTransferFixture(t, 3)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	if _, err := f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	raw := json.RawMessage(` {"url":"fixture://main","storageState":{"tail":"final"}} `)
	var err error
	r, err = f.store.Finalize(owner, f.id(2), raw, json.RawMessage(`{"source_retired":true}`))
	if err != nil {
		t.Fatal(err)
	}
	s := transferTestStage(t, f.store)
	a := transferAPIEnvelope(r)
	a["session_id"] = r.Source.SessionID
	a["return_token"] = "original-return-token"
	a["final_operation_id"] = r.FinalOperationID
	a["final_payload_digest"] = r.FinalDigest
	a["final_generation"] = r.FinalGeneration
	a["destination_proof"] = map[string]any{"storage_verified": true, "final_payload_digest": r.FinalDigest, "storage_scope": r.Binding.StorageScope, "destination_scope": "local-destination-scope"}
	w := transferAPIRequest(t, s, "ack-final-return", a, nil)
	if w.Code != 503 {
		t.Fatalf("missing carrier returned %d: %s", w.Code, w.Body.String())
	}
	got, err := f.store.Status(r.ID, r.Binding)
	if err != nil || got.SourceClosed {
		t.Fatalf("missing carrier became a successful disposal: %+v %v", got, err)
	}
	w = transferAPIRequest(t, s, "final-return", a, nil)
	if w.Code != 200 {
		t.Fatalf("durable final readback returned %d: %s", w.Code, w.Body.String())
	}
	var result map[string]any
	if err = json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result["payload_json"] != string(raw) || result["source_closed"] != false {
		t.Fatalf("recovered final snapshot changed or invented closure: %v", result)
	}
}
func TestClientCommittedReturnLegacyCommitRequiresFinalAck(t *testing.T) {
	f := newTransferFixture(t, 2)
	r := f.prepare(1, "to-local")
	s := transferTestStage(t, f.store)
	a := transferAPIEnvelope(r)
	a["session_id"] = r.Source.SessionID
	a["return_token"] = "original-return-token"
	w := transferAPIRequest(t, s, "commit-return", a, nil)
	if w.Code != 409 {
		t.Fatalf("CST1 used legacy disposal path: %d %s", w.Code, w.Body.String())
	}
}
func TestTransferStoreFinalPlanIsDurableBeforeRetirement(t *testing.T) {
	f := newTransferFixture(t, 3)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	planned, ok := any(f.store).(interface {
		PlanFinal(transferOwner, string) (transferRecord, error)
	})
	if !ok {
		t.Fatal("durable final-operation planning is not implemented")
	}
	finalID := f.id(2)
	var err error
	r, err = planned.PlanFinal(owner, finalID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	f.reopen()
	r, err = f.store.Status(r.ID, r.Binding)
	if err != nil || r.FinalOperationID != finalID {
		t.Fatalf("retirement identity lost: %+v %v", r, err)
	}
	f.now = f.now.Add(24 * time.Hour)
	if _, err = f.store.Finalize(owner, finalID, json.RawMessage(`{"tail":"accepted"}`), json.RawMessage(`{"source_retired":true}`)); err != nil {
		t.Fatalf("accepted committed final identity expired: %v", err)
	}
	if _, err = f.store.Finalize(owner, f.id(3), json.RawMessage(`{"tail":"accepted"}`), json.RawMessage(`{"source_retired":true}`)); err == nil {
		t.Fatal("retirement changed immutable final identity")
	}
}
func TestTransferStoreLateFinalAckReplayKeepsReceipt(t *testing.T) {
	f := newTransferFixture(t, 2)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	var err error
	if _, err = f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(24 * time.Hour)
	r, err = f.store.Finalize(owner, f.id(2), json.RawMessage(`{"tail":"accepted"}`), json.RawMessage(`{"source_retired":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.BindLocalDestination(owner, 1, r.FinalDigest, "local-destination-scope"); err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.ConfirmSourceClosed(owner, r.FinalDigest); err != nil {
		t.Fatal(err)
	}
	proof := json.RawMessage(fmt.Sprintf(`{"alive":true,"final_payload_digest":%q,"storage_scope":%q,"source_instance":"local-final","document_id":"local-document","destination_scope":"local-destination-scope"}`, r.FinalDigest, r.Binding.StorageScope))
	r, err = f.store.Acknowledge(owner, 1, r.FinalDigest, proof)
	if err != nil {
		t.Fatal(err)
	}
	revision := r.Revision
	f.reopen()
	r, err = f.store.Acknowledge(owner, 1, r.FinalDigest, proof)
	if err != nil || r.Revision != revision {
		t.Fatalf("lost ACK cannot recover exact terminal receipt: %+v %v", r, err)
	}
}

func TestClientCommittedReturnWrongFinalIDCannotBindDestination(t *testing.T) {
	f := newTransferFixture(t, 3)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	if _, err := f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	var err error
	r, err = f.store.Finalize(owner, f.id(2), json.RawMessage(`{"tail":"accepted"}`), json.RawMessage(`{"source_retired":true}`))
	if err != nil {
		t.Fatal(err)
	}
	s := transferTestStage(t, f.store)
	a := transferAPIEnvelope(r)
	a["session_id"] = r.Source.SessionID
	a["return_token"] = "original-return-token"
	a["final_operation_id"] = f.id(3)
	a["final_payload_digest"] = r.FinalDigest
	a["final_generation"] = r.FinalGeneration
	a["destination_proof"] = map[string]any{"storage_verified": true, "final_payload_digest": r.FinalDigest, "storage_scope": r.Binding.StorageScope, "destination_scope": "wrong-final-scope"}
	w := transferAPIRequest(t, s, "ack-final-return", a, nil)
	if w.Code != 409 {
		t.Errorf("wrong final ID returned %d: %s", w.Code, w.Body.String())
	}
	got, err := f.store.Status(r.ID, r.Binding)
	if err != nil {
		t.Fatal(err)
	}
	if got.DestinationScope != "" || got.SourceClosed {
		t.Fatalf("wrong final tuple claimed destination or source closure: %+v", got)
	}
}
func TestClientCommittedReturnClosedReceiptSurvivesProcessRestart(t *testing.T) {
	f := newTransferFixture(t, 3)
	r := f.prepare(1, "to-local")
	owner := transferTestOwner(r)
	if _, err := f.store.Commit(owner, r.BaselineDigest); err != nil {
		t.Fatal(err)
	}
	var err error
	r, err = f.store.Finalize(owner, f.id(2), json.RawMessage(`{"tail":"accepted"}`), json.RawMessage(`{"source_retired":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.BindLocalDestination(owner, 1, r.FinalDigest, "original-local-scope"); err != nil {
		t.Fatal(err)
	}
	if _, err = f.store.ConfirmSourceClosed(owner, r.FinalDigest); err != nil {
		t.Fatal(err)
	}
	f.reopen()
	s := transferTestStage(t, f.store)
	a := transferAPIEnvelope(r)
	a["session_id"] = r.Source.SessionID
	a["return_token"] = "original-return-token"
	a["final_operation_id"] = r.FinalOperationID
	a["final_payload_digest"] = r.FinalDigest
	a["final_generation"] = r.FinalGeneration
	a["destination_proof"] = map[string]any{"storage_verified": true, "final_payload_digest": r.FinalDigest, "storage_scope": r.Binding.StorageScope, "destination_scope": "original-local-scope"}
	w := transferAPIRequest(t, s, "ack-final-return", a, nil)
	if w.Code != 200 {
		t.Fatalf("lost ACK recovery returned %d: %s", w.Code, w.Body.String())
	}
	var got map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if got["source_closed"] != true || got["closed"] != true || got["destination_scope"] != "original-local-scope" {
		t.Fatalf("closed receipt lost exact scope: %v", got)
	}
	if _, err = f.store.Payload(owner, "final"); err != nil {
		t.Fatalf("source Close ACK deleted recovery bytes before Local activation: %v", err)
	}
}
