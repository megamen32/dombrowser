package main

// The client-first adapter keeps its existing UI, cookie jar and guarded
// transport. This authenticated boundary transfers only browser ownership.
import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

const returnBudget = 6 * 1024 * 1024

var errReturnDisposalPending = errors.New("browser return disposal is pending; retry the same ticket")
var errReturnResumePending = errors.New("source browser resume is pending; retry cancellation")

type returnState struct {
	PageState                     json.RawMessage             `json:"pageState,omitempty"`
	Token                         string                      `json:"return_token"`
	URL                           string                      `json:"url"`
	State                         engine.StorageState         `json:"storageState"`
	SessionStorage                *engine.SessionStorageState `json:"sessionStorage,omitempty"`
	SessionStorageTransferVersion int                         `json:"sessionStorageTransferVersion,omitempty"`
	sessionStorageJSON            []byte
	Expires                       time.Time     `json:"-"`
	RenewUntil                    time.Time     `json:"-"`
	Activity                      uint64        `json:"-"`
	Idle                          time.Duration `json:"-"`
	stateJSON                     []byte
	transferVersion               int
	closing                       bool
	quiescence                    *engine.StorageQuiescence
	resuming                      bool
	committed                     *committedReturn
}
type returnReceipt struct {
	token   string
	expires time.Time
}
type localProfileLease struct {
	grant                             string
	renderer                          string
	profile, start, operation, source string
	until                             time.Time
}

func (st *session) canTransferProfile(c viewClaims) bool {
	return c.Mode == "control" && !c.client && st.mcpOwned && st.siteName == "public" && st.profileScope == "public" && st.profile != ""
}

type clientRequest struct {
	PageState                       json.RawMessage             `json:"pageState,omitempty"`
	LiveFrame                       *liveFrame                  `json:"live_frame,omitempty"`
	LocalReply                      *localReply                 `json:"local_reply,omitempty"`
	ControlView                     string                      `json:"control_view"`
	LocalProfile                    string                      `json:"local_profile"`
	CommittedStorageTransferVersion int                         `json:"committedStorageTransferVersion"`
	TransferID                      string                      `json:"transfer_id"`
	TransferJournalID               string                      `json:"transfer_journal_id"`
	CommitToken                     string                      `json:"commit_token"`
	BaselineDigest                  string                      `json:"baseline_digest"`
	FinalOperationID                string                      `json:"final_operation_id"`
	FinalPayloadDigest              string                      `json:"final_payload_digest"`
	TransferRevision                uint64                      `json:"transfer_revision"`
	FinalGeneration                 uint64                      `json:"final_generation"`
	SourceRetired                   bool                        `json:"source_retired"`
	DestinationProof                json.RawMessage             `json:"destination_proof"`
	RetirementEvidence              json.RawMessage             `json:"retirement_evidence"`
	SessionID                       string                      `json:"session_id"`
	ActivationToken                 string                      `json:"activation_token"`
	DeferredActivationVersion       int                         `json:"deferredActivationVersion"`
	OpenOperationID                 string                      `json:"open_operation_id"`
	SourceInstance                  string                      `json:"source_instance"`
	StorageScope                    string                      `json:"storage_scope"`
	OwnerCapabilityDigest           string                      `json:"owner_capability_digest"`
	Token                           string                      `json:"return_token"`
	URL                             string                      `json:"url"`
	Mode                            string                      `json:"mode"`
	IdleMS                          int64                       `json:"idleMs"`
	StorageTransferVersion          int                         `json:"storageTransferVersion"`
	SessionStorageTransferVersion   int                         `json:"sessionStorageTransferVersion"`
	SessionStorage                  *engine.SessionStorageState `json:"sessionStorage"`
	State                           *engine.StorageState        `json:"storageState"`
	Environment                     *engine.ClientEnvironment   `json:"environment"`
}

func (s *stage) configureClient(secret string) error {
	secret = strings.TrimSpace(secret)
	if len(secret) < 32 {
		return errors.New("dedicated client adapter credential must contain at least 32 characters")
	}
	if err := s.pool.validateMCPSecret(secret); err != nil {
		return err
	}
	if s.mcpKey == sha256.Sum256([]byte(secret)) {
		return errors.New("client adapter and MCP credentials must be distinct")
	}
	s.clientKey = sha256.Sum256([]byte("Engine " + secret))
	s.clientViewKey = sha256.Sum256([]byte("dombrowser:view-key:v1\n" + secret))
	s.clientEnabled = true
	s.returns = map[string]returnReceipt{}
	return nil
}

