package engine

import (
	"bytes"
	"testing"
)

func TestFixtureResourcesStayExactAndOffline(t *testing.T) {
	base := []byte("legacy")
	e := &Engine{fixtures: map[string][]byte{FixtureURL: base}}
	resources := map[string]FixtureResource{
		"https://demo.invalid/main.js":      {Body: []byte("export const n=1"), ContentType: "text/javascript"},
		"https://frames.invalid/video.webm": {Body: []byte("0123456789"), ContentType: "video/webm"},
	}
	if err := WithFixtureResources(resources)(e); err != nil {
		t.Fatal(err)
	}
	resources["https://frames.invalid/video.webm"].Body[0] = 'x'
	s := &Session{engine: e}
	for _, u := range []string{FixtureURL, "https://demo.invalid/main.js", "https://frames.invalid/video.webm"} {
		if !s.AllowsURL(u) {
			t.Fatalf("known fixture denied: %s", u)
		}
	}
	for _, u := range []string{"https://frames.invalid/unknown", "https://frames.invalid/video.webm?q=1", "https://example.com/", "http://127.0.0.1/"} {
		if s.AllowsURL(u) {
			t.Fatalf("non-fixture admitted: %s", u)
		}
	}
	if !bytes.Equal(e.fixtures[FixtureURL], base) {
		t.Fatal("legacy fixture changed")
	}
	reply, ok := e.fixtureResponse("https://frames.invalid/video.webm", "GET", "")
	if !ok || reply.status != 200 || string(reply.body) != "0123456789" {
		t.Fatalf("resource is not immutable: %#v", reply)
	}
	if reply.headers["Content-Type"] != "video/webm" {
		t.Fatal("resource MIME was lost")
	}
	if _, ok := e.fixtureResponse("https://frames.invalid/video.webm", "POST", ""); ok {
		t.Fatal("write method admitted")
	}
	if _, ok := e.fixtureResponse("https://frames.invalid/unknown", "GET", ""); ok {
		t.Fatal("unknown URL admitted")
	}
}

func TestFixtureResourcesValidateBeforePublishing(t *testing.T) {
	for _, u := range []string{"http://demo.invalid/x", "https://example.com/x", "https://127.0.0.1/x", "https://user:pass@demo.invalid/x", "https://demo.invalid:1234/x", "https://demo.invalid/x?q=1", "https://demo.invalid/x#f"} {
		t.Run(u, func(t *testing.T) {
			e := &Engine{fixtures: map[string][]byte{FixtureURL: []byte("legacy")}}
			err := WithFixtureResources(map[string]FixtureResource{
				"https://demo.invalid/valid": {Body: []byte("ok"), ContentType: "text/plain"},
				u:                            {Body: []byte("bad"), ContentType: "text/plain"},
			})(e)
			if err == nil {
				t.Fatal("non-reserved fixture address accepted")
			}
			if len(e.fixtures) != 1 {
				t.Fatal("invalid manifest partially published")
			}
		})
	}
	for _, resource := range []FixtureResource{
		{Body: []byte("x"), ContentType: "text/html\r\nX-Injected: yes"},
		{Body: []byte("x"), ContentType: "text/html", ContentSecurityPolicy: "default-src 'none'\nX: yes"},
		{Body: make([]byte, 2*1024*1024+1), ContentType: "video/webm"},
	} {
		if err := WithFixtureResources(map[string]FixtureResource{"https://demo.invalid/x": resource})(&Engine{fixtures: map[string][]byte{}}); err == nil {
			t.Fatal("invalid resource accepted")
		}
	}
}

func TestFixtureResourcesVideoRangeAndHead(t *testing.T) {
	e := &Engine{fixtures: map[string][]byte{}}
	url := "https://frames.invalid/video.webm"
	if err := WithFixtureResources(map[string]FixtureResource{url: {Body: []byte("0123456789"), ContentType: "video/webm"}})(e); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		input, body, contentRange string
		status                    int
	}{
		{"bytes=2-5", "2345", "bytes 2-5/10", 206},
		{"bytes=7-", "789", "bytes 7-9/10", 206},
		{"bytes=-3", "789", "bytes 7-9/10", 206},
		{"bytes=10-", "", "bytes */10", 416},
		{"bytes=2-1", "", "bytes */10", 416},
		{"bytes=1-2,4-5", "", "bytes */10", 416},
		{"bytes=-0", "", "bytes */10", 416},
	} {
		r, ok := e.fixtureResponse(url, "GET", test.input)
		if !ok || r.status != test.status || string(r.body) != test.body || r.headers["Content-Range"] != test.contentRange {
			t.Fatalf("range %q: %#v", test.input, r)
		}
	}
	r, ok := e.fixtureResponse(url, "HEAD", "")
	if !ok || r.status != 200 || len(r.body) != 0 || r.headers["Content-Length"] != "10" {
		t.Fatalf("HEAD: %#v", r)
	}
}
