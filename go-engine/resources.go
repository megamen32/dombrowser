package engine

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
)

const maxAssetBytes = 8 * 1024 * 1024
const maxResourceBytes = 128 * 1024 * 1024
const maxTabResourceBytes = 32 * 1024 * 1024
const resourceIdleTimeout = 15 * time.Second

// Bound all decoded/capture buffers together. Streaming does not need a slot.
var resourceBufferSlots = make(chan struct{}, 4)

type resourceKey struct{ token, url string }
type resourceEntry struct {
	body    []byte
	mime    string
	expires time.Time
	etag    string
}
type resourceCache struct {
	mu     sync.Mutex
	items  map[resourceKey]resourceEntry
	tabs   map[string]int
	active map[string]bool
	bytes  int
}

func newResourceCache() *resourceCache {
	return &resourceCache{items: map[resourceKey]resourceEntry{}, tabs: map[string]int{}, active: map[string]bool{}}
}
func (c *resourceCache) register(token string) { c.mu.Lock(); c.active[token] = true; c.mu.Unlock() }
func (c *resourceCache) get(k resourceKey) (resourceEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.active[k.token] {
		return resourceEntry{}, false
	}
	v, ok := c.items[k]
	if ok && !v.expires.IsZero() && time.Now().After(v.expires) {
		c.remove(k, v)
		return resourceEntry{}, false
	}
	return v, ok
}
func (c *resourceCache) remove(k resourceKey, v resourceEntry) {
	delete(c.items, k)
	c.bytes -= len(v.body)
	c.tabs[k.token] -= len(v.body)
}
func (c *resourceCache) put(k resourceKey, v resourceEntry) bool {
	if len(v.body) > maxAssetBytes {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.active[k.token] {
		return false
	}
	if old, ok := c.items[k]; ok {
		c.remove(k, old)
	}
	if len(c.items) >= 16384 || c.bytes+len(v.body) > maxResourceBytes || c.tabs[k.token]+len(v.body) > maxTabResourceBytes {
		return false
	}
	if v.etag == "" {
		v.etag = fmt.Sprintf("\"%x\"", sha256.Sum256(v.body))
	}
	// Own an exact-sized buffer, not the capacity of an upstream read buffer.
	v.body = append([]byte(nil), v.body...)
	c.items[k] = v
	c.bytes += len(v.body)
	c.tabs[k.token] += len(v.body)
	return true
}
func (c *resourceCache) release(token string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, v := range c.items {
		if k.token == token {
			c.remove(k, v)
		}
	}
	delete(c.tabs, token)
	delete(c.active, token)
}
func (t *Tab) resourcePrefix() string {
	return t.session.engine.resourceOrigin + "/p/" + t.resourceToken + "/"
}
func (e *Engine) ResourceOrigin() string { return e.resourceOrigin }
func (t *Tab) releaseAssets() {
	if t.resourceToken != "" && t.session.engine.assets != nil {
		t.session.engine.assets.release(t.resourceToken)
	}
}
func (e *Engine) resourceTab(token string) *Tab {
	e.mu.Lock()
	ss := make([]*Session, 0, len(e.sessions))
	for s := range e.sessions {
		ss = append(ss, s)
	}
	e.mu.Unlock()
	for _, s := range ss {
		s.mu.Lock()
		if !s.closed && s.public {
			for t := range s.tabs {
				if t.resourceToken == token && t.ctx.Err() == nil {
					s.mu.Unlock()
					return t
				}
			}
		}
		s.mu.Unlock()
	}
	return nil
}
func cacheableMime(m string) bool {
	switch m {
	case "text/css", "image/png", "image/jpeg", "image/webp", "image/avif", "image/gif", "image/x-icon", "image/vnd.microsoft.icon", "font/woff", "font/woff2", "font/ttf", "font/otf", "application/font-woff", "application/x-font-woff", "application/x-font-ttf", "application/vnd.ms-fontobject":
		return true
	}
	return false
}
func passiveMime(m string) bool {
	return cacheableMime(m) || m == "image/svg+xml" || m == "text/vtt" || m == "application/octet-stream" || strings.HasPrefix(m, "audio/") || strings.HasPrefix(m, "video/")
}
func (t *Tab) resourceCookies(ctx context.Context, u string) []*http.Cookie {
	c := chromedp.FromContext(t.ctx)
	if c == nil || c.Target == nil {
		return nil
	}
	result, err := cdp.Call(ctx, c.Target, network.GetCookies, network.GetCookiesParams{URLs: []string{u}})
	if err != nil {
		return nil
	}
	cookies := make([]*http.Cookie, 0, len(result.Cookies))
	for _, v := range result.Cookies {
		if v.PartitionKey == nil {
			cookies = append(cookies, &http.Cookie{Name: v.Name, Value: v.Value})
		}
	}
	return cookies
}
func assetHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, ETag")
	w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
}
func resourceExpiry(h http.Header) (time.Time, bool) {
	control := strings.ToLower(h.Get("Cache-Control"))
	for _, v := range strings.Split(control, ",") {
		v = strings.TrimSpace(v)
		if v == "no-store" || v == "no-cache" || strings.HasPrefix(v, "no-cache=") {
			return time.Time{}, false
		}
	}
	for _, v := range strings.Split(strings.ToLower(h.Get("Vary")), ",") {
		if v = strings.TrimSpace(v); v != "" && v != "accept-encoding" {
			return time.Time{}, false
		}
	}
	for _, v := range strings.Split(control, ",") {
		v = strings.TrimSpace(v)
		if strings.HasPrefix(v, "max-age=") {
			n, err := strconv.Atoi(strings.Trim(strings.TrimPrefix(v, "max-age="), "\""))
			if err != nil || n <= 0 {
				return time.Time{}, false
			}
			return time.Now().Add(time.Duration(min(n, 86400)) * time.Second), true
		}
	}
	// This is a private, capability-scoped session cache, not a shared HTTP cache.
	return time.Time{}, true
}
func resourceETagMatches(value, etag string) bool {
	for _, part := range strings.Split(value, ",") {
		part = strings.TrimSpace(part)
		if part == "*" || strings.TrimPrefix(part, "W/") == strings.TrimPrefix(etag, "W/") {
			return true
		}
	}
	return false
}
func resourceResponseHeaders(dst, src http.Header) {
	for _, key := range []string{"Content-Type", "Content-Length", "Content-Encoding", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"} {
		if value := src.Get(key); value != "" {
			dst.Set(key, value)
		}
	}
	if strings.Contains(strings.ToLower(src.Get("Cache-Control")), "no-store") {
		dst.Set("Cache-Control", "private, no-store")
	}
}
func resourceFontMIME(u *url.URL, typ string, body []byte) string {
	if typ != "application/octet-stream" {
		return typ
	}
	path := strings.ToLower(u.Path)
	if !strings.HasSuffix(path, ".woff") && !strings.HasSuffix(path, ".woff2") {
		return typ
	}
	if len(body) < 44 || binary.BigEndian.Uint32(body[8:12]) != uint32(len(body)) || binary.BigEndian.Uint16(body[12:14]) == 0 || binary.BigEndian.Uint16(body[14:16]) != 0 {
		return ""
	}
	decoded := binary.BigEndian.Uint32(body[16:20])
	if decoded == 0 || decoded > 32*1024*1024 {
		return ""
	}
	if string(body[:4]) == "wOFF" {
		return "font/woff"
	}
	if string(body[:4]) == "wOF2" && len(body) >= 48 {
		compressed := binary.BigEndian.Uint32(body[20:24])
		if compressed > 0 && compressed <= uint32(len(body)-48) {
			return "font/woff2"
		}
	}
	return ""
}
func genericResourceFont(u *url.URL, typ string) bool {
	return typ == "application/octet-stream" && (strings.HasSuffix(strings.ToLower(u.Path), ".woff") || strings.HasSuffix(strings.ToLower(u.Path), ".woff2"))
}
func decodeResourceBody(r io.Reader, encoding string) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(r, maxAssetBytes+1))
	if err != nil || len(raw) > maxAssetBytes {
		return nil, errors.New("resource exceeds buffer limit")
	}
	var reader io.Reader = bytes.NewReader(raw)
	var closer io.Closer
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "", "identity":
		return raw, nil
	case "gzip":
		z, err := gzip.NewReader(reader)
		if err != nil {
			return nil, err
		}
		reader = z
		closer = z
	case "deflate":
		z, err := zlib.NewReader(reader)
		if err != nil {
			z = flate.NewReader(bytes.NewReader(raw))
		}
		reader = z
		closer = z
	case "br":
		reader = brotli.NewReader(reader)
	default:
		return nil, errors.New("unsupported resource encoding")
	}
	if closer != nil {
		defer closer.Close()
	}
	body, err := io.ReadAll(io.LimitReader(reader, maxAssetBytes+1))
	if err != nil || len(body) > maxAssetBytes {
		return nil, errors.New("decoded resource exceeds buffer limit")
	}
	return body, nil
}

