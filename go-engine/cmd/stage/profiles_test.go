package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func testProfileStore(t *testing.T) *profileStore {
	t.Helper()
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	return newProfileStore(func(k string) string {
		if k == "DOM_MIRROR_PROFILE_DIR" {
			return root
		}
		return ""
	})
}
func emptyProfile(scope string) *savedProfile {
	return &savedProfile{Version: 1, Scope: scope, StorageState: engine.StorageState{Cookies: []engine.StorageCookie{}, Origins: []engine.StorageOrigin{}}, Tabs: []string{engine.FixtureURL}, Active: 0}
}
func TestProfileLegacyFiles(t *testing.T) {
	store := testProfileStore(t)
	const key = "59026e6697a18fed419e0df18c8ee4aa662ab88b47e2fd52f2a4f401fccfd848"
	if got := profileFileKey("work", "site:demo"); got != key {
		t.Fatalf("Node profile key mismatch: %s", got)
	}
	value := emptyProfile("demo")
	value.StorageState.Origins = []engine.StorageOrigin{{Origin: "https://demo.invalid", LocalStorage: []engine.StorageEntry{{Name: "theme", Value: "dark"}}}}
	body, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	filename := filepath.Join(store.root, key+".json")
	if err = os.WriteFile(filename, body, 0600); err != nil {
		t.Fatal(err)
	}
	loaded, err := store.load("work", "demo")
	if err != nil || loaded.StorageState.Origins[0].LocalStorage[0].Value != "dark" {
		t.Fatalf("legacy load %v", err)
	}
	loaded.Active = 0
	loaded.Tabs = append(loaded.Tabs, engine.NextURL)
	if err = store.save("work", "demo", loaded); err != nil {
		t.Fatal(err)
	}
	if err = store.saveLast("work", "demo", engine.NextURL); err != nil {
		t.Fatal(err)
	}
	last, err := store.loadLast("work")
	if err != nil || last.Scope != "demo" || last.URL != engine.NextURL {
		t.Fatalf("last pointer %v %+v", err, last)
	}
	info, err := os.Stat(filename)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("profile is not private")
	}
	entries, err := os.ReadDir(store.root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".tmp") {
			t.Fatal("temporary profile leaked")
		}
	}
}

