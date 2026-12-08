package engine

import (
	"context"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
)

const maxCapturePending = 128

type captureKey struct {
	target *chromedp.Target
	id     network.RequestID
}
type capturedResource struct {
	ctx      context.Context
	key      captureKey
	url, typ string
	aliases  []string
	headers  http.Header
	decoded  int64
	accepted bool
}
type resourceCapture struct {
	mu       sync.Mutex
	pending  map[captureKey]*capturedResource
	ready    chan capturedResource
	revision atomic.Uint64
}

func newResourceCapture(_ *Tab) *resourceCapture {
	return &resourceCapture{pending: map[captureKey]*capturedResource{}, ready: make(chan capturedResource, maxCapturePending)}
}
func resourceNetworkParams() network.EnableParams {
	total, resource, post := int64(2*maxAssetBytes), int64(maxAssetBytes), int64(0)
	return network.EnableParams{MaxTotalBufferSize: &total, MaxResourceBufferSize: &resource, MaxPostDataSize: &post}
}
func (t *Tab) ResourceRevision() uint64 {
	if t.assetCapture == nil {
		return 0
	}
	return t.assetCapture.revision.Load()
}
func captureType(typ network.ResourceType) bool {
	return typ == network.ResourceTypeStylesheet || typ == network.ResourceTypeImage || typ == network.ResourceTypeFont
}
func captureHeaders(headers network.Headers) http.Header {
	out := http.Header{}
	for k, v := range headers {
		switch strings.ToLower(k) {
		case "content-type", "content-length", "cache-control", "vary":
			if value, ok := v.(string); ok && len(value) <= 4096 {
				out.Set(k, value)
			}
		}
	}
	return out
}
func (t *Tab) captureResourceEvent(event any) {
	c := chromedp.FromContext(t.ctx)
	if c == nil || c.Target == nil {
		return
	}
	t.captureResourceEventOn(t.ctx, c.Target, event)
}

// Synchronous CDP listeners only record bounded metadata. Body reads and CSS
// transformation run outside the listener, with per-tab and global limits.
func (t *Tab) captureResourceEventOn(ctx context.Context, target *chromedp.Target, event any) {
	capture := t.assetCapture
	if capture == nil || t.resourceToken == "" || t.ctx.Err() != nil {
		return
	}
	capture.mu.Lock()
	defer capture.mu.Unlock()
	var key captureKey
	switch p := event.(type) {
	case *network.EventRequestWillBeSent:
		if p.Request == nil || !captureType(p.Type) {
			return
		}
		u := parseResourceURL(p.Request.URL, "")
		if u == nil || !t.session.AllowsURL(u.String()) {
			return
		}
		key = captureKey{target, p.RequestID}
		entry := capture.pending[key]
		if entry == nil {
			if len(capture.pending) >= maxCapturePending {
				return
			}
			entry = &capturedResource{ctx: ctx, key: key}
			capture.pending[key] = entry
		}
		if len(entry.aliases) < 12 && len(p.Request.URL) <= 8192 {
			entry.aliases = append(entry.aliases, p.Request.URL)
		}
	case *network.EventResponseReceived:
		if p.Response == nil || p.Response.Status != 200 || !captureType(p.Type) {
			return
		}
		response := p.Response
		u := parseResourceURL(response.URL, "")
		if u == nil || !t.session.AllowsURL(u.String()) {
			return
		}
		headers := captureHeaders(response.Headers)
		typ, _, err := mime.ParseMediaType(headers.Get("Content-Type"))
		if err != nil {
			return
		}
		if !cacheableMime(typ) && !genericResourceFont(u, typ) {
			return
		}
		if n, err := strconv.ParseInt(headers.Get("Content-Length"), 10, 64); err == nil && n > maxAssetBytes {
			return
		}
		if _, ok := resourceExpiry(headers); !ok {
			return
		}
		key = captureKey{target, p.RequestID}
		entry := capture.pending[key]
		if entry == nil {
			if len(capture.pending) >= maxCapturePending {
				return
			}
			entry = &capturedResource{ctx: ctx, key: key}
			capture.pending[key] = entry
		}
		entry.url = u.String()
		entry.typ = typ
		entry.headers = headers
		entry.accepted = true
	case *network.EventDataReceived:
		key = captureKey{target, p.RequestID}
		if entry := capture.pending[key]; entry != nil {
			if p.DataLength < 0 || entry.decoded > maxAssetBytes-p.DataLength {
				delete(capture.pending, key)
				return
			}
			entry.decoded += p.DataLength
		}
	case *network.EventLoadingFinished:
		key = captureKey{target, p.RequestID}
		entry := capture.pending[key]
		delete(capture.pending, key)
		if entry == nil || !entry.accepted || entry.decoded > maxAssetBytes || p.EncodedBodyLength > maxAssetBytes {
			return
		}
		select {
		case capture.ready <- *entry:
		default:
		}
	case *network.EventLoadingFailed:
		delete(capture.pending, captureKey{target, p.RequestID})
	}
}
func (t *Tab) captureResources() {
	if t.assetCapture == nil {
		return
	}
	for i := 0; i < 2; i++ {
		go func() {
			for {
				select {
				case <-t.ctx.Done():
					return
				case entry := <-t.assetCapture.ready:
					if entry.key.target == nil || entry.ctx.Err() != nil {
						continue
					}
					select {
					case <-t.ctx.Done():
						return
					case resourceBufferSlots <- struct{}{}:
					}
					t.captureResourceBody(entry)
					<-resourceBufferSlots
				}
			}
		}()
	}
}
func (t *Tab) captureResourceBody(entry capturedResource) {
	ctx, cancel := context.WithTimeout(entry.ctx, timeout)
	defer cancel()
	stop := context.AfterFunc(t.ctx, cancel)
	defer stop()
	result, err := cdp.Call(ctx, entry.key.target, network.GetResponseBody, network.GetResponseBodyParams{RequestID: entry.key.id})
	if err != nil || len(result.Body) > maxAssetBytes || ctx.Err() != nil {
		return
	}
	body := result.Body
	typ := entry.typ
	u := parseResourceURL(entry.url, "")
	if u == nil || !t.session.AllowsURL(u.String()) {
		return
	}
	if genericResourceFont(u, typ) {
		typ = resourceFontMIME(u, typ, body)
		if typ == "" {
			return
		}
	}
	if typ == "text/css" {
		if t.rewriter == nil {
			return
		}
		css, err := t.rewriter.rewriteCSS(ctx, string(body), entry.url, t.resourcePrefix())
		if err != nil {
			return
		}
		body = []byte(css)
		typ = "text/css; charset=utf-8"
	}
	until, ok := resourceExpiry(entry.headers)
	if !ok || ctx.Err() != nil {
		return
	}
	value := resourceEntry{body: body, mime: typ, expires: until}
	stored := t.session.engine.assets.put(resourceKey{t.resourceToken, entry.url}, value)
	for _, alias := range entry.aliases {
		if alias == entry.url {
			continue
		}
		u := parseResourceURL(alias, "")
		if u == nil || !t.session.AllowsURL(u.String()) {
			continue
		}
		u.Fragment = ""
		u.RawFragment = ""
		stored = t.session.engine.assets.put(resourceKey{t.resourceToken, u.String()}, value) || stored
	}
	if stored && t.ctx.Err() == nil {
		t.assetCapture.revision.Add(1)
		t.mirror.mu.Lock()
		if !t.mirror.closed {
			t.mirror.notify()
		}
		t.mirror.mu.Unlock()
	}
}
