package engine

import (
	"context"
	"errors"
	"net"
	"net/netip"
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
	dir := t.TempDir()
	current := filepath.Join(dir, "current")
	activate := func(path string) {
		t.Helper()
		if err := os.Symlink(path, current+".next"); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(current+".next", current); err != nil {
			t.Fatal(err)
		}
	}
	activate(ext)
	e, err := New(context.Background(), chrome, []byte(fixture), 1, 2, WithPublicWeb(), WithResourceRewrite(generatedRewriter(t), ""), WithBezBrowser(current))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	// Exercise the real worker proxy. Substitute only the synthetic site's DNS and socket.
	e.webProxy.lookup = func(_ context.Context, _, name string) ([]netip.Addr, error) {
		if name != "example.org." {
			return nil, errors.New("fixture only")
		}
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	e.webProxy.dialTCP = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != "93.184.216.34:443" {
			return nil, errors.New("fixture only")
		}
		return (&net.Dialer{}).DialContext(ctx, network, os.Getenv("QA_SITE"))
	}
	var previous string
	for i := 0; i < 2; i++ {
		if i == 1 {
			activate(ext + "-next")
		}
		s, err := e.OpenPublic()
		if err != nil {
			t.Fatal(err)
		}
		loaded, err := os.ReadFile(chrome + ".loaded")
		want, resolveErr := filepath.EvalSymlinks(current)
		if err != nil || resolveErr != nil || string(loaded) != want {
			t.Fatalf("Chrome did not pin active release: %s, expected %s", loaded, want)
		}
		activate(dir + "/missing")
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
		cmd := exec.Command("go", "test", "./cmd/stage", "-run", "^TestBezOwnerLive$", "-count=1")
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		result := filepath.Join(t.TempDir(), "profile")
		cmd.Env = append(os.Environ(), "QA_PREVIOUS_PROFILE="+previous, "QA_RESULT="+result)
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
		profile, err := os.ReadFile(result)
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
	if _, err := e.OpenPublic(); !os.IsNotExist(err) || e.BrowserRunning() {
		t.Fatalf("missing release: %v", err)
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
