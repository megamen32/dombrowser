package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

// Duplicate commits model a retry sent while the first response is lost or
// delayed. Every request has the same capability; browser work must happen once
// and all callers must observe the committed receipt, including queued callers.
func TestConcurrentClientCommitReceipts(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte(`<!doctype html><title>Return receipt</title><script>localStorage.setItem('saved','yes')</script>`), 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}}
	if err = s.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	id, st, err := s.createSession(false, engine.FixtureURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	st.mu.Lock()
	st.handoff = true
	prepared, err := s.prepareReturn(st, 0)
	st.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	replies := make(chan *httptest.ResponseRecorder, 8)
	args := map[string]any{"session_id": id, "return_token": prepared.Token}
	for i := 0; i < 8; i++ {
		go func() { <-start; replies <- clientCall(s, "commit-return", args, clientTestSecret) }()
	}
	close(start)
	bad := []string{}
	for i := 0; i < 8; i++ {
		select {
		case reply := <-replies:
			var body struct {
				Closed bool `json:"closed"`
			}
			if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &body) != nil || !body.Closed {
				bad = append(bad, reply.Body.String())
			}
		case <-ctx.Done():
			t.Fatal("concurrent commit remained blocked", ctx.Err())
		}
	}
	if len(bad) != 0 {
		t.Fatalf("valid concurrent commit retries lost their receipt: %v", bad)
	}
	if s.sessions[id] != nil || !st.closed || !s.returnCommitted(id, prepared.Token) {
		t.Fatal("commit did not close and retain the exact receipt")
	}
	if reply := clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": "different-ticket"}, clientTestSecret); reply.Code == 200 {
		t.Fatal("different ticket used a committed receipt")
	}
}

func TestViewerCreatesTabAfterLastSelfClose(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte(`<!doctype html><title>Replacement tab</title><button id="open" onclick="window.open('https://demo.invalid/fixture/next','_blank')">Open</button>`), 1, 2, engine.WithNextFixture([]byte(`<title>Script-created child</title>`)))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, viewPage: []byte("existing viewer")}
	if _, err = s.newMCP("fixture-recovery-only-credential-00000000"); err != nil {
		t.Fatal(err)
	}
	id, st, err := s.createSession(true, engine.FixtureURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	opener := st.tabs[st.active]
	if err = opener.Click("#open"); err != nil {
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
	st.mu.Lock()
	st.syncTabs()
	oldActive := st.active
	tab := st.tabs[oldActive]
	st.mu.Unlock()
	if tab == nil || tab == opener {
		t.Fatal("script-owned child was not selected after opener close")
	}
	if _, err = tab.Evaluate("window.close();true"); err != nil && !strings.Contains(err.Error(), "closed") && !strings.Contains(err.Error(), "canceled") {
		t.Fatal(err)
	}
	until = time.Now().Add(5 * time.Second)
	for len(st.browser.Tabs()) != 0 && time.Now().Before(until) {
		time.Sleep(10 * time.Millisecond)
	}
	if len(st.browser.Tabs()) != 0 {
		t.Fatal("fixture did not close its last page")
	}
	body, _ := json.Marshal(map[string]any{"name": "browser_action", "arguments": map[string]any{"session_id": id, "action": "tab_new", "url": engine.FixtureURL, "expected_tab": oldActive}})
	request := httptest.NewRequest("POST", "/view-api/rpc", bytes.NewReader(body))
	request.Header.Set("Authorization", "View "+s.viewToken(id, "control"))
	response := httptest.NewRecorder()
	s.ServeHTTP(response, request)
	var result struct {
		IsError    bool `json:"isError"`
		Structured struct {
			OK bool `json:"ok"`
		} `json:"structuredContent"`
	}
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil || result.IsError || !result.Structured.OK {
		t.Fatalf("viewer could not recover an empty session: %d %s", response.Code, response.Body.String())
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if len(st.tabs) != 1 || st.tabs[st.active] == nil || st.tabs[st.active] == tab {
		t.Fatal("replacement tab was not selected")
	}
	got, err := st.tabs[st.active].Evaluate("document.title")
	if err != nil || got != `"Replacement tab"` {
		t.Fatal("replacement page did not load", got, err)
	}
}
