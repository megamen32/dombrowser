package engine

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Literal URLs always use the public baseline. DNS policy is applied at dial time.
var errProtected = errors.New("non-public or protected destination")
var deniedPrefixes = func() []netip.Prefix {
	raw := []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "168.63.129.16/32", "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"}
	out := make([]netip.Prefix, 0, len(raw))
	for _, p := range raw {
		out = append(out, netip.MustParsePrefix(p))
	}
	return out
}()
var globalIPv6 = netip.MustParsePrefix("2000::/3")

func publicIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsMulticast() || addr.IsUnspecified() {
		return false
	}
	if addr.Is6() && !globalIPv6.Contains(addr) {
		return false
	}
	for _, prefix := range deniedPrefixes {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

func cleanHost(host string) (string, error) {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if host == "" || strings.ContainsAny(host, "/%\\\x00\r\n\t ") {
		return "", errProtected
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if !publicIP(ip) {
			return "", errProtected
		}
		return ip.Unmap().String(), nil
	}
	if !strings.Contains(host, ".") {
		return "", errProtected
	}
	for _, suffix := range []string{".localhost", ".local", ".internal", ".home.arpa", ".invalid", ".test", ".example", ".onion"} {
		if strings.HasSuffix(host, suffix) {
			return "", errProtected
		}
	}
	return host, nil
}

func parsePublicURL(raw string) (*url.URL, error) {
	if len(raw) > 8192 {
		return nil, errors.New("URL too large")
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.User != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.Opaque != "" {
		return nil, errors.New("expected ordinary public HTTP(S) URL")
	}
	if _, err = cleanHost(u.Hostname()); err != nil {
		return nil, err
	}
	if p := u.Port(); p != "" && (u.Scheme == "http" && p != "80" || u.Scheme == "https" && p != "443") {
		return nil, errors.New("preview permits only HTTP port 80 and HTTPS port 443")
	}
	return u, nil
}

func ValidatePublicURL(raw string) error { _, err := parsePublicURL(raw); return err }

type publicProxy struct {
	bezBridge string
	addr      string
	server    *http.Server
	transport *http.Transport
	lookup    func(context.Context, string, string) ([]netip.Addr, error)
	dialTCP   func(context.Context, string, string) (net.Conn, error)
	slots     chan struct{}
	rejected  atomic.Uint64
	mu        sync.Mutex
	closed    bool
	tunnels   map[net.Conn]struct{}
}

const (
	minPublicProxySlots        = 64
	maxPublicProxySlots        = 4096
	publicProxySlotsPerSession = 12
)

// A tunnel retains a slot while Chromium keeps its connection alive. Scale
// that finite budget with session admission, preserving the old small-worker
// default. Clamp before multiplying so embedded callers cannot overflow it.
func publicProxyLimit(sessions int) int {
	if sessions > maxPublicProxySlots/publicProxySlotsPerSession {
		return maxPublicProxySlots
	}
	return max(minPublicProxySlots, max(0, sessions)*publicProxySlotsPerSession)
}

func newPublicProxy(sessionLimits ...int) *publicProxy {
	limit := minPublicProxySlots
	if len(sessionLimits) > 0 {
		limit = publicProxyLimit(sessionLimits[0])
	}
	dialer := &net.Dialer{KeepAlive: 30 * time.Second}
	p := &publicProxy{lookup: net.DefaultResolver.LookupNetIP, dialTCP: dialer.DialContext, slots: make(chan struct{}, limit), tunnels: map[net.Conn]struct{}{}}
	p.transport = &http.Transport{
		Proxy: nil, DialContext: p.dial, MaxIdleConns: 64, MaxIdleConnsPerHost: 4, MaxConnsPerHost: 16,
		IdleConnTimeout: 30 * time.Second, ResponseHeaderTimeout: 20 * time.Second,
		ExpectContinueTimeout: time.Second, DisableCompression: true,
	}
	return p
}

func startPublicProxy(sessionLimits ...int) (*publicProxy, error) {
	p := newPublicProxy(sessionLimits...)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	p.addr = "http://" + ln.Addr().String()
	p.server = &http.Server{Handler: p, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 60 * time.Second, WriteTimeout: 60 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 32768}
	go p.server.Serve(ln)
	return p, nil
}

func (p *publicProxy) resolve(ctx context.Context, host string) ([]netip.Addr, error) {
	cfg, err := networkConfig()
	if err != nil {
		return nil, err
	}
	return p.resolveWith(ctx, host, cfg)
}

func (p *publicProxy) resolveWith(ctx context.Context, host string, cfg networkPolicy) ([]netip.Addr, error) {
	name, err := cleanHost(host)
	if err != nil {
		return nil, err
	}
	if ip, err := netip.ParseAddr(name); err == nil {
		if !cfg.permits(ip, false) {
			return nil, errProtected
		}
		return []netip.Addr{ip.Unmap()}, nil
	}
	var ips []netip.Addr
	if len(cfg.servers) > 0 {
		ips, err = cfg.lookup(ctx, name+".")
	} else {
		ips, err = p.lookup(ctx, "ip", name+".")
	}
	if err != nil {
		return nil, fmt.Errorf("public DNS lookup failed: %w", err)
	}
	if len(ips) == 0 {
		return nil, errors.New("no DNS answer")
	}
	for _, ip := range ips {
		if !cfg.permits(ip, true) {
			return nil, errProtected
		}
	}
	return ips, nil
}

func (p *publicProxy) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || (port != "80" && port != "443") {
		return nil, errProtected
	}
	cfg, err := networkConfig()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, cfg.timeout)
	defer cancel()
	ips, err := p.resolveWith(ctx, host, cfg)
	if err != nil {
		return nil, err
	}
	// Dial literal validated IPs, not the hostname. No second DNS resolution.
	// Prefer IPv4 for a server that may lack IPv6 egress.
	var last error
	for _, v4 := range []bool{true, false} {
		for _, ip := range ips {
			ip = ip.Unmap()
			if ip.Is4() != v4 {
				continue
			}
			conn, e := p.dialTCP(ctx, "tcp", net.JoinHostPort(ip.String(), port))
			if e == nil {
				return conn, nil
			}
			last = e
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
		}
	}
	if last == nil {
		last = errProtected
	}
	return nil, last
}

