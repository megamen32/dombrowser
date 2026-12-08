package engine

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/security"
	"github.com/chromedp/chromedp"
)

func TestNamedPolicyOriginsFailClosed(t *testing.T) {
	for _, v := range [][]string{{}, {"https://example.com/path"}, {"https://127.0.0.1"}, {"http://example.com:8080"}, {"https://*.example.com"}, {"https://user:pass@example.com"}} {
		if err := ValidateOrigins(v); err == nil {
			t.Fatalf("invalid policy accepted: %v", v)
		}
	}
	if err := ValidateOrigins([]string{"https://example.com", "https://www.iana.org"}); err != nil {
		t.Fatal(err)
	}
}

func TestNamedPolicyNetworkLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	const allowed = "https://allowed.example.com"
	const denied = "https://denied.example.com"
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "DOMBrowser network test"}, DNSNames: []string{"allowed.example.com", "denied.example.com"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(certPEM)
	var mu sync.Mutex
	calls := map[string]int{}
	cookieSeen := map[string]string{}
	bodySeen := ""
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls[r.Host+r.URL.Path]++
		if r.URL.Path == "/cookie" {
			cookieSeen[r.URL.RawQuery] = r.Header.Get("Cookie")
			if r.Method == "POST" {
				b, _ := io.ReadAll(r.Body)
				bodySeen = string(b)
			}
		}
		mu.Unlock()
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html")
			io.WriteString(w, `<!doctype html><title>Policy</title><script>
    window.done=false;window.result={};
    const ws=address=>new Promise(resolve=>{const s=new WebSocket(address);const timer=setTimeout(()=>{s.close();resolve('timeout')},2500);s.onopen=()=>{clearTimeout(timer);s.close();resolve('opened')};s.onerror=()=>{clearTimeout(timer);resolve('blocked')}});
    (async()=>{
      await fetch('/cookie?include',{method:'POST',body:'real-payload',credentials:'include'});
      await fetch('/cookie?omit',{credentials:'omit'});
      await fetch('/set-cookie');
      await fetch('/cookie?after',{credentials:'include'});
      result.secure=isSecureContext;
      result.ws=await ws('wss://allowed.example.com/socket');
      result.deniedws=await ws('wss://denied.example.com/socket');
      result.cross=await fetch('https://denied.example.com/leak',{mode:'no-cors'}).then(()=>true,()=>false);
      result.redirect=await fetch('/redirect').then(()=>true,()=>false);
      result.image=await new Promise(resolve=>{const img=new Image();img.onload=()=>resolve(true);img.onerror=()=>resolve(false);img.src='https://denied.example.com/pixel'});
      result.sw=await navigator.serviceWorker.register('/sw.js').then(()=>true,()=>false);
      result.worker=await new Promise(resolve=>{try{const worker=new Worker('/worker.js');worker.onmessage=()=>{worker.terminate();resolve(true)};worker.onerror=()=>{worker.terminate();resolve(false)}}catch{resolve(false)}});
      window.done=true;
    })().catch(e=>{result.error=e.message;window.done=true});
    </script>`)
		case "/set-cookie":
			w.Header().Add("Set-Cookie", "server=value; Path=/; Secure; HttpOnly; SameSite=Lax")
			io.WriteString(w, "set")
		case "/redirect", "/asset-redirect":
			w.Header().Set("Location", denied+"/leak")
			w.WriteHeader(302)
		case "/sw.js", "/worker.js":
			w.Header().Set("Content-Type", "text/javascript")
			io.WriteString(w, "postMessage('worker')")
		case "/asset.css":
			w.Header().Set("Content-Type", "text/css")
			io.WriteString(w, "body{color:navy}")
		default:
			w.Header().Set("Content-Type", "text/plain")
			io.WriteString(w, "ok")
		}
	}))
	upstream.TLS = &tls.Config{Certificates: []tls.Certificate{pair}}
	upstream.StartTLS()
	defer upstream.Close()
	rewriter := []byte("function rewriteEventJSON(raw){return raw};function rewriteCSSValue(css){return css};function releaseRewriteIndex(){return 'ok'}")
	e, err := New(context.Background(), chrome, []byte(fixture), 2, 2, WithPublicWeb(), WithResourceRewrite(rewriter, ""))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	e.webProxy.lookup = func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	local := strings.TrimPrefix(upstream.URL, "https://")
	e.webProxy.dialTCP = func(ctx context.Context, network, addr string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, local)
	}
	e.webProxy.transport.TLSClientConfig = &tls.Config{RootCAs: roots}
	initial := StorageState{Cookies: []StorageCookie{{Name: "seed", Value: "original", Domain: "allowed.example.com", Path: "/", Expires: -1, Secure: true, HTTPOnly: true, SameSite: "Lax"}}, Origins: []StorageOrigin{}}
	s, err := e.OpenWithPolicy(true, &initial, nil, []string{allowed})
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	// Only this disposable test browser trusts the test endpoint through CDP.
	// Without this, an accidental browser-proxy bypass could fail only because
	// the generated certificate is untrusted, masking a network-policy bug.
	if _, err = cdp.Call(tab.ctx, chromedp.FromContext(tab.ctx).Target, security.SetIgnoreCertificateErrors, security.SetIgnoreCertificateErrorsParams{Ignore: true}); err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(allowed + "/"); err != nil {
		t.Fatal(err)
	}
	var result map[string]any
	until := time.Now().Add(15 * time.Second)
	for time.Now().Before(until) {
		v, err := tab.Evaluate("({done,result})")
		if err != nil {
			t.Fatal(err)
		}
		var data struct {
			Done   bool
			Result map[string]any
		}
		if err = json.Unmarshal([]byte(v), &data); err != nil {
			t.Fatal(err)
		}
		if data.Done {
			result = data.Result
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if result == nil || result["error"] != nil {
		t.Fatalf("page did not complete: %v", result)
	}
	if result["secure"] != true {
		t.Fatal("service worker test did not run in secure context")
	}
	for _, key := range []string{"cross", "redirect", "image", "sw", "worker"} {
		if result[key] != false {
			t.Fatalf("%s escaped gate: %v", key, result)
		}
	}
	for _, key := range []string{"ws", "deniedws"} {
		if result[key] != "blocked" {
			t.Fatalf("%s escaped gate: %v", key, result)
		}
	}
	mu.Lock()
	if bodySeen != "real-payload" || !strings.Contains(cookieSeen["include"], "seed=original") || cookieSeen["omit"] != "" || !strings.Contains(cookieSeen["after"], "server=value") {
		t.Errorf("request body/cookie semantics failed: body=%q cookies=%v", bodySeen, cookieSeen)
	}
	for key, n := range calls {
		if strings.HasPrefix(key, "denied.example.com") || strings.HasSuffix(key, "/socket") || strings.HasSuffix(key, "/sw.js") || strings.HasSuffix(key, "/worker.js") {
			t.Errorf("forbidden request reached upstream: %s (%d)", key, n)
		}
	}
	mu.Unlock()
	if err = tab.Navigate(denied + "/"); err == nil {
		t.Fatal("explicit denied navigation accepted")
	}
	for _, test := range []struct {
		url  string
		code int
	}{{allowed + "/asset.css", 200}, {denied + "/asset.css", 403}, {allowed + "/asset-redirect", 403}} {
		request := httptest.NewRequest("GET", resourceURL(tab.resourcePrefix(), test.url), nil)
		reply := httptest.NewRecorder()
		e.ServeResource(reply, request)
		if reply.Code != test.code {
			t.Fatalf("asset policy: %s got%d want%d", test.url, reply.Code, test.code)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	for key, n := range calls {
		if strings.HasPrefix(key, "denied.example.com") {
			t.Errorf("resource proxy reached forbidden upstream: %s (%d)", key, n)
		}
	}
}
