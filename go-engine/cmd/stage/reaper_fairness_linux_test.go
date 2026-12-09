package main

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

// Separate test-owned browsers let us hold two disposal responses indefinitely
// while the expiry/profile consumers keep a responsive CDP connection. They
// exercise the stage scheduler with real handles, deadlines and admission.
func TestReapPendingDisposalsDoNotStarveExpiry(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	t.Setenv("DOM_REAPER_CHROME_BIN", chrome)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	t.Cleanup(cancel)
	newSession := func(limit int) (*engine.Engine, *session, *os.Process) {
		t.Helper()
		wrapper := filepath.Join(t.TempDir(), "chrome")
		script := "#!/bin/sh\nprintf '%s\\n' \"$$\" > \"$0.pid\"\nexec \"$DOM_REAPER_CHROME_BIN\" \"$@\"\n"
		if err := os.WriteFile(wrapper, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
		e, err := engine.New(ctx, wrapper, []byte("<title>Reaper</title><p>reaper retained</p>"), limit, 1, engine.WithBrowserIdleTimeout(time.Minute))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(e.Close)
		owner := &stage{engine: e, sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: limit, OwnerLimit: limit}}
		_, st, err := owner.createSession(false, engine.FixtureURL)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(wrapper + ".pid")
		if err != nil {
			t.Fatal(err)
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || pid <= 1 {
			t.Fatal("invalid PID from owned Chrome wrapper", err)
		}
		process, err := os.FindProcess(pid)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = process.Signal(syscall.SIGCONT) })
		return e, st, process
	}
	firstEngine, first, firstChrome := newSession(1)
	secondEngine, second, secondChrome := newSession(1)
	healthyEngine, healthy, _ := newSession(2)
	s := &stage{
		engine: healthyEngine, sessions: map[string]*session{"a": first, "b": second, "healthy": healthy},
		admission: engine.AdmissionConfig{SessionLimit: 4, OwnerLimit: 4}, idleTimeout: time.Minute,
	}
	profileID, profile, err := s.createSession(false, engine.FixtureURL)
	if err != nil {
		t.Fatal(err)
	}
	// A refused checkpoint must keep its live browser even while other expired
	// sessions and pending disposals are being processed.
	profile.profile = "unsaved"
	profile.profileScope = "demo"
	profile.last = time.Now().Add(-2 * time.Minute)
	healthy.last = time.Now().Add(-2 * time.Minute)
	resume := func() {
		_ = firstChrome.Signal(syscall.SIGCONT)
		_ = secondChrome.Signal(syscall.SIGCONT)
	}
	t.Cleanup(resume)
	guard := time.AfterFunc(70*time.Second, resume)
	t.Cleanup(func() { guard.Stop() })
	for _, process := range []*os.Process{firstChrome, secondChrome} {
		if err := process.Signal(syscall.SIGSTOP); err != nil {
			t.Fatal(err)
		}
	}
	closed := make(chan error, 2)
	for _, st := range []*session{first, second} {
		go func(st *session) { closed <- st.browser.Close() }(st)
	}
	for range 2 {
		if err := <-closed; err == nil {
			t.Fatal("suspended Chrome unexpectedly confirmed disposal")
		}
	}
	if first.browser.Alive() || second.browser.Alive() {
		t.Fatal("timed-out disposals did not become pending handles")
	}
	startPass := func() <-chan struct{} {
		t.Helper()
		done := make(chan struct{})
		go func() {
			s.reapSessions()
			close(done)
		}()
		t.Cleanup(func() {
			resume()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Error("reaper did not finish after its owned browsers resumed")
			}
		})
		return done
	}
	waitPass := func(done <-chan struct{}, limit time.Duration) {
		t.Helper()
		select {
		case <-done:
		case <-time.After(limit):
			t.Fatal("one reaper pass waited for more than one pending-disposal deadline")
		}
	}
	contains := func(id string, st *session) bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.sessions[id] == st
	}
	assertProfileRetained := func() {
		t.Helper()
		if !contains(profileID, profile) || profile.closed || !profile.browser.Alive() {
			t.Fatal("failed profile checkpoint lost the live browser or retry handle")
		}
		text, err := profile.tabs[profile.active].PageText()
		if err != nil || !strings.Contains(text, "reaper retained") {
			t.Fatalf("retained profile is unusable: %q, %v", text, err)
		}
	}
	assertCharged := func(e *engine.Engine) {
		t.Helper()
		if extra, err := e.Open(); err == nil {
			_ = extra.Close()
			t.Fatal("unconfirmed disposal released engine admission")
		}
	}

	started := time.Now()
	pass := startPass()
	deadline := time.Now().Add(3 * time.Second)
	for contains("healthy", healthy) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if contains("healthy", healthy) {
		t.Fatal("pending disposals delayed unrelated healthy expiry")
	}
	t.Logf("healthy expiry completed after %v with two Chromium disposal responses blocked", time.Since(started))
	waitPass(pass, 18*time.Second)
	if time.Since(started) > 20*time.Second {
		t.Fatal("pending-disposal deadlines accumulated in one reaper pass")
	}
	if !contains("a", first) || !contains("b", second) || first.closed || second.closed {
		t.Fatal("unconfirmed pending handle was dropped")
	}
	if got := s.capacity(); got.Sessions != 3 || got.AvailableSlots != 1 {
		t.Fatalf("pending disposal accounting changed: %+v", got)
	}
	assertCharged(firstEngine)
	assertCharged(secondEngine)
	assertProfileRetained()

	// The first pending context stays unresponsive. A stable round-robin must
	// now visit the second handle, rather than retrying the first again.
	if err := secondChrome.Signal(syscall.SIGCONT); err != nil {
		t.Fatal(err)
	}
	started = time.Now()
	pass = startPass()
	deadline = time.Now().Add(3 * time.Second)
	for contains("b", second) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if contains("b", second) {
		t.Fatal("pending cursor retried the blocked first handle before the responsive second")
	}
	t.Logf("responsive pending handle recovered after %v while the first remained blocked", time.Since(started))
	waitPass(pass, 18*time.Second)
	if contains("b", second) || !second.closed || !contains("a", first) || first.closed {
		t.Fatal("next pass did not fairly recover the responsive pending handle")
	}
	assertCharged(firstEngine)
	assertProfileRetained()
	if err := firstChrome.Signal(syscall.SIGCONT); err != nil {
		t.Fatal(err)
	}
	waitPass(startPass(), 3*time.Second)
	if contains("a", first) || !first.closed {
		t.Fatal("reaper did not wrap around to the remaining pending handle")
	}

	// Recovered capacity is usable; subsequent passes cannot dispose a fresh
	// context through a stale stage entry.
	for _, e := range []*engine.Engine{firstEngine, secondEngine} {
		replacement, err := e.Open()
		if err != nil {
			t.Fatal("confirmed disposal did not restore admission", err)
		}
		defer replacement.Close()
		waitPass(startPass(), 3*time.Second)
		if !replacement.Alive() {
			t.Fatal("a stale pending entry closed the replacement context")
		}
	}
	assertProfileRetained()
	s.shutdownSessions()
	assertProfileRetained()
	if _, _, err := s.createSession(false, engine.FixtureURL); err == nil {
		t.Fatal("shutdown admitted a new session")
	}
	profile.mu.Lock()
	profile.profile = ""
	profile.mu.Unlock()
	s.shutdownSessions()
	s.shutdownSessions()
	if got := s.capacity(); got.Sessions != 0 || got.AvailableSlots != 4 {
		t.Fatalf("shutdown left a context charged after confirmed disposal: %+v", got)
	}
}