func stripHop(h http.Header) {
	for _, line := range h.Values("Connection") {
		for _, name := range strings.Split(line, ",") {
			h.Del(strings.TrimSpace(name))
		}
	}
	for _, name := range []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "TE", "Trailer", "Transfer-Encoding", "Upgrade"} {
		h.Del(name)
	}
}

func proxyFailure(w http.ResponseWriter, err error) {
	if errors.Is(err, errProtected) {
		http.Error(w, "destination denied by public network policy", 403)
		return
	}
	http.Error(w, "public destination unavailable", 502)
}

func (p *publicProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	select {
	case p.slots <- struct{}{}:
		defer func() { <-p.slots }()
	default:
		p.rejected.Add(1)
		http.Error(w, "proxy capacity", 503)
		return
	}
	if r.Method == http.MethodConnect {
		p.connect(w, r)
		return
	}
	// Browser sends absolute-form HTTP requests. Never accept origin-form or
	// upstream TLS here, nor a Host header that changes the chosen destination.
	if r.URL == nil || r.URL.Scheme != "http" || !r.URL.IsAbs() {
		http.Error(w, "invalid proxy request", 400)
		return
	}
	u, err := parsePublicURL(r.URL.String())
	if err != nil {
		proxyFailure(w, errProtected)
		return
	}
	if r.Header.Get("Upgrade") != "" {
		http.Error(w, "plaintext websocket not supported", 501)
		return
	}
	out := r.Clone(r.Context())
	out.URL = u
	out.RequestURI = ""
	out.Host = u.Host
	out.Header = r.Header.Clone()
	stripHop(out.Header)
	resp, err := p.transport.RoundTrip(out)
	if err != nil {
		proxyFailure(w, err)
		return
	}
	defer resp.Body.Close()
	stripHop(resp.Header)
	for key, vals := range resp.Header {
		for _, v := range vals {
			w.Header().Add(key, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (p *publicProxy) connect(w http.ResponseWriter, r *http.Request) {
	// CONNECT request-target has no scheme or path, only authority:443.
	authority := r.Host
	if r.URL != nil && r.URL.Host != "" {
		authority = r.URL.Host
	}
	host, port, err := net.SplitHostPort(authority)
	if p.bezBridge != "" && authority == p.bezBridge {
		p.serveBezBridge(w)
		return
	}
	if err != nil || port != "443" || strings.ContainsAny(host, "/@?#") {
		proxyFailure(w, errProtected)
		return
	}
	upstream, err := p.dial(r.Context(), "tcp", net.JoinHostPort(host, port))
	if err != nil {
		proxyFailure(w, err)
		return
	}
	defer upstream.Close()
	h, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "CONNECT unsupported", 501)
		return
	}
	client, buf, err := h.Hijack()
	if err != nil {
		return
	}
	defer client.Close()
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.tunnels[client] = struct{}{}
	p.tunnels[upstream] = struct{}{}
	p.mu.Unlock()
	defer func() { p.mu.Lock(); delete(p.tunnels, client); delete(p.tunnels, upstream); p.mu.Unlock() }()
	deadline := time.Now().Add(5 * time.Minute)
	_ = client.SetDeadline(deadline)
	_ = upstream.SetDeadline(deadline)
	if _, err = buf.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	if err = buf.Flush(); err != nil {
		return
	}
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(upstream, buf); done <- struct{}{} }()
	go func() { _, _ = io.Copy(client, upstream); done <- struct{}{} }()
	<-done
	// Closing both ends makes the remaining copier exit even on an idle peer.
	_ = upstream.Close()
	_ = client.Close()
	<-done
}

func (p *publicProxy) Close() {
	p.mu.Lock()
	p.closed = true
	for conn := range p.tunnels {
		_ = conn.Close()
	}
	p.mu.Unlock()
	p.transport.CloseIdleConnections()
	if p.server != nil {
		_ = p.server.Close()
	}
}

// PublicProxyStats contains only aggregate counters for authenticated worker
// diagnostics; destinations and connection identifiers are never exported.
type PublicProxyStats struct {
	Limit    int    `json:"limit"`
	Active   int    `json:"active"`
	Tunnels  int    `json:"tunnels"`
	Rejected uint64 `json:"rejected"`
}

func (e *Engine) PublicProxyStats() PublicProxyStats {
	// webProxy is immutable after New, including across Chromium idle restarts.
	if e == nil || e.webProxy == nil {
		return PublicProxyStats{}
	}
	p := e.webProxy
	p.mu.Lock()
	stats := PublicProxyStats{Limit: cap(p.slots), Active: len(p.slots), Tunnels: len(p.tunnels) / 2, Rejected: p.rejected.Load()}
	p.mu.Unlock()
	return stats
}
