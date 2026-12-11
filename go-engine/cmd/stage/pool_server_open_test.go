package main

import (
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func TestPoolStatusAdvertisesOrdinaryServerLauncher(t *testing.T) {
	env := map[string]string{"DOM_MIRROR_ROUTE_ID": "server-m", "DOM_POOL_SECRET_FILE": "test.pool"}
	cfg, err := poolConfigFromEnv(func(k string) string { return env[k] }, func(string) ([]byte, error) {
		return []byte(strings.Repeat("s", 32)), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/internal/pool/status", nil)
	r.Header.Set("Authorization", "Pool "+strings.Repeat("s", 32))
	w := httptest.NewRecorder()
	if !cfg.serveStatus(w, r, func() engine.BrowserCapacity { return engine.BrowserCapacity{} }) {
		t.Fatal("pool status route unavailable")
	}
	var got map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["serverOpenVersion"] != float64(1) || !reflect.DeepEqual(got["allowedModes"], []any{"scramjet", "dom", "pixels"}) {
		t.Fatal("pool status must advertise the ordinary launcher and actual default mode policy")
	}
}
