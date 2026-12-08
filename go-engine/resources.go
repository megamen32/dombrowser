package engine

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
)

const maxAssetBytes = 8 * 1024 * 1024
const maxResourceBytes = 128 * 1024 * 1024
const maxTabResourceBytes = 32 * 1024 * 1024

type resourceKey struct{ token, url string }
type resourceEntry struct {
	body    []byte
	mime    string
	expires time.Time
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
	v, ok := c.items[k]
	if ok && time.Now().After(v.expires) {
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
func (c *resourceCache) put(k resourceKey, v resourceEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.active[k.token] {
		return
	}
	if old, ok := c.items[k]; ok {
		c.remove(k, old)
	}
	if len(c.items) >= 16384 || c.bytes+len(v.body) > maxResourceBytes || c.tabs[k.token]+len(v.body) > maxTabResourceBytes {
		return
	}
	c.items[k] = v
	c.bytes += len(v.body)
	c.tabs[k.token] += len(v.body)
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

func assetToken() (string, error) {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b[:]), nil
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
func passiveMime(m string) bool {
	switch m {
	case "text/css", "image/png", "image/jpeg", "image/webp", "image/avif", "image/gif", "image/x-icon", "image/vnd.microsoft.icon", "font/woff", "font/woff2", "font/ttf", "font/otf", "application/font-woff", "application/x-font-woff", "application/x-font-ttf", "application/vnd.ms-fontobject", "image/svg+xml":
		return true
	}
	return false
}
func (t *Tab) resourceCookies(ctx context.Context, u string) []*http.Cookie {
	c := chromedp.FromContext(t.ctx)
	if c == nil || c.Target == nil {
		return nil
	}
	r, err := cdp.Call(ctx, c.Target, network.GetCookies, network.GetCookiesParams{URLs: []string{u}})
	if err != nil {
		return nil
	}
	cookies := make([]*http.Cookie, 0, len(r.Cookies))
	for _, v := range r.Cookies {
		// Partitioned cookies require the corresponding top-level partition.
		// Don't leak them through an independent resource fetch.
		if v.PartitionKey != nil {
			continue
		}
		cookies = append(cookies, &http.Cookie{Name: v.Name, Value: v.Value})
	}
	return cookies
}
func assetHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
}

func expiry(h http.Header) time.Time {
	c := strings.ToLower(h.Get("Cache-Control"))
	if strings.Contains(c, "no-store") || strings.Contains(c, "no-cache") || strings.Contains(c, "private") {
		return time.Time{}
	}
	for _, v := range strings.Split(strings.ToLower(h.Get("Vary")), ",") {
		if v = strings.TrimSpace(v); v != "" && v != "accept-encoding" {
			return time.Time{}
		}
	}
	for _, v := range strings.Split(c, ",") {
		v = strings.TrimSpace(v)
		if strings.HasPrefix(v, "max-age=") {
			n, err := strconv.Atoi(strings.TrimPrefix(v, "max-age="))
			if err == nil && n > 0 {
				return time.Now().Add(time.Duration(min(n, 86400)) * time.Second)
			}
		}
	}
	return time.Time{}
}

// ServeResource implements the existing /p/<capability>/<url> convention.
// Only session-scoped passive content is served. All upstream connections,
// including redirects, use the same validated/pinned dialer as Chromium.
func (e *Engine) ServeResource(w http.ResponseWriter, r *http.Request) {
	assetHeaders(w)
	if r.Method != "GET" && r.Method != "HEAD" {
		w.WriteHeader(405)
		return
	}
	if e.rewriter == nil || e.webProxy == nil {
		http.NotFound(w, r)
		return
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/p/"), "/")
	if len(parts) != 2 || len(parts[0]) != 32 || len(parts[1]) > 32768 {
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
	if u == nil {
		http.Error(w, "resource blocked", 403)
		return
	}
	u.Fragment = ""
	u.RawFragment = ""
	key := resourceKey{parts[0], u.String()}
	if r.Method == "GET" && r.Header.Get("Range") == "" {
		if v, ok := e.assets.get(key); ok {
			w.Header().Set("Content-Type", v.mime)
			w.Header().Set("Content-Length", strconv.Itoa(len(v.body)))
			_, _ = w.Write(v.body)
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
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	stop := context.AfterFunc(t.ctx, cancel)
	defer stop()
	var response *http.Response
	authenticated := false
	for i := 0; i <= 8; i++ {
		req, err := http.NewRequestWithContext(ctx, r.Method, u.String(), nil)
		if err != nil {
			http.Error(w, "invalid resource", 400)
			return
		}
		req.Header.Set("Accept", "*/*")
		req.Header.Set("Accept-Encoding", "identity")
		for _, c := range t.resourceCookies(ctx, u.String()) {
			req.AddCookie(c)
			authenticated = true
		}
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
			if u == nil {
				http.Error(w, "redirect blocked", 403)
				return
			}
			u.Fragment = ""
			u.RawFragment = ""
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
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		http.Error(w, "resource unavailable", 502)
		return
	}
	typ, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil || !passiveMime(typ) {
		http.Error(w, "non-passive resource", 415)
		return
	}
	// SVG documents get a sandbox CSP. On the same-origin preview, disallow
	// them entirely; a dedicated resource origin can serve them safely.
	if typ == "image/svg+xml" && e.resourceOrigin == "" {
		http.Error(w, "SVG requires separate asset origin", 415)
		return
	}
	if enc := response.Header.Get("Content-Encoding"); enc != "" && enc != "identity" {
		http.Error(w, "unsupported resource encoding", 415)
		return
	}
	if r.Method == "HEAD" {
		w.Header().Set("Content-Type", typ)
		w.WriteHeader(200)
		return
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxAssetBytes+1))
	if err != nil || len(body) > maxAssetBytes {
		http.Error(w, "resource too large", 502)
		return
	}
	if typ == "text/css" {
		css, err := e.rewriter.rewriteCSS(ctx, string(body), u.String(), t.resourcePrefix())
		if err != nil {
			http.Error(w, "stylesheet unavailable", 502)
			return
		}
		body = []byte(css)
		typ = "text/css; charset=utf-8"
	}
	if !authenticated && response.Header.Get("Set-Cookie") == "" && ctx.Err() == nil && t.ctx.Err() == nil {
		if until := expiry(response.Header); !until.IsZero() {
			e.assets.put(key, resourceEntry{body: body, mime: typ, expires: until})
		}
	}
	w.Header().Set("Content-Type", typ)
	w.Header().Set("Content-Length", fmt.Sprint(len(body)))
	_, _ = w.Write(body)
}
