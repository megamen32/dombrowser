package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Script-created windows may close their final tab. The MCP client still owns
// the context and must be able to inspect, recover, or release it through the
// normal transport, including the original App action channel.
func TestMCPRecoversAfterLastSelfClose(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte(`<!doctype html><title>MCP recovery</title><button onclick="window.open('https://demo.invalid/fixture/next','_blank')">Open child</button>`), 2, 2, engine.WithNextFixture([]byte(`<!doctype html><title>Script-created child</title>`)))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: 2, OwnerLimit: 2}}
	h, err := s.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(h)
	defer server.Close()
	defer s.shutdownSessions()
	client := mcp.NewClient(&mcp.Implementation{Name: "empty-context-consumer", Version: "1"}, nil)
	connection, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: server.URL, HTTPClient: &http.Client{Transport: withBearer{http.DefaultTransport}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()

	call := func(t *testing.T, name string, args map[string]any) *mcp.CallToolResult {
		t.Helper()
		r, err := connection.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil || r == nil || r.IsError {
			body, _ := json.Marshal(r)
			t.Fatalf("%s failed: result=%s error=%v", name, body, err)
		}
		return r
	}
	for _, tc := range []struct {
		name, tool, action string
	}{
		{"list", "browser_tabs", "list"},
		{"new", "browser_tabs", "new"},
		{"close", "browser_tabs", "close_session"},
		{"app_new", "browser_action", "tab_new"},
		{"app_close", "browser_action", "close"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			opened := call(t, "browser_open", map[string]any{"service": "demo"})
			body, _ := json.Marshal(opened.StructuredContent)
			var state struct {
				ID     string `json:"session_id"`
				Active string `json:"active_tab"`
			}
			if err := json.Unmarshal(body, &state); err != nil || state.ID == "" {
				t.Fatalf("missing owned session: %s (%v)", body, err)
			}
			s.mu.Lock()
			st := s.sessions[state.ID]
			s.mu.Unlock()
			defer func() {
				st.mu.Lock()
				defer st.mu.Unlock()
				s.expire(state.ID, st)
			}()
			call(t, "browser_click", map[string]any{"session_id": state.ID, "find": "Open child", "observe": "none"})
			until := time.Now().Add(5 * time.Second)
			for len(st.browser.Tabs()) != 2 && time.Now().Before(until) {
				time.Sleep(10 * time.Millisecond)
			}
			if len(st.browser.Tabs()) != 2 {
				t.Fatal("fixture did not open its script-owned child")
			}
			st.mu.Lock()
			st.syncTabs()
			childID := ""
			for _, id := range st.order {
				if id != state.Active {
					childID = id
				}
			}
			child := st.tabs[childID]
			st.mu.Unlock()
			if child == nil {
				t.Fatal("missing instrumented child")
			}
			call(t, "browser_tabs", map[string]any{"session_id": state.ID, "action": "select", "tab_id": childID, "observe": "none"})
			call(t, "browser_tabs", map[string]any{"session_id": state.ID, "action": "close", "tab_id": state.Active, "observe": "none"})
			if _, err := child.Evaluate("window.close();true"); err != nil && !strings.Contains(err.Error(), "closed") && !strings.Contains(err.Error(), "canceled") {
				t.Fatal(err)
			}
			until = time.Now().Add(5 * time.Second)
			for len(st.browser.Tabs()) != 0 && time.Now().Before(until) {
				time.Sleep(10 * time.Millisecond)
			}
			if len(st.browser.Tabs()) != 0 {
				t.Fatal("last script-owned window did not close")
			}
			args := map[string]any{"session_id": state.ID, "action": tc.action}
			if tc.tool == "browser_action" {
				args["expected_tab"] = childID
				args["ui_ack"] = true
			}
			result := call(t, tc.tool, args)
			if tc.action == "new" || tc.action == "tab_new" {
				st.mu.Lock()
				active := st.tabs[st.active]
				count := len(st.tabs)
				st.mu.Unlock()
				if active == nil || count != 1 {
					t.Fatal("new tab did not recover the owned context")
				}
				title, err := active.Evaluate("document.title")
				if err != nil || title != `"MCP recovery"` {
					t.Fatal("recovered tab did not load the original start page", title, err)
				}
				stale, err := connection.CallTool(ctx, &mcp.CallToolParams{Name: "browser_action", Arguments: map[string]any{"session_id": state.ID, "action": "tab_new", "expected_tab": childID, "ui_ack": true}})
				if err != nil || stale == nil || !stale.IsError {
					t.Fatal("stale-tab guard was lost once the context recovered", stale, err)
				}
			} else if tc.action == "list" {
				body, _ := json.Marshal(result.StructuredContent)
				var listed struct {
					ID     string    `json:"session_id"`
					Tabs   []viewTab `json:"tabs"`
					Active string    `json:"active_tab"`
				}
				if err := json.Unmarshal(body, &listed); err != nil || listed.ID != state.ID || len(listed.Tabs) != 0 || listed.Active != "" {
					t.Fatalf("empty context must remain inspectable: %s (%v)", body, err)
				}
			} else {
				s.mu.Lock()
				present := s.sessions[state.ID] != nil
				s.mu.Unlock()
				if present || st.browser.Alive() {
					t.Fatal("empty context was not released")
				}
			}
		})
	}
}
