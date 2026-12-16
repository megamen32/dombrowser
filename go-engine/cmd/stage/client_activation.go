package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

type clientActivation struct {
	pageState      json.RawMessage
	token          string
	native         *engine.PreparedActivation
	state          string
	sessionStorage *engine.SessionStorageState
}

// The caller holds session.mu. No ordinary viewer or action path may turn
// provisional storage readiness into application execution.
func (st *session) activationPending() bool {
	return st.activation != nil && st.activation.state != "activated"
}
func (s *stage) activationAbortReceipt(id, ticket string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, r := range s.activationAborts {
		if time.Now().After(r.expires) {
			delete(s.activationAborts, id)
		}
	}
	r, ok := s.activationAborts[id]
	return ok && sameToken(r.token, ticket)
}
func (s *stage) finishActivationAbort(id string, st *session) error {
	p := st.activation
	if p == nil {
		return errors.New("deferred application activation is unavailable")
	}
	state, err := p.native.Abort()
	p.state = state
	if err != nil {
		return err
	}
	if state != "aborted" {
		return errors.New("prepared application disposal is not confirmed")
	}
	st.closed = true
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.activationAborts == nil {
		s.activationAborts = map[string]returnReceipt{}
	}
	for id, r := range s.activationAborts {
		if time.Now().After(r.expires) {
			delete(s.activationAborts, id)
		}
	}
	s.activationAborts[id] = returnReceipt{token: p.token, expires: time.Now().Add(12 * time.Hour)}
	if lease, ok := s.localProfiles[st.localProfile]; ok && lease.operation == st.openOperationID {
		lease.operation = ""
		s.localProfiles[st.localProfile] = lease
	}
	s.forgetSessionLocked(id, st)
	return nil
}
func (s *stage) clientActivationHTTP(w http.ResponseWriter, st *session, a clientRequest, op string) {
	w.Header().Set("Content-Type", "application/json")
	p := st.activation
	if p == nil || !sameToken(p.token, a.ActivationToken) {
		problem(w, 409, errors.New("application activation token changed or is unavailable"))
		return
	}
	var err error
	switch op {
	case "activate":
		p.state, err = p.native.Activate()
	case "activation-status":
		p.state, err = p.native.Status()
	case "abort-prepared":
		err = s.finishActivationAbort(a.SessionID, st)
	default:
		problem(w, 400, errors.New("unknown application activation operation"))
		return
	}
	if err == nil && (p.state == "navigation-failed" || p.state == "aborting") {
		err = s.finishActivationAbort(a.SessionID, st)
	}
	result := map[string]any{"session_id": a.SessionID, "activation_state": p.state}
	if p.state == "aborted" {
		result["closed"] = true
	}
	if err != nil {
		result["error"] = err.Error()
		w.WriteHeader(http.StatusServiceUnavailable)
	} else if p.state == "activated" {
		s.restoreLocalProfile(st)
		st.touch()
	}
	writeJSON(w, result)
}

func (s *stage) restoreLocalProfile(st *session) {
	if st.localEligible && st.profile == "" {
		s.mu.Lock()
		defer s.mu.Unlock()
		lease := s.localProfiles[st.localProfile]
		delete(s.localProfiles, st.localProfile)
		st.profile, st.profileScope = lease.profile, "public"
		st.localGrant = lease.grant
		st.profileDirty = true
	}
}

func (st *session) renewReturn(ticket string) error {
	p := st.returning
	now := time.Now()
	if p == nil || !sameToken(p.Token, ticket) || p.closing || p.resuming || p.quiescence == nil ||
		!now.Before(p.Expires) || p.RenewUntil.IsZero() || !now.Before(p.RenewUntil) {
		return errors.New("return preparation expired, changed, or cannot be renewed")
	}
	expires := now.Add(20 * time.Second)
	if expires.After(p.RenewUntil) {
		expires = p.RenewUntil
	}
	p.Expires = expires
	return nil
}
