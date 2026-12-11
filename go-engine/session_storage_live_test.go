package engine

import (
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/storage"
	"github.com/chromedp/cdproto/target"
)

func TestSessionStorageNativeHistoricalAndFirstScript(t *testing.T) {
	t.Run("supported_native_roundtrip", func(t *testing.T) {
		runSessionStorageNativeHistoricalAndFirstScript(t, false)
	})
	t.Run("unsupported_key_import_preserves_source", func(t *testing.T) {
		runSessionStorageNativeHistoricalAndFirstScript(t, true)
	})
}

func runSessionStorageNativeHistoricalAndFirstScript(t *testing.T, unpairedKeys bool) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN for native sessionStorage acceptance")
	}
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		role, child := "root", "https://frames.example.net/child"
		switch r.URL.Path {
		case "/":
		case "/child":
			role, child = "child", "https://root.example.com/nested"
		case "/nested":
			role, child = "nested", ""
		default:
			http.NotFound(w, r)
			return
		}
		mode := r.URL.Query().Get("mode")
		if mode == "" {
			mode = "seed"
		}
		if mode == "reload" {
			child = ""
		}
		if child != "" {
			child += "?mode=" + mode
		}
		config, _ := json.Marshal(map[string]any{"role": role, "mode": mode, "child": child != "", "unpairedKeys": unpairedKeys})
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, `<!doctype html><meta charset=utf-8><title>Session state</title><body><h1>Session state</h1><script>
const config=%s;
const firstKey=config.unpairedKeys?'\ud800':'\ud83d\ude00', secondKey=config.unpairedKeys?'\ud801':'valid-name';
const expected=()=>sessionStorage.getItem('marker')===config.role&&sessionStorage.getItem('update')==='updated-'+config.role&&
sessionStorage.getItem(firstKey)==='\udfff'&&sessionStorage.getItem(secondKey)==='distinct'&&sessionStorage.getItem('__proto__')==='literal'&&sessionStorage.getItem('deleted')===null;
window.firstSessionStorage=Object.keys(sessionStorage).map(name=>[name,sessionStorage.getItem(name)]).sort(([a],[b])=>a<b?-1:a>b?1:0);
let valid=true;
if(config.mode==='seed'){
 sessionStorage.clear();sessionStorage.marker=config.role;
 sessionStorage.setItem(firstKey,'\udfff');sessionStorage.setItem(secondKey,'distinct');sessionStorage.setItem('__proto__','literal');
 sessionStorage.setItem('update','old');sessionStorage.update='updated-'+config.role;
 sessionStorage.deleted='temporary';delete sessionStorage.deleted;
}else if(config.mode==='verify'){valid=expected();}
window.sessionStorageDone=new Promise(resolve=>{
 let childReady=!config.child;
 const observed=[{role:config.role,url:location.href,first:window.firstSessionStorage}];
 const finish=()=>{
  if(!childReady)return;
  window.sessionStorageDiagnostics=observed;
  if(config.role==='root'){
   if(config.mode==='seed')document.getElementById('session-child')?.remove();
   resolve(valid);
  }else{
   parent.postMessage({kind:'native-session-storage-done',valid,observed},'*');resolve(valid);
  }
 };
 addEventListener('message',event=>{
  if(event.source!==document.getElementById('session-child')?.contentWindow||event.data?.kind!=='native-session-storage-done')return;
  valid=valid&&event.data.valid===true;observed.push(...event.data.observed);childReady=true;finish();
 });
 if(!config.child)finish();else addEventListener('load',finish,{once:true});
});
</script>`, config)
		if child != "" {
			fmt.Fprintf(w, `<iframe id=session-child src="%s"></iframe>`, child)
		}
	}))
	t.Cleanup(upstream.Close)
	spki, err := x509.MarshalPKIXPublicKey(upstream.Certificate().PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(spki)
	wrapper := filepath.Join(t.TempDir(), "session-fixture-chrome")
	quoted := "'" + strings.ReplaceAll(chrome, "'", "'\\''") + "'"
	if err = os.WriteFile(wrapper, []byte("#!/bin/sh\nexec "+quoted+" --ignore-certificate-errors-spki-list="+base64.StdEncoding.EncodeToString(digest[:])+" \"$@\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	e, err := New(context.Background(), wrapper, []byte(fixture), 2, 2, WithPublicWeb())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	e.webProxy.lookup = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host != "root.example.com." && host != "frames.example.net." {
			return nil, errProtected
		}
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	e.webProxy.dialTCP = func(ctx context.Context, _, address string) (net.Conn, error) {
		if address != "93.184.216.34:443" {
			return nil, errProtected
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", strings.TrimPrefix(upstream.URL, "https://"))
	}
	source, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	if err = source.EnableSessionStorageTransfer(1); err != nil {
		t.Fatal(err)
	}
	tab, err := source.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	var traceMu sync.Mutex
	var trace []string
	tab.sessionStorage.mu.Lock()
	tab.sessionStorage.trace = func(id target.SessionID, method string, raw json.RawMessage) {
		traceMu.Lock()
		defer traceMu.Unlock()
		if len(trace) < 128 {
			trace = append(trace, string(id)+" "+method+" "+string(raw))
		}
	}
	tab.sessionStorage.mu.Unlock()
	defer func() {
		if t.Failed() {
			traceMu.Lock()
			t.Log("controlled-fixture native sessionStorage trace:\n" + strings.Join(trace, "\n"))
			traceMu.Unlock()
		}
	}()
	if err = tab.Navigate("https://root.example.com/?mode=seed"); err != nil {
		t.Fatal(err)
	}
	if value, err := tab.Evaluate("window.sessionStorageDone"); err != nil || string(value) != "true" {
		t.Fatalf("native first-script source did not finish: %s %v", value, err)
	}
	if value, err := tab.Evaluate("document.querySelector('iframe')===null"); err != nil || string(value) != "true" {
		t.Fatal("application did not remove its own child tree", err)
	}
	var state SessionStorageState
	for until := time.Now().Add(5 * time.Second); ; {
		state, err = source.SessionStorageState()
		if err == nil {
			break
		}
		if time.Now().After(until) {
			t.Fatal("historical source snapshot", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if len(state.Origins) != 3 {
		t.Fatalf("kept %d native scopes, want root, third-party and A-B-A", len(state.Origins))
	}
	for _, origin := range state.Origins {
		if len(origin.Entries) != 5 {
			t.Fatalf("native key/update/delete lost: %d entries", len(origin.Entries))
		}
		if origin.Partition != nil && (origin.Partition.TopLevelSite != "https://example.com" || !origin.Partition.HasCrossSiteAncestor) {
			t.Fatal("native session partition was flattened")
		}
	}
	raw, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `\udfff`) || (unpairedKeys && (!strings.Contains(string(raw), `\ud800`) || !strings.Contains(string(raw), `\ud801`))) {
		t.Fatal("native DOMString surrogate identity was lost")
	}
	destination, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	if err = destination.EnableSessionStorageTransfer(1); err != nil {
		t.Fatal(err)
	}
	next, err := destination.NewTabWithSessionStorage(state)
	if unpairedKeys {
		if err == nil || next != nil || !strings.Contains(err.Error(), "unpaired UTF-16 sessionStorage keys") {
			t.Fatal("native import accepted keys known to collide after cache turnover", err)
		}
		if len(destination.tabs) != 0 || !source.Alive() {
			t.Fatal("unsupported import published a target or destroyed the source")
		}
		current, inspectErr := source.SessionStorageState()
		currentRaw, _ := json.Marshal(current)
		if inspectErr != nil || string(currentRaw) != string(raw) {
			t.Fatal("unsupported import changed the original raw session namespace", inspectErr)
		}
		if value, inspectErr := tab.Evaluate("expected()"); inspectErr != nil || string(value) != "true" {
			t.Fatal("unsupported import changed the original page's exact native values", inspectErr)
		}
		t.Log("Unsupported unpaired native keys refused; original source retained. This is not a successful handoff.")
		return
	}
	if err != nil {
		t.Fatal("same-target native restore", err)
	}
	if err = next.Navigate("https://root.example.com/?mode=verify"); err != nil {
		t.Fatal(err)
	}
	if value, err := next.Evaluate("window.sessionStorageDone"); err != nil || string(value) != "true" {
		diagnostics, diagnosticErr := next.Evaluate("JSON.stringify(window.sessionStorageDiagnostics)")
		t.Logf("controlled-fixture destination first-script state target=%s: %s error=%v", next.frames.main.id, diagnostics, diagnosticErr)
		docs, docsErr := next.returnStateDocuments()
		t.Logf("controlled-fixture destination frame enumeration: %v", docsErr)
		for _, doc := range docs {
			inspect, stop := context.WithTimeout(next.ctx, timeout)
			key, keyErr := cdp.Call(inspect, doc.target.client, storage.GetStorageKey, storage.GetStorageKeyParams{FrameID: doc.id})
			if keyErr == nil {
				entries, entriesErr := readNativeSessionStorage(inspect, doc.target.client, string(key.StorageKey))
				raw, _ := json.Marshal(entries)
				t.Logf("controlled-fixture destination native frame=%s target=%s key=%s entries=%s error=%v", doc.id, doc.target.id, key.StorageKey, raw, entriesErr)
			} else {
				t.Logf("controlled-fixture destination native frame=%s key error=%v", doc.id, keyErr)
			}
			stop()
		}
		t.Fatalf("first destination scripts did not see original state: %s %v", value, err)
	}
	current, err := destination.SessionStorageState()
	if err != nil {
		t.Fatal("destination native readback", err)
	}
	encoded, _ := json.Marshal(current)
	if string(encoded) != string(raw) {
		t.Fatal("destination snapshot changed original native namespaces")
	}
	ctx, stop := context.WithTimeout(next.ctx, timeout)
	history, err := cdp.Call(ctx, next.frames.main.client, page.GetNavigationHistory, cdp.Empty{})
	stop()
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if strings.Contains(entry.URL, "/.well-known/dombrowser-storage-transfer/") {
			t.Fatal("internal storage helper leaked into destination navigation history")
		}
	}
	if value, err := next.Evaluate("sessionStorage.clear();sessionStorage['latest-after-clear']='newer';return true"); err != nil || string(value) != "true" {
		t.Fatal("clear/new write failed", err)
	}
	if err = next.Navigate("https://root.example.com/?mode=reload"); err != nil {
		t.Fatal(err)
	}
	if value, err := next.Evaluate("JSON.stringify(window.firstSessionStorage)===JSON.stringify([['latest-after-clear','newer']])"); err != nil || string(value) != "true" {
		t.Fatal("a later navigation replayed the initial sessionStorage snapshot", err)
	}
	if !source.Alive() {
		t.Fatal("destination construction destroyed original source")
	}
}
