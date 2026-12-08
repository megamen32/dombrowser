package engine

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func resourceHarness(t *testing.T, upstream http.Handler) (*Engine, *Tab, *httptest.Server) {
	t.Helper()
	origin := httptest.NewServer(upstream)
	t.Cleanup(origin.Close)
	proxy := newPublicProxy()
	t.Cleanup(proxy.transport.CloseIdleConnections)
	proxy.lookup = func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	proxy.dialTCP = func(ctx context.Context, _, addr string) (net.Conn, error) {
		if addr != "93.184.216.34:80" {
			return nil, errProtected
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", strings.TrimPrefix(origin.URL, "http://"))
	}
	e := &Engine{rewriteSource: []byte("generated"), resourceOrigin: "https://assets.example.com", webProxy: proxy, assets: newResourceCache(), sessions: map[*Session]struct{}{}}
	s := &Session{engine: e, public: true, tabs: map[*Tab]struct{}{}}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	tab := &Tab{session: s, ctx: ctx, cancel: cancel, resourceToken: "stream-worker~aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", assetSlots: make(chan struct{}, 8)}
	s.tabs[tab] = struct{}{}
	e.sessions[s] = struct{}{}
	e.assets.register(tab.resourceToken)
	front := httptest.NewServer(http.HandlerFunc(e.ServeResource))
	t.Cleanup(front.Close)
	return e, tab, front
}
func TestResourceProtocolRangesAndValidators(t *testing.T) {
	_, tab, front := resourceHarness(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("viewer credentials forwarded upstream")
		}
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("ETag", `"clip-v1"`)
		w.Header().Set("Accept-Ranges", "bytes")
		switch r.URL.Path {
		case "/partial":
			if r.Header.Get("Range") != "bytes=2-5" || r.Header.Get("If-Range") != `"clip-v1"` {
				t.Error("range request lost")
			}
			w.Header().Set("Content-Range", "bytes 2-5/10")
			w.Header().Set("Content-Length", "4")
			w.WriteHeader(206)
			io.WriteString(w, "2345")
		case "/head":
			w.Header().Set("Content-Length", "123456789")
		case "/not-modified":
			if r.Header.Get("If-None-Match") != `"clip-v1"` {
				t.Error("conditional request lost")
			}
			w.WriteHeader(304)
		case "/unsatisfiable":
			w.Header().Set("Content-Range", "bytes */10")
			w.WriteHeader(416)
		case "/active":
			w.Header().Set("Content-Type", "text/html")
			io.WriteString(w, "<script>alert(1)</script>")
		}
	}))
	for _, test := range []struct {
		path, method string
		code         int
		body         string
	}{{"/partial", "GET", 206, "2345"}, {"/head", "HEAD", 200, ""}, {"/not-modified", "GET", 304, ""}, {"/unsatisfiable", "GET", 416, ""}, {"/active", "GET", 415, ""}} {
		path := resourceURL("/p/"+tab.resourceToken+"/", "http://media.example.com"+test.path)
		req, _ := http.NewRequest(test.method, front.URL+path, nil)
		req.Header.Set("Authorization", "Bearer viewer-secret")
		req.Header.Set("Cookie", "viewer=secret")
		if test.path == "/partial" {
			req.Header.Set("Range", "bytes=2-5")
			req.Header.Set("If-Range", `"clip-v1"`)
		}
		if test.path == "/not-modified" {
			req.Header.Set("If-None-Match", `"clip-v1"`)
		}
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		if response.StatusCode != test.code {
			t.Errorf("%s status=%d want=%d body=%s", test.path, response.StatusCode, test.code, body)
			continue
		}
		if test.code < 400 && string(body) != test.body {
			t.Errorf("%s body=%q", test.path, body)
		}
		if test.path == "/head" && response.Header.Get("Content-Length") != "123456789" {
			t.Errorf("HEAD lost length: %v", response.Header)
		}
		if test.path == "/partial" && (response.Header.Get("Content-Range") != "bytes 2-5/10" || response.Header.Get("Accept-Ranges") != "bytes") {
			t.Errorf("range metadata lost: %v", response.Header)
		}
		if test.path == "/unsatisfiable" && response.Header.Get("Content-Range") != "bytes */10" {
			t.Error("416 range metadata lost")
		}
	}
}
func TestResourceStreamsLargeBodiesAndCancelsOnClose(t *testing.T) {
	continueBody := make(chan struct{})
	upstreamClosed := make(chan struct{})
	_, tab, front := resourceHarness(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		w.WriteHeader(200)
		io.WriteString(w, strings.Repeat("x", 4096))
		w.(http.Flusher).Flush()
		select {
		case <-continueBody:
		case <-r.Context().Done():
			close(upstreamClosed)
			return
		}
		chunk := strings.Repeat("x", 65536)
		for n := 0; n < 160; n++ {
			if _, err := io.WriteString(w, chunk); err != nil {
				return
			}
		}
	}))
	defer close(continueBody)
	path := resourceURL("/p/"+tab.resourceToken+"/", "http://media.example.com/stream")
	type result struct {
		response *http.Response
		err      error
	}
	got := make(chan result, 1)
	go func() { r, err := http.Get(front.URL + path); got <- result{r, err} }()
	var response *http.Response
	select {
	case v := <-got:
		if v.err != nil {
			t.Fatal(v.err)
		}
		response = v.response
	case <-time.After(2 * time.Second):
		tab.cancel()
		t.Fatal("proxy buffered stream before returning headers")
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		t.Fatalf("stream status %d", response.StatusCode)
	}
	buf := make([]byte, 4096)
	if _, err := io.ReadFull(response.Body, buf); err != nil {
		t.Fatal(err)
	}
	tab.cancel()
	tab.releaseAssets()
	select {
	case <-upstreamClosed:
	case <-time.After(2 * time.Second):
		t.Fatal("session close did not cancel upstream stream")
	}
	w := httptest.NewRecorder()
	front.Config.Handler.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	if w.Code != 404 {
		t.Fatalf("revoked resource served: %d", w.Code)
	}
}
func TestResourceLargePassiveBodyExceedsCacheLimit(t *testing.T) {
	size := maxAssetBytes + 4096
	_, tab, front := resourceHarness(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Cache-Control", "public,max-age=60")
		w.Header().Set("Content-Length", fmt.Sprint(size))
		chunk := strings.Repeat("a", 4096)
		for i := 0; i < size/4096; i++ {
			io.WriteString(w, chunk)
		}
	}))
	response, err := http.Get(front.URL + resourceURL("/p/"+tab.resourceToken+"/", "http://media.example.com/large"))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	count, err := io.Copy(io.Discard, response.Body)
	if response.StatusCode != 200 || err != nil || count != int64(size) {
		t.Fatalf("large stream status=%d bytes=%d error=%v", response.StatusCode, count, err)
	}
	if tab.session.engine.assets.bytes != 0 {
		t.Fatal("oversized asset retained in cache")
	}
}

func TestResourceCachePressureKeepsStreaming(t *testing.T) {
	for i := 0; i < cap(resourceBufferSlots); i++ {
		resourceBufferSlots <- struct{}{}
	}
	defer func() {
		for i := 0; i < cap(resourceBufferSlots); i++ {
			<-resourceBufferSlots
		}
	}()
	_, tab, front := resourceHarness(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Cache-Control", "public,max-age=60")
		io.WriteString(w, "small passive bytes")
	}))
	response, err := http.Get(front.URL + resourceURL("/p/"+tab.resourceToken+"/", "http://media.example.com/image.png"))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || response.StatusCode != 200 || string(body) != "small passive bytes" {
		t.Fatalf("buffer pressure blocked stream: %d %v", response.StatusCode, err)
	}
	if tab.session.engine.assets.bytes != 0 {
		t.Fatal("cache allocated past global buffer budget")
	}
}
