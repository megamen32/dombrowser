package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

type explicitActivationState struct {
	Boot, URL, Visibility, Ready, Draft string
	Focused                             bool
	Target, Frame, Loader               string
}

func readExplicitActivationState(tab *Tab) (explicitActivationState, error) {
	var out explicitActivationState
	err := tab.withTab(func() error {
		return tab.run(chromedp.Func(func(ctx context.Context, client *chromedp.Target) error {
			yes := true
			value, err := cdp.Call(ctx, client, runtime.Evaluate, runtime.EvaluateParams{
				Expression:    `({Boot:globalThis.__activationBoot,URL:location.href,Visibility:document.visibilityState,Ready:document.readyState,Focused:document.hasFocus(),Draft:document.getElementById('draft').value})`,
				ReturnByValue: &yes,
			})
			if err != nil {
				return err
			}
			if value.ExceptionDetails != nil || value.Result == nil {
				return fmt.Errorf("owned activation document unavailable")
			}
			if err := json.Unmarshal([]byte(value.Result.Value), &out); err != nil {
				return err
			}
			tree, err := cdp.Call(ctx, client, page.GetFrameTree, cdp.Empty{})
			if err != nil {
				return err
			}
			if tree.FrameTree == nil || tree.FrameTree.Frame == nil {
				return fmt.Errorf("owned activation frame unavailable")
			}
			out.Target, out.Frame, out.Loader = string(client.TargetID), string(tree.FrameTree.Frame.ID), string(tree.FrameTree.Frame.LoaderID)
			return nil
		}))
	})
	return out, err
}

func TestExplicitTabActivationLive(t *testing.T) {
	chrome, bundlePath := os.Getenv("CHROME_BIN"), os.Getenv("RRWEB_BUNDLE")
	if chrome == "" && bundlePath == "" {
		t.Skip("native browser prerequisites are supplied by scripts/check-browser.sh")
	}
	if chrome == "" || bundlePath == "" {
		t.Fatal("set both CHROME_BIN and RRWEB_BUNDLE; partial prerequisites are not a pass")
	}
	bundle, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Fatal(err)
	}
	fixture := []byte(`<!doctype html><title>Owned activation opener</title><input id="draft"><a id="popup" href="https://demo.invalid/fixture/next" target="_blank">Open actual popup</a><script>globalThis.__activationBoot='opener-'+Math.random()</script>`)
	next := []byte(`<!doctype html><title>Owned activation popup</title><input id="draft"><script>globalThis.__activationBoot='popup-'+Math.random()</script>`)
	e, err := New(context.Background(), chrome, fixture, 1, 2, WithRecorder(bundle), WithNextFixture(next))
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
	defer func() {
		if err := s.Close(); err != nil {
			t.Errorf("owned context cleanup: %v", err)
		}
	}()
	opener, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = opener.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	if err = opener.Type("#draft", "unsaved native opener draft"); err != nil {
		t.Fatal(err)
	}
	if err = opener.Click("#popup"); err != nil {
		t.Fatal(err)
	}
	var popup *Tab
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		for _, tab := range s.Tabs() {
			if tab != opener {
				popup = tab
			}
		}
		if popup != nil {
			state, stateErr := readExplicitActivationState(popup)
			if stateErr == nil && state.URL == NextURL && state.Ready == "complete" && state.Boot != "" {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if popup == nil {
		t.Fatal("owned popup not published")
	}
	if err = popup.Type("#draft", "unsaved native popup draft"); err != nil {
		t.Fatal(err)
	}
	baseline := map[*Tab]explicitActivationState{}
	for _, tab := range []*Tab{opener, popup} {
		state, err := readExplicitActivationState(tab)
		if err != nil || state.Boot == "" || state.Ready != "complete" {
			t.Fatalf("owned source state unavailable: %v", err)
		}
		baseline[tab] = state
	}
	if baseline[opener].Draft != "unsaved native opener draft" || baseline[popup].Draft != "unsaved native popup draft" {
		t.Fatal("native draft input did not reach the owned documents")
	}
	for _, selected := range []*Tab{opener, popup, opener} {
		if err := selected.Activate(); err != nil {
			t.Fatal(err)
		}
		matched := false
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			matched = true
			for _, tab := range []*Tab{opener, popup} {
				state, err := readExplicitActivationState(tab)
				original := baseline[tab]
				if err != nil || state.Target != original.Target || state.Frame != original.Frame || state.Loader != original.Loader || state.Boot != original.Boot || state.URL != original.URL || state.Draft != original.Draft {
					t.Fatalf("explicit selection replaced a document or its unsaved draft: %v", err)
				}
				visible := state.Visibility == "visible"
				if state.Focused != (tab == selected) || visible != (tab == selected) {
					matched = false
				}
			}
			if matched {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if !matched {
			t.Fatal("Chromium focus/visibility did not follow the exact explicitly selected target")
		}
		tabs := s.Tabs()
		if len(tabs) != 2 || !((tabs[0] == opener && tabs[1] == popup) || (tabs[0] == popup && tabs[1] == opener)) {
			t.Fatal("explicit selection changed native tab membership")
		}
	}
}
