package engine

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"
)

func generatedRewriter(t *testing.T) []byte {
	t.Helper()
	p := os.Getenv("REWRITE_BUNDLE")
	if p == "" {
		t.Skip("set REWRITE_BUNDLE to generated rewrite.js")
	}
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
func TestExistingResourceRewriter(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	e, err := New(context.Background(), chrome, []byte("<title>test</title>"), 1, 1, WithResourceRewrite(generatedRewriter(t), ""))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	session, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	r := e.rewriter
	ctx := context.Background()
	prefix := "/p/test-capability/"
	base := "https://www.example.com/pages/a"
	raw := `{"type":2,"timestamp":1,"data":{"node":{"type":0,"id":1,"childNodes":[{"type":2,"id":2,"tagName":"img","attributes":{"src":"../image.png","srcset":"/a.png 1x, /b.png 2x","style":"background:url('/bg.png')"},"childNodes":[]},{"type":2,"id":3,"tagName":"link","attributes":{"rel":"stylesheet","href":"/styles/site.css"},"childNodes":[]}]}}}`
	out, err := r.rewrite(ctx, raw, base, prefix, "test", true)
	if err != nil {
		t.Fatal(err)
	}
	for _, u := range []string{"https://www.example.com/image.png", "https://www.example.com/a.png", "https://www.example.com/b.png", "https://www.example.com/bg.png", "https://www.example.com/styles/site.css"} {
		if !strings.Contains(out, resourceURL(prefix, u)) {
			t.Fatalf("missing rewritten %s: %s", u, out)
		}
	}
	delta := `{"type":3,"timestamp":2,"data":{"source":0,"attributes":[{"id":2,"attributes":{"src":"/new.png"}}],"adds":[],"removes":[],"texts":[]}}`
	out, err = r.rewrite(ctx, delta, base, prefix, "test", false)
	if err != nil || !strings.Contains(out, resourceURL(prefix, "https://www.example.com/new.png")) {
		t.Fatalf("mutation not rewritten: %s %v", out, err)
	}
	css, err := r.rewriteCSS(ctx, `@import "nested.css"; .a{background:url(../image.png)} .b{background:url(http://127.0.0.1/private)}`, "https://www.example.com/css/main.css", prefix)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(css, resourceURL(prefix, "https://www.example.com/css/nested.css")) || !strings.Contains(css, resourceURL(prefix, "https://www.example.com/image.png")) || strings.Contains(css, "127.0.0.1") {
		t.Fatalf("unexpected CSS: %s", css)
	}
}

func TestPublicDOMResourceLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	rewrite := generatedRewriter(t)
	rrweb, err := os.ReadFile(os.Getenv("RRWEB_BUNDLE"))
	if err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(`<!doctype html><title>DOM resources</title><link rel="stylesheet" href="/main.css"><h1 id="title">Public DOM fixture</h1><img id="image" src="/image.png"><button id="action" onclick="document.querySelector('#title').textContent='Updated DOM'">Change</button>`))
		case "/main.css":
			w.Header().Set("Content-Type", "text/css")
			w.Header().Set("Cache-Control", "public, max-age=60")
			_, _ = w.Write([]byte(`@import "/nested.css"; h1{color:rgb(24,56,78);background:url('/image.png')}`))
		case "/nested.css":
			w.Header().Set("Content-Type", "text/css")
			_, _ = w.Write([]byte("h1{font-size:30px}"))
		case "/image.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte("passive test bytes"))
		case "/private":
			http.Redirect(w, r, "http://127.0.0.1/private", 302)
		case "/active":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<script>alert(1)</script>"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	e, err := New(context.Background(), chrome, []byte("<title>demo</title>"), 1, 1, WithRouteID("test-worker"), WithPublicWeb(), WithRecorder(rrweb), WithResourceRewrite(rewrite, ""))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	// Test-only deterministic DNS/dial injection. The actual engine's policy
	// still validates a global public IP and all redirects before this dial.
	e.webProxy.lookup = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host != "dom.example.com." {
			return nil, errProtected
		}
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	e.webProxy.dialTCP = func(ctx context.Context, _, addr string) (net.Conn, error) {
		if addr != "93.184.216.34:80" {
			return nil, errProtected
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", strings.TrimPrefix(upstream.URL, "http://"))
	}
	s, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate("http://dom.example.com/"); err != nil {
		t.Fatal(err)
	}
	wait := func(g uint64, c int, check func(MirrorBatch) bool) MirrorBatch {
		t.Helper()
		until := time.Now().Add(10 * time.Second)
		for time.Now().Before(until) {
			b, err := tab.Mirror(g, c)
			if err != nil {
				t.Fatal(err)
			}
			if check(b) {
				return b
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatal("public DOM timeout")
		return MirrorBatch{}
	}
	b := wait(0, 0, func(b MirrorBatch) bool {
		raw, _ := json.Marshal(b.Events)
		return b.Ready && strings.Contains(string(raw), "Public DOM fixture") && strings.Contains(string(raw), tab.resourcePrefix())
	})
	if err = tab.Click("#action"); err != nil {
		t.Fatal(err)
	}
	wait(b.Generation, b.Cursor, func(b MirrorBatch) bool {
		raw, _ := json.Marshal(b.Events)
		return strings.Contains(string(raw), "Updated DOM")
	})
	request := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		e.ServeResource(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	if !strings.HasPrefix(tab.resourceToken, "test-worker~") || !ValidCapability(tab.resourceToken, 32) {
		t.Fatalf("resource capability is not routed: %q", tab.resourceToken)
	}
	cssPath := resourceURL(tab.resourcePrefix(), "http://dom.example.com/main.css")
	wrongWorker := strings.Replace(cssPath, "/p/test-worker~", "/p/other-worker~", 1)
	if got := request(wrongWorker); got.Code != 404 {
		t.Fatalf("wrong worker capability accepted: %d", got.Code)
	}
	w := request(cssPath)
	if w.Code != 200 || !strings.Contains(w.Body.String(), resourceURL(tab.resourcePrefix(), "http://dom.example.com/nested.css")) {
		t.Fatalf("CSS not served or rewritten: %d %s", w.Code, w.Body.String())
	}
	if w = request(resourceURL(tab.resourcePrefix(), "http://dom.example.com/private")); w.Code != 403 {
		t.Fatalf("private redirect: %d", w.Code)
	}
	if w = request(resourceURL(tab.resourcePrefix(), "http://dom.example.com/active")); w.Code != 415 {
		t.Fatalf("active MIME: %d", w.Code)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	if w = request(cssPath); w.Code != 404 {
		t.Fatalf("closed capability accepted: %d", w.Code)
	}
}
