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
)

func TestClosedLastTabGetsControlledErrors(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte("<title>Owned tab</title>"), 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, viewPage: []byte("existing viewer")}
	if _, err = s.newMCP("fixture-test-only-credential-00000000"); err != nil {
		t.Fatal(err)
	}
	id, st, err := s.createSession(true, engine.FixtureURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	st.tabs[st.active].Close()
	server := httptest.NewServer(s)
	defer server.Close()
	req, _ := http.NewRequestWithContext(ctx, "POST", server.URL+"/view-api/hello", strings.NewReader("{}"))
	req.Header.Set("Authorization", "View "+s.viewToken(id, "control"))
	r, err := server.Client().Do(req)
	if err != nil {
		t.Fatal("viewer connection aborted instead of a controlled error", err)
	}
	defer r.Body.Close()
	var body struct {
		IsError bool `json:"isError"`
	}
	if err = json.NewDecoder(r.Body).Decode(&body); err != nil || !body.IsError {
		t.Fatal("missing viewer error", r.StatusCode, err)
	}
	if _, err = s.waitTool(ctx, toolArgs{SessionID: id, Text: "absent", TimeoutMS: 100}); err == nil {
		t.Fatal("wait on closed tab reported success")
	}
}
