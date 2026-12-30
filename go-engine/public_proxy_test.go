package engine

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"testing"
)

func TestPublicAddressPolicy(t *testing.T) {
	for _, ip := range []string{"127.0.0.1", "0.0.0.0", "10.0.0.1", "172.16.0.2", "192.168.1.1", "169.254.169.254", "100.100.100.200", "192.0.2.1", "198.18.1.1", "168.63.129.16", "224.1.1.1", "240.0.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "2001:db8::1", "2002:7f00:1::", "64:ff9b::7f00:1"} {
		if publicIP(netip.MustParseAddr(ip)) {
			t.Errorf("allowed protected IP %s", ip)
		}
	}
	for _, ip := range []string{"1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"} {
		if !publicIP(netip.MustParseAddr(ip)) {
			t.Errorf("denied %s", ip)
		}
	}
	for _, u := range []string{"http://localhost", "https://127.0.0.1", "file:///etc/passwd", "http://user:pass@example.com", "https://example.com:22", "http://metadata.google.internal", "https://[::1]"} {
		if _, err := parsePublicURL(u); err == nil {
			t.Errorf("allowed %s", u)
		}
	}
}
func TestNetworkPolicy(t *testing.T) {
	for _, bad := range []string{`null`, `{"allow":["bad"]}`, `{"deny":["bad"]}`, `{"dnsServers":["bad"]}`, `{"connectTimeoutMs":0}`, `{"unknown":true}`, `{} {}`} {
		if _, err := parseNetworkPolicy([]byte(bad), ""); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	cfg, err := parseNetworkPolicy([]byte(`{"allow":["203.0.113.1/32"],"deny":["8.8.8.0/24"],"dnsServers":["::1"]}`), "")
	if err != nil || len(cfg.servers) != 1 || cfg.servers[0] != "[::1]:53" {
		t.Fatal(cfg, err)
	}
	for ip, want := range map[string]bool{"203.0.113.1": true, "203.0.113.2": false, "127.0.0.1": false, "8.8.8.8": false, "1.1.1.1": true} {
		if cfg.permits(netip.MustParseAddr(ip), true) != want {
			t.Error(ip)
		}
	}
}

// The same table as engine/network-policy.test.mjs: an address named in allow
// is a permitted resolver answer even when private, never a literal URL.
func TestNetworkPolicyNamedAddress(t *testing.T) {
	cfg, err := parseNetworkPolicy([]byte(`{"allow":["10.0.0.1","10.0.0.2","fd00::1"],"deny":["10.0.0.2/32","8.8.8.0/24"]}`), "")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		ip   string
		dns  bool
		want bool
	}{
		{"home address named in allow is a resolver answer", "10.0.0.1", true, true},
		{"home IPv6 named in allow", "fd00::1", true, true},
		{"mapped home address named in allow", "::ffff:10.0.0.1", true, true},
		{"the same address in the link itself", "10.0.0.1", false, false},
		{"home address not named", "10.0.0.9", true, false},
		{"named, but deny wins", "10.0.0.2", true, false},
		{"public, but deny wins", "8.8.8.8", true, false},
		{"public", "1.1.1.1", true, true},
		{"public literal", "1.1.1.1", false, true},
	} {
		if got := cfg.permits(netip.MustParseAddr(tc.ip), tc.dns); got != tc.want {
			t.Errorf("%s: %s dns=%v got %v, want %v", tc.name, tc.ip, tc.dns, got, tc.want)
		}
	}
}

func TestNetworkPolicyReload(t *testing.T) {
	path := t.TempDir() + "/network.json"
	t.Setenv("DOM_MIRROR_NETWORK_CONFIG", path)
	t.Setenv("DOM_MIRROR_ALLOW_ADDRESSES", "203.0.113.1/32")
	p := newPublicProxy()
	defer p.Close()
	answer := netip.MustParseAddr("203.0.113.1")
	p.lookup = func(context.Context, string, string) ([]netip.Addr, error) { return []netip.Addr{answer}, nil }
	for _, tc := range []struct {
		body string
		ok   bool
	}{
		{`{}`, true}, {`{"allow":[]}`, false}, {`{"allow":["203.0.113.1"]}`, true},
		{`{"deny":["203.0.113.0/24"]}`, false}, {`{"dnsServers":["bad"]}`, false},
	} {
		if err := os.WriteFile(path, []byte(tc.body), 0600); err != nil {
			t.Fatal(err)
		}
		_, err := p.resolve(context.Background(), "fonts.example.org")
		if (err == nil) != tc.ok {
			t.Errorf("%s: %v", tc.body, err)
		}
		if _, err = p.resolve(context.Background(), answer.String()); err == nil {
			t.Fatal("literal accepted")
		}
	}
}

