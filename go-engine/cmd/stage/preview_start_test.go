package main

import (
	"context"
	"encoding/json"
	engine "github.com/megamen32/dombrowser/go-engine"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// The public launcher must not require any public DNS/HTTP dependency.
// The ordinary viewer can navigate independently after opening.
func TestPublicPreviewStartsBlank(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	e, err := engine.New(context.Background(), chrome, []byte("<title>fixture</title>"), 2, 2, engine.WithPublicWeb())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, preview: true, sessions: map[string]*session{}, viewPage: []byte("original viewer")}
	req := httptest.NewRequest(http.MethodPost, "/api/open", strings.NewReader(`{"public":true}`))
	req.Header.Set("X-DOMBrowser-Stage", "1")
	res := httptest.NewRecorder()
	s.ServeHTTP(res, req)
	var v struct {
		URL    string `json:"url"`
		Public bool   `json:"public"`
		Viewer string `json:"viewer_url"`
	}
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &v) != nil || v.URL != "about:blank" || !v.Public || v.Viewer == "" {
		t.Fatalf("public launcher must allocate a public blank session: %d %s", res.Code, res.Body.String())
	}
	if len(s.sessions) != 1 {
		t.Fatal("session not published")
	}
	for _, st := range s.sessions {
		if !st.browser.AllowsURL("https://www.iana.org/") || st.browser.AllowsURL("http://127.0.0.1/") {
			t.Fatal("public policy changed")
		}
	}
}
