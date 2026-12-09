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

func TestRejectedPreviewReplacementPreservesSession(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	for _, tc := range []struct {
		name     string
		public   bool
		rejected []string
	}{
		{name: "public-disabled", rejected: []string{"about:blank", engine.FixtureURL}},
		{name: "fixture-rejected-in-public-context", public: true, rejected: []string{engine.FixtureURL}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			var opts []engine.Option
			if tc.public {
				opts = append(opts, engine.WithPublicWeb())
			}
			e, err := engine.New(ctx, chrome, []byte("<title>Keep existing work</title>"), 2, 2, opts...)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			s := &stage{engine: e, preview: true, sessions: map[string]*session{}, viewPage: []byte("original viewer")}
			id, st, err := s.createSession(false, engine.FixtureURL)
			if err != nil {
				t.Fatal(err)
			}
			defer s.shutdownSessions()
			request := func(a openRequest) *httptest.ResponseRecorder {
				body, err := json.Marshal(a)
				if err != nil {
					t.Fatal(err)
				}
				req := httptest.NewRequest(http.MethodPost, "/api/open", strings.NewReader(string(body)))
				req.Header.Set("X-DOMBrowser-Stage", "1")
				req.AddCookie(&http.Cookie{Name: cookie, Value: id})
				res := httptest.NewRecorder()
				s.ServeHTTP(res, req)
				return res
			}
			assertPreserved := func() {
				t.Helper()
				if s.sessions[id] != st || st.closed || !st.browser.Alive() {
					t.Fatal("request destroyed or replaced the existing session")
				}
				got, err := st.tabs[st.active].Evaluate("document.title")
				if err != nil || got != `"Keep existing work"` {
					t.Fatal("existing page is no longer usable", got, err)
				}
			}
			// The shipped launcher sends public:true when reopening without a URL.
			// That still reuses an existing fixture session even if public is disabled.
			res := request(openRequest{Public: true})
			if res.Code != http.StatusOK {
				t.Fatalf("empty URL must reuse the existing preview: %d %s", res.Code, res.Body.String())
			}
			assertPreserved()
			for _, url := range tc.rejected {
				res = request(openRequest{Public: true, URL: url, Replace: true})
				if res.Code != http.StatusBadRequest {
					t.Errorf("known invalid public policy got %d: %s", res.Code, res.Body.String())
				}
				assertPreserved()
			}
		})
	}
}
