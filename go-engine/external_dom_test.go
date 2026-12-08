package engine

import (
	"context"
	"encoding/json"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

func TestExternalDOMLive(t *testing.T) {
	if os.Getenv("PUBLIC_WEB_TEST") != "1" {
		t.Skip("opt in")
	}
	rr, err := os.ReadFile(os.Getenv("RRWEB_BUNDLE"))
	if err != nil {
		t.Fatal(err)
	}
	rw := generatedRewriter(t)
	e, err := New(context.Background(), os.Getenv("CHROME_BIN"), []byte("<title>demo</title>"), 1, 1, WithPublicWeb(), WithRecorder(rr), WithResourceRewrite(rw, ""))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var raw, meta string
	ready := make(chan struct{}, 1)
	if err := chromedp.Listen(tab.ctx, func(ev any) {
		p, ok := ev.(*runtime.EventBindingCalled)
		if !ok || p.Name != mirrorBinding {
			return
		}
		// The binding carries a source-document token alongside the original
		// rrweb event. Context handshakes are not replay events.
		var packet struct {
			Event json.RawMessage `json:"event"`
			Token string          `json:"token"`
		}
		if json.Unmarshal([]byte(p.Payload), &packet) != nil || packet.Token == "" || len(packet.Event) == 0 {
			return
		}
		var head struct {
			Type int `json:"type"`
		}
		if json.Unmarshal(packet.Event, &head) != nil {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if head.Type == 4 {
			meta = string(packet.Event)
		}
		if head.Type == 2 {
			raw = string(packet.Event)
			select {
			case ready <- struct{}{}:
			default:
			}
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate("https://www.iana.org/domains/reserved"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ready:
	case <-time.After(10 * time.Second):
		t.Fatal("no original rrweb snapshot in source-document envelope")
	}
	mu.Lock()
	snapshot, metadata := raw, meta
	mu.Unlock()
	t.Log("snapshot bytes", len(snapshot), "metadata bytes", len(metadata))
	if snapshot == "" || metadata == "" {
		t.Fatal("missing original rrweb snapshot or metadata")
	}
	rewriter := e.rewriter
	started := time.Now()
	out, err := rewriter.rewrite(context.Background(), snapshot, "https://www.iana.org/domains/reserved", tab.resourcePrefix(), "diagnostic", true)
	t.Logf("rewrite time %s output bytes %d error %T %v", time.Since(started), len(out), err, err)
	if err != nil {
		t.Fatal(err)
	}
	b, err := tab.Mirror(0, 0)
	t.Logf("history ready %v generation %d count %d err %v", b.Ready, b.Generation, b.Cursor, err)
	if err != nil || !b.Ready {
		t.Fatal("public DOM did not become ready")
	}
	if len(out) == 0 {
		t.Fatal("empty public DOM transformation")
	}
}
