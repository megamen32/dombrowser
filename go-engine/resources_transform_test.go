package engine

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/binary"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/andybalholm/brotli"
)

func TestResourceCompressedTransformsAndGenericFont(t *testing.T) {
	body := []byte("body{background:url('../image.png')}\n")
	for _, encoding := range []string{"identity", "gzip", "deflate", "br"} {
		var encoded bytes.Buffer
		switch encoding {
		case "identity":
			encoded.Write(body)
		case "gzip":
			w := gzip.NewWriter(&encoded)
			w.Write(body)
			w.Close()
		case "deflate":
			w := zlib.NewWriter(&encoded)
			w.Write(body)
			w.Close()
		case "br":
			w := brotli.NewWriter(&encoded)
			w.Write(body)
			w.Close()
		}
		decoded, err := decodeResourceBody(&encoded, encoding)
		if err != nil || !bytes.Equal(decoded, body) {
			t.Fatalf("%s decode failed: %v", encoding, err)
		}
	}
	var bomb bytes.Buffer
	z := gzip.NewWriter(&bomb)
	io.Copy(z, strings.NewReader(strings.Repeat("x", maxAssetBytes+1)))
	z.Close()
	if _, err := decodeResourceBody(&bomb, "gzip"); err == nil {
		t.Fatal("compressed body bypassed decoded-size cap")
	}
	font := make([]byte, 64)
	copy(font, "wOF2")
	binary.BigEndian.PutUint32(font[8:12], uint32(len(font)))
	binary.BigEndian.PutUint16(font[12:14], 1)
	binary.BigEndian.PutUint32(font[16:20], 128)
	binary.BigEndian.PutUint32(font[20:24], 16)
	u, _ := url.Parse("https://cdn.example.com/font.woff2")
	if typ := resourceFontMIME(u, "application/octet-stream", font); typ != "font/woff2" {
		t.Fatalf("generic WOFF2 not recognized: %s", typ)
	}
	font[8] = 9
	if resourceFontMIME(u, "application/octet-stream", font) != "" {
		t.Fatal("invalid font accepted")
	}
}
func TestResourceSVGIsolationAndMediaMIME(t *testing.T) {
	e, tab, _ := resourceHarness(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/svg+xml")
		io.WriteString(w, "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")
	}))
	path := resourceURL("/p/"+tab.resourceToken+"/", "http://media.example.com/image.svg")
	e.resourceOrigin = ""
	same := httptest.NewRecorder()
	e.ServeResource(same, httptest.NewRequest("GET", path, nil))
	if same.Code != 415 {
		t.Fatal("SVG allowed on viewer origin")
	}
	e.resourceOrigin = "https://assets.example.com"
	isolated := httptest.NewRecorder()
	e.ServeResource(isolated, httptest.NewRequest("GET", path, nil))
	if isolated.Code != 200 || !strings.Contains(isolated.Header().Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("isolated SVG not sandboxed: %d %v", isolated.Code, isolated.Header())
	}
	for _, typ := range []string{"audio/mpeg", "video/mp4", "text/vtt", "application/octet-stream"} {
		if !passiveMime(typ) {
			t.Fatalf("required MIME blocked: %s", typ)
		}
	}
	for _, typ := range []string{"text/html", "application/xhtml+xml", "text/javascript", "application/javascript"} {
		if passiveMime(typ) {
			t.Fatalf("active MIME allowed: %s", typ)
		}
	}
}
