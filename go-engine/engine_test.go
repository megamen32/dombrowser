package engine

import (
	"bytes"
	"context"
	"errors"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/target"
	"os"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"
)

const fixture = `<!doctype html><title>DOMBrowser Go</title>
<input id="message" aria-label="Message">
<button id="save" onclick="localStorage.setItem('message',document.getElementById('message').value)">Save</button>`

func TestRealChrome(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN for real-browser integration test")
	}
	e, err := New(context.Background(), chrome, []byte(fixture), 2, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	other, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	if _, err = e.Open(); err == nil {
		t.Fatal("session limit not enforced")
	}
	a, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	c, err := other.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.NewTab(); err == nil {
		t.Fatal("tab limit not enforced")
	}
	for _, tab := range []*Tab{a, b, c} {
		if err = tab.Navigate(FixtureURL); err != nil {
			t.Fatal(err)
		}
	}
	if err = a.Navigate("https://example.com/"); err == nil {
		t.Fatal("external navigation unexpectedly allowed")
	}
	// Even if the navigation-level allowlist is bypassed by an internal
	// caller, Fetch must deny the request rather than reaching the network.
	if err = a.run(chromedp.Navigate("https://denied.invalid/")); err == nil || !strings.Contains(err.Error(), "ERR_BLOCKED_BY_CLIENT") {
		t.Fatalf("CDP request interceptor did not block navigation: %v", err)
	}
	if err = a.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	if err = a.Type("#message", "hello"); err != nil {
		t.Fatal(err)
	}
	if err = a.Click("#save"); err != nil {
		t.Fatal(err)
	}
	read := func(tab *Tab) string {
		t.Helper()
		var value string
		if err := tab.run(chromedp.Func(func(ctx context.Context, client *chromedp.Target) error {
			v, err := chromedp.Evaluate[string]("localStorage.getItem('message') || ''")(ctx, client)
			value = v
			return err
		})); err != nil {
			t.Fatal(err)
		}
		return value
	}
	if got := read(b); got != "hello" {
		t.Fatalf("shared context storage: %q", got)
	}
	if got := read(c); got != "" {
		t.Fatalf("storage leaked across sessions: %q", got)
	}
	snap, err := a.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	if snap.URL != FixtureURL || snap.Title != "DOMBrowser Go" || len(snap.AX) == 0 || !bytes.HasPrefix(snap.JPEG, []byte{0xff, 0xd8}) {
		t.Fatalf("bad snapshot: URL=%s title=%s AX=%d JPEG=%d", snap.URL, snap.Title, len(snap.AX), len(snap.JPEG))
	}
	a.Close()
	if err = a.Navigate(FixtureURL); err == nil {
		t.Fatal("closed tab accepts actions")
	}
	if _, err = s.NewTab(); err != nil {
		t.Fatal("tab slot not released", err)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	// Check actual Chromium context ownership, not just the Go counters.
	browser := chromedp.FromContext(e.root).Browser
	contexts, err := cdp.Call(e.root, browser, target.GetBrowserContexts, cdp.Empty{})
	if err != nil {
		t.Fatal(err)
	}
	if len(contexts.BrowserContextIDs) != 1 || contexts.BrowserContextIDs[0] != other.id {
		t.Fatalf("unexpected contexts after close: %v", contexts.BrowserContextIDs)
	}
	if err = b.Navigate(FixtureURL); !errors.Is(err, ErrClosed) {
		t.Fatal("closed session accepts actions")
	}
	if _, err = e.Open(); err != nil {
		t.Fatal("session slot not released", err)
	}
	if got := read(c); got != "" {
		t.Fatal("other session affected", got)
	}
}
