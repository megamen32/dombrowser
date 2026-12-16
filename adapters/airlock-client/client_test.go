package dombrowser

import (
	"context"
	"github.com/airlockrun/agentsdk"
	"github.com/airlockrun/goai/tool"
	"testing"
)

func TestDependency(t *testing.T) {
	app := agentsdk.New(agentsdk.Config{Description: "Consumer"})
	Register(app)
	manifest := app.Manifest()
	if len(manifest.Apps) != 1 || manifest.Apps[0].Slug != "dombrowser" || len(manifest.MCPServers) != 0 {
		t.Fatal("expected one native dependency")
	}
}

func TestOpen(t *testing.T) {
	for _, tc := range []struct {
		raw   string
		valid bool
	}{
		{`{"handle":"abc","viewer_url":"https://browser.test/view?handle=abc"}`, true},
		{`{"handle":"abc","viewer_url":"javascript:alert(1)"}`, false},
		{`{"handle":"abc","viewer_url":"https://browser.test/view?handle=other"}`, false},
		{`{"handle":"abc","viewer_url":"https://browser.test/view#private"}`, false},
		{`{}`, false}, {`not json`, false},
	} {
		c := Client{call: func(_ context.Context, name string, args any) (tool.Result, error) {
			in := args.(OpenInput)
			if name != "browser_open" || in.Connection != "work" || !in.Resume || in.URL != "https://vendor.test" {
				t.Fatal(name, args)
			}
			return tool.Result{Output: tc.raw}, nil
		}}
		_, err := c.Open(t.Context(), OpenInput{URL: "https://vendor.test", Connection: "work", Resume: true})
		if (err == nil) != tc.valid {
			t.Fatal(tc, err)
		}
	}
}