// The caller holds st.mu. Keep the exact lease until native source resumption
// is confirmed; a retry must not convert an uncertain resume into ownership.
func (st *session) cancelReturn(p *returnState) error {
	if p == nil || st.returning != p {
		return nil
	}
	if p.closing {
		return errors.New("browser return is already closing and cannot be cancelled")
	}
	if c := p.committed; c != nil {
		if c.committed {
			return errCommittedReturnPending
		}
		if _, err := c.journal.AbortPrepared(c.owner); err != nil && !c.journal.ExpiredPrepared(c.owner.ID) {
			return err
		}
	}
	p.resuming = true
	if err := p.quiescence.Resume(); err != nil {
		return errors.Join(errReturnResumePending, err)
	}
	st.returning = nil
	return nil
}

func (st *session) clearExpiredReturn() {
	p := st.returning
	if p != nil && !p.closing && (p.committed == nil || !p.committed.committed) && (p.resuming || time.Now().After(p.Expires)) {
		// Callers retain the pending owner and keep actions blocked if native
		// resume fails. The next access or reaper pass retries the same lease.
		_ = st.cancelReturn(p)
	}
}

func (s *stage) lockClient(id string) (*session, error) {
	return s.lockClientOwner(id, false)
}
func (s *stage) lockReturnSource(a clientRequest) (*session, error) {
	if a.LocalProfile == "" {
		return s.lockClient(a.SessionID)
	}
	s.mu.Lock()
	st := s.sessions[a.SessionID]
	s.mu.Unlock()
	if st != nil {
		st.mu.Lock()
		if !st.closed && st.localEligible && sameToken(a.LocalProfile, st.localProfile) {
			st.clearExpiredReturn()
			return st, nil
		}
		st.mu.Unlock()
	}
	return nil, errors.New("invalid profile lease")
}
func (s *stage) lockAdapterClient(id string) (*session, error) {
	return s.lockClientOwner(id, true)
}
func (s *stage) lockClientOwner(id string, allowServer bool) (*session, error) {
	s.mu.Lock()
	st := s.sessions[id]
	s.mu.Unlock()
	if st == nil {
		return nil, errors.New("unknown client-first browser session")
	}
	st.mu.Lock()
	if st.closed || !(st.handoff || allowServer && st.adapterOwned) || st.mcpOwned && !st.localEligible {
		st.mu.Unlock()
		return nil, errors.New("unknown client-first browser session")
	}
	st.clearExpiredReturn()
	// A sealed return retains its validated payload while only disposal is
	// pending. Its browser handle is already closed to ordinary tab access.
	if (st.returning == nil || !st.returning.closing) && !st.activationPending() && (st.returning == nil || st.returning.committed == nil || !st.returning.committed.committed) {
		st.syncTabs()
	}
	return st, nil
}

func (st *session) idleEligible(idle time.Duration) bool {
	return idle > 0 && st.handoff && !st.closed && st.returning == nil && st.viewers == 0 && len(st.tabs) == 1 &&
		time.Since(st.last) >= idle && st.browser.PendingWrites() == 0 && !st.browser.HasOpenSockets()
}

