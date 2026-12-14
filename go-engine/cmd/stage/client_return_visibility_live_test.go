package main

import (
	"context"
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

// Every hidden/freeze transition writes again. Repeating prepare on an active
// source and hiding only at commit can never converge on an accepted snapshot.
func TestClientReturnCapturesNativeVisibilityBeforeRestore(t *testing.T) {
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
	e, err := engine.New(ctx, chrome, []byte(`<!doctype html><title>Visibility transfer</title><p>Owned source</p>`), 1, 1, engine.WithStorageCodec(codec))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, sockets: make(chan struct{}, 4)}
	if err = s.configureClient(clientTestSecret); err != nil {
		t.Fatal(err)
	}
	defer s.shutdownSessions()
	opened := clientCall(s, "open", map[string]any{"url": engine.FixtureURL, "storageTransferVersion": 2, "sessionStorageTransferVersion": 1, "sessionStorage": engine.SessionStorageState{Version: 1, Origins: []engine.SessionStorageOrigin{}}}, clientTestSecret)
	var open struct {
		ID string `json:"session_id"`
	}
	if opened.Code != 200 || json.Unmarshal(opened.Body.Bytes(), &open) != nil || open.ID == "" {
		t.Fatalf("owned source open HTTP %d: %s", opened.Code, opened.Body.String())
	}
	st := s.sessions[open.ID]
	tab := st.tabs[st.active]
	evaluate := func(code string) string {
		t.Helper()
		value, err := tab.Evaluate(code)
		if err != nil {
			t.Fatal(err)
		}
		return string(value)
	}
	if evaluate("document.visibilityState") != `"visible"` {
		t.Fatal("native source must start visible for the lifecycle control")
	}
	evaluate(`globalThis.visibilitySource={kept:true};globalThis.visibilitySourceIdentity=visibilitySource;globalThis.hiddenSaves=0;globalThis.freezeSaves=0;
 document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden'){const value=String(++hiddenSaves);localStorage.setItem('visibility-save',value);sessionStorage.setItem('visibility-save',value);document.cookie='visibility-save='+value+'; Path=/; Secure; SameSite=Lax'}});
 document.addEventListener('freeze',()=>{const value=String(++freezeSaves);localStorage.setItem('freeze-save',value);sessionStorage.setItem('freeze-save',value)});true`)
	type snapshot struct {
		Token      string                      `json:"return_token"`
		Persistent engine.StorageState         `json:"storageState"`
		Session    *engine.SessionStorageState `json:"sessionStorage"`
		Version    int                         `json:"sessionStorageTransferVersion"`
	}
	prepare := func(counter int) snapshot {
		t.Helper()
		request := map[string]any{"session_id": open.ID, "storageTransferVersion": 2, "sessionStorageTransferVersion": 1}
		reply := clientCall(s, "prepare-return", request, clientTestSecret)
		var p snapshot
		if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &p) != nil || p.Token == "" || p.Version != 1 || p.Session == nil {
			t.Fatalf("prepare HTTP %d: %s", reply.Code, reply.Body.String())
		}
		expected := strconv.Itoa(counter)
		persistent := map[string]string{}
		ephemeral := map[string]string{}
		for _, origin := range p.Persistent.Origins {
			if origin.Origin == "https://demo.invalid" && origin.Partition == nil {
				for _, entry := range origin.LocalStorage {
					persistent[entry.Name] = entry.Value
				}
			}
		}
		for _, origin := range p.Session.Origins {
			if origin.Origin == "https://demo.invalid" && origin.Partition == nil {
				for _, entry := range origin.Entries {
					ephemeral[entry.Name] = entry.Value
				}
			}
		}
		if persistent["visibility-save"] != expected || persistent["freeze-save"] != expected || ephemeral["visibility-save"] != expected || ephemeral["freeze-save"] != expected {
			t.Fatalf("prepared snapshot missed native lifecycle writes: expected transition %s, local=%v session=%v", expected, persistent, ephemeral)
		}
		cookie := false
		for _, value := range p.Persistent.Cookies {
			if value.Name == "visibility-save" && value.Value == expected {
				cookie = true
			}
		}
		if !cookie {
			t.Fatal("prepared snapshot omitted the native visibility cookie")
		}
		if evaluate("document.visibilityState==='hidden'&&hiddenSaves==="+expected+"&&freezeSaves==="+expected+"&&visibilitySource===visibilitySourceIdentity") != "true" {
			t.Fatal("source did not remain frozen with its original heap after preparation")
		}
		duplicate := clientCall(s, "prepare-return", request, clientTestSecret)
		var again snapshot
		if duplicate.Code != 200 || json.Unmarshal(duplicate.Body.Bytes(), &again) != nil || again.Token != p.Token || string(duplicate.Body.Bytes()) != string(reply.Body.Bytes()) {
			t.Fatal("prepare retry changed the frozen payload or ticket")
		}
		return p
	}
	resumed := func() {
		t.Helper()
		if !st.browser.Alive() || st.returning != nil {
			t.Fatal("cancellation or drift did not retain the available source")
		}
		if evaluate("new Promise(resolve=>setTimeout(()=>resolve(visibilitySource===visibilitySourceIdentity&&document.visibilityState==='visible'),0))") != "true" {
			t.Fatal("source heap, native visibility or timer execution was not restored")
		}
	}
	first := prepare(1)
	cancelled := clientCall(s, "cancel-return", map[string]any{"session_id": open.ID, "return_token": first.Token}, clientTestSecret)
	if cancelled.Code != 200 {
		t.Fatalf("cancel HTTP %d", cancelled.Code)
	}
	resumed()
	prepare(2)
	st.mu.Lock()
	st.returning.Expires = time.Now().Add(-time.Second)
	st.mu.Unlock()
	status := clientCall(s, "status", map[string]any{"session_id": open.ID}, clientTestSecret)
	if status.Code != 200 || strings.Contains(status.Body.String(), `"closed":true`) {
		t.Fatal("expiry closed the source")
	}
	resumed()
	third := prepare(3)
	evaluate("localStorage.setItem('accepted-after-prepare','kept');sessionStorage.setItem('accepted-after-prepare','kept');true")
	drift := clientCall(s, "commit-return", map[string]any{"session_id": open.ID, "return_token": third.Token}, clientTestSecret)
	if drift.Code != 409 {
		t.Fatalf("post-prepare native mutation was not rejected: HTTP %d", drift.Code)
	}
	resumed()
	if evaluate("localStorage.getItem('accepted-after-prepare')==='kept'&&sessionStorage.getItem('accepted-after-prepare')==='kept'") != "true" {
		t.Fatal("drift rejection lost native source data")
	}
	final := prepare(4)
	for i := 0; i < 2; i++ {
		reply := clientCall(s, "commit-return", map[string]any{"session_id": open.ID, "return_token": final.Token}, clientTestSecret)
		if reply.Code != 200 {
			t.Fatalf("unchanged frozen commit/retry HTTP %d: %s", reply.Code, reply.Body.String())
		}
	}
	if st.browser.Alive() || s.sessions[open.ID] != nil {
		t.Fatal("acknowledged return did not release its source")
	}
	t.Log("Every native visibility/freeze write was captured before restoration; cancel, expiry and direct drift resumed the same source, and unchanged commit/retry completed")
}
