package engine

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"os"
	"sync"
	"testing"
	"time"
)

func TestStorageMixedContentPartitionValidation(t *testing.T) {
	for _, tc := range []struct {
		name, top, leaf string
		valid           bool
	}{
		{"http_leaf_under_https", "https://example.com", "http://root.example.com", false},
		{"http_same_site", "http://example.com", "http://root.example.com", true},
		{"https_same_site", "https://example.com", "https://root.example.com", true},
		{"secure_leaf_under_http", "http://example.com", "https://root.example.com", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state := StorageState{StorageVersion: StorageTransferVersion, Origins: []StorageOrigin{{Origin: tc.leaf, Partition: &StoragePartition{TopLevelSite: tc.top, HasCrossSiteAncestor: true}, LocalStorage: []StorageEntry{{Name: "kept", Value: "original"}}}}}
			err := ValidateStorageState(state, true)
			if (err == nil) != tc.valid {
				t.Fatalf("native partition representability: valid=%v error=%v", tc.valid, err)
			}
		})
	}
}
func TestLegacyStorageRejectsNormalizedDuplicates(t *testing.T) {
	for _, scheme := range []string{"http", "https"} {
		port := "80"
		if scheme == "https" {
			port = "443"
		}
		state := StorageState{Origins: []StorageOrigin{
			{Origin: scheme + "://example.com", LocalStorage: []StorageEntry{{Name: "key", Value: "first"}}},
			{Origin: scheme + "://example.com:" + port, LocalStorage: []StorageEntry{{Name: "key", Value: "second"}}},
		}}
		if err := ValidateStorageState(state, true); err == nil {
			t.Fatalf("%s legacy default-port aliases silently accepted conflicting scopes", scheme)
		}
	}
}

func importDeadlineEngine(t *testing.T) (*Engine, *map[string]time.Time, *sync.Mutex) {
	t.Helper()
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	e, err := New(ctx, chrome, []byte(fixture), 1, 1, WithPublicWeb())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	mu := &sync.Mutex{}
	deadlines := map[string]time.Time{}
	e.webProxy.lookup = func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		if host != "one.example.com." && host != "two.example.net." {
			return nil, errProtected
		}
		deadline, ok := ctx.Deadline()
		if !ok {
			return nil, errProtected
		}
		// Browser proxy lookups inherit the HTTP server request context.
		// Record only import validation, whose context belongs to the engine.
		if ctx.Value(http.ServerContextKey) == nil {
			mu.Lock()
			deadlines[host] = deadline
			mu.Unlock()
		}
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	// Storage helpers fulfill all documents locally. A speculative browser
	// preconnect must neither reach the public network nor change the proof.
	e.webProxy.dialTCP = func(context.Context, string, string) (net.Conn, error) {
		return nil, errProtected
	}
	return e, &deadlines, mu
}
func TestLegacyStorageDefaultPortImportLive(t *testing.T) {
	e, _, _ := importDeadlineEngine(t)
	state := StorageState{Origins: []StorageOrigin{{Origin: "https://one.example.com:443", LocalStorage: []StorageEntry{{Name: "legacy", Value: "preserved"}}}}}
	if err := ValidateStorageState(state, true); err != nil {
		t.Fatal("valid legacy profile rejected before import", err)
	}
	s, err := e.OpenWithState(true, &state, nil)
	if err != nil {
		t.Fatal("valid legacy default-port profile could not reopen", err)
	}
	defer s.Close()
	exported, err := s.StorageState()
	if err != nil {
		t.Fatal(err)
	}
	if len(exported.Origins) != 1 || exported.Origins[0].Origin != "https://one.example.com" || len(exported.Origins[0].LocalStorage) != 1 || exported.Origins[0].LocalStorage[0].Value != "preserved" {
		t.Fatal("native canonical scope lost legacy localStorage")
	}
	if state.Origins[0].Origin != "https://one.example.com:443" {
		t.Fatal("legacy normalization mutated the caller's saved state")
	}
}
func TestStorageImportResolvesEachOriginWithFreshBudgetLive(t *testing.T) {
	e, deadlines, mu := importDeadlineEngine(t)
	state := StorageState{Origins: []StorageOrigin{
		{Origin: "https://one.example.com", LocalStorage: []StorageEntry{{Name: "first", Value: "preserved"}}},
		{Origin: "https://two.example.net", LocalStorage: []StorageEntry{{Name: "second", Value: "preserved"}}},
	}}
	s, err := e.OpenWithState(true, &state, nil)
	if err != nil {
		t.Fatal("two native scope imports failed", err)
	}
	defer s.Close()
	mu.Lock()
	first, second := (*deadlines)["one.example.com."], (*deadlines)["two.example.net."]
	mu.Unlock()
	if first.IsZero() || second.IsZero() {
		t.Fatal("both protected hostname lookups were not observed")
	}
	if !second.After(first) {
		t.Fatal("second origin inherited the cookie/first-origin deadline after a completed native scope restore")
	}
	exported, err := s.StorageState()
	if err != nil || len(exported.Origins) != 2 {
		t.Fatal("completed scope imports lost data", err)
	}
}