func (s *stage) clientHTTP(w http.ResponseWriter, r *http.Request) bool {
	if !strings.HasPrefix(r.URL.Path, "/internal/client/") {
		return false
	}
	if !s.clientEnabled {
		http.NotFound(w, r)
		return true
	}
	got := sha256.Sum256([]byte(r.Header.Get("Authorization")))
	if subtle.ConstantTimeCompare(got[:], s.clientKey[:]) != 1 {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return true
	}
	if expected := r.Header.Get("X-DOMBrowser-Worker-Instance"); expected != "" && subtle.ConstantTimeCompare([]byte(expected), []byte(s.nativeInstanceID())) != 1 {
		problem(w, http.StatusServiceUnavailable, errors.New("the original browser process is unavailable"))
		return true
	}
	if expected := r.Header.Get("X-DOMBrowser-Transfer-Journal"); expected != "" && (s.transfers == nil || !transferSame(expected, s.transfers.JournalID())) {
		problem(w, http.StatusServiceUnavailable, errors.New("the original supported-storage journal is unavailable"))
		return true
	}
	if r.Method != "POST" {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return true
	}
	body, bodyErr := io.ReadAll(http.MaxBytesReader(w, r.Body, 8*1024*1024))
	if bodyErr != nil {
		problem(w, 400, errors.New("invalid client adapter request"))
		return true
	}
	var a clientRequest
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&a); err != nil {
		problem(w, 400, errors.New("invalid client adapter request"))
		return true
	}
	var trailing json.RawMessage
	if dec.Decode(&trailing) != io.EOF {
		problem(w, 400, errors.New("invalid client adapter request"))
		return true
	}
	if a.CommittedStorageTransferVersion != 0 && a.CommittedStorageTransferVersion != committedStorageTransferVersion {
		problem(w, 400, errors.New("unsupported committed storage transfer version"))
		return true
	}
	if a.DeferredActivationVersion != 0 && a.DeferredActivationVersion != engine.DeferredActivationVersion {
		problem(w, 400, errors.New("unsupported deferred activation version"))
		return true
	}
	if a.IdleMS < 0 || a.IdleMS > 86_400_000 {
		problem(w, 400, errors.New("invalid idle duration"))
		return true
	}
	if a.StorageTransferVersion != 0 && a.StorageTransferVersion != engine.StorageTransferVersion {
		problem(w, 400, errors.New("unsupported storage transfer version"))
		return true
	}
	if a.StorageTransferVersion == engine.StorageTransferVersion && a.State != nil && a.State.StorageVersion != engine.StorageTransferVersion {
		problem(w, 400, errors.New("storage transfer version mismatch"))
		return true
	}
	if a.SessionStorageTransferVersion != 0 && a.SessionStorageTransferVersion != engine.SessionStorageTransferVersion || a.SessionStorage != nil && a.SessionStorageTransferVersion != engine.SessionStorageTransferVersion {
		problem(w, 400, errors.New("unsupported sessionStorage transfer version"))
		return true
	}
	op := strings.TrimPrefix(r.URL.Path, "/internal/client/")
	if op == "live-view" {
		s.liveView(w, a)
		return true
	}
	if op == "resume-profile" {
		lease, err := s.detachLocalProfile(a.SessionID, a.OwnerCapabilityDigest)
		if err != nil {
			problem(w, 409, err)
			return true
		}
		resume := true
		id, _, err := s.openMCP(toolArgs{Profile: lease.profile, URL: lease.start, Service: "public", Resume: &resume})
		if err != nil {
			problem(w, 503, err)
			return true
		}
		writeJSON(w, map[string]string{"viewer_url": s.viewerURL(id, "control")})
		return true
	}
	if op == "local-tool" {
		cmd, err := s.localExchange(r.Context(), a.SessionID, a.OwnerCapabilityDigest, a.LocalReply)
		if err != nil {
			problem(w, 409, err)
		} else {
			writeJSON(w, cmd)
		}
		return true
	}
	if op == "adopt-control" {
		c, ok := s.claims(a.ControlView)
		if !ok || c.client || c.Mode != "control" || !s.modes.enabled("scramjet") {
			problem(w, 403, errors.New("control view required"))
			return true
		}
		s.mu.Lock()
		st := s.sessions[c.Session]
		s.mu.Unlock()
		if st == nil {
			problem(w, 404, errors.New("unknown profile"))
			return true
		}
		st.mu.Lock()
		defer st.mu.Unlock()
		if st.closed || !st.localEligible || !st.canTransferProfile(c) || st.activationPending() {
			problem(w, 403, errors.New("profile cannot transfer"))
			return true
		}
		if st.localProfile == "" {
			st.localProfile = token()
		}
		st.localGrant = c.Grant
		st.sessionStorageTransferVersion = engine.SessionStorageTransferVersion
		writeJSON(w, map[string]any{"session_id": c.Session, "local_profile": st.localProfile, "expires": c.Exp})
		return true
	}
	if op != "open" && op != "finalize-transfer" && a.SessionStorage != nil {
		problem(w, 400, errors.New("unexpected sessionStorage payload"))
		return true
	}
	if op == "capacity" {
		response := struct {
			engine.BrowserCapacity
			ServerOpenVersion               int      `json:"serverOpenVersion"`
			NativeInstanceID                string   `json:"nativeInstanceId"`
			ClientHandoff                   bool     `json:"clientHandoff"`
			AllowedModes                    []string `json:"allowedModes"`
			CommittedStorageTransferVersion int      `json:"committedStorageTransferVersion,omitempty"`
			TransferJournalID               string   `json:"transferJournalId,omitempty"`
		}{BrowserCapacity: s.capacity(), ServerOpenVersion: serverOpenVersion, NativeInstanceID: s.nativeInstanceID(), ClientHandoff: true, AllowedModes: s.modes.allowedModes()}
		if s.transfers != nil && s.transfers.JournalID() != "" {
			response.CommittedStorageTransferVersion = committedStorageTransferVersion
			response.TransferJournalID = s.transfers.JournalID()
		}
		writeJSON(w, response)
		return true
	}
	if s.clientServerOpenHTTP(w, r, a, op, body) {
		return true
	}
	if op == "open" && !s.modes.enabled("scramjet") {
		problem(w, http.StatusForbidden, errors.New("Scramjet source mode is disabled"))
		return true
	}
	if op == "open" || op == "finalize-transfer" {
		mode, err := s.modes.nativeMode(a.Mode)
		if err != nil {
			problem(w, http.StatusForbidden, err)
			return true
		}
		a.Mode = mode
	}
	if op == "prepare-return" && !s.modes.enabled("scramjet") {
		problem(w, http.StatusForbidden, errors.New("Scramjet mode is disabled"))
		return true
	}
	if s.clientCommittedTransferHTTP(w, a, op, body) {
		return true
	}
	if s.clientCommittedReturnRoute(w, a, op) {
		return true
	}
	if s.transfers != nil {
		if (op == "activate" || op == "activation-status" || op == "abort-prepared") && s.transfers.OwnsSession(a.SessionID) ||
			(op == "abort-open" || op == "open-status" || op == "open" && a.CommittedStorageTransferVersion != committedStorageTransferVersion) && s.transfers.OwnsOperation(a.OpenOperationID) ||
			op == "expire" && s.transfers.RetainsSession(a.SessionID) {
			problem(w, 409, errors.New("committed transfer requires its exact durable lineage operation"))
			return true
		}
	}
	if op == "open-status" || op == "abort-open" {
		var result map[string]any
		var code int
		var err error
		if op == "open-status" {
			result, code, err = s.openOperationStatus(a)
		} else {
			result, code, err = s.abortOpenOperation(a)
		}
		writeOpenOperation(w, result, code, err)
		return true
	}
	if op == "open" {
		if a.Mode == "" {
			a.Mode = "dom"
		}
		if a.Mode != "dom" && a.Mode != "pixels" {
			problem(w, 400, errors.New("invalid display mode"))
			return true
		}
		if !fixtureURL(a.URL) {
			if err := engine.ValidatePublicURL(a.URL); err != nil {
				problem(w, 400, err)
				return true
			}
		}
		if a.SessionStorageTransferVersion == engine.SessionStorageTransferVersion && a.SessionStorage == nil {
			problem(w, 400, errors.New("sessionStorage payload is required"))
			return true
		}
		if a.SessionStorage != nil {
			if err := engine.ValidateSessionStorageState(*a.SessionStorage, !fixtureURL(a.URL)); err != nil {
				problem(w, 400, err)
				return true
			}
		}
		if a.CommittedStorageTransferVersion == committedStorageTransferVersion {
			result, code, err := s.openCommittedTransfer(a, body)
			writeOpenOperation(w, result, code, err)
			return true
		}
		if a.DeferredActivationVersion == engine.DeferredActivationVersion {
			result, code, err := s.openOperation(a, sha256.Sum256(body))
			writeOpenOperation(w, result, code, err)
			return true
		}
		if a.OpenOperationID != "" || a.SourceInstance != "" || a.StorageScope != "" || a.OwnerCapabilityDigest != "" {
			problem(w, 400, errors.New("open identity requires deferred activation"))
			return true
		}
		id, st, err := s.createWithActivationPolicy(false, a.URL, a.State, a.Environment, nil, a.SessionStorage, a.SessionStorageTransferVersion, a.DeferredActivationVersion == engine.DeferredActivationVersion)
		if err != nil {
			problem(w, 503, err)
			return true
		}
		st.mu.Lock()
		if r.Context().Err() != nil {
			s.expire(id, st)
			st.mu.Unlock()
			return true
		}
		st.handoff = true
		st.expires = time.Now().Add(12 * time.Hour)
		st.view.forcePixels = a.Mode == "pixels"
		st.touch()
		st.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		response := map[string]any{"session_id": id, "url": a.URL, "viewer_url": s.publicBase + "/view#" + signViewToken(s.clientViewKey, id, "control")}
		if a.SessionStorageTransferVersion == engine.SessionStorageTransferVersion {
			response["sessionStorageTransferVersion"] = engine.SessionStorageTransferVersion
		}
		if p := st.activation; p != nil {
			response["deferredActivationVersion"] = engine.DeferredActivationVersion
			response["activation_token"], response["activation_state"] = p.token, p.state
			response["storage_verified"] = true
			if a.SessionStorageTransferVersion == engine.SessionStorageTransferVersion {
				response["sessionStorage"] = p.sessionStorage
			}
		}
		// A response-write failure can hide an already received prepared receipt.
		// Keep the exact inert copy/token; only explicit abort or activation owns it.
		if err := json.NewEncoder(w).Encode(response); err != nil && st.activation == nil {
			st.mu.Lock()
			s.expire(id, st)
			st.mu.Unlock()
		}
		return true
	}
	if (op == "abort-prepared" || op == "activation-status") && s.activationAbortReceipt(a.SessionID, a.ActivationToken) {
		writeJSON(w, map[string]any{"session_id": a.SessionID, "activation_state": "aborted", "closed": true})
		return true
	}
	if op == "commit-return" && s.returnCommitted(a.SessionID, a.Token) {
		writeJSON(w, map[string]bool{"closed": true})
		return true
	}
	var st *session
	var err error
	if a.LocalProfile != "" && (op == "prepare-return" || op == "renew-return" || op == "commit-return" || op == "cancel-return" || op == "status") {
		st, err = s.lockReturnSource(a)
	} else if op == "status" || op == "expire" {
		st, err = s.lockAdapterClient(a.SessionID)
	} else {
		st, err = s.lockClient(a.SessionID)
	}
	if err != nil {
		if (op == "abort-prepared" || op == "activation-status") && s.activationAbortReceipt(a.SessionID, a.ActivationToken) {
			writeJSON(w, map[string]any{"session_id": a.SessionID, "activation_state": "aborted", "closed": true})
			return true
		}
		// A duplicate may have checked the receipt before the first commit
		// completed, then waited for that commit's session lock.
		if op == "commit-return" && s.returnCommitted(a.SessionID, a.Token) {
			writeJSON(w, map[string]bool{"closed": true})
			return true
		}
		if op == "status" {
			writeJSON(w, map[string]bool{"idle": false, "closed": true})
		} else {
			problem(w, 404, err)
		}
		return true
	}
	defer st.mu.Unlock()
	if op == "activate" || op == "activation-status" || op == "abort-prepared" {
		s.clientActivationHTTP(w, st, a, op)
		return true
	}
	if st.activationPending() {
		if op == "status" {
			writeJSON(w, map[string]any{"idle": false, "closed": false, "activation_state": st.activation.state})
		} else {
			problem(w, 409, errors.New("application activation is pending"))
		}
		return true
	}
	switch op {

	case "status":
		response := map[string]any{"idle": st.idleEligible(time.Duration(a.IdleMS) * time.Millisecond), "viewers": st.viewers, "closed": false}
		if st.adapterOwned && !st.handoff {
			response["server_only"], response["session_id"] = true, a.SessionID
			response["nativeInstanceId"], response["allowedModes"] = s.nativeInstanceID(), st.allowedModes()
			response["alive"] = st.browser != nil && st.browser.Alive() && st.tabs[st.active] != nil
			response["active_tab"], response["display_mode"] = st.active, "dom"
			if st.view.forcePixels {
				response["display_mode"] = "pixels"
			}
			if tab := st.tabs[st.active]; tab != nil {
				response["url"], _ = tab.URL()
			}
		}
		writeJSON(w, response)
	case "prepare-return":
		prepared, err := s.prepareReturn(st, time.Duration(a.IdleMS)*time.Millisecond, a.StorageTransferVersion, a.SessionStorageTransferVersion)
		if err != nil {
			problem(w, 409, err)
			return true
		}
		response := map[string]any{"session_id": a.SessionID, "return_token": prepared.Token, "url": prepared.URL, "storageState": prepared.State}
		if prepared.SessionStorageTransferVersion == engine.SessionStorageTransferVersion {
			response["sessionStorageTransferVersion"] = prepared.SessionStorageTransferVersion
			response["sessionStorage"] = prepared.SessionStorage
		}
		writeJSON(w, response)
	case "renew-return":
		if err := st.renewReturn(a.Token); err != nil {
			problem(w, 409, err)
			return true
		}
		writeJSON(w, map[string]bool{"renewed": true})
	case "cancel-return":
		if st.returning != nil && st.returning.closing {
			problem(w, 409, errors.New("browser return is already closing and cannot be cancelled"))
			return true
		}
		if st.returning != nil && st.returning.resuming {
			problem(w, 503, errReturnResumePending)
			return true
		}
		if st.returning != nil && sameToken(st.returning.Token, a.Token) {
			if err := st.cancelReturn(st.returning); err != nil {
				problem(w, 503, err)
				return true
			}
		}
		writeJSON(w, map[string]bool{"cancelled": true})
	case "commit-return":
		if err := s.commitReturn(a.SessionID, st, a.Token); err != nil {
			if errors.Is(err, errReturnDisposalPending) {
				// This static response keeps the adapter's converted payload
				// and exact ticket without exposing a backend CDP error.
				problem(w, 503, errReturnDisposalPending)
			} else {
				problem(w, 409, err)
			}
			return true
		}
		writeJSON(w, map[string]bool{"closed": true})
	case "expire":
		s.expire(a.SessionID, st)
		if !st.closed {
			problem(w, 503, errors.New("browser close failed"))
			return true
		}
		writeJSON(w, map[string]bool{"closed": true})
	default:
		http.NotFound(w, r)
	}
	return true
}

