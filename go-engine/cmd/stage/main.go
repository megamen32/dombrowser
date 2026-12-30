// The preview is intentionally fixture-only; public-site browsing is not enabled by default.
package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

const maxSessions = 3
const maxTabs = 8
const cookie = "dombrowser_go_stage"
const chromeIdleSetting = "DOM_MIRROR_CHROME_IDLE_MS"
const chromeStartupSetting = "DOM_MIRROR_CHROME_STARTUP_MS"

type session struct {
	core                          coreState
	modes                         *displayModes
	mu                            sync.Mutex
	browser                       *engine.Session
	tabs                          map[string]*engine.Tab
	order                         []string
	last                          time.Time
	closed                        bool
	mcpOwned                      bool
	workspace                     workspaceOwner // guarded by stage.mu, like localCalls
	handoff                       bool
	adapterOwned                  bool
	sessionStorageTransferVersion int
	expires                       time.Time
	viewers                       int
	activity                      uint64
	returning                     *returnState
	activation                    *clientActivation
	openOperationID               string
	profile                       string
	localProfile                  string
	localGrant                    string
	localEligible                 bool
	profileScope                  string
	profileDirty                  bool
	profileCheckAt                time.Time
	profileSavedAt                time.Time
	siteName                      string
	startURL                      string
	metrics                       sessionMetrics
	active                        string
	observed                      map[string][]axLine
	view                          viewState
}
type stage struct {
	modes               *displayModes
	mu                  sync.Mutex
	engine              *engine.Engine
	sessions            map[string]*session
	localProfiles       map[string]localProfileLease
	localCalls          map[string]*localCall
	localWake           chan struct{}
	openCleanup         map[string]*session // unpublished failed contexts; still charged in pending
	pending             int
	pendingMCP          int
	reapAfter           string // last pending-disposal ID attempted; guarded by mu
	stopping            bool
	mcpHandler          http.Handler
	toolCatalog         []byte
	connectionsHandler  http.Handler
	connectionsClient   *http.Client
	bezHandler          http.Handler
	sockets             chan struct{}
	viewPage            []byte
	appPage             []byte
	viewKey             [32]byte
	pool                poolConfig
	nativeInstance      string
	admission           engine.AdmissionConfig
	publicBase          string
	clientKey           [32]byte
	clientEnabled       bool
	clientViewKey       [32]byte
	returns             map[string]returnReceipt
	activationAborts    map[string]returnReceipt
	clientOpens         map[string]*clientOpenOperation
	clientOpenTerminals map[string]clientOpenTerminal
	transfers           *transferStore
	transferInstance    string
	transferActionLocks map[string]*transferActionLock
	idleTimeout         time.Duration
	preview             bool
	mcpKey              [32]byte
	profiles            *profileStore
	sites               *siteRegistry
	siteHandlers        map[string]http.Handler
}
type action struct {
	Kind string  `json:"kind"`
	Tab  string  `json:"tab"`
	URL  string  `json:"url"`
	Text string  `json:"text"`
	Key  string  `json:"key"`
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	DX   float64 `json:"dx"`
	DY   float64 `json:"dy"`
}

