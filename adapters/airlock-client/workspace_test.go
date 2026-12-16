package dombrowser

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/airlockrun/goai/tool"
)

func TestWorkspaceUsesResolvedSiteForViewAndRead(t *testing.T) {
	ctx := context.Background()
	var opens int
	c := Client{call: func(_ context.Context, name string, input any) (tool.Result, error) {
		switch name {
		case "browser_open":
			opens++
			if input != (OpenInput{URL: "https://example.test", Connection: "acme", Resume: true}) {
				t.Fatal(input)
			}
			return tool.Result{Output: `{"handle":"abc","viewer_url":"https://provider.test/view?handle=abc"}`}, nil
		case "browser_snapshot":
			if input != (ReadInput{Handle: "abc", Query: "needle"}) {
				t.Fatal(input)
			}
			return tool.Result{Output: `{"title":"Account"}`}, nil
		}
		t.Fatal(name)
		return tool.Result{}, nil
	}}
	w := workspace{c, func(_ context.Context, site string) (OpenInput, error) {
		if site != "acme" {
			return OpenInput{}, errors.New("unavailable")
		}
		return OpenInput{URL: "https://example.test", Connection: site}, nil
	}}
	for _, site := range []string{"other", "acme"} {
		r := httptest.NewRecorder()
		if err := w.view(r, httptest.NewRequest("GET", "/browser?site="+site, nil)); err != nil {
			t.Fatal(err)
		}
		page, err := w.read(ctx, SiteQuery{SiteID: site, Query: "needle"})
		if site == "other" {
			if opens != 0 || err == nil || strings.Contains(r.Body.String(), "<iframe") {
				t.Fatal("unresolved site opened")
			}
		} else if err != nil || page.Title != "Account" || opens != 2 || !strings.Contains(r.Body.String(), `src="https://provider.test/view?handle=abc"`) {
			t.Fatal(page, err, r.Body.String())
		}
	}
}
