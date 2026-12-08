package engine

import (
	"fmt"
	"strings"
	"testing"
)

func TestHistoryOversizedEventInvalidates(t *testing.T) {
	var h history
	h.add(`{"type":4,"data":{}}`)
	h.add(`{"type":2,"data":{}}`)
	before := h.read(0, 0)
	h.add(`{"type":3,"data":{"text":"` + strings.Repeat("x", maxHistoryBytes) + `"}}`)
	after := h.read(before.Generation, before.Cursor)
	if after.Ready || !after.Reset || len(after.Events) != 0 {
		t.Fatal("an oversized event must invalidate its generation; silently dropping a mutation corrupts replay")
	}
	h.add(`{"type":2,"data":{}}`)
	recovered := h.read(before.Generation, before.Cursor)
	if !recovered.Ready || !recovered.Reset {
		t.Fatal("a fresh snapshot must recover after an oversized event")
	}
}

func historyJSON(kind, size int) string {
	return fmt.Sprintf(`{"type":%d,"data":{"text":"%s"}}`, kind, strings.Repeat("compact replay data ", size/20))
}

func TestHistoryCompactBatchCursor(t *testing.T) {
	var h history
	want := []string{`{"type":4,"data":{}}`, historyJSON(2, 120_000),
		historyJSON(3, 80_000), historyJSON(3, 80_000), historyJSON(3, 80_000)}
	logical := 0
	for _, raw := range want {
		h.add(raw)
		logical += len(raw)
	}
	stats := h.stats()
	if stats.LogicalBytes != logical || stats.Events != len(want) || stats.StoredBytes >= logical/5 {
		t.Fatalf("history must retain compact payload only: %+v", stats)
	}
	for i, e := range h.events {
		if cap(e.data) != len(e.data) || (i > 0 && !e.compressed) {
			t.Fatalf("entry %d retains a backing buffer or raw duplicate", i)
		}
	}
	status := h.status()
	if !status.Ready || len(status.Events) != 0 || status.Total != len(want) {
		t.Fatalf("status must not decode events: %+v", status)
	}

	first := h.readLimit(0, 0, len(want[0]))
	if !first.Reset || !first.More || first.Cursor != 1 || first.Total != len(want) {
		t.Fatalf("bad metadata batch: %+v", first)
	}
	// A snapshot larger than the requested wire budget must make progress by
	// itself. Its following mutations must remain compressed for the next read.
	second := h.readLimit(first.Generation, first.Cursor, 4096)
	if second.Reset || !second.More || second.Cursor != 2 || len(second.Events) != 1 {
		t.Fatal("oversized indivisible snapshot did not advance exactly once")
	}
	got := append(first.Events, second.Events...)
	next := second.Cursor
	for next < second.Total {
		batch := h.readLimit(second.Generation, next, len(want[2])+1)
		if batch.Reset || batch.Cursor != next+1 || batch.Total != len(want) || len(batch.Events) != 1 {
			t.Fatal("bounded delta cursor skipped or duplicated an event")
		}
		got = append(got, batch.Events...)
		next = batch.Cursor
	}
	if len(got) != len(want) {
		t.Fatalf("got %d events, want %d", len(got), len(want))
	}
	for i := range want {
		if string(got[i]) != want[i] {
			t.Fatalf("event %d did not round-trip", i)
		}
	}
	done := h.readLimit(second.Generation, next, 4096)
	if done.More || done.Reset || len(done.Events) != 0 || done.Cursor != len(want) {
		t.Fatalf("bad empty tail: %+v", done)
	}
	whole := h.read(0, 0)
	if len(whole.Events) != len(want) || whole.More || whole.Cursor != whole.Total {
		t.Fatal("legacy Mirror read lost whole-history behavior")
	}
}

func TestHistoryDecodeOnlyDeliveredBatch(t *testing.T) {
	var h history
	h.add(`{"type":4,"data":{}}`)
	h.add(historyJSON(2, 40_000))
	h.add(historyJSON(3, 40_000))
	initial := h.status()
	// A corrupt entry outside the requested batch must not be touched. Reading
	// it later must invalidate the stream, not advance the cursor past it.
	h.events[2].data[0] = 0
	status := h.status()
	if !status.Ready || status.Total != 3 || len(status.Events) != 0 {
		t.Fatal("metadata read decoded history")
	}
	first := h.readLimit(0, 0, 1)
	snapshot := h.readLimit(first.Generation, first.Cursor, 1)
	if !first.Ready || !snapshot.Ready || len(snapshot.Events) != 1 || snapshot.Cursor != 2 {
		t.Fatal("reader decoded an event outside its requested batch")
	}
	corrupt := h.readLimit(snapshot.Generation, snapshot.Cursor, 1)
	if corrupt.Ready || !corrupt.Reset || len(corrupt.Events) != 0 || corrupt.Generation == initial.Generation {
		t.Fatal("corrupt event must invalidate generation without advancing")
	}
	h.add(historyJSON(2, 10_000))
	recovered := h.read(initial.Generation, initial.Total)
	if !recovered.Ready || !recovered.Reset || len(recovered.Events) != 2 {
		t.Fatal("stream did not recover from a fresh snapshot")
	}
}

func TestHistoryLogicalLimitSurvivesCompression(t *testing.T) {
	var h history
	h.add(`{"type":4,"data":{}}`)
	h.add(historyJSON(2, maxHistoryBytes/2))
	before := h.status()
	if !before.Ready || h.stats().StoredBytes > 100_000 {
		t.Fatal("large repetitive snapshot was not compacted")
	}
	h.add(historyJSON(3, maxHistoryBytes/2+100))
	after := h.read(before.Generation, before.Total)
	if after.Ready || !after.Reset || len(after.Events) != 0 || h.stats().LogicalBytes != 0 {
		t.Fatal("compression must not enlarge the logical replay limit")
	}
}

func TestHistoryCloseReleasesAndRejectsLateEvents(t *testing.T) {
	var h history
	h.add(`{"type":4,"data":{}}`)
	h.add(historyJSON(2, 80_000))
	before := h.status()
	signal := h.changed
	h.close()
	select {
	case <-signal:
	default:
		t.Fatal("close did not notify waiting readers")
	}
	h.add(`{"type":4,"data":{}}`)
	h.add(historyJSON(2, 80_000))
	h.add(historyJSON(3, 80_000))
	h.drop()
	h.close()
	after := h.status()
	stats := h.stats()
	if after.Ready || after.Generation != before.Generation+1 || after.Total != 0 ||
		stats.Events != 0 || stats.StoredBytes != 0 || stats.LogicalBytes != 0 || h.meta.data != nil {
		t.Fatalf("closed history retained data or accepted late events: %+v / %+v", after, stats)
	}
}
