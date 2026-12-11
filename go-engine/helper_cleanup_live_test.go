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
// when a cleanup slot times out and another context keeps Chrome alive.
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

	_, err = closing.frameRunner.invoke(ctx, "(function(key){const original=releaseFrameTab;globalThis.__closedHelperRetryProbe={original,calls:0};releaseFrameTab=function(...a){if(a[0]===key)globalThis.__closedHelperRetryProbe.calls++;return original(...a)};return 'ready'})", tab.frameTabKey())
	if err != nil {
		t.Fatal("install exact closed-owner release observation", err)
	}
	defer func() {
		restoreCtx, restoreCancel := context.WithTimeout(context.Background(), time.Second)
		defer restoreCancel()
		_, _ = survivorSession.frameRunner.invoke(restoreCtx, "(function(){const p=globalThis.__closedHelperRetryProbe;if(p){releaseFrameTab=p.original;delete globalThis.__closedHelperRetryProbe}return 'restored'})")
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

	// A second exact frame-tab release proves the first whole-owner
	// attempt completed unsuccessfully while the real rewrite slot stayed
	// unavailable. The frame helper itself remains responsive throughout.
	retried := false
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		raw, err := survivorSession.frameRunner.invoke(ctx, "(function(){return String(globalThis.__closedHelperRetryProbe.calls)})")
		if err != nil {
			t.Fatal("observe closed-owner retry", err)
		}
		var calls int
		if err := json.Unmarshal([]byte(raw), &calls); err != nil {
			t.Fatal(err)
		}
		if calls >= 2 {
			retried = true
			t.Logf("observed %d exact closed-tab helper releases with the rewrite slot still held", calls)
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !retried {
		t.Fatal("closed-owner cleanup never retried after the blocked rewrite phase")
	}
	blocked := read(tab)
	if blocked.Tab || !blocked.Root || blocked.Frames < 2 {
		t.Fatalf("frame release or actual rewrite contention was not established: %+v", blocked)
	}
	<-closing.rewriter.slot
	rewriteHeld = false

	retired := false
	deadline = time.Now().Add(5 * time.Second)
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

// Each real whole-owner cleanup phase fits its own deadline. Their combined
// duration may exceed one phase's limit without permanently retaining the
// closed owner's admission slot.
func TestClosedTabHelperCleanupHasIndependentDeadlines(t *testing.T) {
	closing, tab := controlledFrameTab(t)
	e := closing.engine
	e.mu.Lock()
	e.maxSessions = 2
	e.mu.Unlock()
	cleanup := closing.helperCleanup
	cleanup.mu.Lock()
	cleanup.limit = 2
	cleanup.mu.Unlock()
	survivorSession, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	survivor, err := survivorSession.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err := survivor.Navigate("https://root.example.com/"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_, err = closing.frameRunner.invoke(ctx, "(function(tab,key){const p={frame:releaseFrameTab,index:releaseRewriteIndex,prefix:releaseRewritePrefix,frames:0,indices:0,prefixes:0};globalThis.__ownerDeadlineProbe=p;const delay=()=>{const end=performance.now()+800;while(performance.now()<end){}};releaseFrameTab=function(...a){if(a[0]===tab){delay();const v=p.frame(...a);p.frames++;return v}return p.frame(...a)};releaseRewriteIndex=function(...a){if(a[0]===key){delay();const v=p.index(...a);p.indices++;return v}return p.index(...a)};releaseRewritePrefix=function(...a){if(a[0]===key+':'){delay();const v=p.prefix(...a);p.prefixes++;return v}return p.prefix(...a)};return 'ready'})", tab.frameTabKey(), tab.helperResourceKey())
	if err != nil {
		t.Fatal("install bounded whole-owner helper phases", err)
	}
	defer func() {
		restoreCtx, restoreCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer restoreCancel()
		_, _ = survivorSession.frameRunner.invoke(restoreCtx, "(function(){const p=globalThis.__ownerDeadlineProbe;if(p){releaseFrameTab=p.frame;releaseRewriteIndex=p.index;releaseRewritePrefix=p.prefix;delete globalThis.__ownerDeadlineProbe}return 'restored'})")
	}()
	if err := closing.Close(); err != nil {
		t.Fatal(err)
	}
	retired := false
	deadline := time.Now().Add(7 * time.Second)
	for time.Now().Before(deadline) {
		cleanup.mu.Lock()
		_, retained := cleanup.owners[tab.helperOwner]
		remaining := len(cleanup.owners)
		cleanup.mu.Unlock()
		if !retained && remaining == 1 {
			retired = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	readCtx, readCancel := context.WithTimeout(survivorSession.root, 3*time.Second)
	raw, err := chromedp.Run(readCtx, chromedp.Evaluate[string]("JSON.stringify({frames:globalThis.__ownerDeadlineProbe.frames,indices:globalThis.__ownerDeadlineProbe.indices,prefixes:globalThis.__ownerDeadlineProbe.prefixes})"))
	readCancel()
	if err != nil {
		t.Fatal("observe completed whole-owner phases", err)
	}
	var phases struct{ Frames, Indices, Prefixes int }
	if err := json.Unmarshal([]byte(raw), &phases); err != nil || phases.Frames == 0 || phases.Indices == 0 || phases.Prefixes == 0 {
		t.Fatal("all three real bounded helper phases did not complete", err, raw)
	}
	if !retired {
		t.Fatalf("healthy bounded helper phases retained closed-owner admission: frames=%d indices=%d prefixes=%d", phases.Frames, phases.Indices, phases.Prefixes)
	}
	t.Logf("closed owner retired after three independently bounded 800ms phases: %+v", phases)
	replacement, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := replacement.NewTab(); err != nil {
		t.Fatal("confirmed helper cleanup did not restore real tab admission", err)
	}
	text, err := survivor.PageText()
	if err != nil || !strings.Contains(text, "Root public page") || !survivorSession.Alive() {
		t.Fatal("closed-owner cleanup disturbed the surviving page", err)
	}
}
