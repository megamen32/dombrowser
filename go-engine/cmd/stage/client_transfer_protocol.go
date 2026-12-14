package main

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"
)

type transferActionLock struct {
	mu    sync.Mutex
	users int
}

func (s *stage) lockTransferAction(id string) func() {
	s.mu.Lock()
	if s.transferActionLocks == nil {
		s.transferActionLocks = map[string]*transferActionLock{}
	}
	l := s.transferActionLocks[id]
	if l == nil {
		l = &transferActionLock{}
		s.transferActionLocks[id] = l
	}
	l.users++
	s.mu.Unlock()
	l.mu.Lock()
	return func() {
		l.mu.Unlock()
		s.mu.Lock()
		l.users--
		if l.users == 0 {
			delete(s.transferActionLocks, id)
		}
		s.mu.Unlock()
	}
}
func transferOwnerOf(a clientRequest) transferOwner {
	id := a.TransferID
	if id == "" {
		id = a.OpenOperationID
	}
	return transferOwner{ID: id, JournalID: a.TransferJournalID, Token: a.CommitToken, Binding: transferBinding{SourceInstance: a.SourceInstance, StorageScope: a.StorageScope, OwnerCapabilityDigest: a.OwnerCapabilityDigest}}
}
func transferRecordOwner(r transferRecord) transferOwner {
	return transferOwner{ID: r.ID, JournalID: r.JournalID, Token: r.CommitToken, Binding: r.Binding}
}
func newTransferOperationID() (string, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", err
	}
	id[6] = (id[6] & 15) | 64
	id[8] = (id[8] & 63) | 128
	return fmt.Sprintf("op-%013d-%x-%x-%x-%x-%x", time.Now().UnixMilli(), id[0:4], id[4:6], id[6:8], id[8:10], id[10:]), nil
}
func transferReply(r transferRecord, extra map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range extra {
		out[k] = v
	}
	for k, v := range map[string]any{
		"committedStorageTransferVersion": committedStorageTransferVersion,
		"transfer_id":                     r.ID, "transfer_journal_id": r.JournalID, "commit_token": r.CommitToken,
		"baseline_digest": r.BaselineDigest, "transfer_phase": r.Phase, "transfer_revision": r.Revision,
		"commit_revision": r.CommitRevision, "final_revision": r.FinalRevision, "final_generation": r.FinalGeneration,
		"source_instance": r.Binding.SourceInstance, "storage_scope": r.Binding.StorageScope, "owner_capability_digest": r.Binding.OwnerCapabilityDigest,
		"source_retired": r.SourceRetired, "source_closed": r.SourceClosed, "baseline_disposed": r.BaselineDisposed,
		"open_operation_id": r.ID, "open_payload_digest": r.BaselineDigest, "open_expires_at": r.PrecommitExpiresAt,
	} {
		out[k] = v
	}
	if r.DestinationScope != "" {
		out["destination_scope"] = r.DestinationScope
	}
	if r.FinalOperationID != "" {
		out["final_operation_id"] = r.FinalOperationID
		out["final_payload_digest"] = r.FinalDigest
	}
	copy := r.Baseline
	if r.Direction == "to-local" {
		copy = r.Source
	} else if r.Destination.SessionID != "" {
		copy = r.Destination
	}
	if copy.SessionID != "" {
		out["session_id"] = copy.SessionID
	}
	if copy.InstanceID != "" {
		out["session_instance_id"] = copy.InstanceID
	}
	if copy.ActivationToken != "" {
		out["activation_token"] = copy.ActivationToken
	}
	if r.Phase == "aborted" {
		out["closed"] = true
		out["activation_state"] = "aborted"
	}
	return out
}
func writeTransferReply(w http.ResponseWriter, r transferRecord, extra map[string]any) {
	writeJSON(w, transferReply(r, extra))
}
func writeTransferFailure(w http.ResponseWriter, r transferRecord, err error) {
	code := transferStatusCode(err)
	if r.ID == "" {
		problem(w, code, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	writeTransferReply(w, r, map[string]any{"error": err.Error(), "pending": true})
}
func transferJSON(value any) json.RawMessage { raw, _ := json.Marshal(value); return raw }
