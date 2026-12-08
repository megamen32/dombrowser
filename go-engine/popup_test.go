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

func popupWait(t *testing.T, label string, check func() bool) {
	t.Helper()
	until := time.Now().Add(6 * time.Second)
	for time.Now().Before(until) {
		if check() {
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatal(label)
}

func TestPopupLifecycleLive(t *testing.T) {
	chrome, bundlePath := os.Getenv("CHROME_BIN"), os.Getenv("RRWEB_BUNDLE")
	if chrome == "" || bundlePath == "" {
		t.Skip("set CHROME_BIN and RRWEB_BUNDLE")
	}
	bundle, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Fatal(err)
	}
	html := []byte(`<!doctype html><title>Opener</title>
 <button id="open" onclick="window.open('https://demo.invalid/fixture/next','_blank')">Open popup</button>
 <a id="link" href="https://demo.invalid/fixture/next" target="_blank" rel="noopener">Open link</a>`)
	next := []byte(`<!doctype html><title>Managed popup</title><body>
 <input id="value" aria-label="Popup value"><button id="save" onclick="document.querySelector('#result').textContent=document.querySelector('#value').value">Save</button>
 <p id="result">Popup ready</p><script>localStorage.setItem('popup','shared');localStorage.setItem('popupRuns',String(Number(localStorage.getItem('popupRuns')||0)+1));document.body.dataset.recorder=String(Boolean(globalThis.__dombrowserRecorderInstalled));</script>`)
	e, err := New(context.Background(), chrome, html, 2, 2, WithRecorder(bundle), WithNextFixture(next))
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
	opener, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	isolated, err := other.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	for _, tab := range []*Tab{opener, isolated} {
		if err = tab.Navigate(FixtureURL); err != nil {
			t.Fatal(err)
		}
	}
	changed := s.TabsSignal()
	if err = opener.Click("#open"); err != nil {
		t.Fatal(err)
	}
	var popup *Tab
	popupWait(t, "window.open popup was not adopted", func() bool {
		for _, tab := range s.Tabs() {
			if tab != opener {
				popup = tab
				return true
			}
		}
		return false
	})
	select {
	case <-changed:
	default:
		t.Fatal("popup publication did not wake tab subscriber")
	}
	popupWait(t, "popup did not get its original rrweb DOM snapshot", func() bool {
		b, err := popup.MirrorLimit(0, 0, 3_000_000)
		if err != nil || !b.Ready {
			return false
		}
		raw, _ := json.Marshal(b.Events)
		return strings.Contains(string(raw), "Managed popup") && strings.Contains(string(raw), "\"data-recorder\":\"true\"")
	})
	for _, test := range []struct {
		tab  *Tab
		want string
	}{{opener, "\"shared\""}, {isolated, "null"}} {
		got, err := test.tab.Evaluate("localStorage.getItem('popup')")
		if err != nil || got != test.want {
			t.Fatalf("popup storage ownership: got%q want%q err%v", got, test.want, err)
		}
	}
	if err = popup.Type("#value", "native popup input"); err != nil {
		t.Fatal(err)
	}
	if err = popup.Click("#save"); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "popup native action did not reach DOM replay", func() bool {
		b, err := popup.MirrorLimit(0, 0, 3_000_000)
		if err != nil {
			return false
		}
		raw, _ := json.Marshal(b.Events)
		return strings.Contains(string(raw), "native popup input")
	})
	// The second popup must be closed before its application runs at the cap.
	if err = opener.Click("#open"); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "popup limit did not close the excess target", func() bool {
		res, err := cdp.Call(s.root, chromedp.FromContext(s.root).Browser, target.GetTargets, target.GetTargetsParams{})
		if err != nil {
			return false
		}
		n := 0
		for _, info := range res.TargetInfos {
			if info.BrowserContextID == s.id && info.Type == "page" {
				n++
			}
		}
		return n == 2
	})
	if len(s.Tabs()) != 2 {
		t.Fatal("popup changed managed tab cap")
	}
	if got, err := opener.Evaluate("localStorage.getItem('popupRuns')"); err != nil || got != "\"1\"" {
		t.Fatalf("excess popup application ran: %s %v", got, err)
	}
	if _, err = popup.Evaluate("window.close();true"); err != nil && !strings.Contains(err.Error(), "closed") && !strings.Contains(err.Error(), "canceled") {
		t.Fatal(err)
	}
	popupWait(t, "window.close did not release managed popup slot", func() bool { return len(s.Tabs()) == 1 })
	if err = opener.Click("#link"); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "target=_blank noopener link was not adopted", func() bool { return len(s.Tabs()) == 2 })

	var noopener *Tab
	for _, tab := range s.Tabs() {
		if tab != opener {
			noopener = tab
		}
	}
	popupWait(t, "noopener application and recorder did not load", func() bool {
		got, err := noopener.Evaluate("document.title+'|'+document.body.dataset.recorder")
		return err == nil && got == "\"Managed popup|true\""
	})

	if got, err := noopener.Evaluate("window.opener===null"); err != nil || got != "true" {
		t.Fatalf("noopener semantics changed: %s %v", got, err)
	}
	if got, err := opener.Evaluate("localStorage.getItem('popupRuns')"); err != nil || got != "\"2\"" {
		t.Fatalf("noopener app did not share owner storage once: %s %v", got, err)
	}
	popupWait(t, "noopener rrweb snapshot missing", func() bool {
		batch, err := noopener.MirrorLimit(0, 0, 3_000_000)
		raw, _ := json.Marshal(batch.Events)
		return err == nil && batch.Ready && strings.Contains(string(raw), "Managed popup") && strings.Contains(string(raw), "\"data-recorder\":\"true\"")
	})
	if err = noopener.Type("#value", "noopener native input"); err != nil {
		t.Fatal(err)
	}
	if err = noopener.Click("#save"); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "noopener native action missing from replay", func() bool {
		batch, err := noopener.MirrorLimit(0, 0, 3_000_000)
		raw, _ := json.Marshal(batch.Events)
		return err == nil && strings.Contains(string(raw), "noopener native input")
	})
	// Rejecting a noopener must close its still-paused target without running
	// its application, even though its renderer has not been initialized.
	if err = opener.Click("#link"); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "excess noopener target retained", func() bool { return popupPageCount(s) == 2 })
	if got, err := opener.Evaluate("localStorage.getItem('popupRuns')"); err != nil || got != "\"2\"" {
		t.Fatalf("rejected noopener app ran: %s %v", got, err)
	}
	// A later navigation uses the managed recorder after the original init
	// script/binding has been removed. The control session still owns policy.
	if err = noopener.Navigate(NextURL); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "managed recorder did not survive noopener navigation", func() bool {
		got, err := noopener.Evaluate("document.title+'|'+document.body.dataset.recorder+'|'+localStorage.getItem('popupRuns')")
		return err == nil && got == "\"Managed popup|true|3\""
	})
	if err = noopener.Type("#value", "after noopener navigation"); err != nil {
		t.Fatal(err)
	}
	if err = noopener.Click("#save"); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "noopener replay stopped after navigation", func() bool {
		batch, err := noopener.MirrorLimit(0, 0, 3_000_000)
		raw, _ := json.Marshal(batch.Events)
		return err == nil && strings.Contains(string(raw), "after noopener navigation")
	})
	if _, err = noopener.Evaluate("window.close();true"); err != nil && !strings.Contains(err.Error(), "closed") && !strings.Contains(err.Error(), "canceled") {
		t.Fatal(err)
	}
	popupWait(t, "self-closed noopener retained its control session", func() bool { return len(s.Tabs()) == 1 && popupControlCount(s) == 0 })
	if err = opener.Click("#link"); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "second noopener did not reuse released slot", func() bool { return len(s.Tabs()) == 2 && popupControlCount(s) == 1 })
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	if len(s.Tabs()) != 0 {
		t.Fatal("closed context retained popup")
	}
	popupWait(t, "session close retained popup transport state", func() bool { return popupControlCount(s) == 0 })
	if len(other.Tabs()) != 1 {
		t.Fatal("other owner affected by popup close")
	}
}

func popupPageCount(s *Session) int {
	ctx, cancel := context.WithTimeout(s.root, 2*time.Second)
	defer cancel()
	result, err := cdp.Call(ctx, chromedp.FromContext(s.root).Browser, target.GetTargets, target.GetTargetsParams{})
	if err != nil {
		return -1
	}
	count := 0
	for _, info := range result.TargetInfos {
		if info.BrowserContextID == s.id && info.Type == "page" {
			count++
		}
	}
	return count
}
func popupControlCount(s *Session) int {
	wire := s.pages.bootstrap
	wire.mu.Lock()
	defer wire.mu.Unlock()
	return len(wire.controls) + len(wire.pending)
}
