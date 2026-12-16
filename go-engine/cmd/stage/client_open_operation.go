package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

const maxClientOpenOperations = 1024

type clientOpenOperation struct {
	serverOnly                                     bool // immutable after registration; ordinary native creation, no Local source
	mu                                             sync.Mutex
	id, source, scope, owner, digest, url          string
	sessionVersion                                 int
	expires                                        time.Time
	ready, abortRequested, aborted                 bool
	sessionID, activationToken, cleanupID, failure string
}
type clientOpenTerminal struct{ state string }

var timedClientOpenID = regexp.MustCompile(`^op-([0-9]{13})-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

// New pool identities carry their original deadline. Retrying an expired ID
// never creates a fresh native operation. Legacy direct IDs retain their old
// first-registration lifetime; configured pools reject that legacy format.
func clientOpenExpiry(id string, now time.Time) (time.Time, int, error) {
	if !strings.HasPrefix(id, "op-") {
		return now.Add(12 * time.Hour), 0, nil
	}
	match := timedClientOpenID.FindStringSubmatch(id)
	if match == nil {
		return time.Time{}, 400, errors.New("invalid timed open operation identity")
	}
	issued, err := strconv.ParseInt(match[1], 10, 64)
	if err != nil || issued > now.UnixMilli() {
		return time.Time{}, 400, errors.New("open operation time is ahead of the worker clock")
	}
	expires := time.UnixMilli(issued).Add(12 * time.Hour)
	if !expires.After(now) {
		return time.Time{}, 410, errors.New("open operation recovery window expired")
	}
	return expires, 0, nil
}

func validClientOpenID(value string) bool {
	if len(value) < 16 || len(value) > 128 {
		return false
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}
func validClientOpenBinding(a clientRequest) bool {
	if !validClientOpenID(a.OpenOperationID) || a.SourceInstance == "" || len(a.SourceInstance) > 256 || a.StorageScope == "" || len(a.StorageScope) > 256 {
		return false
	}
	if strings.ContainsAny(a.SourceInstance+a.StorageScope, "\x00\r\n") {
		return false
	}
	digest, err := hex.DecodeString(a.OwnerCapabilityDigest)
	return err == nil && len(digest) == sha256.Size && a.OwnerCapabilityDigest == strings.ToLower(a.OwnerCapabilityDigest)
}
func (op *clientOpenOperation) binding(a clientRequest) bool {
	return op.source == a.SourceInstance && op.scope == a.StorageScope && sameToken(op.owner, a.OwnerCapabilityDigest)
}
func (op *clientOpenOperation) base() map[string]any {
	out := map[string]any{"open_operation_id": op.id, "source_instance": op.source, "storage_scope": op.scope, "owner_capability_digest": op.owner, "open_expires_at": op.expires.UnixMilli(), "deferredActivationVersion": engine.DeferredActivationVersion}
	if op.digest != "" {
		out["open_payload_digest"] = op.digest
		out["url"] = op.url
		out["sessionStorageTransferVersion"] = op.sessionVersion
	}
	if op.sessionID != "" {
		out["session_id"] = op.sessionID
		out["activation_token"] = op.activationToken
	}
	return out
}
func (s *stage) pruneClientOpensLocked() {
	s.pruneClientOpensAtLocked(time.Now())
}

// Chromium caps new cookies at 400 days. Apply that limit before import so
// readback can still compare every cookie exactly, including its expiry.
func nativeCookieExpiry(expiry float64, now int64) float64 {
	return min(expiry, float64(now+400*86400))
}

func (s *stage) openOperation(a clientRequest, digest [32]byte) (map[string]any, int, error) {
	mode, modeErr := s.modes.nativeMode(a.Mode)
	if modeErr != nil {
		return nil, http.StatusForbidden, modeErr
	}
	a.Mode = mode
	if !validClientOpenBinding(a) {
		return nil, 400, errors.New("invalid persistent open operation identity")
	}
	encoded := hex.EncodeToString(digest[:])
	s.mu.Lock()
	expires, code, err := s.admitClientOpenLocked(a.OpenOperationID, time.Now())
	if err != nil {
		s.mu.Unlock()
		return nil, code, err
	}
	previous := s.clientOpens[a.OpenOperationID]
	if previous != nil {
		s.mu.Unlock()
		previous.mu.Lock()
		defer previous.mu.Unlock()
		if previous.serverOnly || !previous.binding(a) || (previous.digest != "" && previous.digest != encoded) {
			return map[string]any{"code": "open_operation_conflict"}, 409, errors.New("open operation payload or owner changed")
		}
		return s.openOperationReplyLocked(previous)
	}
	if len(s.clientOpens) >= maxClientOpenOperations {
		s.mu.Unlock()
		return nil, 503, errors.New("open operation recovery capacity reached")
	}
	lease, profiled := s.localProfiles[a.LocalProfile]
	if a.LocalProfile != "" {
		if !profiled || time.Now().After(lease.until) || lease.operation != "" {
			s.mu.Unlock()
			return nil, 409, errors.New("profile transfer expired or busy")
		}
		lease.operation = a.OpenOperationID
		s.localProfiles[a.LocalProfile] = lease
	}
	op := &clientOpenOperation{id: a.OpenOperationID, source: a.SourceInstance, scope: a.StorageScope, owner: a.OwnerCapabilityDigest, digest: encoded, url: a.URL, sessionVersion: a.SessionStorageTransferVersion, expires: expires}
	if s.clientOpens == nil {
		s.clientOpens = map[string]*clientOpenOperation{}
	}
	s.clientOpens[op.id] = op
	s.mu.Unlock()
	if a.State != nil && len(a.State.Cookies) > 0 {
		state, now := *a.State, time.Now().Unix()
		state.Cookies = append([]engine.StorageCookie(nil), state.Cookies...)
		for i, c := range state.Cookies {
			state.Cookies[i].Expires = nativeCookieExpiry(c.Expires, now)
		}
		a.State = &state
	}
	id, st, err := s.createWithCommittedActivationPolicy(profiled, a.URL, a.State, a.Environment, nil, a.SessionStorage, a.SessionStorageTransferVersion, true, a.CommittedStorageTransferVersion)
	if err != nil && profiled {
		s.mu.Lock()
		lease.operation = ""
		s.localProfiles[a.LocalProfile] = lease
		s.mu.Unlock()
	}
	op.mu.Lock()
	if err != nil {
		op.failure = err.Error()
		var pending *engine.OpenCleanupError
		if errors.As(err, &pending) && pending.Session != nil {
			s.mu.Lock()
			for id, cleanup := range s.openCleanup {
				if cleanup.browser == pending.Session {
					op.cleanupID = id
					break
				}
			}
			s.mu.Unlock()
		}
	} else {
		st.mu.Lock()
		st.handoff = true
		st.activation.pageState = a.PageState
		if profiled {
			st.localEligible = true
			st.localProfile = a.LocalProfile
			st.siteName = "public"
			st.startURL = lease.start
		}
		st.expires = op.expires
		st.openOperationID = op.id
		st.view.forcePixels = a.Mode == "pixels"
		st.touch()
		op.sessionID, op.activationToken = id, st.activation.token
		s.mu.Lock()
		if s.sessions[id] != st {
			s.rememberOpenTerminalLocked(st)
		}
		s.mu.Unlock()
		st.mu.Unlock()
	}
	op.ready = true
	abort := op.abortRequested
	if abort {
		op.mu.Unlock()
		return s.abortOpenOperation(a)
	}
	result, code, resultErr := s.openOperationReplyLocked(op)
	op.mu.Unlock()
	return result, code, resultErr
}

func (s *stage) openOperationReplyLocked(op *clientOpenOperation) (map[string]any, int, error) {
	if op.serverOnly {
		return nil, 409, errors.New("ordinary launch requires its exact server operation route")
	}
	out := op.base()
	if !op.ready {
		out["opening"] = true
		out["abort_pending"] = op.abortRequested
		return out, 202, nil
	}
	if op.aborted {
		out["activation_state"] = "aborted"
		out["closed"] = true
		return out, 200, nil
	}
	if op.abortRequested {
		s.mu.Lock()
		terminal, ended := s.clientOpenTerminals[op.id]
		pending := s.openCleanup[op.cleanupID]
		s.mu.Unlock()
		if ended && terminal.state == "aborted" || op.failure != "" && pending == nil {
			op.aborted = true
			out["activation_state"] = "aborted"
			out["closed"] = true
			return out, 200, nil
		}
		out["opening"] = true
		out["abort_pending"] = true
		return out, 202, nil
	}
	if op.failure != "" {
		s.mu.Lock()
		pending := s.openCleanup[op.cleanupID]
		s.mu.Unlock()
		if pending == nil {
			out["activation_state"] = "aborted"
			out["closed"] = true
		} else {
			out["abort_pending"] = true
		}
		return out, 503, errors.New(op.failure)
	}
	s.mu.Lock()
	st := s.sessions[op.sessionID]
	terminal, ended := s.clientOpenTerminals[op.id]
	s.mu.Unlock()
	if st == nil {
		if ended {
			out["activation_state"] = terminal.state
			out["closed"] = true
			return out, 200, nil
		}
		return out, 503, errors.New("open operation native owner is unavailable")
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	p := st.activation
	if p == nil || p.token != op.activationToken {
		return out, 503, errors.New("open operation activation identity changed")
	}
	state, err := p.native.Status()
	p.state = state
	if err != nil {
		return out, 503, err
	}
	if state == "aborting" {
		out["abort_pending"] = true
		return out, 202, nil
	}
	out["activation_state"] = state
	out["viewer_url"] = s.publicBase + "/view#" + signViewToken(s.clientViewKey, op.sessionID, "control")
	if state == "prepared" {
		out["storage_verified"] = true
		if op.sessionVersion == engine.SessionStorageTransferVersion {
			out["sessionStorage"] = p.sessionStorage
		}
	}
	if state == "aborted" {
		out["closed"] = true
	}
	return out, 200, nil
}
func (s *stage) openOperationStatus(a clientRequest) (map[string]any, int, error) {
	if !validClientOpenID(a.OpenOperationID) {
		return nil, 400, errors.New("invalid open operation identity")
	}
	s.mu.Lock()
	if _, code, err := s.admitClientOpenLocked(a.OpenOperationID, time.Now()); err != nil {
		s.mu.Unlock()
		return nil, code, err
	}
	op := s.clientOpens[a.OpenOperationID]
	s.mu.Unlock()
	if op == nil {
		return nil, 404, errors.New("unknown open operation")
	}
	op.mu.Lock()
	defer op.mu.Unlock()
	return s.openOperationReplyLocked(op)
}
func (s *stage) abortOpenOperation(a clientRequest) (map[string]any, int, error) {
	if !validClientOpenBinding(a) {
		return nil, 400, errors.New("invalid open operation owner")
	}
	s.mu.Lock()
	expires, code, err := s.admitClientOpenLocked(a.OpenOperationID, time.Now())
	if err != nil {
		s.mu.Unlock()
		return nil, code, err
	}
	op := s.clientOpens[a.OpenOperationID]
	if op == nil {
		if len(s.clientOpens) >= maxClientOpenOperations {
			s.mu.Unlock()
			return nil, 503, errors.New("open operation recovery capacity reached")
		}
		op = &clientOpenOperation{id: a.OpenOperationID, source: a.SourceInstance, scope: a.StorageScope, owner: a.OwnerCapabilityDigest, expires: expires, ready: true, aborted: true, abortRequested: true}
		if s.clientOpens == nil {
			s.clientOpens = map[string]*clientOpenOperation{}
		}
		s.clientOpens[op.id] = op
	}
	s.mu.Unlock()
	op.mu.Lock()
	defer op.mu.Unlock()
	if op.serverOnly || !op.binding(a) {
		return map[string]any{"code": "open_operation_conflict"}, 409, errors.New("open operation owner changed")
	}
	out := op.base()
	if !op.ready {
		op.abortRequested = true
		out["opening"] = true
		out["abort_pending"] = true
		return out, 202, nil
	}
	if op.aborted {
		out["activation_state"] = "aborted"
		out["closed"] = true
		return out, 200, nil
	}
	if op.failure != "" {
		s.mu.Lock()
		cleanup := s.openCleanup[op.cleanupID]
		s.mu.Unlock()
		if cleanup != nil {
			cleanup.mu.Lock()
			err := cleanup.browser.Close()
			if err == nil {
				cleanup.closed = true
				s.mu.Lock()
				s.forgetSessionLocked(op.cleanupID, cleanup)
				s.mu.Unlock()
			}
			cleanup.mu.Unlock()
			if err != nil {
				out["abort_pending"] = true
				return out, 503, err
			}
		}
		op.cleanupID = ""
		op.aborted = true
		op.abortRequested = true
		out["activation_state"] = "aborted"
		out["closed"] = true
		return out, 200, nil
	}
	s.mu.Lock()
	st := s.sessions[op.sessionID]
	terminal, ended := s.clientOpenTerminals[op.id]
	s.mu.Unlock()
	if st == nil {
		if ended && terminal.state == "aborted" {
			op.aborted = true
			out["activation_state"] = "aborted"
			out["closed"] = true
			return out, 200, nil
		}
		return out, 409, errors.New("an activated or unavailable operation cannot be aborted")
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	p := st.activation
	if p == nil || p.token != op.activationToken {
		return out, 409, errors.New("open activation identity changed")
	}
	if p.state != "prepared" && p.state != "aborting" && p.state != "aborted" {
		out["activation_state"] = p.state
		return out, 409, errors.New("application activation was dispatched and cannot be aborted")
	}
	op.abortRequested = true
	if err := s.finishActivationAbort(op.sessionID, st); err != nil {
		out["abort_pending"] = true
		return out, 503, err
	}
	op.aborted = true
	out["activation_state"] = "aborted"
	out["closed"] = true
	return out, 200, nil
}
func writeOpenOperation(w http.ResponseWriter, result map[string]any, code int, err error) {
	if result == nil {
		result = map[string]any{}
	}
	if err != nil {
		result["error"] = err.Error()
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	writeJSON(w, result)
}

// stage.mu is held, and the caller has already confirmed native disposal.
// Keep only bounded terminal metadata, never a closed Session/DOM/SS payload.
func (s *stage) rememberOpenTerminalLocked(st *session) {
	op := s.clientOpens[st.openOperationID]
	if st.openOperationID == "" || op == nil {
		return
	}
	state := ""
	if op.serverOnly {
		if !st.closed || !st.adapterOwned || st.handoff || st.mcpOwned {
			return
		}
		state = "aborted"
	} else {
		if st.activation == nil {
			return
		}
		state = st.activation.state
		if state == "prepared" || state == "aborting" {
			state = "aborted"
		}
	}
	if s.clientOpenTerminals == nil {
		s.clientOpenTerminals = map[string]clientOpenTerminal{}
	}
	s.clientOpenTerminals[st.openOperationID] = clientOpenTerminal{state: state}
}
