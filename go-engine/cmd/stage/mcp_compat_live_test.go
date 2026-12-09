package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The original MCP App and external consumers read structuredContent.nodes and
// structuredContent.service, then send a returned ref through browser_action.
// Verify that wire contract through the SDK and real Chromium on both routes.
func TestMCPOriginalStructuredResponseContract(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte(`<!doctype html><title>Original MCP contract</title><label>Поиск <input value="initial"></label><button>Run</button>`), 2, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: 2, OwnerLimit: 2}}
	s.mcpHandler, err = s.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	scoped, err := s.newMCP("fixture-test-only-credential-00000000", "demo")
	if err != nil {
		t.Fatal(err)
	}
	s.siteHandlers = map[string]http.Handler{"/sites/demo/mcp": scoped}
	server := httptest.NewServer(s)
	defer server.Close()
	defer s.shutdownSessions()

	type originalState struct {
		ID      string   `json:"session_id"`
		Service string   `json:"service"`
		Nodes   []axLine `json:"nodes"`
		AX      []axLine `json:"ax"`
	}
	for _, endpoint := range []string{"/mcp", "/sites/demo/mcp"} {
		t.Run(endpoint, func(t *testing.T) {
			client := mcp.NewClient(&mcp.Implementation{Name: "original-contract-consumer", Version: "1"}, nil)
			conn, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: server.URL + endpoint, HTTPClient: &http.Client{Transport: withBearer{http.DefaultTransport}}}, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			call := func(name string, args map[string]any) originalState {
				t.Helper()
				r, err := conn.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
				if err != nil || r == nil || r.IsError {
					b, _ := json.Marshal(r)
					t.Fatalf("%s failed: %s (%v)", name, b, err)
				}
				b, err := json.Marshal(r.StructuredContent)
				if err != nil {
					t.Fatal(err)
				}
				var state originalState
				if err = json.Unmarshal(b, &state); err != nil {
					t.Fatal(err)
				}
				return state
			}
			opened := call("browser_open", map[string]any{})
			if opened.ID == "" || opened.Service != "demo" || len(opened.Nodes) == 0 {
				t.Fatalf("original browser_open contract missing: session=%q service=%q nodes=%d ax=%d", opened.ID, opened.Service, len(opened.Nodes), len(opened.AX))
			}
			defer call("browser_action", map[string]any{"session_id": opened.ID, "action": "close"})
			if !reflect.DeepEqual(opened.Nodes, opened.AX) {
				t.Fatal("the existing Go ax alias differs from the original nodes field")
			}
			for _, view := range []string{"", "ax", "visual"} {
				args := map[string]any{"session_id": opened.ID}
				if view != "" {
					args["view"] = view
				}
				snap := call("browser_snapshot", args)
				if snap.Service != "demo" || len(snap.Nodes) == 0 || !reflect.DeepEqual(snap.Nodes, snap.AX) {
					t.Fatalf("original snapshot contract missing for view %q: service=%q nodes=%d", view, snap.Service, len(snap.Nodes))
				}
			}
			snap := call("browser_snapshot", map[string]any{"session_id": opened.ID})
			ref := ""
			for _, n := range snap.Nodes {
				if n.Role == "textbox" && n.Name == "Поиск" {
					ref = n.Ref
					if n.Value != "initial" {
						t.Fatalf("unexpected original field value %q", n.Value)
					}
				}
			}
			if ref == "" {
				t.Fatal("original nodes did not expose an actionable textbox ref")
			}
			call("browser_action", map[string]any{"session_id": opened.ID, "action": "fill", "target": ref, "value": "модель ввела"})
			updated := call("browser_snapshot", map[string]any{"session_id": opened.ID})
			found := false
			for _, n := range updated.Nodes {
				if n.Role == "textbox" && n.Name == "Поиск" && n.Value == "модель ввела" {
					found = true
				}
			}
			if !found {
				t.Fatal("a ref returned in nodes did not work through the original browser_action channel")
			}
		})
	}
}
