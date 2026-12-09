package engine

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// A successful disposal may lose its response. A retry then gets "context not
// found"; confirmed absence must release the accounting, without guessing from
// arbitrary CDP error strings.
func TestCloseReconcilesAlreadyDisposedContext(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	e, err := New(ctx, chrome, []byte("<title>Disposal recovery</title>"), 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	browser := chromedp.FromContext(e.root).Browser
	if _, err := cdp.Call(ctx, browser, target.DisposeBrowserContext, target.DisposeBrowserContextParams{BrowserContextID: s.id}); err != nil {
		t.Fatal("simulate completed disposal", err)
	}
	if err := s.Close(); err != nil {
		t.Fatal("confirmed absence must make a repeated close succeed", err)
	}
	e.mu.Lock()
	count := len(e.sessions)
	e.mu.Unlock()
	if count != 0 {
		t.Fatalf("disposed context still consumes capacity: %d", count)
	}
	replacement, err := e.Open()
	if err != nil {
		t.Fatal("released context capacity could not be reused", err)
	}
	if err := replacement.Close(); err != nil {
		t.Fatal(err)
	}
}
