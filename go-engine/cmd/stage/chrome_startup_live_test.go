package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const slowChromeHeading = "Slow Chrome opened the page"

func TestMCPSlowChromeStartupLive(t *testing.T) {
	t.Run("eventually ready", func(t *testing.T) {
		reply := mcpOpenWithSlowChrome(t)
		if reply.IsError {
			raw, _ := json.Marshal(reply)
			t.Fatalf("browser_open: %s", raw)
		}
		var opened struct {
			ID    string   `json:"session_id"`
			URL   string   `json:"url"`
			Nodes []axLine `json:"nodes"`
		}
		raw, err := json.Marshal(reply.StructuredContent)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, &opened); err != nil {
			t.Fatal(err)
		}
		if opened.ID == "" || opened.URL != engine.FixtureURL {
			t.Fatalf("browser_open did not open the fixture: %s", raw)
		}
		for _, node := range opened.Nodes {
			if node.Role == "heading" && node.Name == slowChromeHeading {
				t.Log("browser_open returned the fixture heading")
				return
			}
		}
		t.Fatalf("browser_open missed the real page heading: %s", raw)
	})
	t.Run("past configured deadline", func(t *testing.T) {
		reply := mcpOpenWithSlowChrome(t, engine.WithBrowserStartupTimeout(time.Second))
		if !reply.IsError || reply.StructuredContent != nil {
			t.Fatalf("browser_open published a result despite startup expiry: %+v", reply)
		}
		for _, content := range reply.Content {
			if text, ok := content.(*mcp.TextContent); ok && strings.Contains(text.Text, "Chrome не успел запуститься за 1s") {
				t.Logf("browser_open returned the startup cause: %s", text.Text)
				return
			}
		}
		raw, _ := json.Marshal(reply)
		t.Fatalf("browser_open did not report the startup cause: %s", raw)
	})
}

func mcpOpenWithSlowChrome(t *testing.T, opts ...engine.Option) *mcp.CallToolResult {
	t.Helper()
	if os.Getenv("CHROME_BIN") == "" {
		t.Skip("real Chrome supplied by scripts/check-browser.sh")
	}
	// Inject a cold start beyond the old 15-second limit before Chrome
	// publishes DevTools. execv keeps cancellation on one PID; test readiness
	// is proved by the MCP reply and page contents, not by waiting a fixed time.
	shim := filepath.Join(t.TempDir(), "slow-chrome")
	if err := os.WriteFile(shim, []byte(`#!/usr/bin/env python3
import os, sys, time
time.sleep(17)
chrome = os.environ["CHROME_BIN"]
os.execv(chrome, [chrome, *sys.argv[1:]])
`), 0700); err != nil {
		t.Fatal(err)
	}

	e, err := engine.New(context.Background(), shim, []byte("<!doctype html><h1>"+slowChromeHeading+"</h1>"), 1, 1, opts...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	s := &stage{engine: e, modes: &displayModes{dom: true}, sessions: map[string]*session{}}
	s.mcpHandler, err = s.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.shutdownSessions)
	server := httptest.NewServer(s)
	t.Cleanup(server.Close)

	ctx, cancel := context.WithTimeout(context.Background(), 70*time.Second)
	defer cancel()
	client := mcp.NewClient(&mcp.Implementation{Name: "slow-chrome-test", Version: "1"}, nil)
	conn, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint: server.URL + "/mcp", HTTPClient: &http.Client{Transport: withBearer{http.DefaultTransport}},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	started := time.Now()
	reply, err := conn.CallTool(ctx, &mcp.CallToolParams{Name: "browser_open", Arguments: map[string]any{"service": "demo"}})
	if err != nil || reply == nil {
		t.Fatalf("browser_open after %s: %v", time.Since(started), err)
	}
	t.Logf("browser_open replied after %s (isError=%t)", time.Since(started), reply.IsError)
	return reply
}
