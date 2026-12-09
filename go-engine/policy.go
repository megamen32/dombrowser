package engine

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
)

var hostnamePattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$`)

func canonicalOrigin(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if port != "" && !(u.Scheme == "http" && port == "80") && !(u.Scheme == "https" && port == "443") {
		host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return u.Scheme + "://" + host
}

// ValidateOrigins accepts an operator's exact ordinary public origins. It does
// not introduce private-network or custom-port exceptions to the public guard.
func ValidateOrigins(origins []string) error {
	if len(origins) == 0 || len(origins) > 64 {
		return errors.New("named site needs one to 64 exact origins")
	}
	for _, raw := range origins {
		u, err := parsePublicURL(raw)
		if err != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
			return errors.New("named site origin must be exact public HTTP(S)")
		}
		host := strings.ToLower(u.Hostname())
		if ip, err := netip.ParseAddr(host); err != nil {
			if !hostnamePattern.MatchString(host) || strings.Contains(host, "..") {
				return errors.New("invalid named site hostname")
			}
		} else if !publicIP(ip) {
			return errProtected
		}
	}
	return nil
}

// PublicWebEnabled reports the immutable configuration without starting
// Chromium or allocating a browser context.
func (e *Engine) PublicWebEnabled() bool {
	return e != nil && e.allowPublic
}

// OpenWithPolicy applies an exact-origin policy to a public-style context.
// Restricted contexts retain the dead browser proxy: only Go may fetch an
// allowed paused HTTP request. Browser WebSockets and unattached targets have
// no network route, even when CDP request interception does not cover them.
func (e *Engine) OpenWithPolicy(public bool, state *StorageState, environment *ClientEnvironment, origins []string) (*Session, error) {
	if origins == nil {
		return e.OpenWithState(public, state, environment)
	}
	if !public {
		return nil, errors.New("named origins require the public network guard")
	}
	if err := ValidateOrigins(origins); err != nil {
		return nil, err
	}
	allowed := make(map[string]struct{}, len(origins))
	for _, o := range origins {
		allowed[canonicalOrigin(o)] = struct{}{}
	}
	if state != nil {
		for _, o := range state.Origins {
			if _, ok := allowed[canonicalOrigin(o.Origin)]; !ok {
				return nil, errors.New("profile storage is outside named site")
			}
		}
		for _, c := range state.Cookies {
			domain := strings.TrimPrefix(strings.ToLower(c.Domain), ".")
			found := false
			for o := range allowed {
				u, _ := url.Parse(o)
				if u.Hostname() == domain || (strings.HasPrefix(c.Domain, ".") && strings.HasSuffix(u.Hostname(), "."+domain)) {
					found = true
					break
				}
			}
			if !found {
				return nil, errors.New("profile cookie is outside named site")
			}
		}
	}
	return e.openState(public, state, environment, allowed)
}

// AllowsURL is immutable context policy, shared by navigation and passive
// resource retrieval. Call it for each redirect, not only the initial URL.
func (s *Session) AllowsURL(raw string) bool {
	if raw == "about:blank" {
		return true
	}
	if s.allowedOrigins != nil {
		if _, err := parsePublicURL(raw); err != nil {
			return false
		}
		_, ok := s.allowedOrigins[canonicalOrigin(raw)]
		return ok
	}
	if s.public {
		_, err := parsePublicURL(raw)
		return err == nil
	}
	_, ok := s.engine.fixtures[raw]
	return ok
}

func (t *Tab) fulfillPolicy(p *fetch.EventRequestPaused) {
	t.fulfillPolicyOn(t.ctx, chromedp.FromContext(t.ctx).Target, p)
}
func (t *Tab) fulfillPolicyOn(parent context.Context, client cdp.Session, p *fetch.EventRequestPaused) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	failed := true
	defer func() {
		if failed {
			_, _ = cdp.Call(ctx, client, fetch.FailRequest, fetch.FailRequestParams{RequestID: p.RequestID, ErrorReason: network.ErrorReasonBlockedByClient})
		}
	}()
	if p.Request == nil || !t.session.AllowsURL(p.Request.URL) {
		return
	}
	switch p.Request.Method {
	case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS":
	default:
		return
	}
	gate := t.session.engine.webProxy
	select {
	case gate.slots <- struct{}{}:
		defer func() { <-gate.slots }()
	default:
		return
	}
	headers := http.Header{}
	for k, v := range p.Request.Headers {
		if text, ok := v.(string); ok {
			headers.Set(k, text)
		}
	}
	// Service workers are disabled for named documents; reject their script
	// requests too if Chromium reports them on this target.
	if strings.EqualFold(headers.Get("Service-Worker"), "script") {
		return
	}
	var body []byte
	if p.Request.HasPostData {
		if len(p.Request.PostDataEntries) > 0 {
			for _, part := range p.Request.PostDataEntries {
				if part == nil || len(body)+len(part.Bytes) > 8*1024*1024 {
					return
				}
				body = append(body, part.Bytes...)
			}
		} else {
			// Network.getRequestPostData omits uploaded files. Refuse multipart rather
			// than sending a successful-looking truncated upload.
			if p.NetworkID == "" || strings.HasPrefix(strings.ToLower(headers.Get("Content-Type")), "multipart/") {
				return
			}
			data, err := cdp.Call(ctx, client, network.GetRequestPostData, network.GetRequestPostDataParams{RequestID: p.NetworkID})
			if err != nil || len(data.PostData) > 8*1024*1024 {
				return
			}
			body = data.PostData
		}
	}
	req, err := http.NewRequestWithContext(ctx, p.Request.Method, p.Request.URL, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header = headers
	stripHop(req.Header)
	req.Header.Del("Host")
	req.Header.Del("Content-Length")
	req.Header.Set("Accept-Encoding", "identity")
	response, err := gate.transport.RoundTrip(req)
	if err != nil {
		return
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 && response.StatusCode < 400 && response.Header.Get("Location") != "" {
		u, err := req.URL.Parse(response.Header.Get("Location"))
		if err != nil || !t.session.AllowsURL(u.String()) {
			return
		}
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, 5_000_001))
	if err != nil || len(data) > 5_000_000 {
		return
	}
	stripHop(response.Header)
	response.Header.Del("Content-Length")
	// A fresh incognito named context has no worker registrations. Prevent
	// installation, including the cached-script route, before application JS.
	// This conservative mode disables dedicated workers as well.
	response.Header.Add("Content-Security-Policy", "worker-src 'none'")
	response.Header.Set("Cache-Control", "no-store")
	out := make([]*fetch.HeaderEntry, 0, len(response.Header))
	for k, values := range response.Header {
		for _, v := range values {
			out = append(out, &fetch.HeaderEntry{Name: k, Value: v})
		}
	}
	_, err = cdp.Call(ctx, client, fetch.FulfillRequest, fetch.FulfillRequestParams{RequestID: p.RequestID, ResponseCode: int64(response.StatusCode), ResponseHeaders: out, Body: data})
	failed = err != nil
}

// Named contexts use the same request-isolation design as the original
// engine/browser.mjs fetchRoute. Do not replace it with ContinueRequest:
// Network.setBlockedURLs alone does not cover WebSocketChannelImpl.Connect.
