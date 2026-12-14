package main

import (
	"fmt"
	"testing"
	"time"
)

func TestClientOpenAdmissionExpiredIdentityKeepsTombstone(t *testing.T) {
	cutoff := time.UnixMilli(1796900000000)
	id := fmt.Sprintf("op-%013d-11111111-2222-4333-8444-555555555555", cutoff.Add(-12*time.Hour).UnixMilli())
	op := &clientOpenOperation{id: id, expires: cutoff, ready: true, aborted: true}
	s := &stage{clientOpens: map[string]*clientOpenOperation{id: op}, clientOpenTerminals: map[string]clientOpenTerminal{id: {state: "aborted"}}}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, code, err := s.admitClientOpenLocked(id, cutoff); code != 410 || err == nil {
		t.Fatalf("identity at its original deadline was admitted: status=%d error=%v", code, err)
	}
	if s.clientOpens[id] != op || s.clientOpenTerminals[id].state != "aborted" {
		t.Fatal("expired request erased its original no-replay tombstone before rejection")
	}
}

func TestClientOpenAdmissionUsesSingleCutoff(t *testing.T) {
	cutoff := time.UnixMilli(1796900000000)
	id := fmt.Sprintf("op-%013d-11111111-2222-4333-8444-555555555555", cutoff.Add(-12*time.Hour+time.Millisecond).UnixMilli())
	current := &clientOpenOperation{id: id, expires: cutoff.Add(time.Millisecond), ready: true, aborted: true}
	old := &clientOpenOperation{id: "older", expires: cutoff}
	s := &stage{clientOpens: map[string]*clientOpenOperation{id: current, old.id: old}, clientOpenTerminals: map[string]clientOpenTerminal{id: {state: "aborted"}, old.id: {state: "aborted"}}}
	s.mu.Lock()
	defer s.mu.Unlock()
	expires, code, err := s.admitClientOpenLocked(id, cutoff)
	if err != nil || code != 0 || !expires.Equal(current.expires) {
		t.Fatalf("valid identity changed its original deadline: expiry=%v status=%d error=%v", expires, code, err)
	}
	if s.clientOpens[id] != current || s.clientOpenTerminals[id].state != "aborted" {
		t.Fatal("admission and pruning used different cutoffs and forgot the current operation")
	}
	if s.clientOpens[old.id] != nil {
		t.Fatal("expired unrelated operation retained beyond the common cutoff")
	}
	if _, present := s.clientOpenTerminals[old.id]; present {
		t.Fatal("pruning left unrelated expired terminal metadata")
	}
}
