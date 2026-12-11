package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestLegacyPlaywrightImportAndV2RoundTripLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	codecPath := os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	node := func(mode string, body []byte) []byte {
		t.Helper()
		cmd := exec.Command("node", "test-storage-interop.mjs", mode)
		cmd.Stdin = strings.NewReader(string(body))
		out, err := cmd.Output()
		if err != nil {
			if e, ok := err.(*exec.ExitError); ok {
				t.Fatalf("legacy storage %s: %v %s", mode, err, e.Stderr)
			}
			t.Fatal(err)
		}
		return out
	}
	legacy := node("produce", nil)
	var state StorageState
	if err = json.Unmarshal(legacy, &state); err != nil {
		t.Fatal(err)
	}
	if len(state.Origins) != 1 || !nonemptyJSON(state.Origins[0].IndexedDB) {
		t.Fatal("legacy fixture contains no IndexedDB")
	}
	e, err := New(context.Background(), chrome, []byte(fixture), 2, 2, WithStorageCodec(codec))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.OpenWithState(false, &state, nil)
	if err != nil {
		t.Fatal("legacy import", err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	verify := "(async () => {\n const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('typed-profile');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});\n const tx=db.transaction(['records','keyed'],'readonly'),store=tx.objectStore('records');\n const get=request=>new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});\n const [v,keyed]=await Promise.all([get(store.get('rich')),get(tx.objectStore('keyed').get(['compound',7]))]);\n const ok=db.version===3&&store.keyPath==='id'&&store.index('byName').unique&&v.self===v&&v.bytes instanceof Uint8Array&&v.bytes.join(',')==='0,2,255'&&v.buffer instanceof ArrayBuffer&&new Uint8Array(v.buffer).join(',')==='7,8'&&v.date instanceof Date&&v.date.toISOString()==='2024-01-02T03:04:05.000Z'&&v.regex instanceof RegExp&&v.regex.source==='hello'&&v.regex.flags==='gi'&&v.map instanceof Map&&v.map.get('key').answer===42&&v.set instanceof Set&&v.set.has('x')&&v.set.has(3)&&v.big===12345678901234567890n&&Number.isNaN(v.nan)&&keyed.outOfLine&&localStorage.getItem('profile')==='legacy';\n db.close();return {ok};\n})()"
	got, err := tab.Evaluate(verify)
	if err != nil || got != `{"ok":true}` {
		t.Fatalf("legacy data in Go: %s %v", got, err)
	}
	exported, err := s.StorageState()
	if err != nil {
		t.Fatal("Go export", err)
	}
	if err = ClientStorageTransferable(exported); err == nil {
		t.Fatal("rich profile could be silently reduced during client handoff")
	}
	if exported.StorageVersion != StorageTransferVersion {
		t.Fatal("legacy profile was not upgraded to explicit v2")
	}
	other, err := e.OpenWithState(false, &exported, nil)
	if err != nil {
		t.Fatal("restore versioned native profile", err)
	}
	restored, err := other.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = restored.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	got, err = restored.Evaluate(verify)
	if err != nil || got != `{"ok":true}` {
		t.Fatalf("legacy data after v2 round trip: %s %v", got, err)
	}
	after, err := other.StorageState()
	if err != nil {
		t.Fatal(err)
	}
	originalBytes, _ := json.Marshal(exported)
	restoredBytes, _ := json.Marshal(after)
	if !bytes.Equal(originalBytes, restoredBytes) {
		t.Fatal("v2 export/import changed captured IDB, localStorage or cookie metadata")
	}
	if err = other.Close(); err != nil {
		t.Fatal(err)
	}
	// Machine-bound opaque values must remain a refusal, never an empty object.
	_, err = tab.Evaluate(`(async()=>{const key=await crypto.subtle.generateKey({name:'AES-GCM',length:128},false,['encrypt']);return await new Promise((resolve,reject)=>{const r=indexedDB.open('typed-profile');r.onsuccess=()=>{const db=r.result,tx=db.transaction('records','readwrite');tx.objectStore('records').put({id:'opaque',name:'opaque',payload:key});tx.oncomplete=()=>{db.close();resolve(true)};tx.onerror=()=>reject(tx.error)};r.onerror=()=>reject(r.error)})})()`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.StorageState(); err == nil {
		t.Fatal("nonextractable CryptoKey silently discarded")
	}
	if !s.Alive() {
		t.Fatal("failed export closed context")
	}
}
