package engine

import (
	"context"
	"os"
	"testing"
	"time"
)

func TestLazyBrowserDoesNotStartBeforeOpen(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN for real-browser integration test")
	}
	e, err := New(context.Background(), chrome, []byte(fixture), 2, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	if e.root != nil {
		t.Fatal("constructing an unused worker started Chromium")
	}
}

func TestBrowserClosesWhenEmptyAndRestarts(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	e, err := New(context.Background(), chrome, []byte(fixture), 2, 2, WithBrowserIdleTimeout(50*time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	e.mu.Lock()
	first := e.root
	e.mu.Unlock()
	if !e.BrowserRunning() {
		t.Fatal("Open did not start browser")
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	until := time.Now().Add(10 * time.Second)
	for e.BrowserRunning() && time.Now().Before(until) {
		time.Sleep(20 * time.Millisecond)
	}
	if e.BrowserRunning() {
		t.Fatal("empty browser was retained")
	}
	other, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	e.mu.Lock()
	second := e.root
	e.mu.Unlock()
	if second == first {
		t.Fatal("reused closed launch")
	}
	next, err := other.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = next.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	if _, err = s.NewTab(); err == nil {
		t.Fatal("old session entered new browser")
	}
	if err = tab.Navigate(FixtureURL); err == nil {
		t.Fatal("old tab accepted navigation")
	}
	if err = other.Close(); err != nil {
		t.Fatal(err)
	}
	e.Close()
	if _, err = e.Open(); err == nil {
		t.Fatal("closed engine restarted")
	}
}
