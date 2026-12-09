package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func previewReuseRequest(t *testing.T, s *stage, id string, public bool) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(openRequest{Public: public})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/open", bytes.NewReader(body))
	req.Header.Set("X-DOMBrowser-Stage", "1")
	if id != "" {
		req.AddCookie(&http.Cookie{Name: cookie, Value: id})
	}
	res := httptest.NewRecorder()
	s.ServeHTTP(res, req)
	return res
}

func TestPreviewReuseRejectsDeadBrowser(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte("<title>Dead browser</title>"), 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, preview: true, sessions: map[string]*session{}, viewPage: []byte("original viewer")}
	id, st, err := s.createSession(false, engine.FixtureURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	cancel()
	until := time.Now().Add(5 * time.Second)
	for st.browser.Alive() && time.Now().Before(until) {
		time.Sleep(10 * time.Millisecond)
	}
	if st.browser.Alive() {
		t.Fatal("test-owned browser did not stop")
	}
	res := previewReuseRequest(t, s, id, true)
	if res.Code != http.StatusServiceUnavailable || strings.Contains(res.Body.String(), "viewer_url") {
		t.Errorf("dead browser returned a reusable viewer: HTTP %d", res.Code)
	}
	if s.sessions[id] != st || st.closed {
		t.Fatal("preview request discarded the cleanup record")
	}
	s.reapSessions()
	if s.sessions[id] != nil || !st.closed {
		t.Fatal("reaper did not retire the dead browser")
	}
}

func TestPreviewReuseRecoversLastSelfClosedTab(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte(`<!doctype html><title>Preview recovery</title><button id="open" onclick="window.open('https://demo.invalid/fixture/next','_blank')">Open</button>`), 1, 2, engine.WithNextFixture([]byte("<title>Preview child</title>")))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, preview: true, sessions: map[string]*session{}, viewPage: []byte("original viewer")}
	id, st, err := s.createSession(false, engine.FixtureURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	opener := st.tabs[st.active]
	if err := opener.Click("#open"); err != nil {
		t.Fatal(err)
	}
	until := time.Now().Add(5 * time.Second)
	for len(st.browser.Tabs()) != 2 && time.Now().Before(until) {
		time.Sleep(10 * time.Millisecond)
	}
	if len(st.browser.Tabs()) != 2 {
		t.Fatal("fixture did not open its script-owned child")
	}
	opener.Close()
	// The cookie path must reconcile a stale active tab before returning it.
	res := previewReuseRequest(t, s, id, true)
	var selected struct {
		Active string `json:"active"`
		URL    string `json:"url"`
		Public bool   `json:"public"`
	}
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &selected) != nil || selected.URL != engine.NextURL || selected.Public {
		t.Fatalf("preview did not select its remaining live tab: HTTP %d", res.Code)
	}
	child := st.tabs[selected.Active]
	if child == nil || child == opener {
		t.Fatal("preview reused a closed tab")
	}
	if _, err := child.Evaluate("window.close();true"); err != nil && !strings.Contains(err.Error(), "closed") && !strings.Contains(err.Error(), "canceled") {
		t.Fatal(err)
	}
	until = time.Now().Add(5 * time.Second)
	for len(st.browser.Tabs()) != 0 && time.Now().Before(until) {
		time.Sleep(10 * time.Millisecond)
	}
	if len(st.browser.Tabs()) != 0 || !st.browser.Alive() {
		t.Fatal("fixture did not leave a recoverable context without pages")
	}
	res = previewReuseRequest(t, s, id, true)
	var recovered struct {
		Active string   `json:"active"`
		URL    string   `json:"url"`
		Public bool     `json:"public"`
		Tabs   []string `json:"tabs"`
	}
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &recovered) != nil || recovered.Active == "" || recovered.Active == selected.Active || len(recovered.Tabs) != 1 || recovered.URL != engine.FixtureURL || recovered.Public {
		t.Fatalf("preview did not recover its existing fixture context: HTTP %d", res.Code)
	}
	if s.sessions[id] != st || !st.browser.Alive() || len(res.Result().Cookies()) != 0 {
		t.Fatal("preview replaced the owned context or cookie during tab recovery")
	}
	got, err := st.tabs[recovered.Active].Evaluate("document.title")
	if err != nil || got != `"Preview recovery"` {
		t.Fatal("recovered preview is unusable", got, err)
	}

	body, _ := json.Marshal(map[string]any{"name": "browser_action", "arguments": map[string]any{"session_id": id, "action": "tab_new", "expected_tab": selected.Active}})
	request := httptest.NewRequest(http.MethodPost, "/view-api/rpc", bytes.NewReader(body))
	request.Header.Set("Authorization", "View "+s.viewToken(id, "control"))
	response := httptest.NewRecorder()
	s.ServeHTTP(response, request)
	var stale struct {
		IsError bool `json:"isError"`
	}
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &stale) != nil || !stale.IsError {
		t.Fatal("recovered preview lost stale expected-tab protection")
	}
	if len(st.browser.Tabs()) != 1 {
		t.Fatal("stale action created an unwanted tab")
	}
}

func TestPreviewReuseKeepsBlankPublicPolicy(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte("<title>Fixture</title>"), 1, 1, engine.WithPublicWeb())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, preview: true, sessions: map[string]*session{}, viewPage: []byte("original viewer")}
	id, st, err := s.createWithState(false, "about:blank", nil, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	oldActive := st.active
	for _, empty := range []bool{false, true} {
		if empty {
			st.tabs[st.active].Close()
		}
		res := previewReuseRequest(t, s, id, false)
		var state struct {
			Active string `json:"active"`
			URL    string `json:"url"`
			Public bool   `json:"public"`
		}
		if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &state) != nil || state.URL != "about:blank" || !state.Public {
			t.Fatalf("preview lost the existing blank public policy (empty=%v): HTTP %d", empty, res.Code)
		}
		if (state.Active == oldActive) == empty || s.sessions[id] != st || len(st.browser.Tabs()) != 1 {
			t.Fatalf("preview did not reuse or recover the expected owned tab (empty=%v)", empty)
		}
	}

	// Recovery navigation may fail; retain the owned context and policy so
	// a later retry can recover it instead of silently replacing its state.
	st.tabs[st.active].Close()
	st.startURL = "http://127.0.0.1/"
	res := previewReuseRequest(t, s, id, false)
	if res.Code != http.StatusServiceUnavailable || strings.Contains(res.Body.String(), "viewer_url") {
		t.Errorf("failed tab recovery returned a usable preview: HTTP %d", res.Code)
	}
	if s.sessions[id] != st || !st.browser.Alive() || !st.browser.Public() || len(st.browser.Tabs()) != 0 || s.capacity().Sessions != 1 {
		t.Fatal("failed recovery replaced or discarded the owned public context")
	}
}
