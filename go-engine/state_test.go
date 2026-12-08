package engine

import (
	"context"
	"encoding/json"
	"os"
	"testing"

	"github.com/chromedp/chromedp"
)

func TestStorageValidationFailsClosed(t *testing.T) {
	cases := []StorageState{
		{Origins: []StorageOrigin{{Origin: "https://127.0.0.1", LocalStorage: []StorageEntry{}}}},
		{Origins: []StorageOrigin{{Origin: "https://example.com/path"}}},
		{Origins: []StorageOrigin{{Origin: "https://example.com", IndexedDB: json.RawMessage("[{}]")}}},
		{Cookies: []StorageCookie{{Domain: "example.com", Path: "/", Expires: -1, PartitionKey: json.RawMessage("\"https://example.com\"")}}},
	}
	for i, state := range cases {
		if err := ValidateStorageState(state, true); err == nil {
			t.Fatalf("invalid state %d accepted", i)
		}
	}
	state := StorageState{Cookies: []StorageCookie{{Name: "n", Value: "v", Domain: "demo.invalid", Path: "/", Expires: -1, SameSite: "Lax"}}, Origins: []StorageOrigin{{Origin: "https://demo.invalid", LocalStorage: []StorageEntry{{Name: "saved", Value: "initial"}}}}}
	if err := ValidateStorageState(state, false); err != nil {
		t.Fatal(err)
	}
	if StorageCanReturn(FixtureURL, StorageState{Origins: []StorageOrigin{{Origin: "https://other.invalid", LocalStorage: []StorageEntry{{Name: "x", Value: "y"}}}}}) {
		t.Fatal("cross-origin storage allowed idle return")
	}
}

func TestStorageHandoffAndIdleSafetyLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	e, err := New(context.Background(), chrome, []byte(fixture), 2, 2, WithNextFixture([]byte("<!doctype html><title>Next</title>")))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	original := StorageState{Cookies: []StorageCookie{{Name: "handoff", Value: "cookie", Domain: "demo.invalid", Path: "/", Expires: -1, Secure: true, SameSite: "Lax"}}, Origins: []StorageOrigin{{Origin: "https://demo.invalid", LocalStorage: []StorageEntry{{Name: "saved", Value: "initial"}}}}}
	s, err := e.OpenWithState(false, &original, &ClientEnvironment{Language: "ru-RU", TimeZone: "Europe/Moscow"})
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	eval := func(script string) string {
		t.Helper()
		value, err := tab.Evaluate(script)
		if err != nil {
			t.Fatal(err)
		}
		return string(value)
	}
	if v := eval("({value:localStorage.getItem('saved'),cookie:document.cookie,language:navigator.language,zone:Intl.DateTimeFormat().resolvedOptions().timeZone})"); v != `{"value":"initial","cookie":"handoff=cookie","language":"ru-RU","zone":"Europe/Moscow"}` {
		t.Fatalf("initial state/env absent: %s", v)
	}
	safe, err := tab.CanReturnToClient()
	if err != nil || !safe {
		t.Fatalf("plain page should return: %v %v", safe, err)
	}
	if err = tab.Type("#message", "unsaved"); err != nil {
		t.Fatal(err)
	}
	safe, err = tab.CanReturnToClient()
	if err != nil || safe {
		t.Fatalf("unsaved form could return: %v %v", safe, err)
	}
	eval("(()=>{localStorage.setItem('saved','changed');localStorage.setItem('second','value');return true})()")
	if err = tab.Navigate(NextURL); err != nil {
		t.Fatal(err)
	}
	exported, err := s.StorageState()
	if err != nil {
		t.Fatal(err)
	}
	before, _ := tab.URL()
	again, err := s.StorageState()
	if err != nil {
		t.Fatal(err)
	}
	a, _ := json.Marshal(exported)
	b, _ := json.Marshal(again)
	if string(a) != string(b) {
		t.Fatalf("export nondeterministic")
	}
	if before != NextURL {
		t.Fatal("export navigated user page")
	}
	if len(exported.Origins) != 1 || len(exported.Origins[0].LocalStorage) != 2 || exported.Origins[0].LocalStorage[0].Value != "changed" {
		t.Fatalf("export lost localStorage: %+v", exported.Origins)
	}
	other, err := e.OpenWithState(false, &exported, nil)
	if err != nil {
		t.Fatal(err)
	}
	next, err := other.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = next.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	var got string
	if err = next.run(chromedp.Func(func(ctx context.Context, c *chromedp.Target) error {
		var e error
		got, e = chromedp.Evaluate[string]("localStorage.getItem('saved')")(ctx, c)
		return e
	})); err != nil {
		t.Fatal(err)
	}
	if got != "changed" {
		t.Fatal("state did not survive second context", got)
	}
	eval("(()=>{sessionStorage.setItem('unsaved','value');return true})()")
	safe, err = tab.CanReturnToClient()
	if err != nil || safe {
		t.Fatalf("sessionStorage page could return: %v %v", safe, err)
	}
	eval("new Promise((resolve,reject)=>{const r=indexedDB.open('must-preserve');r.onsuccess=()=>{r.result.close();resolve(true)};r.onerror=()=>reject(r.error)})")
	if _, err = s.StorageState(); err == nil {
		t.Fatal("IndexedDB state was silently discarded")
	}
	if !s.Alive() {
		t.Fatal("failed export closed the browser")
	}
}
