package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func connectFixtureMCP(t *testing.T, url string, ctx context.Context) *mcp.ClientSession {
	t.Helper()
	client := mcp.NewClient(&mcp.Implementation{Name: "fixture-app-test", Version: "1"}, nil)
	conn, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: url, HTTPClient: &http.Client{Transport: withBearer{http.DefaultTransport}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}
func TestMCPAppDiscovery(t *testing.T) {
	st := &stage{sessions: map[string]*session{}, appPage: []byte("<html><title>Canonical fixture</title></html>")}
	h, err := st.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	ctx := context.Background()
	conn := connectFixtureMCP(t, srv.URL, ctx)
	tools, err := conn.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, tool := range tools.Tools {
		if tool.Name == "browser_open" {
			meta, _ := json.Marshal(tool.Meta)
			found = strings.Contains(string(meta), appResourceURI)
		}
	}
	if !found {
		t.Fatal("browser_open missing app resource metadata")
	}
	list, err := conn.ListResources(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Resources) != 2 {
		t.Fatalf("expected 2 resources, got %d", len(list.Resources))
	}
	r, err := conn.ReadResource(ctx, &mcp.ReadResourceParams{URI: appResourceURI})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Contents) != 1 || r.Contents[0].MIMEType != appMime || r.Contents[0].Text != string(st.appPage) {
		t.Fatal("canonical app resource mismatch")
	}
}

func rrwebID(events []json.RawMessage, htmlID string) int64 {
	var visit func(any) int64
	visit = func(v any) int64 {
		switch n := v.(type) {
		case map[string]any:
			if a, ok := n["attributes"].(map[string]any); ok && a["id"] == htmlID {
				if id, ok := n["id"].(float64); ok {
					return int64(id)
				}
			}
			for _, child := range n {
				if id := visit(child); id > 0 {
					return id
				}
			}
		case []any:
			for _, child := range n {
				if id := visit(child); id > 0 {
					return id
				}
			}
		}
		return 0
	}
	for _, raw := range events {
		var v any
		if json.Unmarshal(raw, &v) == nil {
			if id := visit(v); id > 0 {
				return id
			}
		}
	}
	return 0
}

func decodeAppFrame(t *testing.T, r *mcp.CallToolResult) canonicalFrame {
	t.Helper()
	b, err := json.Marshal(r.Meta["mirror"])
	if err != nil {
		t.Fatal(err)
	}
	var frame canonicalFrame
	if err = json.Unmarshal(b, &frame); err != nil {
		t.Fatal(err)
	}
	if frame.EventsGzip != "" {
		raw, err := base64.StdEncoding.DecodeString(frame.EventsGzip)
		if err != nil {
			t.Fatal(err)
		}
		z, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(io.LimitReader(z, 20_000_000))
		z.Close()
		if err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal(data, &frame.Events); err != nil {
			t.Fatal(err)
		}
	}
	return frame
}

func TestMCPAppDOMLive(t *testing.T) {
	if os.Getenv("CANONICAL_ASSETS") == "" {
		t.Skip("set CANONICAL_ASSETS")
	}
	srv := liveStage(t)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	conn := connectFixtureMCP(t, srv.URL+"/mcp", ctx)
	call := func(name string, args map[string]any) *mcp.CallToolResult {
		t.Helper()
		r, err := conn.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil {
			t.Fatal(name, err)
		}
		if r.IsError {
			t.Fatalf("%s failed: %+v", name, r.Content)
		}
		return r
	}
	app, err := conn.ReadResource(ctx, &mcp.ReadResourceParams{URI: appResourceURI})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(app.Contents[0].Text, "DOM_MIRROR") && !strings.Contains(app.Contents[0].Text, "browser_snapshot") {
		t.Fatal("existing widget not served")
	}
	opened := call("browser_open", map[string]any{})
	var v struct {
		ID     string `json:"session_id"`
		Viewer string `json:"viewer_url"`
		Watch  string `json:"watch_url"`
	}
	raw, _ := json.Marshal(opened.StructuredContent)
	if json.Unmarshal(raw, &v) != nil || v.ID == "" || v.Viewer == "" || v.Watch == "" {
		t.Fatal("missing viewer links")
	}
	defer conn.CallTool(context.Background(), &mcp.CallToolParams{Name: "browser_tabs", Arguments: map[string]any{"session_id": v.ID, "action": "close_session"}})
	var frame canonicalFrame
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); {
		frame = decodeAppFrame(t, call("browser_snapshot", map[string]any{"session_id": v.ID, "view": "dom"}))
		if !frame.Fallback && rrwebID(frame.Events, "search") > 0 && len(frame.Pixels.Regions) > 0 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	search, button := rrwebID(frame.Events, "search"), rrwebID(frame.Events, "run")
	if frame.Fallback || search < 1 || button < 1 || len(frame.Pixels.Regions) == 0 {
		t.Fatal("MCP App DOM or canvas missing")
	}
	if frame.Pixels.Regions[0].JPEG == "" {
		t.Fatal("MCP App pixel fallback format missing")
	}
	ref := func(id int64) string { return fmt.Sprintf("%d.d%d", frame.Generation, id) }
	call("browser_action", map[string]any{"session_id": v.ID, "action": "fill", "target": ref(search), "value": "MCP app canonical", "edit_id": "fixture-edit", "ui_ack": true})
	call("browser_action", map[string]any{"session_id": v.ID, "action": "click", "target": ref(button), "ui_ack": true})
	read := call("browser_read", map[string]any{"session_id": v.ID})
	b, _ := json.Marshal(read.StructuredContent)
	if !strings.Contains(string(b), "MCP app canonical") {
		t.Fatal("MCP App did not control original Chromium")
	}
}