func TestPublicProxyMixedDNS(t *testing.T) {
	p := newPublicProxy()
	defer p.Close()
	p.lookup = func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("127.0.0.1")}, nil
	}
	p.dialTCP = func(context.Context, string, string) (net.Conn, error) {
		t.Fatal("mixed DNS must not dial")
		return nil, errors.New("unexpected dial")
	}
	w := httptest.NewRecorder()
	p.ServeHTTP(w, httptest.NewRequest("GET", "http://mixed.example.com/", nil))
	if w.Code != 403 {
		t.Fatalf("expected 403, got %d: %s", w.Code, w.Body.String())
	}
	w = httptest.NewRecorder()
	p.ServeHTTP(w, httptest.NewRequest("CONNECT", "127.0.0.1:443", nil))
	if w.Code != 403 {
		t.Fatal("private CONNECT accepted")
	}
}
func TestPublicProxyPinsDNSAndDoesNotFollowRedirect(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "public.example.com" || r.Header.Get("Proxy-Authorization") != "" {
			t.Error("wrong target or leaked proxy header")
		}
		w.Header().Set("Location", "http://127.0.0.1/private")
		w.WriteHeader(302)
		_, _ = io.WriteString(w, "redirect")
	}))
	defer backend.Close()
	p := newPublicProxy()
	defer p.Close()
	p.lookup = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host != "public.example.com." {
			t.Errorf("unexpected DNS name %s", host)
		}
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	p.dialTCP = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != "93.184.216.34:80" {
			t.Errorf("not pinned: %s", addr)
		}
		return (&net.Dialer{}).DialContext(ctx, network, strings.TrimPrefix(backend.URL, "http://"))
	}
	w := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "http://public.example.com/test", nil)
	req.Header.Set("Proxy-Authorization", "test")
	p.ServeHTTP(w, req)
	if w.Code != 302 || w.Header().Get("Location") != "http://127.0.0.1/private" || w.Body.String() != "redirect" {
		t.Fatalf("incorrect forwarding: %d %s", w.Code, w.Body.String())
	}
}

func TestPublicBrowserLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" || os.Getenv("PUBLIC_WEB_TEST") != "1" {
		t.Skip("set CHROME_BIN and PUBLIC_WEB_TEST=1 for public browser smoke")
	}
	targetURL := os.Getenv("PUBLIC_WEB_TEST_URL")
	if targetURL == "" {
		targetURL = "https://example.com/"
	}
	if err := ValidatePublicURL(targetURL); err != nil {
		t.Fatalf("invalid PUBLIC_WEB_TEST_URL: %v", err)
	}
	e, err := New(context.Background(), chrome, []byte("<title>fixture</title>"), 1, 1, WithPublicWeb())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(targetURL); err != nil {
		t.Fatal(err)
	}
	text, err := tab.PageText()
	loaded := strings.Contains(text, "documentation examples") || strings.Contains(text, "Example Domain")
	if expected := os.Getenv("PUBLIC_WEB_TEST_TEXT"); expected != "" {
		loaded = strings.Contains(text, expected)
	}
	if err != nil || !loaded {
		t.Fatalf("public page not loaded: %q, %v", text, err)
	}
	if err = tab.Navigate("http://127.0.0.1/"); err == nil {
		t.Fatal("private navigation allowed")
	}
	jpeg, err := tab.JPEG()
	if err != nil || len(jpeg) < 1000 {
		t.Fatalf("public screenshot not available: %v", err)
	}
}
