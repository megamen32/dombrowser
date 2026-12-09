package engine

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// Closing one context must eventually retire its trusted helper state even
// when both cleanup slots time out and another context keeps Chrome alive.
func TestClosedTabHelperCleanupSurvivesContention(t *testing.T) {
	closing, tab := controlledFrameTab(t)
	e := closing.engine
	// The shared fixture starts with a one-context admission limit. Increase
	// only this disposable engine's limit before creating the survivor.
	e.mu.Lock()
	e.maxSessions = 2
	e.mu.Unlock()
	survivorSession, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	survivor, err := survivorSession.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = survivor.Navigate("https://root.example.com/"); err != nil {
		t.Fatal(err)
	}
	type helperState struct {
		Tab    bool
		Root   bool
		Frames int
	}
	read := func(page *Tab) helperState {
		t.Helper()
		args, err := json.Marshal([]string{page.frameTabKey(), page.resourceToken})
		if err != nil {
			t.Fatal(err)
		}
		expression := "JSON.stringify((function(a){const key=a[0],prefix=a[1];return {Tab:frameTabs.has(key),Root:rewriteIndices.has(prefix),Frames:[...rewriteIndices.keys()].filter(k=>k.startsWith(prefix+':')).length}})(" + string(args) + "))"
		ctx, cancel := context.WithTimeout(survivorSession.root, 3*time.Second)
		defer cancel()
		raw, err := chromedp.Run(ctx, chromedp.Evaluate[string](expression))
		if err != nil {
			t.Fatal("inspect isolated trusted helper maps", err)
		}
		var state helperState
		if err := json.Unmarshal([]byte(raw), &state); err != nil {
			t.Fatal(err)
		}
		return state
	}
	waitReady := func(page *Tab) {
		t.Helper()
		deadline := time.Now().Add(6 * time.Second)
		for time.Now().Before(deadline) {
			state := read(page)
			if state.Tab && state.Root && state.Frames >= 2 {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("fixture did not build real root and nested-frame helper state")
	}
	waitReady(tab)
	waitReady(survivor)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	select {
	case closing.frameRunner.slot <- struct{}{}:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	frameHeld := true
	defer func() {
		if frameHeld {
			<-closing.frameRunner.slot
		}
	}()
	select {
	case closing.rewriter.slot <- struct{}{}:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	rewriteHeld := true
	defer func() {
		if rewriteHeld {
			<-closing.rewriter.slot
		}
	}()
	if err := closing.Close(); err != nil {
		t.Fatal("close only the owned context", err)
	}
	if !survivorSession.Alive() || !e.BrowserRunning() {
		t.Fatal("closing one context stopped the surviving browser generation")
	}

	// Both original best-effort close deadlines (1s/2s) must expire while
	// the helper target itself remains healthy and observable.
	select {
	case <-time.After(3 * time.Second):
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	blocked := read(tab)
	if !blocked.Tab || !blocked.Root || blocked.Frames < 2 {
		t.Fatalf("the real cleanup contention was not established: %+v", blocked)
	}
	<-closing.frameRunner.slot
	frameHeld = false
	<-closing.rewriter.slot
	rewriteHeld = false

	retired := false
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		state := read(tab)
		if !state.Tab && !state.Root && state.Frames == 0 {
			retired = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !retired {
		t.Error("closed context helper maps survived after cleanup contention ended")
	}
	live := read(survivor)
	if !live.Tab || !live.Root || live.Frames < 2 {
		t.Fatalf("closed-context cleanup discarded the survivor's helper state: %+v", live)
	}
	if err := survivor.run(chromedp.Func(func(ctx context.Context, client *chromedp.Target) error {
		_, err := evalPageJSON(ctx, client, "document.querySelector('h1').textContent='survivor-after-cleanup';true")
		return err
	})); err != nil {
		t.Fatal("mutate the surviving page", err)
	}
	deadline = time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		batch, err := survivor.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(batch.Events)
		if strings.Contains(string(raw), "survivor-after-cleanup") {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("the surviving recorder stopped publishing after closed-context cleanup")
}
