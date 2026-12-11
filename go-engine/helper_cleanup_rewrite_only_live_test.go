package engine

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// Rewrite-only bundles predate the optional frame helper. Closing a tab must
// reclaim its root index and admission slot without requiring frame APIs.
func TestRewriteOnlyHelperCleanupReleasesOwner(t *testing.T) {
	chrome, recorderPath := os.Getenv("CHROME_BIN"), os.Getenv("RRWEB_BUNDLE")
	if chrome == "" || recorderPath == "" {
		t.Skip("set CHROME_BIN and RRWEB_BUNDLE")
	}
	recorder, err := os.ReadFile(recorderPath)
	if err != nil {
		t.Fatal(err)
	}
	source := []byte("const rewriteOnlyIndices=new Set();const rewriteOnlyReleases=[];" +
		"function rewriteEventJSON(raw,base,prefix,key){rewriteOnlyIndices.add(key);return raw};" +
		"function rewriteCSSValue(css){return css};" +
		"function releaseRewriteIndex(key){rewriteOnlyReleases.push(key);rewriteOnlyIndices.delete(key)}")
	e, err := New(context.Background(), chrome, []byte("<!doctype html><title>rewrite-only</title><h1>rewrite-only fixture</h1>"),
		2, 1, WithRecorder(recorder), WithResourceRewrite(source, ""))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	closing, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	if closing.frameRunner != nil || closing.rewriter == nil || closing.helperCleanup == nil {
		t.Fatal("fixture did not use the accepted rewrite-only configuration")
	}
	cleanup := closing.helperCleanup
	// Exercise slot reuse with only two disposable tabs, rather than creating
	// the default cleanup allowance's extra browser targets.
	cleanup.mu.Lock()
	cleanup.limit = 2
	cleanup.mu.Unlock()
	openTab := func(s *Session) *Tab {
		t.Helper()
		tab, err := s.NewTab()
		if err != nil {
			t.Fatal(err)
		}
		if err := tab.Navigate(FixtureURL); err != nil {
			t.Fatal(err)
		}
		return tab
	}
	tab := openTab(closing)
	survivorSession, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	survivor := openTab(survivorSession)
	type helperState struct {
		Keys     []string
		Releases []string
		Prefix   string
	}
	read := func() helperState {
		t.Helper()
		ctx, cancel := context.WithTimeout(survivorSession.root, time.Second)
		defer cancel()
		raw, err := chromedp.Run(ctx, chromedp.Evaluate[string]("JSON.stringify({Keys:[...rewriteOnlyIndices],Releases:rewriteOnlyReleases,Prefix:typeof releaseRewritePrefix})"))
		if err != nil {
			t.Fatal(err)
		}
		var state helperState
		if err := json.Unmarshal([]byte(raw), &state); err != nil {
			t.Fatal(err)
		}
		return state
	}
	contains := func(values []string, key string) bool {
		for _, value := range values {
			if value == key {
				return true
			}
		}
		return false
	}
	closedKey, survivorKey := tab.helperResourceKey(), survivor.helperResourceKey()
	deadline := time.Now().Add(4 * time.Second)
	for {
		state := read()
		if closedKey != "" && closedKey != survivorKey && contains(state.Keys, closedKey) && contains(state.Keys, survivorKey) {
			if state.Prefix != "undefined" {
				t.Fatal("fixture unexpectedly supplied the optional frame cleanup API")
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("real root rewrites did not populate both isolated fixture indices")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := closing.Close(); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(3 * time.Second)
	retired := false
	for time.Now().Before(deadline) {
		cleanup.mu.Lock()
		_, retained := cleanup.owners[tab.helperOwner]
		remaining := len(cleanup.owners)
		cleanup.mu.Unlock()
		if !retained && remaining == 1 {
			retired = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	state := read()
	if !retired {
		t.Fatalf("rewrite-only close retained its helper admission slot despite exact-index release: releases=%d closedIndex=%t",
			len(state.Releases), contains(state.Keys, closedKey))
	}
	if contains(state.Keys, closedKey) || !contains(state.Releases, closedKey) || !contains(state.Keys, survivorKey) {
		t.Fatalf("exact root cleanup affected the wrong helper state: %+v", state)
	}
	replacement, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	openTab(replacement)
	if !survivorSession.Alive() || !e.BrowserRunning() {
		t.Fatal("reclaiming the closed owner stopped the surviving browser context")
	}
	if err := survivor.run(chromedp.Func(func(ctx context.Context, client *chromedp.Target) error {
		_, err := evalPageJSON(ctx, client, "document.querySelector('h1').textContent='rewrite-only-survivor';true")
		return err
	})); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		batch, err := survivor.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(batch.Events)
		if strings.Contains(string(raw), "rewrite-only-survivor") {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("surviving rewrite-only recorder stopped publishing")
}

// Framed helpers must provide their cleanup protocol before any user context
// can be admitted. The rewrite-only configuration is tested separately above.
func TestFrameCleanupBundleContractLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	const frame = "function remapFrameEventJSON(raw){return raw};" +
		"function resetFrameTab(){return 'ok'};" +
		"function releaseFrameDocument(){return 'ok'};" +
		"function releaseFrameTab(){return 'ok'};"
	const rewrite = "function rewriteEventJSON(raw){return raw};" +
		"function releaseRewriteIndex(){return 'ok'};" +
		"function releaseRewritePrefix(){return 'ok'};"
	cases := []struct {
		name, frame, rewrite string
		rejected             bool
	}{
		{"missing_prefix_release", frame, strings.Replace(rewrite, "function releaseRewritePrefix(){return 'ok'};", "", 1), true},
		{"missing_index_release", frame, strings.Replace(rewrite, "function releaseRewriteIndex(){return 'ok'};", "", 1), true},
		{"missing_frame_reset", strings.Replace(frame, "function resetFrameTab(){return 'ok'};", "", 1), rewrite, true},
		{"missing_frame_document_release", strings.Replace(frame, "function releaseFrameDocument(){return 'ok'};", "", 1), rewrite, true},
		{"missing_frame_tab_release", strings.Replace(frame, "function releaseFrameTab(){return 'ok'};", "", 1), rewrite, true},
		{"complete_custom_helpers", frame, rewrite, false},
		{"frames_without_rewriter", frame, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			options := []Option{WithFrameDOM([]byte(tc.frame))}
			if tc.rewrite != "" {
				options = append(options, WithResourceRewrite([]byte(tc.rewrite), ""))
			}
			e, err := New(context.Background(), chrome, []byte(fixture), 1, 1, options...)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			s, err := e.Open()
			if tc.rejected {
				if err == nil {
					t.Fatal("incomplete framed cleanup bundle admitted a browser context")
				}
				if !strings.Contains(err.Error(), "frame") || e.BrowserRunning() {
					t.Fatalf("invalid cleanup bundle did not fail before browser admission: %v running=%t", err, e.BrowserRunning())
				}
				e.mu.Lock()
				retained := len(e.sessions)
				e.mu.Unlock()
				if retained != 0 {
					t.Fatal("failed helper load retained a user context")
				}
				return
			}
			if err != nil {
				t.Fatal("complete feature-specific cleanup contract was rejected", err)
			}
			if err := s.Close(); err != nil {
				t.Fatal(err)
			}
		})
	}
	t.Run("canonical_helpers", func(t *testing.T) {
		framePath, rewritePath := os.Getenv("FRAME_DOM_BUNDLE"), os.Getenv("REWRITE_BUNDLE")
		if framePath == "" || rewritePath == "" {
			t.Skip("set FRAME_DOM_BUNDLE and REWRITE_BUNDLE")
		}
		frame, err := os.ReadFile(framePath)
		if err != nil {
			t.Fatal(err)
		}
		rewrite, err := os.ReadFile(rewritePath)
		if err != nil {
			t.Fatal(err)
		}
		e, err := New(context.Background(), chrome, []byte(fixture), 1, 1,
			WithFrameDOM(frame), WithResourceRewrite(rewrite, ""))
		if err != nil {
			t.Fatal(err)
		}
		defer e.Close()
		s, err := e.Open()
		if err != nil {
			t.Fatal("generated canonical helpers were rejected", err)
		}
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
	})
}

// A previously accepted stateless rewrite-only bundle has no index to release.
// Its absent optional cleanup function must not consume admission permanently.
func TestStatelessRewriteOnlyHelperCleanupReleasesOwner(t *testing.T) {
	chrome, recorderPath := os.Getenv("CHROME_BIN"), os.Getenv("RRWEB_BUNDLE")
	if chrome == "" || recorderPath == "" {
		t.Skip("set CHROME_BIN and RRWEB_BUNDLE")
	}
	recorder, err := os.ReadFile(recorderPath)
	if err != nil {
		t.Fatal(err)
	}
	e, err := New(context.Background(), chrome, []byte("<!doctype html><h1>stateless rewrite-only fixture</h1>"),
		2, 1, WithRecorder(recorder), WithResourceRewrite([]byte("function rewriteEventJSON(raw){return raw}"), ""))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	open := func() (*Session, *Tab) {
		t.Helper()
		s, err := e.Open()
		if err != nil {
			t.Fatal(err)
		}
		tab, err := s.NewTab()
		if err != nil {
			t.Fatal(err)
		}
		if err := tab.Navigate(FixtureURL); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			batch, err := tab.Mirror(0, 0)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal(batch.Events)
			if batch.Ready && strings.Contains(string(raw), "stateless rewrite-only fixture") {
				return s, tab
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("stateless custom rewrite did not publish the real fixture snapshot")
		return nil, nil
	}
	closing, tab := open()
	survivorSession, survivor := open()
	cleanup := closing.helperCleanup
	if cleanup == nil || closing.frameRunner != nil {
		t.Fatal("fixture did not use rewrite-only helper ownership")
	}
	cleanup.mu.Lock()
	cleanup.limit = 2
	cleanup.mu.Unlock()
	ctx, cancel := context.WithTimeout(survivorSession.root, time.Second)
	defer cancel()
	missing, err := chromedp.Run(ctx, chromedp.Evaluate[bool]("typeof releaseRewriteIndex==='undefined' && typeof releaseRewritePrefix==='undefined'"))
	if err != nil || !missing {
		t.Fatal("stateless bundle unexpectedly provided cleanup APIs", err)
	}
	if err := closing.Close(); err != nil {
		t.Fatal(err)
	}
	retired := false
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cleanup.mu.Lock()
		_, retained := cleanup.owners[tab.helperOwner]
		remaining := len(cleanup.owners)
		cleanup.mu.Unlock()
		if !retained && remaining == 1 {
			retired = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !retired {
		t.Fatal("absent optional cleanup retained a stateless rewrite-only owner's admission slot")
	}
	open()
	value, err := survivor.Evaluate("document.querySelector('h1').textContent")
	if err != nil || !strings.Contains(value, "stateless rewrite-only fixture") || !survivorSession.Alive() {
		t.Fatal("stateless cleanup disrupted the surviving context", err)
	}
}
