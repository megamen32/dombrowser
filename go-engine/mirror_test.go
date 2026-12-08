package engine

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHistoryBound(t *testing.T) {
	var h history
	h.add(`{"type":4,"data":{}}`)
	h.add(`{"type":2,"data":{}}`)
	b := h.read(0, 0)
	if !b.Ready || !b.Reset || len(b.Events) != 2 {
		t.Fatalf("bad initial batch: %+v", b)
	}
	h.add(`{"type":3,"data":{"x":1}}`)
	d := h.read(b.Generation, b.Cursor)
	if d.Reset || len(d.Events) != 1 {
		t.Fatalf("bad delta: %+v", d)
	}
	for i := 0; i < maxHistoryEvents; i++ {
		h.add(`{"type":3,"data":{}}`)
	}
	if b = h.read(d.Generation, d.Cursor); b.Ready || len(b.Events) != 0 {
		t.Fatal("unbounded history")
	}
	h.add(`{"type":2,"data":{}}`)
	if b = h.read(d.Generation, d.Cursor); !b.Ready || !b.Reset || len(b.Events) != 2 {
		t.Fatal("no recovery")
	}
}
func TestRRWebRealChrome(t *testing.T) {
	chrome, bundlePath := os.Getenv("CHROME_BIN"), os.Getenv("RRWEB_BUNDLE")
	if chrome == "" || bundlePath == "" {
		t.Skip("set CHROME_BIN and RRWEB_BUNDLE")
	}
	bundle, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Fatal(err)
	}
	html, err := os.ReadFile(filepath.Join("..", "engine", "fixture.html"))
	if err != nil {
		t.Fatal(err)
	}
	next, err := os.ReadFile(filepath.Join("..", "engine", "next.html"))
	if err != nil {
		t.Fatal(err)
	}
	e, err := New(context.Background(), chrome, html, 1, 2, WithRecorder(bundle), WithNextFixture(next))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	wait := func(g uint64, c int, check func(MirrorBatch) bool) MirrorBatch {
		t.Helper()
		until := time.Now().Add(8 * time.Second)
		for time.Now().Before(until) {
			b, err := tab.Mirror(g, c)
			if err != nil {
				t.Fatal(err)
			}
			if check(b) {
				return b
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatal("rrweb event timeout")
		return MirrorBatch{}
	}
	b := wait(0, 0, func(b MirrorBatch) bool { return b.Ready && len(b.Events) >= 2 })
	if err = tab.Click("#search"); err != nil {
		t.Fatal(err)
	}
	if err = tab.InsertText("Go migration"); err != nil {
		t.Fatal(err)
	}
	if err = tab.Click("#run"); err != nil {
		t.Fatal(err)
	}
	wait(b.Generation, b.Cursor, func(batch MirrorBatch) bool {
		for _, e := range batch.Events {
			if strings.Contains(string(e), "Go migration") {
				return true
			}
		}
		return false
	})
	if err = tab.Navigate(NextURL); err != nil {
		t.Fatal(err)
	}
	wait(b.Generation, b.Cursor, func(batch MirrorBatch) bool { return batch.Ready && batch.Reset && batch.Generation != b.Generation })
}
