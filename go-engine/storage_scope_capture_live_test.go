package engine

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

func TestStorageScopesSurviveFrameRemovalLive(t *testing.T) {
	codecPath := os.Getenv("STORAGE_CODEC_BUNDLE")
	if codecPath == "" {
		t.Skip("set STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	s, tab := controlledFrameTab(t)
	s.engine.storageSource = string(codec)
	markers := map[string]string{
		"https://root.example.com/":        "first-party",
		"https://frames.example.net/child": "third-party",
		"https://root.example.com/nested":  "same-site-cross-ancestor",
	}
	visit := func(tab *Tab, write bool) {
		t.Helper()
		found := map[string]frameDocument{}
		for until := time.Now().Add(8 * time.Second); time.Now().Before(until); {
			tab.frames.mu.Lock()
			for _, d := range tab.frames.docs {
				if _, ok := markers[d.url]; ok && d.target != nil && d.execution != 0 {
					found[d.url] = *d
				}
			}
			tab.frames.mu.Unlock()
			if len(found) == len(markers) {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if len(found) != len(markers) {
			t.Fatal("controlled native frame scopes are missing")
		}
		for url, marker := range markers {
			d := found[url]
			value, _ := json.Marshal(marker)
			expression := `(async()=>{
 const marker=MARKER,write=WRITE;
 const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('',3);r.onupgradeneeded=()=>r.result.createObjectStore('');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
 const tx=db.transaction('',write?'readwrite':'readonly'),store=tx.objectStore('');
 const request=write?store.put(marker,'scope'):store.get('scope');
 const result=await new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
 await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error)});db.close();
 if(write)localStorage.setItem('scope',marker);
 return write||result===marker&&localStorage.getItem('scope')===marker;
})()`
			expression = strings.ReplaceAll(expression, "MARKER", string(value))
			expression = strings.ReplaceAll(expression, "WRITE", map[bool]string{true: "true", false: "false"}[write])
			err := tab.withNativeTarget(d.handle(), func(ctx context.Context, c *chromedp.Target) error {
				raw, err := evalPageJSON(ctx, c, expression)
				if err == nil && string(raw) != "true" {
					t.Fatalf("native scope %s did not retain its distinct state", marker)
				}
				return err
			})
			if err != nil {
				t.Fatalf("native scope %s: %v", marker, err)
			}
		}
	}
	visit(tab, true)
	// No current frame can reveal these scopes at export time. The native keys
	// observed while the documents were alive must survive their removal.
	if err = tab.Navigate("about:blank"); err != nil {
		t.Fatal(err)
	}
	state, err := s.StorageState()
	if err != nil {
		t.Fatal("export after frame removal", err)
	}
	seen := map[string]bool{}
	for _, origin := range state.Origins {
		for _, item := range origin.LocalStorage {
			if item.Name != "scope" {
				continue
			}
			seen[item.Value] = true
			if item.Value == "first-party" {
				if origin.Partition != nil {
					t.Fatal("first-party scope became partitioned")
				}
			} else if origin.Partition == nil || origin.Partition.TopLevelSite != "https://example.com" || !origin.Partition.HasCrossSiteAncestor {
				t.Fatalf("partition descriptor was flattened for %s", item.Value)
			}
			if !nonemptyJSON(origin.IndexedDB) {
				t.Fatal("native scoped IndexedDB was dropped")
			}
		}
	}
	if len(seen) != len(markers) {
		t.Fatalf("historical native scopes were lost: kept %d of %d", len(seen), len(markers))
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	other, err := s.engine.OpenWithState(true, &state, nil)
	if err != nil {
		t.Fatal("restore native scopes", err)
	}
	next, err := other.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = next.Navigate("https://root.example.com/"); err != nil {
		t.Fatal(err)
	}
	visit(next, false)
}
