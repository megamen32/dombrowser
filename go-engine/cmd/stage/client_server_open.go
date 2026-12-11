package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

const serverOpenVersion = 1

// Every ordinary launch is pinned before dispatch to this exact native process.
// A process restart cannot turn an unknown previous creation into a new one.
func (s *stage) nativeInstanceID() string {
	if s.pool.instanceID != "" {
		return s.pool.instanceID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.nativeInstance == "" {
		s.nativeInstance = token()
	}
	return s.nativeInstance
}

func (s *stage) clientServerOpenHTTP(w http.ResponseWriter, r *http.Request, a clientRequest, operation string, body []byte) bool {
	if operation != "open-server" && operation != "open-server-status" && operation != "abort-server-open" {
		return false
	}
	if !sameToken(r.Header.Get("X-DOMBrowser-Worker-Instance"), s.nativeInstanceID()) {
		problem(w, http.StatusServiceUnavailable, errors.New("ordinary launch requires the original native process identity"))
		return true
	}
	if err := validateServerOpenFields(operation, body); err != nil {
		problem(w, http.StatusBadRequest, err)
		return true
	}
	var result map[string]any
	var code int
	var err error
	switch operation {
	case "open-server":
		result, code, err = s.openServerOperation(a, sha256.Sum256(body))
	case "open-server-status":
		result, code, err = s.serverOpenStatus(a.OpenOperationID)
	case "abort-server-open":
		result, code, err = s.abortServerOpen(a.OpenOperationID)
	}
	// A dropped reply does not dispose an ordinary browser or create a fresh
	// intent. The caller recovers the exact timed operation on this process.
	writeOpenOperation(w, result, code, err)
	return true
}

func (s *stage) serverOpenBase(op *clientOpenOperation) map[string]any {
	out := map[string]any{"server_only": true, "open_operation_id": op.id, "open_expires_at": op.expires.UnixMilli(),
		"nativeInstanceId": s.nativeInstanceID(), "allowedModes": s.modes.allowedModes()}
	// Ordinary native sessions have no Local source to return to.
	allowed := []string{}
	for _, mode := range s.modes.allowedModes() {
		if mode != "scramjet" {
			allowed = append(allowed, mode)
		}
	}
	out["allowedModes"] = allowed
	if op.digest != "" {
		out["open_payload_digest"] = op.digest
		out["url"] = op.url
	}
	if op.sessionID != "" {
		out["session_id"] = op.sessionID
	}
	return out
}

func (s *stage) openServerOperation(a clientRequest, digest [32]byte) (map[string]any, int, error) {
	mode, err := s.modes.nativeMode(a.Mode)
	if err != nil {
		return nil, http.StatusForbidden, err
	}
	if !timedClientOpenID.MatchString(a.OpenOperationID) {
		return nil, 400, errors.New("ordinary launch requires a timed operation identity")
	}
	if a.URL == "" {
		a.URL = "about:blank"
	}
	if !fixtureURL(a.URL) {
		if err := engine.ValidatePublicURL(a.URL); err != nil {
			return nil, 400, err
		}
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
		if !previous.serverOnly || previous.digest != "" && previous.digest != encoded {
			return map[string]any{"code": "open_operation_conflict"}, 409, errors.New("ordinary open operation kind or payload changed")
		}
		if previous.digest == "" {
			previous.digest, previous.url = encoded, a.URL
		}
		return s.serverOpenReplyLocked(previous)
	}
	if len(s.clientOpens) >= maxClientOpenOperations {
		s.mu.Unlock()
		return nil, 503, errors.New("open operation recovery capacity reached")
	}
	op := &clientOpenOperation{id: a.OpenOperationID, digest: encoded, url: a.URL, expires: expires, serverOnly: true}
	if s.clientOpens == nil {
		s.clientOpens = map[string]*clientOpenOperation{}
	}
	s.clientOpens[op.id] = op
	s.mu.Unlock()
	// A blank homepage is an ordinary public-policy tab, without an external
	// bootstrap request. Explicit fixture pages retain their isolated policy.
	public := a.URL == "about:blank" || !fixtureURL(a.URL)
	id, st, createErr := s.createWithViewerPolicy(false, a.URL, nil, nil, nil, nil, 0, false, 0, true, public)
	op.mu.Lock()
	if createErr != nil {
		op.failure = createErr.Error()
		var pending *engine.OpenCleanupError
		if errors.As(createErr, &pending) && pending.Session != nil {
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
		st.adapterOwned = true
		st.openOperationID = op.id
		st.expires = op.expires
		st.view.forcePixels = mode == "pixels"
		st.touch()
		op.sessionID = id
		s.mu.Lock()
		if s.sessions[id] != st && st.closed {
			s.rememberOpenTerminalLocked(st)
		}
		s.mu.Unlock()
		st.mu.Unlock()
	}
	op.ready = true
	if op.abortRequested {
		op.mu.Unlock()
		return s.abortServerOpen(a.OpenOperationID)
	}
	result, code, resultErr := s.serverOpenReplyLocked(op)
	op.mu.Unlock()
	return result, code, resultErr
}

// op.mu is held. A missing owner without a confirmed terminal receipt remains
// unavailable; absence and browser death are never reported as a successful close.
func (s *stage) serverOpenReplyLocked(op *clientOpenOperation) (map[string]any, int, error) {
	if !op.serverOnly {
		return nil, 409, errors.New("open operation is not an ordinary server launch")
	}
	out := s.serverOpenBase(op)
	if !op.ready {
		out["opening"], out["abort_pending"] = true, op.abortRequested
		return out, 202, nil
	}
	if op.aborted {
		out["open_state"], out["closed"] = "aborted", true
		return out, 200, nil
	}
	s.mu.Lock()
	st := s.sessions[op.sessionID]
	terminal, ended := s.clientOpenTerminals[op.id]
	cleanup := s.openCleanup[op.cleanupID]
	s.mu.Unlock()
	if ended && terminal.state == "aborted" {
		op.aborted = true
		out["open_state"], out["closed"] = "aborted", true
		return out, 200, nil
	}
	if op.failure != "" {
		if cleanup == nil {
			out["open_state"], out["closed"] = "aborted", true
		} else {
			out["abort_pending"] = true
		}
		return out, 503, errors.New(op.failure)
	}
	if op.abortRequested {
		out["abort_pending"] = true
		return out, 202, nil
	}
	if st == nil {
		return out, 503, errors.New("ordinary open native owner is unavailable")
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if !st.adapterOwned || st.handoff || st.mcpOwned || st.openOperationID != op.id {
		return out, 503, errors.New("ordinary open ownership changed")
	}
	if st.closed || st.browser == nil || !st.browser.Alive() {
		return out, 503, errors.New("ordinary open native owner is not live")
	}
	st.syncTabs()
	if st.tabs[st.active] == nil {
		return out, 503, errors.New("ordinary open has no live tab")
	}
	out["open_state"], out["alive"] = "active", true
	out["viewer_url"] = s.publicBase + "/view#" + signViewToken(s.clientViewKey, op.sessionID, "control")
	out["display_mode"] = "dom"
	if st.view.forcePixels {
		out["display_mode"] = "pixels"
	}
	out["allowedModes"] = st.allowedModes()
	return out, 200, nil
}

func (s *stage) serverOpenStatus(id string) (map[string]any, int, error) {
	if !timedClientOpenID.MatchString(id) {
		return nil, 400, errors.New("ordinary launch requires a timed operation identity")
	}
	s.mu.Lock()
	if _, code, err := s.admitClientOpenLocked(id, time.Now()); err != nil {
		s.mu.Unlock()
		return nil, code, err
	}
	op := s.clientOpens[id]
	s.mu.Unlock()
	if op == nil {
		return nil, 404, errors.New("unknown ordinary open operation")
	}
	op.mu.Lock()
	defer op.mu.Unlock()
	return s.serverOpenReplyLocked(op)
}

func (s *stage) abortServerOpen(id string) (map[string]any, int, error) {
	if !timedClientOpenID.MatchString(id) {
		return nil, 400, errors.New("ordinary launch requires a timed operation identity")
	}
	s.mu.Lock()
	expires, code, err := s.admitClientOpenLocked(id, time.Now())
	if err != nil {
		s.mu.Unlock()
		return nil, code, err
	}
	op := s.clientOpens[id]
	if op == nil {
		if len(s.clientOpens) >= maxClientOpenOperations {
			s.mu.Unlock()
			return nil, 503, errors.New("open operation recovery capacity reached")
		}
		op = &clientOpenOperation{id: id, expires: expires, serverOnly: true, ready: true, aborted: true, abortRequested: true}
		if s.clientOpens == nil {
			s.clientOpens = map[string]*clientOpenOperation{}
		}
		s.clientOpens[id] = op
	}
	s.mu.Unlock()
	op.mu.Lock()
	defer op.mu.Unlock()
	if !op.serverOnly {
		return nil, 409, errors.New("open operation is not an ordinary server launch")
	}
	op.abortRequested = true
	if !op.ready || op.aborted {
		return s.serverOpenReplyLocked(op)
	}
	out := s.serverOpenBase(op)
	s.mu.Lock()
	st := s.sessions[op.sessionID]
	cleanup := s.openCleanup[op.cleanupID]
	terminal, ended := s.clientOpenTerminals[op.id]
	s.mu.Unlock()
	if op.failure != "" {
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
		op.cleanupID, op.aborted = "", true
		return s.serverOpenReplyLocked(op)
	}
	if ended && terminal.state == "aborted" {
		op.aborted = true
		return s.serverOpenReplyLocked(op)
	}
	if st == nil {
		out["abort_pending"] = true
		return out, 503, errors.New("ordinary open native owner is unavailable")
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if !st.adapterOwned || st.handoff || st.mcpOwned || st.openOperationID != id {
		return out, 409, errors.New("ordinary open ownership changed")
	}
	s.expire(op.sessionID, st)
	if !st.closed {
		out["abort_pending"] = true
		return out, 503, errors.New("ordinary browser disposal remains pending")
	}
	op.aborted = true
	out["open_state"], out["closed"] = "aborted", true
	return out, 200, nil
}
