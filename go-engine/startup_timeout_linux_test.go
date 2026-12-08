package engine

import (
	"context"
	"errors"
	"os"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

func TestTargetStartupTimeoutKeepsDiagnosticsResponsive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN for stalled-target acceptance")
	}
	for _, kind := range []string{"ordinary-tab", "storage-helper"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
			defer cancel()
			e, err := New(ctx, chrome, []byte("<!doctype html><title>Permanent control tab</title>"), 1, 3)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			s, err := e.Open()
			if err != nil {
				t.Fatal(err)
			}
			control, err := s.NewTab()
			if err != nil {
				t.Fatal(err)
			}
			if err = control.Navigate(FixtureURL); err != nil {
				t.Fatal(err)
			}
			process := chromedp.FromContext(e.root).Browser.Process()
			if process == nil {
				t.Fatal("test browser has no owned process")
			}
			if err = process.Signal(syscall.SIGSTOP); err != nil {
				t.Fatal(err)
			}
			defer process.Signal(syscall.SIGCONT)
			resume := time.AfterFunc(timeout+8*time.Second, func() { _ = process.Signal(syscall.SIGCONT) })
			defer resume.Stop()
			started := make(chan struct{})
			done := make(chan error, 1)
			var workRan atomic.Bool
			go func() {
				if kind == "storage-helper" {
					e.mu.Lock()
					defer e.mu.Unlock()
					s.mu.Lock()
					defer s.mu.Unlock()
					close(started)
					done <- s.storagePage(func(context.Context, *chromedp.Target) error { workRan.Store(true); return nil })
				} else {
					close(started)
					tab, err := s.NewTab()
					if err == nil {
						tab.Close()
					}
					done <- err
				}
			}()
			<-started
			type observation struct {
				running bool
				elapsed time.Duration
			}
			observed := make(chan observation, 1)
			go func() {
				start := time.Now()
				running := e.BrowserRunning()
				observed <- observation{running, time.Since(start)}
			}()
			var operationErr error
			timedOut := false
			select {
			case operationErr = <-done:
			case <-time.After(timeout + 3*time.Second):
				timedOut = true
			}
			if err = process.Signal(syscall.SIGCONT); err != nil {
				t.Fatal(err)
			}
			if timedOut {
				select {
				case <-done:
				case <-time.After(8 * time.Second):
					t.Fatal("stalled initializer did not recover after test browser resumed")
				}
				t.Error("first-target initialization exceeded its finite startup deadline")
			} else if operationErr == nil || (!errors.Is(operationErr, context.Canceled) && !errors.Is(operationErr, context.DeadlineExceeded)) {
				t.Errorf("stalled initializer returned %v", operationErr)
			}
			select {
			case sample := <-observed:
				if !sample.running || sample.elapsed > 250*time.Millisecond {
					t.Errorf("BrowserRunning waited behind initialization: %+v", sample)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("BrowserRunning stayed blocked after initialization")
			}
			if kind == "storage-helper" && workRan.Load() {
				t.Error("storage work ran after startup failed")
			}
			// This target was successfully initialized before the same15-second
			// startup deadline elapsed. It must retain its permanent event context.
			value, err := control.Evaluate("6*7")
			if err != nil || value != "42" {
				t.Fatalf("successful target died with startup deadline: %s %v", value, err)
			}
		})
	}
}
