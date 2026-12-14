package engine

import (
	"github.com/chromedp/cdproto/target"
	"testing"
)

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