func sameToken(a, b string) bool {
	return a != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// The session remains alive until the adapter has validated the inverse
// cookie conversion. An interrupted preparation expires and can be retried.
func (s *stage) prepareReturn(st *session, idle time.Duration, versions ...int) (prepared *returnState, result error) {
	return s.prepareReturnMode(st, idle, false, versions...)
}
func (s *stage) prepareReturnMode(st *session, idle time.Duration, committedMode bool, versions ...int) (prepared *returnState, result error) {
	version := 0
	if len(versions) > 0 {
		version = versions[0]
	}
	if version != 0 && version != engine.StorageTransferVersion {
		return nil, errors.New("unsupported storage transfer version")
	}
	sessionVersion := 0
	if len(versions) > 1 {
		sessionVersion = versions[1]
	}
	if len(versions) > 2 || sessionVersion != st.sessionStorageTransferVersion || sessionVersion != 0 && sessionVersion != engine.SessionStorageTransferVersion {
		return nil, errors.New("sessionStorage transfer negotiation mismatch")
	}
	if st.returning != nil {
		if (st.returning.committed != nil) != committedMode {
			return nil, errors.New("return commitment mode changed")
		}
		if st.returning.resuming {
			return nil, errReturnResumePending
		}
		if st.returning.transferVersion != version || st.returning.SessionStorageTransferVersion != sessionVersion || st.returning.Idle != idle {
			return nil, errors.New("return storage version or idle mode changed; cancel and retry")
		}
		return st.returning, nil
	}
	if len(st.tabs) != 1 {
		return nil, errors.New("leave one tab open before returning to the client")
	}
	if idle > 0 && !st.idleEligible(idle) {
		return nil, errors.New("browser session is not idle")
	}
	manual := committedMode && idle == 0 && st.localEligible
	if !manual && st.browser.PendingWrites() != 0 {
		return nil, errors.New("the page still has active writes; retry when they complete")
	}
	t := st.tabs[st.active]
	if idle > 0 {
		safe, err := t.CanReturnToClient(version)
		if err != nil || !safe {
			return nil, errors.New("page state cannot be reloaded safely")
		}
	}
	u, err := t.URL()
	if err != nil {
		return nil, err
	}
	// Native hidden/freeze callbacks and recorder cleanup can write on each
	// transition. QuiesceStorage performs the complete page-state inspection
	// after those steps and before capture. Keep this exact source lease until
	// ACK, cancellation, or preparation expiry.
	var lease *engine.StorageQuiescence
	if manual {
		if err := s.saveSessionProfile(st); err != nil {
			return nil, err
		}
		lease, err = st.browser.QuiesceManualSwitch(u)
	} else if committedMode {
		lease, err = st.browser.QuiesceCommittedStorage()
	} else {
		lease, err = st.browser.QuiesceStorage()
	}
	if err != nil {
		if lease != nil {
			// A pre-capture rollback can also remain uncertain. Keep its exact
			// native controls for the reaper or next request to resume.
			pending := &returnState{quiescence: lease, resuming: true, Expires: time.Now()}
			st.returning = pending
			err = errors.Join(err, st.cancelReturn(pending))
		}
		return nil, err
	}
	retained := false
	defer func() {
		if !retained {
			// Even a failed export retains a failed native-resume handle, so a
			// later request can recover the exact source without a new browser.
			pending := &returnState{quiescence: lease, resuming: true, Expires: time.Now()}
			st.returning = pending
			result = errors.Join(result, st.cancelReturn(pending))
		}
	}()
	pageState := lease.PageState
	state, err := st.browser.StorageState()
	if err != nil {
		return nil, err
	}
	if version == engine.StorageTransferVersion {
		if state.StorageVersion != engine.StorageTransferVersion {
			return nil, errors.New("storage transfer version mismatch")
		}
	} else if err := engine.ClientStorageTransferable(state); err != nil {
		return nil, err
	}
	if idle > 0 && !engine.StorageCanReturn(u, state, version) {
		return nil, errors.New("browser storage cannot be preserved by this client")
	}
	// Keep the complete versioned state and budget for commit drift validation.
	raw, err := json.Marshal(state)
	if err != nil || len(raw)+len(pageState) > returnBudget {
		return nil, errors.New("storage exceeds the handoff budget")
	}
	var sessionState *engine.SessionStorageState
	var sessionRaw []byte
	if sessionVersion == engine.SessionStorageTransferVersion {
		exported, err := st.browser.SessionStorageState()
		if err != nil {
			return nil, err
		}
		sessionRaw, err = json.Marshal(exported)
		if err != nil || len(raw)+len(sessionRaw)+len(pageState) > returnBudget {
			return nil, errors.New("storage exceeds the handoff budget")
		}
		sessionState = &exported
	}
	nowURL, err := t.URL()
	if err != nil || nowURL != u || !lease.Disconnected() && st.browser.PendingWrites() != 0 {
		return nil, errors.New("page changed during transfer; retry")
	}
	preparedAt := time.Now()
	st.returning = &returnState{Token: token(), URL: u, State: state, Expires: preparedAt.Add(20 * time.Second), RenewUntil: preparedAt.Add(120 * time.Second), Activity: st.activity, Idle: idle, stateJSON: raw, transferVersion: version, SessionStorage: sessionState, SessionStorageTransferVersion: sessionVersion, sessionStorageJSON: sessionRaw, quiescence: lease}
	st.returning.PageState = pageState
	retained = true
	return st.returning, nil
}

func (s *stage) commitReturn(id string, st *session, ticket string) (result error) {
	p := st.returning
	if p != nil && p.committed != nil {
		return errCommittedReturnPending
	}
	if p == nil || !sameToken(p.Token, ticket) {
		return errors.New("return preparation expired or changed")
	}
	if p.closing {
		return s.finishReturnClose(id, st, p)
	}
	fail := func(err error) error { return errors.Join(err, st.cancelReturn(p)) }
	if p.resuming {
		return fail(errReturnResumePending)
	}
	if st.activity != p.Activity || len(st.tabs) != 1 || st.browser.PendingWrites() != 0 {
		return fail(errors.New("browser changed during transfer; retry"))
	}
	t := st.tabs[st.active]
	u, err := t.URL()
	if err != nil || u != p.URL {
		return fail(errors.New("page changed during transfer; retry"))
	}
	if p.Idle > 0 && (st.viewers != 0 || st.browser.HasOpenSockets()) {
		return fail(errors.New("browser is no longer safe to return automatically"))
	}
	lease := p.quiescence
	if lease == nil {
		return fail(errors.New("prepared source lifecycle lease is unavailable"))
	}
	if err := st.browser.ValidateReturnPageState(); err != nil {
		return fail(err)
	}
	// Re-read the prepared source under its original lease. Source timers
	// have remained paused throughout destination restoration. Native writes
	// or unsupported state accepted through another path still invalidate it.
	state, err := st.browser.StorageState()
	if err != nil {
		return fail(err)
	}
	raw, err := json.Marshal(state)
	if err != nil || !bytes.Equal(raw, p.stateJSON) || st.browser.PendingWrites() != 0 {
		return fail(errors.New("storage changed during transfer; retry"))
	}
	if p.SessionStorageTransferVersion == engine.SessionStorageTransferVersion {
		sessionState, err := st.browser.SessionStorageState()
		if err != nil {
			return fail(err)
		}
		sessionRaw, err := json.Marshal(sessionState)
		if err != nil || !bytes.Equal(sessionRaw, p.sessionStorageJSON) || len(raw)+len(sessionRaw) > returnBudget {
			return fail(errors.New("sessionStorage changed during transfer; retry"))
		}
	}
	st.syncTabs()
	if st.activity != p.Activity || len(st.tabs) != 1 || st.tabs[st.active] != t {
		return fail(errors.New("browser tabs changed during transfer; retry"))
	}
	u, err = t.URL()
	if err != nil || u != p.URL || st.browser.PendingWrites() != 0 {
		return fail(errors.New("page changed during transfer; retry"))
	}
	if p.Idle > 0 && (st.viewers != 0 || st.browser.HasOpenSockets()) {
		return fail(errors.New("browser is no longer safe to return automatically"))
	}
	if err := s.saveSessionProfile(st); err != nil {
		return fail(err)
	}
	// All drift, idle and profile checks passed. Close makes the browser
	// unavailable locally even when remote disposal times out, so keep this
	// transaction until closure is confirmed instead of discarding its data.
	if err := lease.Seal(); err != nil {
		return fail(err)
	}
	p.closing = true
	return s.finishReturnClose(id, st, p)
}

// The caller holds st.mu and has already sealed p. A retry or the reaper
// confirms only disposal; it must not re-read a locally closed browser.
func (s *stage) finishReturnClose(id string, st *session, p *returnState) error {
	if err := st.browser.Close(); err != nil {
		return fmt.Errorf("%w: %v", errReturnDisposalPending, err)
	}
	st.closed = true
	st.returning = nil
	s.mu.Lock()
	defer s.mu.Unlock()
	// Publish the receipt and remove the live session atomically. Otherwise a
	// retry could observe neither while the first commit is completing.
	s.pruneReturnsLocked()
	s.returns[id] = returnReceipt{token: p.Token, expires: time.Now().Add(time.Minute)}
	if st.localEligible && st.localProfile != "" {
		if s.localProfiles == nil {
			s.localProfiles = make(map[string]localProfileLease)
		}
		s.localProfiles[st.localProfile] = localProfileLease{profile: st.profile, start: st.startURL, until: time.Now().Add(12 * time.Hour)}
	}
	s.forgetSessionLocked(id, st)
	return nil
}

func (s *stage) pruneReturnsLocked() {
	for id, r := range s.returns {
		if time.Now().After(r.expires) {
			delete(s.returns, id)
		}
	}
	if s.returns == nil {
		s.returns = map[string]returnReceipt{}
	}
	// Tombstones contain no browser state and remain bounded under churn.
	if len(s.returns) >= 1024 {
		oldest, at := "", time.Now().Add(2*time.Minute)
		for id, r := range s.returns {
			if r.expires.Before(at) {
				oldest, at = id, r.expires
			}
		}
		delete(s.returns, oldest)
	}
}

func (s *stage) returnCommitted(id, ticket string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneReturnsLocked()
	r, ok := s.returns[id]
	return ok && sameToken(r.token, ticket)
}
