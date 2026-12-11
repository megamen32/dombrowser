package engine

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

func TestViewerTabPolicyLive(t *testing.T) {
	chrome, bundlePath := os.Getenv("CHROME_BIN"), os.Getenv("RRWEB_BUNDLE")
	if chrome == "" && bundlePath == "" {
		t.Skip("live prerequisites supplied by check-browser.sh")
	}
	if chrome == "" || bundlePath == "" {
		t.Fatal("both live prerequisites required")
	}
	bundle, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Fatal(err)
	}
	fixture := []byte(`<!doctype html><title>Opener</title><a id="popup" target="_blank" href="https://demo.invalid/fixture/next">Open link</a><button id="script" onclick="window.open('https://demo.invalid/fixture/next','_blank')">Open window</button>`)
	e, err := New(context.Background(), chrome, fixture, 1, 3, WithRecorder(bundle), WithNextFixture([]byte("<title>Next</title>")))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	// These tests verify real tab semantics, not cold-start performance.
	// Preserve the production 15-second deadline and per-operation limits.
	e.browserStartupTimeout = 45 * time.Second
	started := time.Now()
	s, err := e.Open()
	t.Logf("cold Chromium session open: %s", time.Since(started))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.EnableViewerTabPolicy()
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	wait := func(label string, fn func() bool) {
		t.Helper()
		deadline := time.Now().Add(8 * time.Second)
		for time.Now().Before(deadline) {
			if fn() {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal(label)
	}
	urlIs := func(tab *Tab, want string) bool { u, err := tab.URL(); return err == nil && u == want }
	if s.ViewerTabPolicy() != "single" {
		t.Fatal("not single by default")
	}
	if err = tab.Click("#popup"); err != nil {
		t.Fatal(err)
	}
	wait("ordinary blank link did not navigate the same target", func() bool { return len(s.Tabs()) == 1 && urlIs(tab, NextURL) })
	if err = tab.HistoryAction("back"); err != nil {
		t.Fatal(err)
	}
	wait("history back did not preserve the opener", func() bool { return urlIs(tab, FixtureURL) })
	// Require both the URL metadata and the actual new full DOM tree.
	checkMirror := func(wantURL, wantTitle string) bool {
		batch, err := tab.Mirror(0, 0)
		if err != nil || !batch.Ready {
			return false
		}
		meta, snapshot := false, false
		for _, raw := range batch.Events {
			var event struct {
				Type int
				Data struct{ Href string }
			}
			if json.Unmarshal(raw, &event) != nil {
				continue
			}
			if event.Type == 4 && event.Data.Href == wantURL {
				meta = true
			}
			if event.Type == 2 && strings.Contains(string(raw), wantTitle) {
				snapshot = true
			}
		}
		return meta && snapshot
	}
	wait("history back did not restore the recorder snapshot", func() bool {
		return checkMirror(FixtureURL, "Opener")
	})
	if err = tab.HistoryAction("forward"); err != nil {
		t.Fatal(err)
	}
	wait("history forward did not restore the recorder snapshot", func() bool {
		return urlIs(tab, NextURL) && checkMirror(NextURL, "Next")
	})
	if err = tab.HistoryAction("back"); err != nil {
		t.Fatal(err)
	}
	wait("second history back did not restore the recorder snapshot", func() bool {
		return urlIs(tab, FixtureURL) && checkMirror(FixtureURL, "Opener")
	})
	if err = s.SetViewerTabPolicy("multi"); err != nil {
		t.Fatal(err)
	}
	// Use a trusted native pointer on the actual document, including after
	// a history restoration which can invalidate the selector cache.
	clickLive := func(selector string) {
		t.Helper()
		quoted, _ := json.Marshal(selector)
		v, err := tab.Evaluate("(()=>{const r=document.querySelector(" + string(quoted) + ").getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()")
		if err != nil {
			t.Fatal(err)
		}
		var point []float64
		if err := json.Unmarshal([]byte(v), &point); err != nil || len(point) != 2 {
			t.Fatalf("invalid pointer: %q, %v", v, err)
		}
		if err := tab.ClickAt(point[0], point[1]); err != nil {
			t.Fatal(err)
		}
	}
	clickLive("#popup")
	var child *Tab
	wait("foreground popup did not publish native focus", func() bool {
		for _, candidate := range s.Tabs() {
			if candidate != tab {
				child = candidate
			}
		}
		return child != nil && urlIs(child, NextURL) && s.ViewerFocusedTab() == child
	})
	// Use native CDP directly, not the viewer action or Tab.Activate helper.
	signal := s.ViewerFocusSignal()
	call, cancel := context.WithTimeout(s.root, timeout)
	_, err = cdp.Call(call, chromedp.FromContext(s.root).Browser, target.ActivateTarget, target.ActivateTargetParams{TargetID: tab.frames.main.id})
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-signal:
	case <-time.After(5 * time.Second):
		t.Fatal("native focus transition did not notify")
	}
	wait("native selection did not follow real Chrome focus", func() bool { return s.ViewerFocusedTab() == tab })
	if err = s.SetViewerTabPolicy("single"); err != nil {
		t.Fatal(err)
	}
	if len(s.Tabs()) != 2 {
		t.Fatal("opting into single navigation closed an existing tab")
	}
	child.Close()
	wait("popup did not close", func() bool { return len(s.Tabs()) == 1 })
	clickLive("#script")
	wait("programmatic popup must retain native semantics", func() bool { return len(s.Tabs()) == 2 })
}
