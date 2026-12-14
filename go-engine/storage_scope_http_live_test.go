package engine

import (
	"context"
	"os"
	"testing"

	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

// A public HTTP A -> B -> A document has the same ancestor-bit storage
// partition as its HTTPS counterpart. The trusted local helper must preserve
// the leaf scheme; an HTTPS middle frame would block this legitimate leaf.
func TestStorageScopeHTTPAncestorBridgeLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	e, err := New(context.Background(), chrome, []byte(fixture), 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	scope := StorageOrigin{
		Origin:    "http://root.example.com",
		Partition: &StoragePartition{TopLevelSite: "http://example.com", HasCrossSiteAncestor: true},
		nativeKey: "http://root.example.com/^31",
	}
	for _, write := range []bool{true, false} {
		s.mu.Lock()
		err = s.withStorageScope(scope, func(ctx context.Context, c *chromedp.Target, execution runtime.ExecutionContextID) error {
			expression := "localStorage.getItem('http-partition-proof') === 'preserved'"
			if write {
				expression = "(localStorage.setItem('http-partition-proof','preserved'), true)"
			}
			raw, err := storageEval(ctx, c, expression, execution)
			if err == nil && string(raw) != "true" {
				t.Errorf("HTTP native partition did not preserve its value: %s", raw)
			}
			return err
		})
		s.mu.Unlock()
		if err != nil {
			t.Fatal("HTTP same-site cross-ancestor native scope", err)
		}
	}
}
