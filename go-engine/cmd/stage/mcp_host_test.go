package main

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMCPConfiguredPublicHost(t *testing.T) {
	st := &stage{sessions: map[string]*session{}, publicBase: "https://browser.example"}
	h, err := st.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	for _, host := range []string{"browser.example", "attacker.example"} {
		r := httptest.NewRequest("POST", "http://127.0.0.1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"host-test","version":"1"}}}`))
		r.Host = host
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		r.Header.Set("Authorization", "Bearer fixture-test-only-credential-00000000")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		want := 200
		if host == "attacker.example" {
			want = 403
		}
		if w.Code != want {
			t.Fatalf("host %q: got %d want %d: %s", host, w.Code, want, w.Body.String())
		}
	}
}