type idleResourceReader struct {
	reader io.Reader
	timer  *time.Timer
}

func (r idleResourceReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	if n > 0 {
		r.timer.Reset(resourceIdleTimeout)
	}
	return n, err
}
func resourceReferer(pageURL, assetURL string) string {
	from, err := url.Parse(pageURL)
	if err != nil || from.Host == "" || (from.Scheme != "http" && from.Scheme != "https") {
		return ""
	}
	to, err := url.Parse(assetURL)
	if err != nil {
		return ""
	}
	if from.Scheme == "https" && to.Scheme == "http" {
		return ""
	}
	from.User = nil
	from.Fragment = ""
	from.RawFragment = ""
	if from.Scheme == to.Scheme && from.Host == to.Host {
		return from.String()
	}
	return from.Scheme + "://" + from.Host + "/"
}
func (t *Tab) resourceIdentity(ctx context.Context) (pageURL, userAgent string) {
	if c := chromedp.FromContext(t.ctx); c != nil && c.Target != nil {
		var err error
		info, err := chromedp.Evaluate[struct {
			URL string
			UA  string
		}](`({URL:location.href,UA:navigator.userAgent})`)(ctx, c.Target)
		if err == nil {
			pageURL, userAgent = info.URL, info.UA
		}
	}
	if t.session.environment.UserAgent != "" {
		userAgent = t.session.environment.UserAgent
	}
	return
}

