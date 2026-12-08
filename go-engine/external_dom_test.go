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
	if err := chromedp.Listen(tab.ctx, func(ev any) {
		p, ok := ev.(*runtime.EventBindingCalled)
		if !ok || p.Name != mirrorBinding {
			return
		}
		var head struct {
			Type int `json:"type"`
		}
		if json.Unmarshal([]byte(p.Payload), &head) != nil {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if head.Type == 4 {
			meta = p.Payload
		}
		if head.Type == 2 {
			raw = p.Payload
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate("https://www.iana.org/domains/reserved"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)
	mu.Lock()
	snapshot, metadata := raw, meta
	mu.Unlock()
	t.Log("snapshot bytes", len(snapshot), "metadata bytes", len(metadata))
	if snapshot == "" {
		t.Fatal("no raw snapshot")
	}
	rewriter := e.rewriter
	started := time.Now()
	out, err := rewriter.rewrite(context.Background(), snapshot, "https://www.iana.org/domains/reserved", tab.resourcePrefix(), "diagnostic", true)
	t.Logf("rewrite time %s output bytes %d error %T %v", time.Since(started), len(out), err, err)
	b, err := tab.Mirror(0, 0)
	t.Logf("history ready %v generation %d count %d err %v", b.Ready, b.Generation, b.Cursor, err)
	if err != nil || !b.Ready {
		t.Fatal("public DOM did not become ready")
	}
	if len(out) == 0 {
		t.Fatal("empty public DOM transformation")
	}
}
