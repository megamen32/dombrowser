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
	"testing"
)

// The application commits its own storage and removes the entire child tree.
// There is no test-side navigation or wait for the engine's capture registry
// between those writes and removal.
func TestStorageScopesSurviveApplicationFrameRemovalLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	framePath, codecPath := os.Getenv("FRAME_DOM_BUNDLE"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || framePath == "" || codecPath == "" {
		t.Skip("set CHROME_BIN, FRAME_DOM_BUNDLE and STORAGE_CODEC_BUNDLE")
	}
	read := func(path string) []byte {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	rrPath := os.Getenv("RRWEB_BUNDLE")
	if rrPath == "" {
		rrPath = "../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs"
	}
	rootURL := "https://root.example.com/"
	markers := map[string]string{
		"/":       "lifecycle-first-party",
		"/child":  "lifecycle-third-party",
		"/nested": "lifecycle-same-site-cross-ancestor",
	}
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		marker, ok := markers[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		readOnly := r.URL.Query().Get("read") == "1"
		childURL := ""
		switch r.URL.Path {
		case "/":
			childURL = "https://frames.example.net/child"
		case "/child":
			childURL = "https://root.example.com/nested"
		}
		if childURL != "" && readOnly {
			childURL += "?read=1"
		}
		config, _ := json.Marshal(map[string]any{"marker": marker, "readOnly": readOnly, "child": childURL != "", "root": r.URL.Path == "/"})
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>Native storage lifecycle</title><body><h1>Native storage lifecycle</h1>
<script>
const config=%s;
window.scopeLifecycle=new Promise((resolve,reject)=>{
 let selfReady=false,childCount=0,childReady=!config.child;
 const child=()=>document.getElementById('scope-child');
 const fail=error=>{
  document.body.dataset.failed=String(error?.name||'Error');
  if(!config.root)parent.postMessage({kind:'scope-failed'},'*');
  reject(error);
 };
 const finish=()=>{
  if(!selfReady||!childReady)return;
  const count=1+childCount;
  if(config.root){child().remove();document.body.dataset.removed='true';}
  else parent.postMessage({kind:'scope-ready',count},'*');
  resolve(count);
 };
 addEventListener('message',event=>{
  if(!config.child||event.source!==child()?.contentWindow)return;
  if(event.data?.kind==='scope-failed'){fail(Error('Child storage did not complete'));return;}
  if(event.data?.kind!=='scope-ready'||!Number.isInteger(event.data.count))return;
  childCount=event.data.count;childReady=true;finish();
 });
 (async()=>{
  const request=pending=>new Promise((resolve,reject)=>{pending.onsuccess=()=>resolve(pending.result);pending.onerror=()=>reject(pending.error);});
  if(config.readOnly){
   if(localStorage.getItem('scope-lifecycle')!==config.marker)throw Error('Local storage scope was not restored');
   if(!(await indexedDB.databases()).some(database=>database.name==='scope-lifecycle'&&database.version===3))throw Error('IndexedDB scope was not restored');
  }else localStorage.setItem('scope-lifecycle',config.marker);
  const opening=indexedDB.open('scope-lifecycle',3);
  opening.onupgradeneeded=()=>{
   if(config.readOnly){opening.transaction.abort();return;}
   opening.result.createObjectStore('records');
  };
  const database=await request(opening);
  try{
   const transaction=database.transaction('records',config.readOnly?'readonly':'readwrite');
   const done=new Promise((resolve,reject)=>{transaction.oncomplete=resolve;transaction.onabort=transaction.onerror=()=>reject(transaction.error||Error('Native transaction aborted'));});
   const store=transaction.objectStore('records');
   const value=await request(config.readOnly?store.get('marker'):store.put(config.marker,'marker'));
   await done;
   if(config.readOnly&&value!==config.marker)throw Error('IndexedDB partition was flattened');
  }finally{database.close();}
  selfReady=true;finish();
 })().catch(fail);
});
</script>`, config)
		if childURL != "" {
			fmt.Fprintf(w, `<iframe id="scope-child" src="%s"></iframe>`, childURL)
		}
	}))
	t.Cleanup(upstream.Close)
	spki, err := x509.MarshalPKIXPublicKey(upstream.Certificate().PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(spki)
	wrapper := filepath.Join(t.TempDir(), "lifecycle-fixture-chrome")
	quotedChrome := "'" + strings.ReplaceAll(chrome, "'", "'\\''") + "'"
	if err = os.WriteFile(wrapper, []byte("#!/bin/sh\nexec "+quotedChrome+" --ignore-certificate-errors-spki-list="+base64.StdEncoding.EncodeToString(digest[:])+" \"$@\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	e, err := New(context.Background(), wrapper, []byte(fixture), 1, 2, WithPublicWeb(), WithRecorder(read(rrPath)),
		WithResourceRewrite(generatedRewriter(t), ""), WithFrameDOM(read(framePath)), WithStorageCodec(read(codecPath)))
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
	awaitApplication := func(tab *Tab) {
		t.Helper()
		value, err := tab.Evaluate(`window.scopeLifecycle`)
		if err != nil || string(value) != "3" {
			t.Fatalf("application did not confirm all three native scopes: result=%s error=%v", value, err)
		}
		value, err = tab.Evaluate(`document.body.dataset.removed==='true'&&document.querySelector('iframe')===null`)
		if err != nil || string(value) != "true" {
			t.Fatalf("application did not remove its child tree: result=%s error=%v", value, err)
		}
	}
	s, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(rootURL); err != nil {
		t.Fatal(err)
	}
	awaitApplication(tab)
	state, err := s.StorageState()
	if err != nil {
		t.Fatal("export after application removed its own frames", err)
	}
	seen := map[string]bool{}
	for _, origin := range state.Origins {
		for _, entry := range origin.LocalStorage {
			if entry.Name != "scope-lifecycle" {
				continue
			}
			seen[entry.Value] = true
			if entry.Value == markers["/"] {
				if origin.Partition != nil {
					t.Fatal("root storage was spuriously partitioned")
				}
			} else if origin.Partition == nil || origin.Partition.TopLevelSite != "https://example.com" || !origin.Partition.HasCrossSiteAncestor {
				t.Fatalf("historical native partition was lost for %s", entry.Value)
			}
			if !nonemptyJSON(origin.IndexedDB) {
				t.Fatal("historical native IndexedDB was omitted")
			}
		}
	}
	for _, marker := range markers {
		if !seen[marker] {
			t.Fatalf("missing application storage scope %s", marker)
		}
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	restored, err := e.OpenWithState(true, &state, nil)
	if err != nil {
		t.Fatal("restore application scopes", err)
	}
	next, err := restored.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = next.Navigate(rootURL + "?read=1"); err != nil {
		t.Fatal(err)
	}
	awaitApplication(next)
}
