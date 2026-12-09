package main

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

// Only the Chromium launched by this test is suspended. The timed-out disposal
// keeps its engine slot; reaping after Chrome responds again must finish the
// disposal before removing the stage's retry handle.
func TestReapRetriesTimedOutContextDisposal(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	temp := t.TempDir()
	pidFile := filepath.Join(temp, "chrome.pid")
	wrapper := filepath.Join(temp, "chrome")
	t.Setenv("DOM_RECOVERY_CHROME_BIN", chrome)
	t.Setenv("DOM_RECOVERY_CHROME_PID", pidFile)
	if err := os.WriteFile(wrapper, []byte("#!/bin/sh\nprintf '%s\\n' \"$$\" > \"$DOM_RECOVERY_CHROME_PID\"\nexec \"$DOM_RECOVERY_CHROME_BIN\" \"$@\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Second)
	defer cancel()
	e, err := engine.New(ctx, wrapper, []byte("<title>Reap recovery</title>"), 1, 1, engine.WithBrowserIdleTimeout(0))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, preview: true, viewPage: []byte("original viewer"), sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: 1, OwnerLimit: 1}}
	id, st, err := s.createSession(false, engine.FixtureURL)
	if err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	rawPID, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(rawPID)))
	if err != nil || pid <= 1 {
		t.Fatal("invalid PID from owned Chrome wrapper", err)
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		t.Fatal(err)
	}
	if err := process.Signal(syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	defer process.Signal(syscall.SIGCONT)
	resume := time.AfterFunc(45*time.Second, func() { _ = process.Signal(syscall.SIGCONT) })
	defer resume.Stop()
	st.mu.Lock()
	s.expire(id, st)
	st.mu.Unlock()
	s.mu.Lock()
	retained := s.sessions[id] == st
	s.mu.Unlock()
	if !retained || st.closed || st.browser.Alive() {
		t.Fatal("timed-out close did not retain the closing context")
	}
	if _, err := e.Open(); err == nil {
		t.Fatal("unconfirmed disposal released engine admission early")
	}
	res := previewReuseRequest(t, s, id, true)
	if res.Code != http.StatusServiceUnavailable || strings.Contains(res.Body.String(), "viewer_url") || len(res.Result().Cookies()) != 0 {
		t.Errorf("pending disposal returned a reusable preview: HTTP %d", res.Code)
	}
	capacity := s.capacity()
	if s.sessions[id] != st || st.closed || capacity.Sessions != 1 || capacity.AvailableSlots != 0 {
		t.Fatal("preview request released unconfirmed disposal accounting or its retry handle")
	}
	if err := process.Signal(syscall.SIGCONT); err != nil {
		t.Fatal(err)
	}
	s.reapSessions()
	s.mu.Lock()
	retained = s.sessions[id] != nil
	s.mu.Unlock()
	if retained || !st.closed {
		t.Fatal("reaper did not confirm and finish the interrupted close")
	}
	res = previewReuseRequest(t, s, id, false)
	cookies := res.Result().Cookies()
	if res.Code != http.StatusOK || len(cookies) != 1 || cookies[0].Name != cookie || cookies[0].Value == id {
		t.Fatalf("preview did not recover after confirmed disposal: HTTP %d", res.Code)
	}
	replacementID := cookies[0].Value
	replacement := s.sessions[replacementID]
	if replacement == nil || !replacement.browser.Alive() {
		t.Fatal("reaper dropped the retry handle but left engine capacity occupied")
	}
	replacement.mu.Lock()
	s.expire(replacementID, replacement)
	replacement.mu.Unlock()
	until := time.Now().Add(5 * time.Second)
	for e.BrowserRunning() && time.Now().Before(until) {
		time.Sleep(10 * time.Millisecond)
	}
	if e.BrowserRunning() {
		t.Fatal("closed contexts kept the shared Chromium alive")
	}
}
