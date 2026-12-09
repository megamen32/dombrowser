package main

import (
	"os"
	"path/filepath"
	"testing"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func TestSiteRegistryResolution(t *testing.T) {
	registry := newSiteRegistry("")
	demo, err := registry.resolve("", "")
	if err != nil || demo.Name != "demo" || demo.Public || demo.URL != engine.FixtureURL {
		t.Fatalf("demo %+v %v", demo, err)
	}
	public, err := registry.resolve("", "https://example.com/path")
	if err != nil || public.Name != "public" || !public.Public || public.Restricted {
		t.Fatalf("public %+v %v", public, err)
	}
	restricted, err := registry.resolve("example", "https://www.iana.org/domains/reserved")
	if err != nil || !restricted.Restricted || !restricted.Public || restricted.Name != "example" {
		t.Fatalf("registered %+v %v", restricted, err)
	}
	if _, err = registry.resolve("example", "https://other.example.net/"); err == nil {
		t.Fatal("registered origin widened")
	}
	if _, err = registry.resolve("unknown", "https://example.com/"); err == nil {
		t.Fatal("unknown alias accepted")
	}
	if _, err = registry.resolve("public", "http://127.0.0.1/"); err == nil {
		t.Fatal("private public URL accepted")
	}
}
func TestSiteRegistryRejectsInvalidConfiguration(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "sites.json")
	registry := newSiteRegistry(filename)
	for _, body := range []string{
		`{"demo":{"start":"https://demo.invalid/fixture","origins":["https://demo.invalid/path"]}}`,
		`{"example":{"start":"https://example.com/","origins":["https://other.example.net"]}}`,
		`{"example":{"start":"http://127.0.0.1/","origins":["http://127.0.0.1"]}}`,
	} {
		if err := os.WriteFile(filename, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := registry.resolve("demo", ""); err == nil {
			t.Fatalf("unsafe registry accepted: %s", body)
		}
	}
}

// Starting public browsing must not require a remote page or change its policy.
func TestPublicSiteStartsBlank(t *testing.T) {
	registry := newSiteRegistry("")
	for _, input := range [][2]string{{"public", ""}, {"public", "about:blank"}, {"", "about:blank"}} {
		plan, err := registry.resolve(input[0], input[1])
		if err != nil || plan.Name != "public" || plan.URL != "about:blank" || plan.Start != "about:blank" || !plan.Public || plan.Restricted {
			t.Fatalf("public blank plan for %v: %+v %v", input, plan, err)
		}
	}
	named, err := registry.resolve("example", "about:blank")
	if err != nil || named.Name != "example" || !named.Restricted || named.allows("https://other.example.net/") {
		t.Fatal("blank URL widened a named site's policy", named, err)
	}
}
