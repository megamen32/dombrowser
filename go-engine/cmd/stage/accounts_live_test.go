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

func TestSameSiteAccounts(t *testing.T) {
	chrome, bundle := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || bundle == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(bundle)
	if err != nil {
		t.Fatal(err)
	}
	site, err := os.ReadFile("testdata/accounts.html")
	if err != nil {
		t.Fatal(err)
	}
	profiles := testProfileStore(t)
	for _, phase := range []string{"login", "restart", "after-logout"} {
		if !t.Run(phase, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()
			e, err := engine.New(ctx, chrome, site, 3, 3, engine.WithStorageCodec(codec))
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			s := &stage{engine: e, sessions: map[string]*session{}, profiles: profiles, sites: newSiteRegistry(""), admission: engine.AdmissionConfig{SessionLimit: 3, OwnerLimit: 3}}
			h, err := s.newMCP("fixture-test-only-credential-00000000")
			if err != nil {
				t.Fatal(err)
			}
			server := httptest.NewServer(h)
			defer server.Close()
			defer s.shutdownSessions()
			client := mcp.NewClient(&mcp.Implementation{Name: "account-test", Version: "1"}, nil)
			conn, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: server.URL, HTTPClient: &http.Client{Transport: withBearer{http.DefaultTransport}}}, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			call := func(name string, args map[string]any) []byte {
				t.Helper()
				r, err := conn.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
				if err != nil || r == nil || r.IsError {
					t.Fatalf("%s: %v %v", name, err, r)
				}
				b, err := json.Marshal(r.StructuredContent)
				if err != nil {
					t.Fatal(err)
				}
				return b
			}
			open := map[string]string{}
			visit := func(profile, action, want string) {
				t.Helper()
				var tab struct {
					ID string `json:"session_id"`
				}
				b := call("browser_open", map[string]any{"service": "demo", "profile": profile, "resume": true})
				if json.Unmarshal(b, &tab) != nil || tab.ID == "" {
					t.Fatal("missing browser session")
				}
				if previous := open[profile]; previous != "" && previous != tab.ID {
					t.Fatalf("%s did not resume the open session", profile)
				}
				open[profile] = tab.ID
				if action != "" {
					call("browser_click", map[string]any{"session_id": tab.ID, "find": action, "observe": "none"})
				}
				snapshot := call("browser_snapshot", map[string]any{"session_id": tab.ID, "view": "ax"})
				if !strings.Contains(string(snapshot), "Identity: "+want) {
					t.Fatalf("%s expected %s: %.900s", profile, want, snapshot)
				}
				t.Log(profile, want)
			}
			if phase == "login" {
				visit("work", "Sign in Alice", "Alice")
				visit("home", "Sign in Bob", "Bob")
			}
			visit("clean", "", "Guest")
			if phase != "after-logout" {
				visit("work", "", "Alice")
			}
			visit("home", "", "Bob")
			if phase == "restart" {
				visit("work", "Sign out", "Guest")
				visit("home", "", "Bob")
			}
			if phase == "after-logout" {
				visit("work", "", "Guest")
			}
			for _, id := range open {
				call("browser_tabs", map[string]any{"session_id": id, "action": "close_session"})
			}
		}) {
			return
		}
	}
}
