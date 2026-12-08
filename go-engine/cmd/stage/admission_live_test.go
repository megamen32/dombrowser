package main

import (
	"context"
	"os"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func TestCapacityResponsiveDuringBrowserOpen(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	e, err := engine.New(context.Background(), chrome, []byte(`<!doctype html><script>const stop=Date.now()+2500;while(Date.now()<stop){}</script><p>Ready</p>`), 2, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, admission: engine.AdmissionConfig{SessionLimit: 2, OwnerLimit: 1}}
	done := make(chan error, 1)
	go func() { _, _, err := s.createSession(true, engine.FixtureURL); done <- err }()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		s.mu.Lock()
		pending := s.pending
		s.mu.Unlock()
		if pending > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	start := time.Now()
	capacity := s.capacity()
	if time.Since(start) > 250*time.Millisecond {
		t.Fatal("pool status blocked behind navigation")
	}
	if capacity.AvailableSlots != 1 {
		t.Fatalf("pending admission was not reserved: %+v", capacity)
	}
	if capacity.MCPAvailableSlots == nil || *capacity.MCPAvailableSlots != 0 {
		t.Fatal("pending MCP owner slot was not advertised separately", capacity)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.createSession(true, engine.FixtureURL); err == nil {
		t.Fatal("MCP owner limit ignored")
	}
	if _, _, err := s.createSession(false, engine.FixtureURL); err != nil {
		t.Fatal("MCP owner consumed independent client slots", err)
	}
	if _, _, err := s.createSession(false, engine.FixtureURL); err == nil {
		t.Fatal("shared session limit ignored")
	}
	s.shutdownSessions()
}
