package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	engine "github.com/megamen32/dombrowser/go-engine"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func liveStage(t *testing.T) *httptest.Server {
	t.Helper()
	chrome, bundlePath := os.Getenv("CHROME_BIN"), os.Getenv("RRWEB_BUNDLE")
	if chrome == "" || bundlePath == "" {
		t.Skip("set CHROME_BIN and RRWEB_BUNDLE")
	}
	read := func(p string) []byte {
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	bundle := read(bundlePath)
	html := read(filepath.Join("..", "..", "..", "engine", "fixture.html"))
	next := read(filepath.Join("..", "..", "..", "engine", "next.html"))
	opts := []engine.Option{engine.WithRecorder(bundle), engine.WithNextFixture(next)}
	if path := os.Getenv("BEZ_CONTEXT_TEST"); path != "" {
		opts = append(opts, engine.WithContextWorker(path))
	}
	canonicalAssets := os.Getenv("CANONICAL_ASSETS")
	if canonicalAssets != "" {
		opts = append(opts, engine.WithPixelGeometry(read(filepath.Join(canonicalAssets, "pixel-geometry.js"))))
	}
	e, err := engine.New(context.Background(), chrome, html, 3, 3, opts...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	st := &stage{preview: true, engine: e, sessions: map[string]*session{}, sockets: make(chan struct{}, 8)}
	if canonicalAssets != "" {
		st.appPage = read(filepath.Join(canonicalAssets, "widget.html"))
		st.viewPage = read(filepath.Join(canonicalAssets, "viewer.html"))
	}

	st.mcpHandler, err = st.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(st)
	t.Cleanup(srv.Close)
	return srv
}

func TestMCPBrowserLive(t *testing.T) {
	srv := liveStage(t)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	conn, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: srv.URL + "/mcp", HTTPClient: &http.Client{Transport: withBearer{http.DefaultTransport}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	call := func(name string, args map[string]any) *mcp.CallToolResult {
		t.Helper()
		r, err := conn.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil {
			t.Fatal(name, err)
		}
		if r.IsError {
			t.Fatalf("%s error: %+v", name, r.Content)
		}
		return r
	}
	r := call("browser_open", map[string]any{})
	var opened struct {
		ID string `json:"session_id"`
	}
	raw, err := json.Marshal(r.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &opened); err != nil || opened.ID == "" {
		t.Fatalf("missing session ID: %s (%v)", raw, err)
	}
	id := opened.ID
	defer conn.CallTool(context.Background(), &mcp.CallToolParams{Name: "browser_tabs", Arguments: map[string]any{"session_id": id, "action": "close_session"}})
	call("browser_type", map[string]any{"session_id": id, "find": "Поиск", "role": "textbox", "text": "Go MCP migration"})
	if os.Getenv("BEZ_CONTEXT_TEST") != "" {
		frame := call("browser_snapshot", map[string]any{"session_id": id, "view": "dom"})
		b, _ := json.Marshal(frame.Meta["mirror"])
		if !bytes.Contains(b, []byte(`"agent_cursor"`)) || !bytes.Contains(b, []byte(`"action":"type"`)) {
			t.Fatal("missing BezBrowser cursor in DOM stream")
		}
	}
	call("browser_click", map[string]any{"session_id": id, "find": "Выполнить", "role": "button"})
	r = call("browser_read", map[string]any{"session_id": id})
	b, _ := json.Marshal(r.StructuredContent)
	if !strings.Contains(string(b), "Go MCP migration") {
		t.Fatalf("form not updated: %s", b)
	}
	r = call("browser_screenshot", map[string]any{"session_id": id})
	if img, ok := r.Content[0].(*mcp.ImageContent); !ok || !bytes.HasPrefix(img.Data, []byte{0xff, 0xd8}) {
		t.Fatal("missing JPEG")
	}
	r = call("browser_eval", map[string]any{"session_id": id, "expression": "document.title"})
	b, _ = json.Marshal(r.StructuredContent)
	if !strings.Contains(string(b), "DOMBrowser") {
		t.Fatalf("eval failed: %s", b)
	}
	call("browser_action", map[string]any{"session_id": id, "action": "navigate", "url": engine.NextURL, "ui_ack": true})

	call("browser_wait", map[string]any{"session_id": id, "text": "Следующая страница"})
	call("browser_tabs", map[string]any{"session_id": id, "action": "new"})
	call("browser_tabs", map[string]any{"session_id": id, "action": "close"})
}

func TestViewerWebSocketLive(t *testing.T) {
	srv := liveStage(t)
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, Timeout: 45 * time.Second}
	req, _ := http.NewRequest("POST", srv.URL+"/api/open", strings.NewReader("{}"))
	req.Header.Set("X-DOMBrowser-Stage", "1")
	req.Header.Set("Content-Type", "application/json")
	r, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var state struct {
		Active string `json:"active"`
	}
	if r.StatusCode != 200 {
		r.Body.Close()
		t.Fatalf("open %d", r.StatusCode)
	}
	err = json.NewDecoder(r.Body).Decode(&state)
	r.Body.Close()
	if err != nil || state.Active == "" {
		t.Fatal(err)
	}
	defer func() {
		req, _ := http.NewRequest("POST", srv.URL+"/api/action", strings.NewReader(`{"kind":"end"}`))
		req.Header.Set("X-DOMBrowser-Stage", "1")
		if resp, err := client.Do(req); err == nil {
			resp.Body.Close()
		}
	}()
	u, _ := url.Parse(srv.URL)
	hdr := http.Header{"Origin": []string{srv.URL}}
	for _, c := range jar.Cookies(u) {
		hdr.Add("Cookie", c.String())
	}
	d := websocket.Dialer{Subprotocols: []string{viewerProtocol}, HandshakeTimeout: 5 * time.Second}
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/ws?tab=" + state.Active
	for _, mode := range []string{"dom", "jpeg"} {
		ws, resp, err := d.Dial(wsURL+"&mode="+mode, hdr)
		if err != nil {
			t.Fatalf("ws %s: %v (%v)", mode, err, resp)
		}
		ws.SetReadDeadline(time.Now().Add(20 * time.Second))
		for {
			typ, payload, err := ws.ReadMessage()
			if err != nil {
				ws.Close()
				t.Fatal(err)
			}
			if mode == "jpeg" {
				if typ != websocket.BinaryMessage || len(payload) < 4 {
					ws.Close()
					t.Fatal("expected binary JPEG")
				}
				n := int(binary.BigEndian.Uint32(payload[:4]))
				if n > len(payload)-4 || !bytes.HasPrefix(payload[4+n:], []byte{0xff, 0xd8}) {
					ws.Close()
					t.Fatal("invalid binary frame")
				}
				break
			}
			var envelope struct {
				Value engine.MirrorBatch `json:"value"`
			}
			if err = json.Unmarshal(payload, &envelope); err != nil {
				ws.Close()
				t.Fatal(err)
			}
			if envelope.Value.Ready {
				break
			}
		}
		ws.Close()
	}
	// Cookie ownership and Origin must both be enforced before upgrade.
	_, resp, err := d.Dial(wsURL+"&mode=jpeg", http.Header{"Origin": []string{srv.URL}})
	if err == nil || resp == nil || resp.StatusCode != 401 {
		t.Fatal("unauthenticated WS not rejected")
	}
	if resp != nil {
		resp.Body.Close()
	}
	hdr.Set("Origin", "https://evil.invalid")
	_, resp, err = d.Dial(wsURL+"&mode=jpeg", hdr)
	if err == nil || resp == nil || resp.StatusCode != 403 {
		t.Fatal("foreign origin not rejected")
	}
	if resp != nil {
		resp.Body.Close()
	}
}
