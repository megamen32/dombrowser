package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

var errCommittedReturnPending = errors.New("source retirement committed; retain the durable recovery record")

type committedReturn struct {
	journal         *transferStore
	owner           transferOwner
	committed       bool // Set before a potentially ambiguous durable commit write.
	finalID         string
	retirement      *engine.CommittedRetirement
	closing, closed bool
}

func (s *stage) clientCommittedReturnRoute(w http.ResponseWriter, a clientRequest, op string) bool {
	dedicated := op == "retire-return" || op == "final-return" || op == "ack-final-return"
	reverse := op == "prepare-return" || op == "renew-return" || op == "cancel-return" || op == "commit-return" || dedicated
	if !reverse || !dedicated && a.CommittedStorageTransferVersion == 0 {
		return false
	}
	if a.CommittedStorageTransferVersion != committedStorageTransferVersion {
		problem(w, 400, errors.New("committed return version is required"))
		return true
	}
	if s.transfers == nil || s.transfers.JournalID() == "" {
		problem(w, 503, errors.New("durable supported-storage journal is unavailable"))
		return true
	}
	if op == "commit-return" {
		problem(w, 409, errors.New("CST1 uses terminal retirement, final readback and exact final acknowledgment"))
		return true
	}
	owner := transferOwnerOf(a)
	if !validTransferBinding(owner.Binding) || owner.ID == "" {
		problem(w, 400, errors.New("exact committed return owner is required"))
		return true
	}
	unlock := s.lockTransferAction(owner.ID)
	defer unlock()
	st, _ := s.lockReturnSource(a)
	if st != nil {
		defer st.mu.Unlock()
	}
	s.clientCommittedReturnHTTP(w, st, a, op)
	return true
}
func (s *stage) clientCommittedReturnHTTP(w http.ResponseWriter, st *session, a clientRequest, op string) {
	owner := transferOwnerOf(a)
	if op == "prepare-return" {
		s.prepareCommittedReturnHTTP(w, st, a)
		return
	}
	r, err := s.transfers.Status(owner.ID, owner.Binding)
	if err != nil {
		problem(w, transferStatusCode(err), err)
		return
	}
	if r.Direction != "to-local" || owner.JournalID != r.JournalID || !transferSame(owner.Token, r.CommitToken) || a.BaselineDigest != r.BaselineDigest || a.SessionID != r.Source.SessionID {
		problem(w, 409, errors.New("committed return lineage changed"))
		return
	}
	if op == "final-return" && r.FinalDigest != "" {
		s.writeCommittedReturnPayload(w, r, "final")
		return
	}
	if op == "ack-final-return" && (r.FinalDigest == "" || r.FinalGeneration == 0 || a.FinalOperationID != r.FinalOperationID || a.FinalPayloadDigest != r.FinalDigest || a.FinalGeneration != r.FinalGeneration) {
		problem(w, 409, errors.New("exact final generation acknowledgment is required"))
		return
	}
	if op == "ack-final-return" {
		var proof struct {
			Verified         bool   `json:"storage_verified"`
			Digest           string `json:"final_payload_digest"`
			Scope            string `json:"storage_scope"`
			DestinationScope string `json:"destination_scope"`
		}
		if json.Unmarshal(a.DestinationProof, &proof) != nil || !proof.Verified || proof.Digest != r.FinalDigest || proof.Scope != r.Binding.StorageScope {
			problem(w, 409, errors.New("exact Local final readback proof is required"))
			return
		}
		r, err = s.transfers.BindLocalDestination(owner, a.FinalGeneration, a.FinalPayloadDigest, proof.DestinationScope)
		if err != nil {
			writeTransferFailure(w, r, err)
			return
		}
	}
	if op == "ack-final-return" && r.SourceClosed {
		writeTransferReply(w, r, map[string]any{"closed": true})
		return
	}
	if st == nil || r.Source.InstanceID != s.transferInstance || st.returning == nil || st.returning.committed == nil {
		writeTransferFailure(w, r, errors.New("original native return carrier is unavailable; durable data retained"))
		return
	}
	p := st.returning
	c := p.committed
	if c.owner.ID != owner.ID || !transferSame(p.Token, a.Token) {
		problem(w, 409, errors.New("native return lease changed"))
		return
	}
	switch op {
	case "renew-return":
		if c.committed {
			writeTransferReply(w, r, map[string]any{"renewed": true, "committed": true})
			return
		}
		if err = st.renewReturn(a.Token); err == nil {
			writeTransferReply(w, r, map[string]any{"renewed": true})
			return
		}
	case "cancel-return":
		err = st.cancelReturn(p)
		if err == nil {
			if updated, e := s.transfers.Status(owner.ID, owner.Binding); e == nil {
				r = updated
			}
			writeTransferReply(w, r, map[string]any{"cancelled": true})
			return
		}
	case "retire-return":
		if a.FinalOperationID == "" {
			err = transferFailure(400, "one final operation identity is required before retirement")
			break
		}
		if c.finalID != "" && c.finalID != a.FinalOperationID {
			err = transferFailure(409, "final retirement identity changed")
			break
		}
		if !c.committed {
			if err = s.validateCommittedBaseline(st, p); err != nil {
				break
			}
			r, err = s.transfers.PlanFinal(owner, a.FinalOperationID)
			if err != nil {
				break
			}
			c.finalID = a.FinalOperationID
			// An uncertain fsync result is irreversible until the same journal
			// resolves it. Automatic lease expiry must never Resume here.
			c.committed = true
		}
		r, err = s.transfers.Commit(owner, r.BaselineDigest)
		if err != nil {
			break
		}
		if c.retirement == nil {
			c.retirement, err = p.quiescence.BeginCommittedRetirement()
			if err != nil {
				break
			}
		}
		err = c.retirement.Retire()
		if err == nil {
			writeTransferReply(w, r, map[string]any{"retirement_pending": true})
			return
		}
	case "final-return":
		if !c.committed || c.retirement == nil || c.finalID == "" {
			err = transferFailure(409, "source retirement has not committed")
			break
		}
		if err = c.retirement.Retire(); err != nil {
			break
		}
		var state engine.StorageState
		var ss engine.SessionStorageState
		var evidence engine.RetirementEvidence
		state, ss, evidence, err = c.retirement.FinalState()
		if err != nil {
			break
		}
		if st.localEligible && st.profile != "" {
			version, stored := profileStorageFormat(state)
			if err = s.profiles.save(st.profile, st.profileScope, &savedProfile{Version: version, Scope: st.profileScope, StorageState: stored, Tabs: []string{p.URL}}); err != nil {
				break
			}
		}
		payload := transferJSON(map[string]any{"url": p.URL, "pageState": p.PageState, "return_token": p.Token, "storageState": state, "sessionStorage": ss, "storageTransferVersion": engine.StorageTransferVersion, "sessionStorageTransferVersion": engine.SessionStorageTransferVersion})
		r, err = s.transfers.Finalize(owner, c.finalID, payload, transferJSON(evidence))
		if err == nil {
			s.writeCommittedReturnPayload(w, r, "final")
			return
		}
	case "ack-final-return":
		if !c.closing {
			if c.retirement == nil {
				err = errCommittedReturnPending
				break
			}
			if err = c.retirement.ValidateFinal(); err != nil {
				break
			}
			c.closing = true
		}
		if !c.closed {
			if err = st.browser.Close(); err != nil {
				break
			}
			c.closed = true
		}
		r, err = s.transfers.ConfirmSourceClosed(owner, r.FinalDigest)
		if err != nil {
			break
		}
		st.closed = true
		st.returning = nil
		s.mu.Lock()
		if st.localEligible {
			if s.localProfiles == nil {
				s.localProfiles = make(map[string]localProfileLease)
			}
			s.localProfiles[r.Binding.OwnerCapabilityDigest] = localProfileLease{grant: st.localGrant, profile: st.profile, start: st.startURL, source: a.SessionID, until: time.Now().Add(12 * time.Hour)}
		}
		s.forgetSessionLocked(a.SessionID, st)
		s.mu.Unlock()
		writeTransferReply(w, r, map[string]any{"closed": true})
		return
	default:
		err = transferFailure(400, "unknown committed return operation")
	}
	writeTransferFailure(w, r, err)
}
func (s *stage) prepareCommittedReturnHTTP(w http.ResponseWriter, st *session, a clientRequest) {
	if st == nil {
		problem(w, 503, errors.New("original native source is unavailable"))
		return
	}
	if a.StorageTransferVersion != engine.StorageTransferVersion || a.SessionStorageTransferVersion != engine.SessionStorageTransferVersion {
		problem(w, 400, errors.New("complete supported return versions are required"))
		return
	}
	owner := transferOwnerOf(a)
	if p := st.returning; p != nil && p.committed != nil {
		if p.committed.owner.ID != owner.ID || !transferBindingEqual(p.committed.owner.Binding, owner.Binding) {
			problem(w, 409, errors.New("native return owner changed"))
			return
		}
		r, err := s.transfers.Status(owner.ID, owner.Binding)
		if err != nil {
			problem(w, transferStatusCode(err), err)
			return
		}
		s.writeCommittedReturnPayload(w, r, "baseline")
		return
	}
	if prior, err := s.transfers.Status(owner.ID, owner.Binding); err == nil {
		writeTransferFailure(w, prior, errors.New("original return lease is unavailable; durable snapshot retained"))
		return
	} else if transferStatusCode(err) != 404 {
		problem(w, transferStatusCode(err), err)
		return
	}
	p, err := s.prepareReturnMode(st, time.Duration(a.IdleMS)*time.Millisecond, true, a.StorageTransferVersion, a.SessionStorageTransferVersion)
	if err != nil {
		problem(w, 409, err)
		return
	}
	payload := transferJSON(map[string]any{"url": p.URL, "pageState": p.PageState, "return_token": p.Token, "storageState": p.State, "sessionStorage": p.SessionStorage, "storageTransferVersion": engine.StorageTransferVersion, "sessionStorageTransferVersion": engine.SessionStorageTransferVersion})
	source := transferNativeCopy{SessionID: a.SessionID, InstanceID: s.transferInstance, OperationID: st.openOperationID}
	if st.localEligible {
		source.Profile, source.StartURL = st.profile, st.startURL
		source.Grant = st.localGrant
	}
	r, err := s.transfers.Prepare(owner.ID, "to-local", owner.Binding, payload, source)
	if err != nil {
		err = errors.Join(err, st.cancelReturn(p))
		problem(w, transferStatusCode(err), err)
		return
	}
	p.committed = &committedReturn{journal: s.transfers, owner: transferRecordOwner(r)}
	s.writeCommittedReturnPayload(w, r, "baseline")
}
func (s *stage) writeCommittedReturnPayload(w http.ResponseWriter, r transferRecord, kind string) {
	raw, err := s.transfers.Payload(transferRecordOwner(r), kind)
	if err != nil {
		writeTransferFailure(w, r, err)
		return
	}
	extra := map[string]any{}
	if err = json.Unmarshal(raw, &extra); err != nil {
		writeTransferFailure(w, r, err)
		return
	}
	extra["payload_json"] = string(raw)
	extra["pending"] = r.Phase == "committed"
	writeTransferReply(w, r, extra)
}
func (s *stage) validateCommittedBaseline(st *session, p *returnState) error {
	if p == nil || p.quiescence == nil || p.resuming || p.closing || time.Now().After(p.Expires) || st.activity != p.Activity || len(st.tabs) != 1 || !p.quiescence.Disconnected() && st.browser.PendingWrites() != 0 {
		return transferFailure(409, "native source preparation expired or changed")
	}
	t := st.tabs[st.active]
	u, err := t.URL()
	if err != nil || u != p.URL {
		return transferFailure(409, "native source document changed")
	}
	if p.Idle > 0 && (st.viewers != 0 || st.browser.HasOpenSockets()) {
		return transferFailure(409, "native source is no longer idle")
	}
	state, err := st.browser.StorageState()
	if err != nil {
		return err
	}
	raw, err := json.Marshal(state)
	if err != nil || !bytes.Equal(raw, p.stateJSON) {
		return transferFailure(409, "native source storage changed before commitment")
	}
	ss, err := st.browser.SessionStorageState()
	if err != nil {
		return err
	}
	sessionRaw, err := json.Marshal(ss)
	if err != nil || !bytes.Equal(sessionRaw, p.sessionStorageJSON) || len(raw)+len(sessionRaw) > returnBudget {
		return transferFailure(409, "native source sessionStorage changed before commitment")
	}
	return s.saveSessionProfile(st)
}
