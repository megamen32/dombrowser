package engine

import (
	"context"
	"testing"
	"time"
)

func TestHelperOwnerCapacityBounds(t *testing.T) {
	limit, err := helperOwnerCapacity(3, 4)
	if err != nil || limit != 3*4+32 {
		t.Fatalf("configured live capacity plus cleanup allowance: %d %v", limit, err)
	}
	for _, shape := range [][2]int{{0, 1}, {1, 0}, {-1, 1}, {1, -1}} {
		if _, err := helperOwnerCapacity(shape[0], shape[1]); err == nil {
			t.Fatalf("nonpositive capacity accepted: %v", shape)
		}
	}
	maxInt := int(^uint(0) >> 1)
	for _, shape := range [][2]int{{maxInt, 1}, {1, maxInt}, {maxInt / 2, 3}, {maxInt, maxInt}, {maxInt - helperOwnerGrace, 1}} {
		limit, err := helperOwnerCapacity(shape[0], shape[1])
		if err != nil || limit != maxInt {
			t.Fatalf("positive extreme capacity must saturate safely: %v -> %d %v", shape, limit, err)
		}
	}
	limit, err = helperOwnerCapacity(maxInt-helperOwnerGrace-1, 1)
	if err != nil || limit != maxInt-1 {
		t.Fatalf("representable capacity was changed by saturation: %d %v", limit, err)
	}
}

func TestHelperOwnerAdmissionWaitsForProducerCompletion(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cleanup := newHelperCleanup(ctx, nil, nil, 2)
	first, err := cleanup.reserve()
	if err != nil {
		t.Fatal(err)
	}
	survivor, err := cleanup.reserve()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cleanup.reserve(); err == nil {
		t.Fatal("admitted an owner beyond the fixed budget")
	}
	if !first.beginWorker() {
		t.Fatal("active owner refused its producer")
	}
	first.close()
	if first.beginWorker() {
		t.Fatal("closed owner admitted work that could recreate helper state")
	}
	if _, err := cleanup.reserve(); err == nil {
		t.Fatal("a closed owner's slot was reused before its producer exited")
	}
	first.endWorker()
	deadline := time.Now().Add(time.Second)
	var replacement *helperOwner
	for time.Now().Before(deadline) {
		replacement, err = cleanup.reserve()
		if err == nil {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if replacement == nil {
		t.Fatal("completed exact cleanup did not release its reserved slot")
	}
	if !survivor.beginWorker() {
		t.Fatal("cleanup evicted or closed the surviving owner")
	}
	survivor.close()
	replacement.close()
	cancel()
	if _, err := cleanup.reserve(); err == nil {
		t.Fatal("a canceled browser generation admitted a new helper owner")
	}
	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		cleanup.mu.Lock()
		remaining := len(cleanup.owners)
		cleanup.mu.Unlock()
		if remaining == 0 {
			survivor.endWorker()
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("canceled generation retained abandoned owner records")
}
