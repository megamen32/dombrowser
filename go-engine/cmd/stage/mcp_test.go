package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func init() {
	var err error
	fixtureCatalog, err = exec.Command("node", "--input-type=module", "-e", `import {catalog} from '../../../engine/mcp-catalog.mjs'; process.stdout.write(JSON.stringify(catalog))`).Output()
	if err != nil {
		panic(err)
	}
}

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
	if len(tools.Tools) != len(st.catalog(false)) {
		t.Fatalf("tools/list diverged from the viewer catalog: %d", len(tools.Tools))
	}
	for _, tool := range tools.Tools {
		if tool.Name == "browser_connections" {
			t.Fatal("direct endpoint advertised a connection-only tool")
		}
	}
	call, err := sess.CallTool(ctx, &mcp.CallToolParams{Name: "browser_snapshot", Arguments: map[string]any{"session_id": "missing"}})
	if err != nil || !call.IsError {
		t.Fatalf("unknown session should be a tool error: %v", err)
	}
}

func TestScopedCatalogDiscovery(t *testing.T) {
	for _, tc := range []struct {
		name            string
		catalog         []byte
		wantConnections bool
	}{
		{"release", fixtureCatalog, true},
		{"viewer only", []byte(`[{"name":"browser_test_edit","inputSchema":{"type":"object","properties":{}}}]`), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := &stage{toolCatalog: tc.catalog}
			h, _ := st.mcpTransport("", true)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				access := approvedAccess{grants: connections{{ID: "work", Profile: "private-profile"}}}
				h.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), grantKey{}, access)))
			}))
			defer srv.Close()
			ctx := t.Context()
			conn := connectFixtureMCP(t, srv.URL, ctx)
			defer conn.Close()
			list, err := conn.ListTools(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, tool := range list.Tools {
				if tool.Name == "browser_connections" {
					found = true
				}
			}
			if found != tc.wantConnections {
				t.Fatalf("browser_connections advertised outside catalog: %v", found)
			}
			if found {
				res, err := conn.CallTool(ctx, &mcp.CallToolParams{Name: "browser_connections", Arguments: map[string]any{}})
				if err != nil || res.IsError || res.Content[0].(*mcp.TextContent).Text != `{"connections":["work"]}` {
					t.Fatalf("connection names: %v %v", res, err)
				}
			}
		})
	}
}

func TestViewerCatalogDiscoveryAndCall(t *testing.T) {
	st := &stage{sessions: map[string]*session{"live": {mcpOwned: true}}}
	st.setWorkspace("live", "viewer", "https://app.test", true)
	st.toolCatalog = []byte(`[{"name":"browser_test_edit","description":"Viewer-owned tool","inputSchema":{"type":"object","properties":{"session_id":{"type":"string"},"caption":{"type":"string"}},"required":["session_id","caption"],"additionalProperties":false},"pageAction":true}]`)
	h, err := st.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	conn := connectFixtureMCP(t, srv.URL, ctx)
	defer conn.Close()
	list, err := conn.ListTools(ctx, nil)
	if err != nil || len(list.Tools) != 1 || list.Tools[0].Name != "browser_test_edit" {
		t.Fatalf("discovery: %v %v", list, err)
	}
	go func() {
		cmd, err := st.workspaceExchange(ctx, "live", "viewer", nil)
		if err == nil {
			_, _ = st.workspaceExchange(ctx, "live", "viewer", &localReply{ID: cmd.ID, Failed: cmd.Name != "browser_test_edit" || cmd.Args["caption"] != "draft", Status: "verified"})
		}
	}()
	res, err := conn.CallTool(ctx, &mcp.CallToolParams{Name: "browser_test_edit", Arguments: map[string]any{"session_id": "live", "caption": "draft"}})
	if err != nil || res.IsError {
		t.Fatalf("call: %v %v", res, err)
	}
}
