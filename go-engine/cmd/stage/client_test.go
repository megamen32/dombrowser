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

const clientTestSecret = "fixture-client-engine-only-credential-00000000"

func clientCall(st *stage, action string, data any, secret string) *httptest.ResponseRecorder {
	b, _ := json.Marshal(data)
	r := httptest.NewRequest("POST", "/internal/client/"+action, bytes.NewReader(b))
	r.Header.Set("Authorization", "Engine "+secret)
	w := httptest.NewRecorder()
	st.ServeHTTP(w, r)
	return w
}

func TestClientBackendAuthScope(t *testing.T) {
	st := &stage{sessions: map[string]*session{}}
	if err := st.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	if w := clientCall(st, "capacity", nil, "wrong"); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := clientCall(st, "capacity", nil, clientTestSecret); w.Code != 200 {
		t.Fatal(w.Code)
	}
	st.sessions["mcp"] = &session{mcpOwned: true, last: time.Now()}
	if w := clientCall(st, "expire", map[string]any{"session_id": "mcp"}, clientTestSecret); w.Code != 404 {
		t.Fatal("client adapter accessed MCP session", w.Code)
	}
	raw := signViewToken(st.clientViewKey, "mcp", "control")
	c, ok := st.claims(raw)
	if !ok || !c.client {
		t.Fatal("client viewer capability rejected")
	}
	if _, err := st.lockView(c); err == nil {
		t.Fatal("client capability opened MCP session")
	}
}

func TestClientReturnTransaction(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN for real Chromium acceptance")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte(`<!doctype html><title>Transfer fixture</title><p>Saved</p>`), 3, 3, engine.WithBrowserIdleTimeout(20*time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	st := &stage{engine: e, sessions: map[string]*session{}, sockets: make(chan struct{}, 4)}
	if err := st.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	call := func(action string, args any) map[string]json.RawMessage {
		t.Helper()
		w := clientCall(st, action, args, clientTestSecret)
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", action, w.Code, w.Body.String())
		}
		var v map[string]json.RawMessage
		if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	opened := call("open", map[string]any{"url": engine.FixtureURL, "mode": "dom"})
	var id string
	json.Unmarshal(opened["session_id"], &id)
	if id == "" {
		t.Fatal("session missing")
	}
	s := st.sessions[id]
	if _, err := s.tabs[s.active].Evaluate(`localStorage.setItem('saved','yes')`); err != nil {
		t.Fatal(err)
	}
	prepared := call("prepare-return", map[string]any{"session_id": id})
	var ticket string
	json.Unmarshal(prepared["return_token"], &ticket)
	if ticket == "" || !strings.Contains(string(prepared["storageState"]), "saved") {
		t.Fatal("state missing")
	}
	if s.closed {
		t.Fatal("prepare closed browser before consumer validation")
	}
	if _, err := s.viewAction(id, viewArgs{Action: "reload"}); err == nil {
		t.Fatal("action entered during transfer")
	}
	call("cancel-return", map[string]any{"session_id": id, "return_token": ticket})
	if s.returning != nil || s.closed {
		t.Fatal("failed preparation did not preserve session")
	}
	prepared = call("prepare-return", map[string]any{"session_id": id})
	json.Unmarshal(prepared["return_token"], &ticket)
	args := map[string]any{"session_id": id, "return_token": ticket}
	call("commit-return", args)
	if !s.closed || st.sessions[id] != nil {
		t.Fatal("context was not closed on successful commit")
	}
	call("commit-return", args) // lost response can be retried without replaying browser actions.
}