// ServeResource preserves the existing capability-scoped resource endpoint.
// Streams have bounded buffers and idle deadlines; session close cancels them.
// DNS and every redirect use the same validated, pinned transport as the browser.
func (e *Engine) ServeResource(w http.ResponseWriter, r *http.Request) {
	assetHeaders(w)
	if r.Method != "GET" && r.Method != "HEAD" {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if len(e.rewriteSource) == 0 || e.webProxy == nil || e.assets == nil {
		http.NotFound(w, r)
		return
	}
	if !strings.HasPrefix(r.URL.Path, "/p/") {
		http.NotFound(w, r)
		return
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/p/"), "/")
	if len(parts) != 2 || !ValidCapability(parts[0], 32) || len(parts[1]) > 32768 {
		http.NotFound(w, r)
		return
	}
	t := e.resourceTab(parts[0])
	if t == nil {
		http.NotFound(w, r)
		return
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		http.Error(w, "invalid resource", 400)
		return
	}
	u := parseResourceURL(string(raw), "")
	if u == nil || !t.session.AllowsURL(u.String()) {
		http.Error(w, "resource blocked", 403)
		return
	}
	u.Fragment = ""
	u.RawFragment = ""
	key := resourceKey{parts[0], u.String()}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(t.ctx, cancel)
	defer stop()
	timer := time.AfterFunc(resourceIdleTimeout, cancel)
	defer timer.Stop()
	controller := http.NewResponseController(w)
	writeBody := func(body []byte) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		_ = controller.SetWriteDeadline(time.Now().Add(resourceIdleTimeout))
		_, err := w.Write(body)
		return err
	}
	if r.Header.Get("Range") == "" && r.Header.Get("If-Range") == "" && r.Header.Get("If-Modified-Since") == "" {
		if v, ok := e.assets.get(key); ok {
			w.Header().Set("Content-Type", v.mime)
			w.Header().Set("ETag", v.etag)
			if resourceETagMatches(r.Header.Get("If-None-Match"), v.etag) {
				w.WriteHeader(304)
				return
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(v.body)))
			if r.Method == "HEAD" {
				w.WriteHeader(200)
			} else {
				_ = writeBody(v.body)
			}
			return
		}
	}
	select {
	case t.assetSlots <- struct{}{}:
		defer func() { <-t.assetSlots }()
	default:
		http.Error(w, "resource capacity", 503)
		return
	}
	pageURL, userAgent := t.resourceIdentity(ctx)
	var response *http.Response
	aliases := []string{u.String()}
	for i := 0; i <= 8; i++ {
		req, err := http.NewRequestWithContext(ctx, r.Method, u.String(), nil)
		if err != nil {
			http.Error(w, "invalid resource", 400)
			return
		}
		req.Header.Set("Accept", "*/*")
		req.Header.Set("Accept-Encoding", "identity")
		for _, header := range []string{"Accept", "Range", "If-Range", "If-None-Match", "If-Modified-Since", "Accept-Language"} {
			if v := r.Header.Get(header); v != "" {
				req.Header.Set(header, v)
			}
		}
		if userAgent != "" {
			req.Header.Set("User-Agent", userAgent)
		}
		if len(t.session.environment.Languages) > 0 {
			req.Header.Set("Accept-Language", strings.Join(t.session.environment.Languages, ","))
		}
		if referer := resourceReferer(pageURL, u.String()); referer != "" {
			req.Header.Set("Referer", referer)
		}
		for _, cookie := range t.resourceCookies(ctx, u.String()) {
			req.AddCookie(cookie)
		}
		timer.Reset(resourceIdleTimeout)
		response, err = e.webProxy.transport.RoundTrip(req)
		if err != nil {
			if errors.Is(err, errProtected) {
				http.Error(w, "resource blocked", 403)
			} else {
				http.Error(w, "resource unavailable", 502)
			}
			return
		}
		if response.StatusCode >= 300 && response.StatusCode < 400 && response.Header.Get("Location") != "" {
			location := response.Header.Get("Location")
			response.Body.Close()
			u = parseResourceURL(location, u.String())
			if u == nil || !t.session.AllowsURL(u.String()) {
				http.Error(w, "redirect blocked", 403)
				return
			}
			u.Fragment = ""
			u.RawFragment = ""
			aliases = append(aliases, u.String())
			if i == 8 {
				http.Error(w, "redirect limit", 502)
				return
			}
			continue
		}
		break
	}
	if response == nil {
		http.Error(w, "resource unavailable", 502)
		return
	}
	defer response.Body.Close()
	status := response.StatusCode
	if status == 304 || status == 416 {
		resourceResponseHeaders(w.Header(), response.Header)
		w.Header().Del("Content-Type")
		w.Header().Del("Content-Length")
		w.Header().Del("Content-Encoding")
		w.WriteHeader(status)
		return
	}
	if status < 200 || status >= 300 {
		w.WriteHeader(status)
		return
	}
	typ, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil || !passiveMime(typ) {
		http.Error(w, "non-passive resource", 415)
		return
	}
	if typ == "image/svg+xml" && e.resourceOrigin == "" {
		http.Error(w, "SVG requires separate asset origin", 415)
		return
	}
	genericFont := genericResourceFont(u, typ)
	transform := typ == "text/css" || genericFont
	if transform && status == 206 {
		w.WriteHeader(416)
		return
	}
	if r.Method == "HEAD" {
		resourceResponseHeaders(w.Header(), response.Header)
		if transform {
			w.Header().Del("Content-Length")
			w.Header().Del("Content-Encoding")
			w.Header().Del("ETag")
		}
		w.WriteHeader(status)
		return
	}
	reader := idleResourceReader{reader: response.Body, timer: timer}
	until, cacheable := resourceExpiry(response.Header)
	cacheable = cacheable && status == 200 && r.Header.Get("Range") == "" && r.Header.Get("If-Range") == ""
	put := func(body []byte, mime string) {
		if !cacheable || ctx.Err() != nil || t.ctx.Err() != nil {
			return
		}
		for _, alias := range aliases {
			e.assets.put(resourceKey{token: key.token, url: alias}, resourceEntry{body: body, mime: mime, expires: until})
		}
	}
	if transform {
		select {
		case <-ctx.Done():
			http.Error(w, "resource unavailable", 502)
			return
		case resourceBufferSlots <- struct{}{}:
		}
		defer func() { <-resourceBufferSlots }()
		body, err := decodeResourceBody(reader, response.Header.Get("Content-Encoding"))
		if err != nil {
			http.Error(w, "resource unavailable", 502)
			return
		}
		if genericFont {
			typ = resourceFontMIME(u, typ, body)
			if typ == "" {
				http.Error(w, "invalid font", 415)
				return
			}
		}
		if typ == "text/css" {
			if t.rewriter == nil {
				http.Error(w, "stylesheet unavailable", 502)
				return
			}
			css, err := t.rewriter.rewriteCSS(ctx, string(body), u.String(), t.resourcePrefix())
			if err != nil {
				http.Error(w, "stylesheet unavailable", 502)
				return
			}
			body = []byte(css)
			typ = "text/css; charset=utf-8"
		}
		put(body, typ)
		w.Header().Set("Content-Type", typ)
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.Header().Set("ETag", fmt.Sprintf("\"%x\"", sha256.Sum256(body)))
		w.WriteHeader(status)
		_ = writeBody(body)
		return
	}
	resourceResponseHeaders(w.Header(), response.Header)
	cacheable = cacheable && cacheableMime(typ) && (response.Header.Get("Content-Encoding") == "" || response.Header.Get("Content-Encoding") == "identity")
	if response.ContentLength > maxAssetBytes {
		cacheable = false
	}
	var releaseBuffer func()
	if cacheable {
		select {
		case resourceBufferSlots <- struct{}{}:
			releaseBuffer = func() { <-resourceBufferSlots }
			defer func() {
				if releaseBuffer != nil {
					releaseBuffer()
				}
			}()
		default:
			cacheable = false
		}
	}
	var captured []byte
	w.WriteHeader(status)
	buffer := make([]byte, 32*1024)
	for {
		n, readErr := reader.Read(buffer)
		if n > 0 {
			if cacheable {
				if len(captured)+n > maxAssetBytes {
					cacheable = false
					captured = nil
					if releaseBuffer != nil {
						releaseBuffer()
						releaseBuffer = nil
					}
				} else {
					captured = append(captured, buffer[:n]...)
				}
			}
			if err = writeBody(buffer[:n]); err != nil {
				return
			}
			_ = controller.Flush()
		}
		if readErr != nil {
			if readErr == io.EOF {
				put(captured, typ)
			}
			return
		}
	}
}
