package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

func TestClientSessionStorageNegotiationAndDrift(t *testing.T) {
	chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithTimeout(context.Background(), 90*time.Second)
	defer stop()
	e, err := engine.New(ctx, chrome, []byte(`<!doctype html><title>Session handoff</title><script>window.initialSessionEntries=JSON.stringify(Object.entries(sessionStorage));window.firstSessionCorrect=sessionStorage.getItem('saved')==='ephemeral-only'&&sessionStorage.getItem('\ud83d\ude00')==='\udfff'&&sessionStorage.getItem('valid-name')==='distinct';</script><p>Session handoff</p>`), 2, 2, engine.WithStorageCodec(codec))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	st := &stage{engine: e, sessions: map[string]*session{}, sockets: make(chan struct{}, 4)}
	if err = st.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	var initial engine.SessionStorageState
	if err = json.Unmarshal([]byte(`{"version":1,"origins":[{"origin":"https://demo.invalid","entries":[{"name":"saved","value":"ephemeral-only"},{"name":"\ud83d\ude00","value":"\udfff"},{"name":"valid-name","value":"distinct"}]}]}`), &initial); err != nil {
		t.Fatal(err)
	}
	for _, request := range []map[string]any{
		{"url": engine.FixtureURL, "sessionStorage": initial},
		{"url": engine.FixtureURL, "sessionStorageTransferVersion": 1},
		{"url": engine.FixtureURL, "sessionStorageTransferVersion": 2, "sessionStorage": initial},
	} {
		reply := clientCall(st, "open", request, clientTestSecret)
		if reply.Code != 400 || len(st.sessions) != 0 {
			t.Fatal("invalid ephemeral negotiation allocated a browser", reply.Code)
		}
	}
	opened := clientCall(st, "open", map[string]any{"url": engine.FixtureURL, "storageTransferVersion": 2, "sessionStorageTransferVersion": 1, "sessionStorage": initial}, clientTestSecret)
	if opened.Code != 200 {
		t.Fatalf("open: %d %s", opened.Code, opened.Body.String())
	}
	var open struct {
		ID      string `json:"session_id"`
		Version int    `json:"sessionStorageTransferVersion"`
	}
	if json.Unmarshal(opened.Body.Bytes(), &open) != nil || open.ID == "" || open.Version != 1 {
		t.Fatal("open did not echo ephemeral negotiation")
	}
	source := st.sessions[open.ID]
	tab := source.tabs[source.active]
	if value, err := tab.Evaluate("window.firstSessionCorrect"); err != nil || string(value) != "true" {
		observed, inspectErr := tab.Evaluate("JSON.stringify({first:window.initialSessionEntries,current:Object.entries(sessionStorage),url:location.href})")
		t.Fatalf("site executed before exact session state was installed: eval=%v inspection=%v fixture=%s", err, inspectErr, observed)
	}
	// Native capture/export retains exact malformed keys while a new native
	// import refuses before Chromium can normalize them in its UTF-8 backend.
	if value, err := tab.Evaluate(`globalThis.sourceHeap={kept:true};globalThis.sourceHeapIdentity=sourceHeap;sessionStorage.setItem('\ud800','\udfff');sessionStorage.setItem('\ud801','distinct');return true`); err != nil || string(value) != "true" {
		t.Fatal("native unsupported-key source setup", err)
	}
	var unsupported engine.SessionStorageState
	if err := json.Unmarshal([]byte(`{"version":1,"origins":[{"origin":"https://demo.invalid","entries":[{"name":"\ud800","value":"\udfff"},{"name":"\ud801","value":"distinct"}]}]}`), &unsupported); err != nil {
		t.Fatal(err)
	}
	rejected := clientCall(st, "open", map[string]any{"url": engine.FixtureURL, "storageTransferVersion": 2, "sessionStorageTransferVersion": 1, "sessionStorage": unsupported}, clientTestSecret)
	if rejected.Code == 200 || !strings.Contains(rejected.Body.String(), "unpaired UTF-16 sessionStorage keys") || len(st.sessions) != 1 || st.pending != 0 || !source.browser.Alive() {
		t.Fatalf("unsupported native import allocated or discarded a session: HTTP %d %s", rejected.Code, rejected.Body.String())
	}
	if value, err := tab.Evaluate(`sourceHeap===sourceHeapIdentity&&sourceHeap.kept&&sessionStorage.getItem('\ud800')==='\udfff'&&sessionStorage.getItem('\ud801')==='distinct'`); err != nil || string(value) != "true" {
		t.Fatal("unsupported native import changed the original source heap or exact values", err)
	}
	legacy := clientCall(st, "prepare-return", map[string]any{"session_id": open.ID, "storageTransferVersion": 2}, clientTestSecret)
	if legacy.Code != 409 || !source.browser.Alive() {
		t.Fatal("negotiated session silently downgraded")
	}
	var preparedSession json.RawMessage
	prepare := func() string {
		t.Helper()
		reply := clientCall(st, "prepare-return", map[string]any{"session_id": open.ID, "storageTransferVersion": 2, "sessionStorageTransferVersion": 1}, clientTestSecret)
		if reply.Code != 200 {
			t.Fatalf("prepare: %d %s", reply.Code, reply.Body.String())
		}
		var data struct {
			Token      string          `json:"return_token"`
			Version    int             `json:"sessionStorageTransferVersion"`
			Session    json.RawMessage `json:"sessionStorage"`
			Persistent json.RawMessage `json:"storageState"`
		}
		if json.Unmarshal(reply.Body.Bytes(), &data) != nil || data.Version != 1 || data.Token == "" || !bytes.Contains(data.Session, []byte("ephemeral-only")) {
			t.Fatal("prepared sessionStorage envelope missing")
		}
		if bytes.Contains(data.Persistent, []byte("ephemeral-only")) {
			t.Fatal("tab sessionStorage entered persistent StorageState")
		}
		if !bytes.Contains(data.Session, []byte(`\ud800`)) || !bytes.Contains(data.Session, []byte(`\ud801`)) {
			t.Fatal("distinct surrogate keys were lost on HTTP return")
		}
		preparedSession = append(json.RawMessage(nil), data.Session...)
		return data.Token
	}
	for index, seed := range []string{
		"sessionStorage['between-prepare-and-commit']='kept';return true",
		"sessionStorage.setItem('after-freeze-capture','kept');return true",
	} {
		if index == 1 {
			if value, err := tab.Evaluate("document.addEventListener('freeze',()=>sessionStorage.setItem('freeze-late','kept'),{once:true});return true"); err != nil || string(value) != "true" {
				t.Fatal("native freeze mutation setup", err)
			}
		}
		ticket := prepare()
		if index == 1 && !bytes.Contains(preparedSession, []byte("freeze-late")) {
			t.Fatal("accepted freeze-handler sessionStorage missing from prepared HTTP payload")
		}
		if value, err := tab.Evaluate(seed); err != nil || string(value) != "true" {
			t.Fatal("native mutation setup", err)
		}
		committed := clientCall(st, "commit-return", map[string]any{"session_id": open.ID, "return_token": ticket}, clientTestSecret)
		if committed.Code != 409 || !strings.Contains(committed.Body.String(), "sessionStorage changed") || !source.browser.Alive() {
			t.Fatalf("drifting sessionStorage was discarded: %d %s", committed.Code, committed.Body.String())
		}
		if source.returning != nil {
			t.Fatal("drift retained stale return ticket")
		}
		condition := "sessionStorage.getItem('between-prepare-and-commit')==='kept'"
		if index == 1 {
			condition += "&&sessionStorage.getItem('freeze-late')==='kept'&&sessionStorage.getItem('after-freeze-capture')==='kept'"
		}
		if value, err := tab.Evaluate("new Promise(resolve=>setTimeout(()=>resolve(" + condition + "),0))"); err != nil || string(value) != "true" {
			t.Fatal("refusal did not resume and preserve original source", err)
		}
	}
	ticket := prepare()
	args := map[string]any{"session_id": open.ID, "return_token": ticket}
	for i := 0; i < 2; i++ {
		reply := clientCall(st, "commit-return", args, clientTestSecret)
		if reply.Code != 200 {
			t.Fatalf("validated commit/retry: %d %s", reply.Code, reply.Body.String())
		}
	}
	if source.browser.Alive() || st.sessions[open.ID] != nil {
		t.Fatal("validated handoff did not dispose source")
	}
}