func TestProfileRejectsUnsupportedWithoutOverwrite(t *testing.T) {
	store := testProfileStore(t)
	filename := filepath.Join(store.root, profileFileKey("work", "site:public")+".json")
	bad := `{"version":1,"scope":"public","tabs":["https://example.com/"],"active":0,"storageState":{"cookies":[],"origins":[{"origin":"https://example.com","localStorage":[],"indexedDB":[{"name":"auth","version":0,"stores":[]}]}]}}`
	if err := os.WriteFile(filename, []byte(bad), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.load("work", "public"); err == nil {
		t.Fatal("malformed IndexedDB accepted")
	}
	if err := store.save("work", "public", emptyProfile("public")); err == nil {
		t.Fatal("unsupported state was overwritten")
	}
	after, _ := os.ReadFile(filename)
	if string(after) != bad {
		t.Fatal("profile changed on failed validation")
	}
	unknown := strings.Replace(bad, `"indexedDB":[{"name":"auth","version":0,"stores":[]}]`, `"newBrowserStorage":{"opaque":1}`, 1)
	if err := os.WriteFile(filename, []byte(unknown), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.load("work", "public"); err == nil {
		t.Fatal("unknown storage format accepted")
	}
}

func TestProfilePathAndConcurrentChangeSafety(t *testing.T) {
	store := testProfileStore(t)
	for _, name := range []string{"../other", "Work", "a/b", strings.Repeat("a", 49)} {
		if _, err := store.load(name, "demo"); err == nil {
			t.Fatalf("accepted name %q", name)
		}
	}
	if _, err := store.load("work", "demo"); err != nil {
		t.Fatal(err)
	}
	value := emptyProfile("demo")
	if err := store.save("work", "demo", value); err != nil {
		t.Fatal(err)
	}
	filename := filepath.Join(store.root, profileFileKey("work", "site:demo")+".json")
	external := emptyProfile("demo")
	external.Tabs = []string{engine.NextURL}
	body, _ := json.Marshal(external)
	if err := os.WriteFile(filename, body, 0600); err != nil {
		t.Fatal(err)
	}
	if err := store.save("work", "demo", value); err == nil {
		t.Fatal("concurrently replaced profile was overwritten")
	}
	after, _ := os.ReadFile(filename)
	if string(after) != string(body) {
		t.Fatal("external revision lost")
	}
	if err := os.Chmod(filename, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := store.load("work", "demo"); err == nil {
		t.Fatal("world-readable profile accepted")
	}
	if err := os.Remove(filename); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "foreign.json")
	if err := os.WriteFile(outside, body, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filename); err != nil {
		t.Fatal(err)
	}
	if _, err := store.load("work", "demo"); err == nil {
		t.Fatal("symlink profile accepted")
	}
}

func TestProfileSessionLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	fixture, err := os.ReadFile("../../../engine/fixture.html")
	if err != nil {
		t.Fatal(err)
	}
	next, err := os.ReadFile("../../../engine/next.html")
	if err != nil {
		t.Fatal(err)
	}
	e, err := engine.New(context.Background(), chrome, fixture, 4, 8, engine.WithNextFixture(next))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, profiles: testProfileStore(t), sites: newSiteRegistry(""), admission: engine.AdmissionConfig{SessionLimit: 4, OwnerLimit: 4}}
	ids := make([]string, 2)
	errs := make([]error, 2)
	var wg sync.WaitGroup
	for i := range ids {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ids[i], _, errs[i] = s.openMCP(toolArgs{Profile: "work", Service: "demo"})
		}(i)
	}
	wg.Wait()
	if errs[0] != nil || errs[1] != nil || ids[0] != ids[1] {
		t.Fatalf("profile opens did not reuse one session: %v %v", ids, errs)
	}
	st := s.sessions[ids[0]]
	st.mu.Lock()
	if _, err = st.tabs[st.active].Evaluate("localStorage.setItem('saved','present')"); err != nil {
		t.Fatal(err)
	}
	tab, err := st.addURL(engine.NextURL)
	if err != nil {
		t.Fatal(err)
	}
	st.active = tab
	s.expire(ids[0], st)
	if !st.closed {
		t.Fatal("profile could not be saved and closed")
	}
	st.mu.Unlock()
	yes := true
	_, restored, err := s.openMCP(toolArgs{Profile: "work", Resume: &yes})
	if err != nil {
		t.Fatal(err)
	}
	restored.mu.Lock()
	defer restored.mu.Unlock()
	if len(restored.tabs) != 2 {
		t.Fatalf("restored tabs=%d", len(restored.tabs))
	}
	firstURL, err := restored.tabs[restored.order[0]].URL()
	if err != nil || firstURL != engine.FixtureURL || restored.active != restored.order[1] {
		t.Fatalf("saved tab order or active index changed: first=%q active=%q order=%v err=%v", firstURL, restored.active, restored.order, err)
	}
	url, err := restored.tabs[restored.active].URL()
	if err != nil || url != engine.NextURL {
		t.Fatalf("active tab not restored: %q %v", url, err)
	}
	value, err := restored.tabs[restored.active].Evaluate("localStorage.getItem('saved')")
	if err != nil || value != "\"present\"" {
		t.Fatalf("profile storage not restored: %q %v", value, err)
	}
}

func TestProfileSupportedIndexedDBRoundTrip(t *testing.T) {
	store := testProfileStore(t)
	value := emptyProfile("public")
	value.Tabs = []string{"https://example.com/"}
	value.StorageState.Origins = []engine.StorageOrigin{{Origin: "https://example.com", LocalStorage: []engine.StorageEntry{}, IndexedDB: json.RawMessage(`[{"name":"auth","version":1,"stores":[]}]`)}}
	if err := store.save("work", "public", value); err != nil {
		t.Fatal("valid IndexedDB profile rejected", err)
	}
	loaded, err := store.load("work", "public")
	if err != nil || loaded == nil || len(loaded.StorageState.Origins) != 1 {
		t.Fatalf("valid IndexedDB profile did not round-trip: %+v %v", loaded, err)
	}
	if string(loaded.StorageState.Origins[0].IndexedDB) != string(value.StorageState.Origins[0].IndexedDB) {
		t.Fatal("IndexedDB state changed during profile persistence")
	}
}
