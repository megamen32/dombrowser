package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestBezOwnerLive(t *testing.T) {
	ext := os.Getenv("BEZBROWSER_TEST_EXTENSION")
	if ext == "" {
		t.Skip("requires isolated Chrome fixture")
	}
	endpoint, err := url.Parse(os.Getenv("QA_MCP"))
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(endpoint.Port())
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(ext, "bootstrap.json"))
	if err != nil {
		t.Fatal(err)
	}
	var bootstrap struct{ DeviceKey string }
	if err = json.Unmarshal(data, &bootstrap); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(t.TempDir(), "server.json")
	data, err = json.Marshal(map[string]any{"host": endpoint.Hostname(), "port": port, "deviceKey": bootstrap.DeviceKey, "bearerToken": os.Getenv("QA_BEARER")})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(config, data, 0600); err != nil {
		t.Fatal(err)
	}
	backend, err := bezBackend(config, ext)
	if err != nil {
		t.Fatal(err)
	}
	id, key := token(), token()+token()
	s := &stage{sessions: map[string]*session{id: {mcpOwned: true, siteName: "public"}}, bezHandler: backend}
	h, err := s.newMCP(key)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	cmd := exec.Command("node", "../../../test-fixtures/server-browser/bezbrowser-worker.mjs", "probe")
	cmd.Env = append(os.Environ(), "QA_MCP="+srv.URL+"/mcp", "QA_BEARER="+key, "QA_OWNER="+id)
	cmd.Stderr = os.Stderr
	profile, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(os.Getenv("QA_RESULT"), profile, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestBezOwnerRoute(t *testing.T) {
	key := strings.Repeat("a", 32)
	for _, owner := range []string{"alice", "bob"} {
		st := &session{mcpOwned: true, siteName: "public"}
		s := &stage{sessions: map[string]*session{owner: st}, bezHandler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(owner)) })}
		h, err := s.newMCP(key)
		if err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"alice", "bob", owner, owner} {
			req := httptest.NewRequest("POST", "http://localhost/mcp", nil)
			req.Header.Set("X-DOMBrowser-Session", id)
			req.Header.Set("Authorization", "Bearer "+key)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if id == owner && !st.closed {
				if w.Code != 200 || w.Body.String() != owner {
					t.Fatal(w.Code, w.Body.String())
				}
				st.closed = true
			} else if w.Code != 404 {
				t.Fatal(id, w.Code)
			}
		}
	}
}