func TestReapRetiresDeadBrowserBatch(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte("<title>Dead browser batch</title>"), 3, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: 3, OwnerLimit: 3}}
	handles := make([]*session, 0, 3)
	for range 3 {
		_, st, err := s.createSession(false, engine.FixtureURL)
		if err != nil {
			t.Fatal(err)
		}
		handles = append(handles, st)
	}
	// Complete browser shutdown before measuring fast confirmations. Root
	// cancellation alone may still be waiting for target/process teardown.
	// Dead records must not cost one 30-second tick apiece after that finishes.
	cancel()
	e.Close()
	for _, st := range handles {
		if st.browser.Alive() {
			t.Fatal("canceled browser root still reports a live context")
		}
	}
	started := time.Now()
	s.reapSessions()
	if got := s.capacity(); got.Sessions != 0 || got.AvailableSlots != 3 {
		t.Fatalf("dead browser contexts were not retired together: %+v", got)
	}
	for _, st := range handles {
		if !st.closed {
			t.Fatal("dead browser stage handle was dropped before confirmation")
		}
	}
	if time.Since(started) > 2*time.Second {
		t.Fatal("confirmed-dead browser cleanup waited for a CDP deadline")
	}
	t.Logf("all three dead-browser contexts retired after %v", time.Since(started))
}
