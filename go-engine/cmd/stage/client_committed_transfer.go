package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func (s *stage) clientCommittedTransferHTTP(w http.ResponseWriter, a clientRequest, op string, raw []byte) bool {
	controlled := op == "commit-transfer" || op == "finalize-transfer" || op == "transfer-status" || op == "activate-transfer" || op == "ack-transfer" || op == "abort-transfer"
	if !controlled {
		return false
	}
	if a.CommittedStorageTransferVersion != committedStorageTransferVersion {
		problem(w, 400, errors.New("committed storage transfer version is required"))
		return true
	}
	if s.transfers == nil || s.transfers.JournalID() == "" {
		problem(w, 503, errors.New("durable supported-storage journal is unavailable"))
		return true
	}
	owner := transferOwnerOf(a)
	sourceLookup := op == "transfer-status" && owner.ID == "" && a.SessionID != ""
	if !validTransferBinding(owner.Binding) || owner.ID == "" && !sourceLookup {
		problem(w, 400, errors.New("exact transfer owner is required"))
		return true
	}
	if sourceLookup {
		prior, err := s.transfers.ReturnForSource(a.SessionID, owner.Binding)
		if err != nil && transferStatusCode(err) == 404 {
			st, lockErr := s.lockReturnSource(a)
			if lockErr != nil {
				problem(w, 503, errors.New("original native source is unavailable"))
				return true
			}
			prior, err = s.transfers.ReturnForSource(a.SessionID, owner.Binding)
			if err != nil && transferStatusCode(err) == 404 {
				tab := st.tabs[st.active]
				if tab == nil || !st.browser.Alive() {
					st.mu.Unlock()
					problem(w, 503, errors.New("original native source is unavailable"))
					return true
				}
				document, probeErr := tab.CommittedDestinationIdentity()
				st.mu.Unlock()
				if probeErr != nil {
					problem(w, 503, probeErr)
					return true
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(404)
				writeJSON(w, map[string]any{"error": "no committed return preparation exists", "code": "transfer_operation_unknown", "source_alive": true, "source_document_id": document})
				return true
			}
			st.mu.Unlock()
		}
		if err != nil {
			problem(w, transferStatusCode(err), err)
			return true
		}
		owner.ID = prior.ID
	}
	unlock := s.lockTransferAction(owner.ID)
	defer unlock()
	r, err := s.transfers.Status(owner.ID, owner.Binding)
	if err != nil {
		problem(w, transferStatusCode(err), err)
		return true
	}
	if op == "transfer-status" {
		// A lost preparation ACK can recover its token using the exact original
		// owner. Every other operation requires the journal and commit token.
		if owner.JournalID != "" && owner.JournalID != r.JournalID || owner.Token != "" && !transferSame(owner.Token, r.CommitToken) ||
			a.BaselineDigest != "" && a.BaselineDigest != r.BaselineDigest || owner.Token == "" && r.Direction == "to-go" && a.BaselineDigest != r.BaselineDigest {
			problem(w, 409, errors.New("transfer recovery owner changed"))
			return true
		}
		owner = transferRecordOwner(r)
		extra := map[string]any{"pending": r.Phase != "activated" && r.Phase != "acknowledged" && r.Phase != "aborted"}
		if r.PayloadRetained {
			kind := "baseline"
			if r.FinalDigest != "" {
				kind = "final"
			}
			payload, e := s.transfers.Payload(owner, kind)
			if e != nil {
				writeTransferFailure(w, r, e)
				return true
			}
			if r.Direction == "to-local" {
				if e = json.Unmarshal(payload, &extra); e != nil {
					writeTransferFailure(w, r, e)
					return true
				}
				extra["payload_json"] = string(payload)
			} else {
				extra[kind+"_payload"] = payload
				extra[kind+"_payload_json"] = string(payload)
			}
		}
		if r.Direction == "to-go" && (r.Phase == "prepared" || r.Phase == "final-prepared") {
			copy := r.Baseline
			if r.Phase == "final-prepared" {
				copy = r.Destination
			}
			state, e := s.preparedTransferReply(copy)
			if e != nil {
				writeTransferStatusPending(w, r, extra, e)
				return true
			}
			for k, v := range state {
				extra[k] = v
			}
		}
		if r.Direction == "to-go" && (r.Phase == "activation-pending" || r.Phase == "activated" || r.Phase == "acknowledged") {
			var state map[string]any
			r, state, err = s.activateCommittedTransfer(owner, r, false)
			if err != nil {
				writeTransferStatusPending(w, r, extra, err)
				return true
			}
			for k, v := range state {
				extra[k] = v
			}
		}
		writeTransferReply(w, r, extra)
		return true
	}
	if owner.JournalID != r.JournalID || !transferSame(owner.Token, r.CommitToken) {
		problem(w, 409, errors.New("transfer journal or commit token changed"))
		return true
	}
	if a.BaselineDigest != r.BaselineDigest {
		problem(w, 409, errors.New("baseline snapshot digest changed"))
		return true
	}
	switch op {
	case "commit-transfer":
		if r.Direction == "to-go" && r.Baseline.SessionID == "" {
			writeTransferFailure(w, r, transferFailure(409, "verified inert baseline is pending"))
			return true
		}
		r, err = s.transfers.Commit(owner, a.BaselineDigest)
	case "abort-transfer":
		if r.Phase != "prepared" && r.Phase != "aborted" {
			writeTransferFailure(w, r, transferFailure(409, "source retirement committed; original application rollback is unavailable"))
			return true
		}
		if r.Direction == "to-local" {
			writeTransferFailure(w, r, transferFailure(409, "native return preparation must use cancel-return"))
			return true
		}
		r, err = s.disposeTransferBaseline(owner, r)
		if err == nil {
			r, err = s.transfers.AbortPrepared(owner)
		}
	case "finalize-transfer":
		if r.Direction != "to-go" || !a.SourceRetired {
			writeTransferFailure(w, r, transferFailure(409, "exact retired Local source is required"))
			return true
		}
		if err = s.validateCommittedSnapshot(a); err != nil {
			writeTransferFailure(w, r, err)
			return true
		}
		evidence := a.RetirementEvidence
		if len(evidence) == 0 {
			evidence = transferJSON(map[string]any{"source_retired": true, "source_instance": a.SourceInstance, "storage_scope": a.StorageScope})
		}
		r, err = s.transfers.Finalize(owner, a.FinalOperationID, json.RawMessage(raw), evidence)
		if err == nil {
			r, err = s.disposeTransferBaseline(owner, r)
		}
		if err == nil {
			var extra map[string]any
			r, extra, err = s.prepareTransferFinal(owner, r)
			if err == nil {
				writeTransferReply(w, r, extra)
				return true
			}
		}
	case "activate-transfer":
		if a.FinalOperationID != r.FinalOperationID || a.FinalPayloadDigest != r.FinalDigest || a.FinalGeneration != r.FinalGeneration || a.SessionID != r.Destination.SessionID || !transferSame(a.ActivationToken, r.Destination.ActivationToken) {
			writeTransferFailure(w, r, transferFailure(409, "final activation lineage changed"))
			return true
		}
		var extra map[string]any
		r, extra, err = s.activateCommittedTransfer(owner, r, true)
		if err == nil {
			writeTransferReply(w, r, extra)
			return true
		}
	case "ack-transfer":
		if a.FinalOperationID != r.FinalOperationID {
			writeTransferFailure(w, r, transferFailure(409, "final acknowledgment lineage changed"))
			return true
		}
		var live map[string]any
		if r.Direction == "to-go" {
			r, live, err = s.activateCommittedTransfer(owner, r, false)
			if err == nil {
				var proof struct {
					Document string `json:"document_id"`
				}
				if json.Unmarshal(a.DestinationProof, &proof) != nil || proof.Document != live["destination_document_id"] {
					err = transferFailure(409, "live destination document changed")
				}
			}
		} else {
			var proof struct {
				Document string `json:"document_id"`
			}
			if json.Unmarshal(a.DestinationProof, &proof) != nil {
				err = transferFailure(409, "live Local destination proof is required")
			} else {
				live = map[string]any{"alive": true, "destination_document_id": proof.Document}
			}
		}
		if err == nil {
			r, err = s.transfers.Acknowledge(owner, a.FinalGeneration, a.FinalPayloadDigest, a.DestinationProof)
			if err == nil {
				writeTransferReply(w, r, live)
				return true
			}
		}

	}
	if err != nil {
		writeTransferFailure(w, r, err)
	} else {
		writeTransferReply(w, r, nil)
	}
	return true
}

func (s *stage) validateCommittedSnapshot(a clientRequest) error {
	if a.CommittedStorageTransferVersion != committedStorageTransferVersion || a.DeferredActivationVersion != engine.DeferredActivationVersion || a.SessionStorageTransferVersion != engine.SessionStorageTransferVersion || a.SessionStorage == nil || a.State == nil || a.StorageTransferVersion != engine.StorageTransferVersion || a.State.StorageVersion != engine.StorageTransferVersion {
		return transferFailure(400, "complete supported storage versions and snapshot are required")
	}
	if a.Mode != "" && a.Mode != "dom" && a.Mode != "pixels" {
		return transferFailure(400, "invalid final display mode")
	}
	if !fixtureURL(a.URL) {
		if err := engine.ValidatePublicURL(a.URL); err != nil {
			return transferFailure(400, err.Error())
		}
	}
	if err := engine.ValidateSessionStorageState(*a.SessionStorage, !fixtureURL(a.URL)); err != nil {
		return transferFailure(400, err.Error())
	}
	return nil
}
func (s *stage) openCommittedTransfer(a clientRequest, raw []byte) (map[string]any, int, error) {
	if s.transfers == nil || s.transfers.JournalID() == "" {
		return nil, 503, errors.New("durable supported-storage journal is unavailable")
	}
	if err := s.validateCommittedSnapshot(a); err != nil {
		return nil, transferStatusCode(err), err
	}
	if !validClientOpenBinding(a) || a.TransferID != "" && a.TransferID != a.OpenOperationID {
		return nil, 400, errors.New("invalid committed transfer identity")
	}
	unlock := s.lockTransferAction(a.OpenOperationID)
	defer unlock()
	binding := transferOwnerOf(a).Binding
	r, err := s.transfers.Prepare(a.OpenOperationID, "to-go", binding, json.RawMessage(raw), transferNativeCopy{})
	if err != nil {
		return nil, transferStatusCode(err), err
	}
	owner := transferRecordOwner(r)
	if r.Phase != "prepared" {
		return transferReply(r, nil), 200, nil
	}
	if r.Baseline.InstanceID != "" && r.Baseline.InstanceID != s.transferInstance {
		return transferReply(r, nil), 503, errors.New("original inert baseline process is unavailable; durable data retained")
	}
	r, err = s.transfers.BeginBaseline(owner, s.transferInstance)
	if err != nil {
		return transferReply(r, nil), transferStatusCode(err), err
	}
	result, code, err := s.openOperation(a, sha256.Sum256(raw))
	if err != nil {
		return transferReply(r, result), code, err
	}
	if result["activation_state"] != "prepared" || result["storage_verified"] != true {
		return transferReply(r, result), 202, nil
	}
	sessionID, _ := result["session_id"].(string)
	activationToken, _ := result["activation_token"].(string)
	r, err = s.transfers.SetBaseline(owner, transferNativeCopy{OperationID: r.ID, SessionID: sessionID, ActivationToken: activationToken, InstanceID: s.transferInstance})
	if err != nil {
		return transferReply(r, result), transferStatusCode(err), err
	}
	return transferReply(r, result), 200, nil
}

// Every physical disposal below is checked against the exact per-process copy.
// An absent process/session is unknown, never evidence of a successful abort.
func (s *stage) disposeTransferBaseline(owner transferOwner, r transferRecord) (transferRecord, error) {
	if r.BaselineDisposed {
		return r, nil
	}
	copy := r.Baseline
	if copy.InstanceID == "" {
		// Preparation persisted before dispatch. No native intent was admitted.
		return s.transfers.ConfirmBaselineDisposed(owner, copy)
	}
	if copy.InstanceID != s.transferInstance {
		return r, errors.New("original baseline native disposal is unavailable; snapshots retained")
	}
	if copy.SessionID == "" {
		a := clientRequest{OpenOperationID: r.ID, SourceInstance: r.Binding.SourceInstance, StorageScope: r.Binding.StorageScope, OwnerCapabilityDigest: r.Binding.OwnerCapabilityDigest}
		result, _, err := s.abortOpenOperation(a)
		if err != nil {
			return r, err
		}
		if result["closed"] != true || result["activation_state"] != "aborted" {
			return r, transferFailure(503, "baseline native disposal is pending")
		}
		return s.transfers.ConfirmBaselineDisposed(owner, copy)
	}
	if !s.activationAbortReceipt(copy.SessionID, copy.ActivationToken) {
		st, err := s.lockClient(copy.SessionID)
		if err != nil {
			return r, errors.New("original baseline native owner is unavailable; snapshots retained")
		}
		p := st.activation
		if p == nil || !transferSame(p.token, copy.ActivationToken) || p.state != "prepared" && p.state != "aborting" && p.state != "aborted" {
			st.mu.Unlock()
			return r, transferFailure(409, "baseline activation identity changed")
		}
		err = s.finishActivationAbort(copy.SessionID, st)
		st.mu.Unlock()
		if err != nil {
			return r, err
		}
	}
	return s.transfers.ConfirmBaselineDisposed(owner, copy)
}
func (s *stage) prepareTransferFinal(owner transferOwner, r transferRecord) (transferRecord, map[string]any, error) {
	if r.Phase == "final-prepared" {
		reply, err := s.preparedTransferReply(r.Destination)
		return r, reply, err
	}
	if r.Phase == "activated" || r.Phase == "activation-pending" {
		return r, nil, transferFailure(409, "final activation already dispatched; recover its exact state")
	}
	if r.Phase == "final-ready" {
		id, err := newTransferOperationID()
		if err != nil {
			return r, nil, err
		}
		r, err = s.transfers.BeginDestination(owner, id, s.transferInstance)
		if err != nil {
			return r, nil, err
		}
	}
	if r.Destination.InstanceID != "" && r.Destination.InstanceID != s.transferInstance {
		return r, nil, errors.New("original final native copy is unavailable; automatic restage is fenced")
	}
	raw, err := s.transfers.Payload(owner, "final")
	if err != nil {
		return r, nil, err
	}
	var a clientRequest
	if err = json.Unmarshal(raw, &a); err != nil {
		return r, nil, err
	}
	a.OpenOperationID = r.Destination.OperationID
	s.mu.Lock()
	if _, ok := s.localProfiles[r.Binding.OwnerCapabilityDigest]; ok {
		a.LocalProfile = r.Binding.OwnerCapabilityDigest
	}
	s.mu.Unlock()
	a.DeferredActivationVersion = engine.DeferredActivationVersion
	a.CommittedStorageTransferVersion = committedStorageTransferVersion
	if a.Mode == "" {
		a.Mode = "dom"
	}
	result, _, err := s.openOperation(a, sha256.Sum256(raw))
	if err != nil {
		return r, result, err
	}
	if result["activation_state"] != "prepared" || result["storage_verified"] != true {
		return r, result, transferFailure(503, "final native copy preparation is pending")
	}
	id, _ := result["session_id"].(string)
	ticket, _ := result["activation_token"].(string)
	r, err = s.transfers.BindDestination(owner, r.FinalGeneration, transferNativeCopy{OperationID: r.Destination.OperationID, SessionID: id, ActivationToken: ticket, InstanceID: s.transferInstance, Generation: r.FinalGeneration})
	if err != nil {
		return r, result, err
	}
	result["destination_operation_id"] = r.Destination.OperationID
	return r, result, nil
}
func (s *stage) activateCommittedTransfer(owner transferOwner, r transferRecord, dispatch bool) (transferRecord, map[string]any, error) {
	copy := r.Destination
	if r.Direction != "to-go" || copy.SessionID == "" || copy.InstanceID != s.transferInstance {
		return r, nil, errors.New("exact final native owner is unavailable; durable snapshot retained")
	}
	if dispatch {
		var err error
		r, err = s.transfers.BeginActivation(owner, r.FinalGeneration, r.FinalDigest)
		if err != nil {
			return r, nil, err
		}
	}
	if r.Phase != "activation-pending" && r.Phase != "activated" && (dispatch || r.Phase != "acknowledged") {
		return r, nil, transferFailure(409, "final activation is not committed")
	}
	st, err := s.lockClient(copy.SessionID)
	if err != nil {
		return r, nil, err
	}
	defer st.mu.Unlock()
	p := st.activation
	if p == nil || !transferSame(p.token, copy.ActivationToken) {
		return r, nil, transferFailure(409, "final activation token changed")
	}
	if dispatch {
		p.state, err = p.native.Activate()
	} else {
		p.state, err = p.native.Status()
	}
	if err != nil {
		return r, nil, err
	}
	if p.state != "activated" || !st.browser.Alive() {
		return r, nil, transferFailure(503, "final native activation is pending")
	}
	document, err := p.native.Tab().CommittedDestinationIdentity()
	if err != nil {
		return r, nil, err
	}
	if r.Phase != "acknowledged" {
		if len(p.pageState) > 0 {
			url, err := p.native.Tab().URL()
			if err != nil {
				return r, nil, err
			}
			if err = p.native.Tab().RestorePageState(url, p.pageState); err != nil {
				return r, nil, err
			}
			p.pageState = nil
		}
		r, err = s.transfers.ConfirmActivated(owner, r.FinalGeneration, copy)
		if err != nil {
			return r, nil, err
		}
	}
	s.restoreLocalProfile(st)
	st.touch()
	st.expires = time.Now().Add(12 * time.Hour)
	result := map[string]any{"alive": true, "activation_state": "activated", "destination_document_id": document}
	if link := s.profileViewer(st, copy.SessionID); link != "" {
		result["viewer_url"], result["profile_viewer"] = link, true
	} else {
		result["viewer_url"] = s.publicBase + "/view#" + signViewToken(s.clientViewKey, copy.SessionID, "control")
	}
	return r, result, nil
}

func (s *stage) profileViewer(st *session, id string) string {
	if !st.localEligible || !st.canTransferProfile(viewClaims{Mode: "control"}) {
		return ""
	}
	return s.grantedViewerURL(id, "control", st.localGrant)
}

func (s *stage) preparedTransferReply(copy transferNativeCopy) (map[string]any, error) {
	if copy.InstanceID != s.transferInstance || copy.SessionID == "" {
		return nil, errors.New("exact inert native copy is unavailable; durable data retained")
	}
	st, err := s.lockClient(copy.SessionID)
	if err != nil {
		return nil, err
	}
	defer st.mu.Unlock()
	p := st.activation
	if p == nil || !transferSame(p.token, copy.ActivationToken) {
		return nil, transferFailure(409, "inert native activation identity changed")
	}
	p.state, err = p.native.Status()
	if err != nil {
		return nil, err
	}
	if p.state != "prepared" {
		return nil, transferFailure(409, "inert native copy is not prepared")
	}
	return map[string]any{"session_id": copy.SessionID, "activation_token": copy.ActivationToken, "deferredActivationVersion": engine.DeferredActivationVersion, "activation_state": "prepared", "storage_verified": true, "sessionStorageTransferVersion": engine.SessionStorageTransferVersion, "sessionStorage": p.sessionStorage, "url": st.startURL, "viewer_url": s.publicBase + "/view#" + signViewToken(s.clientViewKey, copy.SessionID, "control")}, nil
}

// Accepted snapshots remain readable when their original native copy is gone.
// This pending response never substitutes journal evidence for a live target.
func writeTransferStatusPending(w http.ResponseWriter, r transferRecord, extra map[string]any, err error) {
	if extra == nil {
		extra = map[string]any{}
	}
	for _, key := range []string{"alive", "storage_verified", "closed", "activation_state", "destination_document_id"} {
		delete(extra, key)
	}
	extra["pending"] = true
	extra["native_copy_available"] = false
	extra["error"] = err.Error()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	writeTransferReply(w, r, extra)
}
