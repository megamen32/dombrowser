package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Exercise the real MCP transport, including schema validation, against a
// Chromium document. These operations existed in the original JS MCP tools.
func TestMCPExtendedActionsLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	html := []byte(`<!doctype html><title>MCP parity</title><style>body{height:2500px}button{width:180px;height:60px}</style><button aria-label="Target" onclick="window.clicks++" ondblclick="window.doubles++" oncontextmenu="window.rights++;return false">Readable button</button><input id="draft" aria-label="Draft" value="abc"><input type="password" aria-label="Password" value="secret-must-not-leak"><script>window.clicks=0;window.doubles=0;window.rights=0</script>`)
	e, err := engine.New(ctx, chrome, html, 2, 2, engine.WithNextFixture([]byte(`<!doctype html><title>Child tab</title><p>Popup content</p>`)))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	st := &stage{engine: e, sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: 2, OwnerLimit: 2}}
	h, err := st.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	defer st.shutdownSessions()
	client := mcp.NewClient(&mcp.Implementation{Name: "parity-consumer", Version: "1"}, nil)
	connection, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: srv.URL, HTTPClient: &http.Client{Transport: withBearer{http.DefaultTransport}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	call := func(name string, args map[string]any) *mcp.CallToolResult {
		t.Helper()
		r, err := connection.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil {
			t.Fatal(name, err)
		}
		if r.IsError {
			b, _ := json.Marshal(r)
			t.Fatal(name, string(b))
		}
		return r
	}
	text := func(r *mcp.CallToolResult) string {
		var b strings.Builder
		for _, c := range r.Content {
			if v, ok := c.(*mcp.TextContent); ok {
				b.WriteString(v.Text)
			}
		}
		return b.String()
	}
	opened := call("browser_open", map[string]any{"service": "demo"})
	if strings.Contains(text(opened), "secret-must-not-leak") {
		t.Fatal("AX leaked protected field")
	}
	b, _ := json.Marshal(opened.StructuredContent)
	var state struct {
		SessionID string    `json:"session_id"`
		ActiveTab string    `json:"active_tab"`
		Tabs      []viewTab `json:"tabs"`
	}
	if err = json.Unmarshal(b, &state); err != nil || state.SessionID == "" {
		t.Fatalf("missing session: %s", b)
	}
	id := state.SessionID
	parentTab := state.ActiveTab
	call("browser_eval", map[string]any{"session_id": id, "expression": "draft.focus();draft.setSelectionRange(1,1); return true;"})
	call("browser_type", map[string]any{"session_id": id, "text": "X", "observe": "none"})
	call("browser_type", map[string]any{"session_id": id, "find": "Draft", "text": "Y", "clear": false, "observe": "none"})
	typed := call("browser_eval", map[string]any{"session_id": id, "expression": "draft.value"})
	if text(typed) != `"aXbcY"` {
		t.Fatal("focused insertion or explicit append changed", text(typed))
	}
	call("browser_click", map[string]any{"session_id": id, "find": "Target", "double": true, "observe": "none"})
	call("browser_click", map[string]any{"session_id": id, "find": "Target", "button": "right", "observe": "none"})
	r := call("browser_eval", map[string]any{"session_id": id, "expression": "const state={clicks,doubles,rights}; return state;"})
	if !strings.Contains(text(r), `"doubles":1`) || !strings.Contains(text(r), `"rights":1`) {
		t.Fatal("trusted click outcomes", text(r))
	}
	r = call("browser_read", map[string]any{"session_id": id, "find": "Target"})
	if text(r) != "Readable button" {
		t.Fatal("element text", text(r))
	}
	call("browser_scroll", map[string]any{"session_id": id, "observe": "none"})
	r = call("browser_eval", map[string]any{"session_id": id, "expression": "await new Promise(r=>setTimeout(r,150)); return scrollY>0;"})
	if text(r) != "true" {
		t.Fatal("default page scroll failed", text(r))
	}
	r = call("browser_screenshot", map[string]any{"session_id": id, "full_page": true, "quality": 60})
	var image []byte
	for _, v := range r.Content {
		if c, ok := v.(*mcp.ImageContent); ok {
			image = c.Data
		}
	}
	size, err := jpeg.DecodeConfig(bytes.NewReader(image))
	if err != nil {
		t.Fatal(err)
	}
	if size.Height < 2400 {
		t.Fatalf("full-page screenshot was cropped: %v", size)
	}
	r = call("browser_eval", map[string]any{"session_id": id, "expression": "'x'.repeat(25000)", "max_chars": 30000})
	if len(text(r)) != 25002 {
		t.Fatalf("eval limit still capped below original contract: %d", len(text(r)))
	}
	failed, err := connection.CallTool(ctx, &mcp.CallToolParams{Name: "browser_eval", Arguments: map[string]any{"session_id": id, "expression": "(()=>{window.effects=(window.effects||0)+1;throw new SyntaxError('runtime failure')})()"}})
	if err != nil || !failed.IsError {
		t.Fatal("runtime SyntaxError not reported", err)
	}
	r = call("browser_eval", map[string]any{"session_id": id, "expression": "window.effects"})
	if text(r) != "1" {
		t.Fatal("evaluation repeated side effects", text(r))
	}
	call("browser_eval", map[string]any{"session_id": id, "expression": "document.querySelector('button').onclick=()=>window.open('" + engine.NextURL + "'); return true;"})
	call("browser_click", map[string]any{"session_id": id, "find": "Target", "observe": "none"})
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		r = call("browser_tabs", map[string]any{"session_id": id, "action": "list", "observe": "none"})
		b, _ = json.Marshal(r.StructuredContent)
		if err = json.Unmarshal(b, &state); err != nil {
			t.Fatal(err)
		}
		if len(state.Tabs) == 2 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if len(state.Tabs) != 2 || state.ActiveTab != parentTab {
		t.Fatalf("popup discovery changed active selection: %s", b)
	}
	popup := ""
	for _, tab := range state.Tabs {
		if tab.ID != parentTab {
			popup = tab.ID
		}
	}
	call("browser_tabs", map[string]any{"session_id": id, "action": "select", "tab_id": popup, "observe": "none"})
	r = call("browser_read", map[string]any{"session_id": id})
	if !strings.Contains(text(r), "Popup content") {
		t.Fatal("popup was not instrumented", text(r))
	}
	call("browser_tabs", map[string]any{"session_id": id, "action": "close", "tab_id": popup, "observe": "none"})
	call("browser_tabs", map[string]any{"session_id": id, "action": "close_session"})
}
