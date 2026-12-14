package engine

import (
	"net/http"
	"strings"
	"testing"

	"github.com/chromedp/cdproto/target"
)

func TestBezBridgeScope(t *testing.T) {
	const host = "127.0.0.1:17869"
	for _, tc := range []struct{ raw, want string }{
		{"ws://" + host + "/bridge", host}, {"ws://" + host + "/mcp", ""}, {"ws://localhost:17869/bridge", ""}, {"wss://example.org/bridge", ""}, {"ws://127.0.0.1/bridge", ""},
	} {
		if got := localBezBridge([]byte(`{"serverUrl":"` + tc.raw + `"}`)); got != tc.want {
			t.Fatal(tc.raw, got)
		}
	}
	origin := strings.TrimSuffix(bezBrowserOrigin, "/")
	for _, tc := range []struct {
		origin, path, host string
		ok                 bool
	}{
		{origin, "/bridge", host, true}, {"https://example.org", "/bridge", host, false}, {"", "/bridge", host, false}, {origin, "/mcp", host, false}, {origin, "/bridge", "localhost", false},
	} {
		r := &http.Request{Method: "GET", Host: tc.host, RequestURI: tc.path, Header: http.Header{"Connection": {"Upgrade"}, "Upgrade": {"websocket"}, "Origin": {tc.origin}}}
		if isBezUpgrade(r, host) != tc.ok {
			t.Fatal(tc)
		}
	}
}

func TestBezBrowserBootstrap(t *testing.T) {
	for _, tc := range []struct {
		url, key string
		ok       bool
	}{
		{"wss://worker.example/bridge", "key", true}, {"ws://127.0.0.1:8000/bridge", "key", true}, {"ws://worker.example/bridge", "key", false}, {"wss://worker.example/bridge", " ", false}, {"wss:///bridge", "key", false},
	} {
		if validBezBootstrap([]byte(`{"serverUrl":"`+tc.url+`","deviceKey":"`+tc.key+`"}`)) != tc.ok {
			t.Errorf("unexpected result for %s", tc.url)
		}
	}
}

func TestBezBrowserLoaded(t *testing.T) {
	for _, c := range []struct {
		kind, url string
		want      bool
	}{
		{"page", bezBrowserOrigin + "options.html", false}, {"service_worker", "https://example.org/bg.js", false}, {"service_worker", bezBrowserOrigin + "new-worker.js", true},
	} {
		if bezBrowserLoaded([]*target.Info{{Type: c.kind, URL: c.url}}) != c.want {
			t.Errorf("unexpected target acceptance: %+v", c)
		}
	}
}

func TestBezBrowserWorkerConfig(t *testing.T) {
	const valid = `{"name":"bezbrowser","manifest_version":3}`
	for _, c := range []struct {
		path     string
		sessions int
		manifest string
		ok       bool
	}{
		{"/app/ext", 1, valid, true}, {"/app/ext", 2, valid, false}, {"relative", 1, valid, false}, {"/one,/two", 1, valid, false}, {"/app/ext", 1, `{}`, false},
	} {
		if (validateBezBrowser(c.path, c.sessions, []byte(c.manifest)) == nil) != c.ok {
			t.Errorf("unexpected validation: %+v", c)
		}
	}
}
