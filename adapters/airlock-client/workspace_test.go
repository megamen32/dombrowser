package dombrowser

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/airlockrun/agentsdk"
	"github.com/megamen32/dombrowser/adapters/airlock-client/internal/accounts"
)

func TestAppTabIsAnIndependentDocument(t *testing.T) {
	r := httptest.NewRecorder()
	if err := appShell("Tasks")(r, httptest.NewRequest(http.MethodGet, "/?site=alpha&q=abc", nil)); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`src="/app?site=alpha&amp;q=abc"`, `src="/browser?site=alpha"`, `data-workspace-app="Tasks"`} {
		if !strings.Contains(r.Body.String(), want) {
			t.Fatal(want, r.Body.String())
		}
	}
}

func TestCurrentAccount(t *testing.T) {
	for _, rows := range [][]accounts.ListRow{nil, {{Name: "missing"}}} {
		if _, err := currentAccount(rows); err == nil {
			t.Fatal("missing profile accepted")
		}
	}
	a, err := currentAccount([]accounts.ListRow{{Name: "work", Profile: "selected"}, {Name: "default", Profile: "old"}})
	if err != nil || a.profile != "selected" || strings.Join(a.Names, ",") != "work,default" {
		t.Fatal(a, err)
	}
}

func TestWorkspaceUsesOnlyPrivateAppRoutesAndEngine(t *testing.T) {
	app := agentsdk.New(agentsdk.Config{Description: "Consumer"})
	RegisterWorkspace(app, nil)
	m := app.Manifest()
	if len(m.Apps) != 0 || len(m.MCPServers) != 1 || m.MCPServers[0].Slug != "dombrowser" {
		t.Fatal("workspace must run without a second Airlock application")
	}
	for _, r := range m.Routes {
		if r.Path == "/browser" && string(r.Access) != string(agentsdk.AccessUser) {
			t.Fatal("public browser route")
		}
	}
}

func TestWorkspaceUsesResolvedSiteForViewAndRead(t *testing.T) {
	var opens int
	w := workspace{
		resolve: func(_ context.Context, site string) (OpenInput, error) {
			if site != "acme" {
				return OpenInput{}, errors.New("unavailable")
			}
			return OpenInput{URL: "https://example.test", Connection: site}, nil
		},
		accounts: func(_ context.Context, site, choice string) (account, error) {
			if site != "acme" || choice != "" {
				t.Fatal(site, choice)
			}
			return account{profile: "private-profile", Names: []string{"work"}}, nil
		},
		call: func(_ context.Context, name string, args any) (*agentsdk.MCPToolCallResponse, error) {
			v := args.(map[string]any)
			switch name {
			case "browser_open":
				opens++
				if v["profile"] != "private-profile" || v["url"] != "https://example.test" || v["resume"] != true {
					t.Fatal(v)
				}
				return &agentsdk.MCPToolCallResponse{StructuredContent: json.RawMessage(`{"session_id":"viewer-id","viewer_url":"https://dombrowser.bezrabotnyi.com/view#example"}`)}, nil
			case "browser_snapshot":
				if v["session_id"] != "viewer-id" || v["query"] != "needle" {
					t.Fatal(v)
				}
				return &agentsdk.MCPToolCallResponse{StructuredContent: json.RawMessage(`{"title":"Account","ax":[{"ref":"r1"}]}`)}, nil
			}
			t.Fatal(name)
			return nil, nil
		},
	}
	for _, site := range []string{"other", "acme"} {
		r := httptest.NewRecorder()
		if err := w.view(r, httptest.NewRequest("GET", "/browser?site="+site+"&profile=foreign", nil)); err != nil {
			t.Fatal(err)
		}
		page, err := w.read(context.Background(), SiteQuery{SiteID: site, Query: "needle"})
		html := r.Body.String()
		if site == "other" {
			if opens != 0 || err == nil || strings.Contains(html, "<iframe") {
				t.Fatal("unresolved site opened")
			}
		} else if err != nil || page.Title != "Account" || len(page.Nodes) != 1 || opens != 2 || !strings.Contains(html, `src="https://dombrowser.bezrabotnyi.com/view#example"`) || strings.Contains(html, "private-profile") || strings.Contains(html, `target="_blank"`) {
			t.Fatal(page, err, html)
		}
	}
}

func TestEngineViewBoundary(t *testing.T) {
	for raw, ok := range map[string]bool{"https://dombrowser.bezrabotnyi.com/view#test": true, "https://other.test/view#test": false, "https://dombrowser.bezrabotnyi.com/view": false, "https://dombrowser.bezrabotnyi.com/view?q=x#test": false, "https://name@dombrowser.bezrabotnyi.com/view#test": false} {
		if validViewer(raw) != ok {
			t.Error(raw)
		}
	}
}