func token() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b[:])
}
func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
func problem(w http.ResponseWriter, code int, err error) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	writeJSON(w, map[string]string{"error": err.Error()})
}
func (s *stage) get(r *http.Request) (string, *session) {
	c, err := r.Cookie(cookie)
	if err != nil {
		return "", nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.sessions[c.Value]
	if st != nil && st.mcpOwned {
		return "", nil
	}
	return c.Value, st
}
func (s *session) add() (string, error) {
	if s.startURL != "" {
		return s.addURL(s.startURL)
	}
	if s.browser.Public() {
		return s.addURL("about:blank")
	}
	return s.addURL(engine.FixtureURL)
}
func (s *session) addURL(url string) (string, error) {
	return s.addURLWithSessionStorage(url, nil)
}
func (s *session) addURLWithSessionStorage(url string, state *engine.SessionStorageState) (string, error) {
	s.syncTabs()
	if len(s.tabs) >= maxTabs {
		return "", errors.New("tab limit reached")
	}
	var t *engine.Tab
	var err error
	if state != nil {
		t, err = s.browser.NewTabWithSessionStorage(*state)
	} else {
		t, err = s.browser.NewTab()
	}
	if err != nil {
		return "", fmt.Errorf("Не удалось открыть вкладку Chrome: %w", err)
	}
	if err = t.Navigate(url); err != nil {
		t.Close()
		return "", fmt.Errorf("Не удалось загрузить страницу: %w", err)
	}
	id := token()
	s.tabs[id] = t
	s.order = append(s.order, id)
	return id, nil
}

// Reconcile only fully instrumented, context-owned pages. User-facing
// sessions follow actual Chromium focus; MCP/handoff keep their selection.
func (s *session) syncTabs() {
	if s.browser == nil || s.closed {
		return
	}
	live := s.browser.Tabs()
	byTab := make(map[*engine.Tab]string, len(s.tabs))
	present := make(map[*engine.Tab]bool, len(live))
	for id, t := range s.tabs {
		byTab[t] = id
	}
	for _, t := range live {
		present[t] = true
	}
	changed := false
	order := make([]string, 0, len(live))
	for _, id := range s.order {
		if present[s.tabs[id]] {
			order = append(order, id)
		} else {
			delete(s.tabs, id)
			delete(s.observed, id)
			changed = true
		}
	}
	for _, t := range live {
		if _, known := byTab[t]; !known {
			id := token()
			s.tabs[id] = t
			order = append(order, id)
			changed = true
		}
	}
	s.order = order
	if s.tabs[s.active] == nil {
		s.active = ""
		if len(order) > 0 {
			s.active = order[0]
		}
		s.view.tab = ""
	}
	if s.adapterOwned {
		focused := s.browser.ViewerFocusedTab()
		for _, id := range order {
			if s.tabs[id] == focused && s.active != id {
				s.active = id
				s.view.tab = ""
				changed = true
				break
			}
		}
	}
	if changed {
		s.profileDirty = s.profile != ""
		s.touch()
		s.view.wake()
	}
}
func (s *session) state(active string) any {
	u := ""
	if tab := s.tabs[active]; tab != nil {
		u, _ = tab.URL()
	}
	return map[string]any{"tabs": s.order, "active": active, "public": s.browser.Public(), "url": u, "allowedModes": s.allowedModes()}
}

type openRequest struct {
	Public  bool   `json:"public,omitempty"`
	URL     string `json:"url"`
	Replace bool   `json:"replace"`
}

func fixtureURL(url string) bool {
	return url == engine.FixtureURL || url == engine.NextURL || url == "about:blank"
}
func (s *stage) open(w http.ResponseWriter, r *http.Request) {
	if _, err := s.modes.nativeMode(""); err != nil {
		problem(w, http.StatusForbidden, err)
		return
	}
	var a openRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&a); err != nil && err != io.EOF {
		problem(w, 400, errors.New("invalid open request"))
		return
	}
	if a.URL != "" && !fixtureURL(a.URL) {
		if err := engine.ValidatePublicURL(a.URL); err != nil {
			problem(w, 400, err)
			return
		}
	}
	oldID, old := s.get(r)
	if old != nil {
		old.mu.Lock()
		blocked := old.activationPending()
		old.mu.Unlock()
		if blocked {
			problem(w, 409, errors.New("application activation is pending"))
			return
		}
	}
	if old != nil && a.URL == "" {
		old.mu.Lock()
		if !old.closed {
			// Failed disposal keeps the stage record charged for the reaper,
			// but its engine handle can no longer serve a viewer or new tabs.
			if !old.browser.Alive() {
				old.mu.Unlock()
				problem(w, http.StatusServiceUnavailable, errors.New("browser session is closing; retry shortly"))
				return
			}
			old.syncTabs()
			if old.tabs[old.active] == nil {
				// A page may close its last script-owned window while the
				// context remains usable. Recover its original policy and URL.
				active, err := old.add()
				if err != nil {
					old.mu.Unlock()
					problem(w, http.StatusServiceUnavailable, err)
					return
				}
				old.active = active
				old.view.wake()
			}
			old.last = time.Now()
			writeJSON(w, s.openState(oldID, old))
			old.mu.Unlock()
			return
		}
		old.mu.Unlock()
	}
	requestedURL := a.URL
	if requestedURL == "" {
		if a.Public {
			requestedURL = "about:blank"
		} else {
			requestedURL = engine.FixtureURL
		}
	}
	public := a.Public || !fixtureURL(requestedURL)
	// Reject known policy errors before discarding an existing browser.
	if public && !s.engine.PublicWebEnabled() {
		problem(w, http.StatusBadRequest, errors.New("public web is not enabled"))
		return
	}
	if public && requestedURL != "about:blank" && fixtureURL(requestedURL) {
		problem(w, http.StatusBadRequest, errors.New("public sessions cannot use fixture URLs"))
		return
	}
	if old != nil {
		old.mu.Lock()
		if !old.closed {
			if !a.Replace {
				old.mu.Unlock()
				problem(w, 409, errors.New("explicit replace is required to switch browser contexts"))
				return
			}
			s.expire(oldID, old)
			if !old.closed {
				old.mu.Unlock()
				problem(w, 503, errors.New("old session could not be closed"))
				return
			}
		}
		old.mu.Unlock()
	}
	// The blank initial page must retain its public network policy without
	// requiring DNS or an external HTTP request to create the session.
	id, st, err := s.createWithState(false, requestedURL, nil, nil, public)
	if err != nil {
		problem(w, 503, err)
		return
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookie, Value: id, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https", MaxAge: 86400})
	writeJSON(w, s.openState(id, st))
}

// New sessions share the engine's capacity but not each other's ownership.
func (s *stage) createSession(mcpOwned bool, url string) (string, *session, error) {
	return s.createWithState(mcpOwned, url, nil, nil)
}

func (s *stage) createWithState(mcpOwned bool, url string, state *engine.StorageState, environment *engine.ClientEnvironment, publicMode ...bool) (string, *session, error) {
	return s.createWithPolicy(mcpOwned, url, state, environment, nil, publicMode...)
}

func (s *stage) createWithPolicy(mcpOwned bool, url string, state *engine.StorageState, environment *engine.ClientEnvironment, origins []string, publicMode ...bool) (string, *session, error) {
	return s.createWithTransferPolicy(mcpOwned, url, state, environment, origins, nil, 0, publicMode...)
}
func (s *stage) createWithTransferPolicy(mcpOwned bool, url string, state *engine.StorageState, environment *engine.ClientEnvironment, origins []string, sessionState *engine.SessionStorageState, sessionVersion int, publicMode ...bool) (string, *session, error) {
	return s.createWithActivationPolicy(mcpOwned, url, state, environment, origins, sessionState, sessionVersion, false, publicMode...)
}
func (s *stage) createWithActivationPolicy(mcpOwned bool, url string, state *engine.StorageState, environment *engine.ClientEnvironment, origins []string, sessionState *engine.SessionStorageState, sessionVersion int, deferred bool, publicMode ...bool) (string, *session, error) {
	return s.createWithCommittedActivationPolicy(mcpOwned, url, state, environment, origins, sessionState, sessionVersion, deferred, 0, publicMode...)
}
func (s *stage) createWithCommittedActivationPolicy(mcpOwned bool, url string, state *engine.StorageState, environment *engine.ClientEnvironment, origins []string, sessionState *engine.SessionStorageState, sessionVersion int, deferred bool, committedVersion int, publicMode ...bool) (string, *session, error) {
	return s.createWithViewerPolicy(mcpOwned, url, state, environment, origins, sessionState, sessionVersion, deferred, committedVersion, false, publicMode...)
}
func (s *stage) createWithViewerPolicy(mcpOwned bool, url string, state *engine.StorageState, environment *engine.ClientEnvironment, origins []string, sessionState *engine.SessionStorageState, sessionVersion int, deferred bool, committedVersion int, viewerTabs bool, publicMode ...bool) (string, *session, error) {
	initialMode, modeErr := s.modes.nativeMode("")
	if modeErr != nil {
		return "", nil, modeErr
	}
	s.mu.Lock()
	if s.stopping || s.capacityForLocked(mcpOwned).AvailableSlots < 1 {
		s.mu.Unlock()
		return "", nil, errors.New("browser capacity reached; close an idle session or retry later")
	}
	s.pending++
	if mcpOwned {
		s.pendingMCP++
	}
	s.mu.Unlock()
	reservationTransferred := false
	defer func() {
		if !reservationTransferred {
			s.mu.Lock()
			s.pending--
			if mcpOwned {
				s.pendingMCP--
			}
			s.mu.Unlock()
		}
	}()
	// A failed native close owns the original admission reservation. Keep its
	// handle private: no usable session ID, viewer token, or MCP row is issued.
	retainCleanup := func(browser *engine.Session) {
		s.mu.Lock()
		if s.openCleanup == nil {
			s.openCleanup = map[string]*session{}
		}
		s.openCleanup[token()] = &session{browser: browser, mcpOwned: mcpOwned}
		reservationTransferred = true
		s.mu.Unlock()
	}
	closeFailed := func(browser *engine.Session, cause error) error {
		if closeErr := browser.Close(); closeErr != nil {
			retainCleanup(browser)
			return &engine.OpenCleanupError{Session: browser, Err: errors.Join(cause, closeErr)}
		}
		return cause
	}
	public := !fixtureURL(url)
	if len(publicMode) > 0 {
		public = publicMode[0]
	}
	if sessionVersion != 0 && sessionVersion != engine.SessionStorageTransferVersion || (sessionState != nil) != (sessionVersion == engine.SessionStorageTransferVersion) {
		return "", nil, errors.New("sessionStorage transfer negotiation mismatch")
	}
	if sessionState != nil {
		if err := engine.ValidateNativeSessionStorageRestore(*sessionState, public); err != nil {
			return "", nil, err
		}
	}
	b, err := s.engine.OpenWithPolicy(public, state, environment, origins)
	if err != nil {
		var pending *engine.OpenCleanupError
		if errors.As(err, &pending) && pending.Session != nil {
			retainCleanup(pending.Session)
		}
		return "", nil, err
	}
	if viewerTabs {
		b.EnableViewerTabPolicy()
	}
	if mcpOwned && public && len(origins) == 0 && s.clientEnabled && s.modes.enabled("scramjet") && s.transfers != nil {
		committedVersion = committedStorageTransferVersion
	}
	if committedVersion != 0 {
		if err := b.EnableCommittedStorageTransfer(committedVersion); err != nil {
			return "", nil, closeFailed(b, err)
		}
	}
	if mcpOwned && public && len(origins) == 0 && s.clientEnabled && s.modes.enabled("scramjet") {
		sessionVersion = engine.SessionStorageTransferVersion
	}
	if sessionVersion == engine.SessionStorageTransferVersion {
		if err := b.EnableSessionStorageTransfer(sessionVersion); err != nil {
			return "", nil, closeFailed(b, err)
		}
	}
	st := &session{modes: s.modes, browser: b, tabs: map[string]*engine.Tab{}, last: time.Now(), expires: time.Now().Add(3 * time.Hour), mcpOwned: mcpOwned, startURL: url, sessionStorageTransferVersion: sessionVersion}
	st.view.forcePixels = initialMode == "pixels"
	var active string
	if deferred {
		native, prepareErr := b.PrepareActivation(url, state, sessionState)
		err = prepareErr
		if err == nil {
			verified, verifyErr := native.VerifiedSessionStorage()
			err = verifyErr
			if err == nil {
				st.activation = &clientActivation{token: token(), native: native, state: "prepared", sessionStorage: verified}
				active = token()
				st.tabs[active] = native.Tab()
				st.order = append(st.order, active)
			}
		}
	} else {
		active, err = st.addURLWithSessionStorage(url, sessionState)
	}
	if err != nil {
		return "", nil, closeFailed(b, err)
	}
	st.active = active
	st.touch()
	id := s.newSessionID()
	s.mu.Lock()
	if s.stopping {
		s.mu.Unlock()
		return "", nil, closeFailed(b, errors.New("browser service is stopping"))
	}
	s.sessions[id] = st
	s.pending--
	if mcpOwned {
		s.pendingMCP--
	}
	reservationTransferred = true
	s.mu.Unlock()
	return id, st, nil
}

// The caller holds stage.mu. Private failed opens remain pending admissions
// until the exact retained browser handle has confirmed its disposal.
func (s *stage) forgetSessionLocked(id string, st *session) {
	if s.sessions[id] == st {
		s.rememberOpenTerminalLocked(st)
		delete(s.sessions, id)
	}
	if s.openCleanup[id] == st {
		delete(s.openCleanup, id)
		s.pending--
		if st.mcpOwned {
			s.pendingMCP--
		}
	}
}

func (s *stage) expire(id string, st *session) {
	if s.transfers != nil && s.transfers.RetainsSession(id) {
		return
	}
	if st.activation != nil && st.activation.state == "aborting" {
		if err := s.finishActivationAbort(id, st); err != nil {
			log.Printf("prepared activation disposal pending: %v", err)
		}
		return
	}
	if p := st.returning; p != nil && p.closing {
		if err := s.finishReturnClose(id, st, p); err != nil {
			log.Printf("return disposal pending: %v", err)
		}
		return
	}
	if !st.closed {
		if err := s.saveSessionProfile(st); err != nil {
			log.Printf("profile checkpoint failed; browser kept open: %v", err)
			return
		}
		if err := st.browser.Close(); err != nil {
			log.Printf("context close: %v", err)
			return
		}
		st.closed = true
	}
	s.mu.Lock()
	s.forgetSessionLocked(id, st)
	s.mu.Unlock()
}
func (s *stage) reapSessions() {
	s.mu.Lock()
	if s.stopping {
		s.mu.Unlock()
		return
	}
	copyMap := make(map[string]*session, len(s.sessions))
	for k, v := range s.sessions {
		copyMap[k] = v
	}
	for k, v := range s.openCleanup {
		copyMap[k] = v
	}
	after := s.reapAfter
	s.mu.Unlock()
	var pending []string
	for id, st := range copyMap {
		if st.mu.TryLock() {
			if s.transfers != nil && s.transfers.RetainsSession(id) || st.returning != nil && st.returning.committed != nil && st.returning.committed.committed {
				st.mu.Unlock()
				continue
			}
			if !st.browser.Alive() {
				pending = append(pending, id)
				st.mu.Unlock()
				continue
			}
			st.clearExpiredReturn()
			idle := s.idleTimeout
			if idle == 0 {
				idle = 30 * time.Minute
			}
			if (!st.handoff && st.viewers == 0 && st.returning == nil && time.Since(st.last) > idle) || (st.profile == "" && !st.expires.IsZero() && time.Now().After(st.expires)) {
				s.expire(id, st)
			}
			st.mu.Unlock()
		}
	}

	// Check live-session expiry before retrying remote disposal. Fast
	// confirmations can retire a dead browser's contexts together; a slow
	// retry may use one CDP deadline, but no further retry starts after this
	// pass-wide budget. Advance even after failure so another handle gets the
	// next turn, independent of map iteration order.
	sort.Strings(pending)
	start := sort.Search(len(pending), func(i int) bool { return pending[i] > after })
	retryUntil := time.Now().Add(100 * time.Millisecond)
	for offset := 0; offset < len(pending); offset++ {
		if time.Now().After(retryUntil) {
			return
		}
		id := pending[(start+offset)%len(pending)]
		st := copyMap[id]
		if !st.mu.TryLock() {
			continue
		}
		s.mu.Lock()
		stopping := s.stopping
		current := s.sessions[id] == st || s.openCleanup[id] == st
		if current && !stopping {
			s.reapAfter = id
		}
		s.mu.Unlock()
		if stopping || !current {
			st.mu.Unlock()
			if stopping {
				return
			}
			continue
		}
		if st.activation != nil && st.activation.state == "aborting" {
			if err := s.finishActivationAbort(id, st); err != nil {
				log.Printf("prepared activation disposal retry: %v", err)
			}
			st.mu.Unlock()
			continue
		}
		// A sealed return must publish the same receipt when reaping finishes
		// its disposal, so the adapter can recover its converted payload.
		if p := st.returning; p != nil && p.closing {
			if err := s.finishReturnClose(id, st, p); err != nil {
				log.Printf("return disposal retry: %v", err)
			}
			st.mu.Unlock()
			continue
		}
		// Keep both the retry handle and its admission slot until disposal is
		// confirmed or the browser launch has actually ended.
		if !st.closed {
			if err := st.browser.Close(); err != nil {
				log.Printf("context disposal retry: %v", err)
				st.mu.Unlock()
				continue
			}
			st.closed = true
		}
		s.mu.Lock()
		s.forgetSessionLocked(id, st)
		s.mu.Unlock()
		st.mu.Unlock()
	}
}
func (s *stage) reap(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.reapSessions()
		}
	}
}
func (s *stage) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	poolStatus := s.pool
	if r.URL.Path == "/internal/pool/status" && s.transfers != nil {
		poolStatus.transferJournalID = s.transfers.JournalID()
	}
	if poolStatus.serveStatus(w, r, s.capacity) {
		return
	}
	if s.metricsHTTP(w, r) {
		return
	}
	if s.connectionsHandler != nil && (strings.HasPrefix(r.URL.Path, "/connections/") || strings.HasPrefix(r.URL.Path, "/.well-known/oauth-")) {
		s.connectionsHandler.ServeHTTP(w, r)
		return
	}
	if s.clientHTTP(w, r) {
		return
	}
	if strings.HasPrefix(r.URL.Path, "/p/") {
		s.engine.ServeResource(w, r)
		return
	}
	if len(s.viewPage) > 0 && s.canonicalHTTP(w, r) {
		return
	}
	if r.URL.Path == "/mcp" || (strings.HasPrefix(r.URL.Path, "/sites/") && strings.HasSuffix(r.URL.Path, "/mcp")) {
		handler := s.mcpHandler
		if r.URL.Path != "/mcp" {
			handler = s.siteHandlers[r.URL.Path]
		}
		if handler == nil {
			http.NotFound(w, r)
			return
		}
		handler.ServeHTTP(w, r)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/") && !s.preview {
		http.NotFound(w, r)
		return
	}
	if r.URL.Path == "/api/ws" {
		s.serveWS(w, r)
		return
	}
	switch r.URL.Path {
	case "/health":
		writeJSON(w, map[string]bool{"ready": true})
		return
	case "/healthz":
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ok"))
		return
	}
	if r.Method == "POST" && r.Header.Get("X-DOMBrowser-Stage") != "1" {
		problem(w, 403, errors.New("missing same-origin action header"))
		return
	}
	if r.URL.Path == "/api/open" && r.Method == "POST" {
		s.open(w, r)
		return
	}
	id, st := s.get(r)
	if st == nil {
		problem(w, 401, errors.New("session closed or expired"))
		return
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.closed || st.activationPending() {
		problem(w, 401, errors.New("session closed or application activation pending"))
		return
	}
	st.touch()
	if r.URL.Path == "/api/action" && r.Method == "POST" {
		var a action
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&a); err != nil {
			problem(w, 400, errors.New("invalid action"))
			return
		}
		if a.Kind == "end" {
			s.expire(id, st)
			writeJSON(w, map[string]bool{"closed": st.closed})
			return
		}
		if a.Kind == "new" {
			tab, err := st.add()
			if err != nil {
				problem(w, 400, err)
				return
			}
			st.active = tab
			writeJSON(w, st.state(tab))
			return
		}
		tab := st.tabs[a.Tab]
		if tab == nil {
			problem(w, 404, errors.New("unknown tab"))
			return
		}
		var err error
		switch a.Kind {
		case "close":
			if len(st.order) == 1 {
				problem(w, 400, errors.New("last tab; end session instead"))
				return
			}
			tab.Close()
			delete(st.tabs, a.Tab)
			for i, k := range st.order {
				if k == a.Tab {
					st.order = append(st.order[:i], st.order[i+1:]...)
					break
				}
			}
			st.active = st.order[0]
			writeJSON(w, st.state(st.active))
			return
		case "goto":
			err = tab.Navigate(a.URL)
		case "click":
			err = tab.ClickAt(a.X, a.Y)
		case "scroll":
			err = tab.ScrollAt(a.X, a.Y, a.DX, a.DY)
		case "text":
			err = tab.InsertText(a.Text)
		case "key":
			err = tab.Key(a.Key)
		default:
			err = errors.New("unknown action")
		}
		if err != nil {
			problem(w, 400, err)
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
		return
	}
	if r.Method != "GET" {
		w.WriteHeader(405)
		return
	}
	tab := st.tabs[r.URL.Query().Get("tab")]
	if tab == nil {
		problem(w, 404, errors.New("unknown tab"))
		return
	}
	switch r.URL.Path {
	case "/api/mirror":
		g, _ := strconv.ParseUint(r.URL.Query().Get("generation"), 10, 64)
		c, _ := strconv.Atoi(r.URL.Query().Get("cursor"))
		v, err := tab.MirrorLimit(g, c, 3_000_000)
		if err != nil {
			problem(w, 503, err)
			return
		}
		writeJSON(w, v)
	case "/api/frame":
		b, err := tab.JPEG()
		if err != nil {
			problem(w, 503, err)
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		_, _ = w.Write(b)
	case "/api/ax":
		v, err := tab.AX()
		if err != nil {
			problem(w, 503, err)
			return
		}
		writeJSON(w, v)
	default:
		http.NotFound(w, r)
	}
}
func main() {
	listen := flag.String("listen", "127.0.0.1:18479", "loopback HTTP address")
	chrome := flag.String("chrome", "/usr/bin/google-chrome", "Chrome executable")
	fixture := flag.String("fixture", "../engine/fixture.html", "fixture")
	fixtureResources := flag.String("fixture-resources", "", "preview-only exact in-memory fixture resource manifest")
	next := flag.String("next", "../engine/next.html", "next fixture")
	rrweb := flag.String("rrweb", "../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs", "rrweb 2.2.2 UMD bundle")
	canonicalAssets := flag.String("canonical-assets", "", "directory generated by build-assets.mjs")
	resourceOrigin := flag.String("resource-origin", os.Getenv("DOM_MIRROR_RESOURCE_ORIGIN"), "dedicated passive asset origin (optional for loopback preview)")
	publicWeb := flag.Bool("public-web", false, "enable guarded public HTTP(S) browsing")
	preview := flag.Bool("preview", false, "enable cookie-owned preview launcher on loopback")
	mcpTokenFile := flag.String("mcp-token-file", credentialPath(), "optional dedicated MCP bearer credential file")
	connectionsSocket := flag.String("connections-socket", "", "private DOMBrowser Connections OAuth socket")
	clientTokenFile := flag.String("client-token-file", os.Getenv("DOM_GO_ENGINE_TOKEN_FILE"), "dedicated client-first adapter credential file")
	publicBase := flag.String("public-base", os.Getenv("DOM_MIRROR_PUBLIC_URL"), "external viewer base URL")
	sitesPath := flag.String("sites", os.Getenv("DOM_MIRROR_SITES"), "registered site definitions")
	transferJournalDir := flag.String("transfer-journal-dir", os.Getenv("DOM_TRANSFER_JOURNAL_DIR"), "private durable supported-storage transfer journal")
	initTransferJournal := flag.String("init-transfer-journal", "", "explicitly initialize a new private transfer journal and exit")
	flag.Parse()
	if *initTransferJournal != "" {
		if err := initializeTransferJournal(*initTransferJournal, transferStoreOptions{}); err != nil {
			log.Fatal(err)
		}
		log.Print("Private committed storage journal initialized")
		return
	}
	modes, err := displayModesFromEnv(os.LookupEnv)
	if err != nil {
		log.Fatal(err)
	}
	var transfers *transferStore
	if *transferJournalDir != "" {
		var err error
		transfers, err = openTransferStore(*transferJournalDir, transferStoreOptions{})
		if err != nil {
			log.Fatal(err)
		}
		defer transfers.Close()
	}
	if *canonicalAssets == "" {
		log.Fatal("generate the original viewer with build-assets.mjs and pass --canonical-assets")
	}
	pool, err := poolConfigFromEnv(os.Getenv, os.ReadFile)
	if err != nil {
		log.Fatal(err)
	}
	pool.displayModes = modes
	admission, err := engine.AdmissionConfigFromEnv(os.Getenv, pool.enabled())
	if err != nil {
		log.Fatal(err)
	}
	host, _, err := net.SplitHostPort(*listen)
	if err != nil || net.ParseIP(host) == nil || (!net.ParseIP(host).IsLoopback() && !pool.enabled()) {
		log.Fatal("non-loopback binding requires the authenticated optional worker pool")
	}
	if pool.enabled() && *mcpTokenFile == "" {
		log.Fatal("pool worker requires an MCP bearer credential")
	}
	if *preview && pool.enabled() {
		log.Fatal("preview launcher cannot be enabled on a pool worker")
	}
	if err = validatePublicBase(*publicBase); err != nil {
		log.Fatal(err)
	}
	idle, err := durationSetting(chromeIdleSetting, os.Getenv(chromeIdleSetting), 30*time.Second)
	if err != nil {
		log.Fatal(err)
	}
	startup, err := durationSetting(chromeStartupSetting, os.Getenv(chromeStartupSetting), engine.DefaultBrowserStartupTimeout)
	if err != nil {
		log.Fatal(err)
	}
	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	defer listener.Close()
	read := func(p string) []byte {
		b, err := os.ReadFile(p)
		if err != nil {
			log.Fatal(err)
		}
		return b
	}
	bundle := read(*rrweb)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	opts := []engine.Option{engine.WithRecorder(bundle), engine.WithNextFixture(read(*next)), engine.WithRouteID(pool.routeID), engine.WithBrowserIdleTimeout(idle), engine.WithBrowserStartupTimeout(startup)}
	fixtureOption, err := fixtureResourceOption(*fixtureResources, *preview)
	if err != nil {
		log.Fatal(err)
	}
	if fixtureOption != nil {
		opts = append(opts, fixtureOption)
	}
	if *publicWeb {
		opts = append(opts, engine.WithPublicWeb())
	}
	if *canonicalAssets != "" {
		opts = append(opts, engine.WithResourceRewrite(read(filepath.Join(*canonicalAssets, "rewrite.js")), *resourceOrigin), engine.WithPixelGeometry(read(filepath.Join(*canonicalAssets, "pixel-geometry.js"))), engine.WithStorageCodec(read(filepath.Join(*canonicalAssets, "storage.js"))))
		if os.Getenv("DOM_MIRROR_FRAME_DOM") == "1" {
			opts = append(opts, engine.WithFrameDOM(read(filepath.Join(*canonicalAssets, "frame-dom.js"))))
		}
		if os.Getenv("DOM_MIRROR_NATIVE_MEDIA") == "1" {
			opts = append(opts, engine.WithNativeMedia(true), engine.WithMediaControl(read(filepath.Join(*canonicalAssets, "media-control.js"))))
		}
	}
	// Signal shutdown stops new HTTP work first. Keep CDP alive until optional
	// profiles have been checkpointed, then close the engine explicitly.
	if extension := os.Getenv("DOMBROWSER_BEZBROWSER_EXTENSION"); extension != "" {
		opts = append(opts, engine.WithBezBrowser(extension))
	}
	if extension := os.Getenv("DOMBROWSER_CONTEXT_EXTENSION"); extension != "" {
		opts = append(opts, engine.WithContextWorker(extension))
	}
	e, err := engine.New(context.Background(), *chrome, read(*fixture), admission.SessionLimit, maxTabs, opts...)
	if err != nil {
		log.Fatal(err)
	}
	defer e.Close()
	st := &stage{modes: modes, nativeInstance: token(), engine: e, sessions: map[string]*session{}, sockets: make(chan struct{}, admission.StreamLimit), pool: pool, admission: admission, publicBase: strings.TrimRight(*publicBase, "/"), preview: *preview}
	st.transfers = transfers
	if config := os.Getenv("DOMBROWSER_BEZBROWSER_CONFIG"); config != "" {
		if os.Getenv("DOMBROWSER_BEZBROWSER_EXTENSION") == "" {
			log.Fatal("BezBrowser MCP requires a dedicated extension worker")
		}
		st.bezHandler, err = bezBackend(config, os.Getenv("DOMBROWSER_BEZBROWSER_EXTENSION"))
		if err != nil {
			log.Fatal(err)
		}
	}
	if transfers != nil {
		st.transferInstance = st.nativeInstanceID()
		st.pool.transferJournalID = transfers.JournalID()
	}
	st.profiles = newProfileStore(os.Getenv)
	if transfers != nil {
		st.localProfiles = recoveredProfiles(transfers.catalog.Records, time.Now())
	}
	if *sitesPath == "" {
		*sitesPath = filepath.Join(filepath.Dir(*fixture), "sites.json")
	}
	st.sites = newSiteRegistry(*sitesPath)
	st.siteHandlers = map[string]http.Handler{}
	defer st.shutdownSessions()
	if *canonicalAssets != "" {
		st.viewPage = read(filepath.Join(*canonicalAssets, "viewer.html"))
		st.appPage = read(filepath.Join(*canonicalAssets, "widget.html"))
		st.toolCatalog = read(filepath.Join(*canonicalAssets, "tools.json"))
		if _, err := rand.Read(st.viewKey[:]); err != nil {
			log.Fatal(err)
		}
	}
	if *mcpTokenFile != "" {
		handler, err := st.newMCP(string(read(*mcpTokenFile)))
		if err != nil {
			log.Fatal(err)
		}
		st.mcpHandler = handler
		sites, err := st.sites.list()
		if err != nil {
			log.Fatal(err)
		}
		for _, site := range sites {
			handler, err := st.newMCP(string(read(*mcpTokenFile)), site["alias"])
			if err != nil {
				log.Fatal(err)
			}
			st.siteHandlers["/sites/"+site["alias"]+"/mcp"] = handler
		}
	}
	if *clientTokenFile != "" {
		if err := st.configureClient(string(read(*clientTokenFile))); err != nil {
			log.Fatal(err)
		}
	}
	if *connectionsSocket != "" {
		if !filepath.IsAbs(*connectionsSocket) || st.profiles.root == "" || !*publicWeb || pool.enabled() || st.clientEnabled || st.mcpHandler != nil || *preview {
			log.Fatal("connections requires a private absolute socket, profiles and a standalone public-web worker")
		}
		var login *connectionLogin
		if path := os.Getenv("DOM_CONNECTIONS_LOGIN_FILE"); path != "" {
			login, err = parseConnectionLogin(read(path), st.publicBase)
			if err != nil {
				log.Fatal(err)
			}
		}
		st.connectionsHandler = st.newConnectionsHandler(*connectionsSocket, login)
	}
	go st.reap(ctx)
	go st.checkpointProfiles(ctx)
	server := &http.Server{Addr: *listen, Handler: st, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 75 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("DOMBrowser Go listening on %s (pool=%t)", listener.Addr(), pool.enabled())
	if err = server.Serve(listener); err != nil && err != http.ErrServerClosed {
		log.Print(fmt.Errorf("http server: %w", err))
	}
}
