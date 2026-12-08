package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type withBearer struct{ http.RoundTripper }

func (a withBearer) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer fixture-test-only-credential-00000000")
	return a.RoundTripper.RoundTrip(r)
}
func TestMCPTransport(t *testing.T) {
	st := &stage{sessions: map[string]*session{}}
	h, err := st.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	r, err := http.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if r.StatusCode != 401 {
		t.Fatal("MCP accepted unauthenticated request")
	}
	c := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	ctx := context.Background()
	sess, err := c.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: srv.URL, HTTPClient: &http.Client{Transport: withBearer{http.DefaultTransport}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()
	tools, err := sess.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(tools.Tools) != 13 {
		t.Fatalf("expected 13 tools, got %d", len(tools.Tools))
	}
	call, err := sess.CallTool(ctx, &mcp.CallToolParams{Name: "browser_snapshot", Arguments: map[string]any{"session_id": "missing"}})
	if err != nil || !call.IsError {
		t.Fatalf("unknown session should be a tool error: %v", err)
	}
}
