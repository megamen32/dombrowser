package engine

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestBezBrowserWorkerLive(t *testing.T) {
	chrome, ext := os.Getenv("BEZBROWSER_CHROME"), os.Getenv("BEZBROWSER_TEST_EXTENSION")
	if chrome == "" || ext == "" {
		t.Skip("requires an isolated BezBrowser QA instance")
	}
	e, err := New(context.Background(), chrome, []byte(fixture), 1, 2, WithPublicWeb(), WithResourceRewrite(generatedRewriter(t), ""), WithBezBrowser(ext))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	// The isolated test proxy serves only the synthetic site and its private QA bridge.
	e.webProxy.addr = os.Getenv("BEZBROWSER_TEST_PROXY")
	var previous string
	for i := 0; i < 2; i++ {
		s, err := e.OpenPublic()
		if err != nil {
			t.Fatal(err)
		}
		tab, err := s.NewTab()
		if err != nil {
			t.Fatal(err)
		}
		if err := tab.Navigate("https://example.org/owned"); err != nil {
			t.Fatal(err)
		}
		if _, err := e.OpenPublic(); err == nil {
			t.Fatal("second owner admitted")
		}
		cmd := exec.Command("node", "../test-fixtures/server-browser/bezbrowser-worker.mjs", "probe")
		cmd.Stderr = os.Stderr
		cmd.Env = append(os.Environ(), "QA_PREVIOUS_PROFILE="+previous)
		profile, err := cmd.Output()
		if err != nil {
			t.Fatal(err)
		}
		previous = string(profile)
		if got, err := tab.Evaluate(`document.title`); err != nil || got != `"from BezBrowser"` {
			t.Fatal(got, err)
		}
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
		if e.BrowserRunning() {
			t.Fatal("extension profile survived session close")
		}
	}
	// Remove only a disposable copy. Chrome may start even with a broken extension.
	broken := t.TempDir()
	for _, name := range []string{"manifest.json", "bootstrap.json"} {
		data, err := os.ReadFile(filepath.Join(ext, name))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(broken, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	bad, err := New(context.Background(), chrome, []byte(fixture), 1, 1, WithBezBrowser(broken))
	if err == nil {
		defer bad.Close()
		if _, err := bad.Open(); err == nil || bad.BrowserRunning() {
			t.Fatal("Chrome launched without BezBrowser")
		}
	}
}
