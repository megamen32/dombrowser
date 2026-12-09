package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The final script-owned window can close after updating storage, before any
// periodic checkpoint. Both public MCP close paths must preserve that state.
func TestMCPProfileLastSelfClosePreservesState(t *testing.T) {
	chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	e, err := engine.New(ctx, chrome, []byte(`<!doctype html><title>Profile close</title><button onclick="window.open('https://demo.invalid/fixture/next','_blank')">Open child</button>`), 2, 2, engine.WithNextFixture([]byte("<!doctype html><title>Profile child</title>")), engine.WithStorageCodec(codec))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := &stage{engine: e, sessions: map[string]*session{}, profiles: testProfileStore(t), sites: newSiteRegistry(""), admission: engine.AdmissionConfig{SessionLimit: 2, OwnerLimit: 2}}
	h, err := s.newMCP("fixture-test-only-credential-00000000")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(h)
	defer server.Close()
	defer s.shutdownSessions()
	client := mcp.NewClient(&mcp.Implementation{Name: "profile-close-consumer", Version: "1"}, nil)
	conn, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: server.URL, HTTPClient: &http.Client{Transport: withBearer{http.DefaultTransport}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	type openedState struct {
		ID     string `json:"session_id"`
		Active string `json:"active_tab"`
	}
	call := func(t *testing.T, name string, args map[string]any) openedState {
		t.Helper()
		r, err := conn.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil || r == nil || r.IsError {
			body, _ := json.Marshal(r)
			t.Fatalf("%s failed: %s (%v)", name, body, err)
		}
		body, err := json.Marshal(r.StructuredContent)
		if err != nil {
			t.Fatal(err)
		}
		var result openedState
		if err = json.Unmarshal(body, &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	for _, tc := range []struct{ name, tool, action string }{
		{"tabs", "browser_tabs", "close_session"},
		{"app", "browser_action", "close"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			opened := call(t, "browser_open", map[string]any{"profile": tc.name, "service": "demo"})
			s.mu.Lock()
			st := s.sessions[opened.ID]
			s.mu.Unlock()
			if st == nil {
				t.Fatal("profile context missing")
			}
			call(t, "browser_click", map[string]any{"session_id": opened.ID, "find": "Open child", "observe": "none"})
			until := time.Now().Add(5 * time.Second)
			for len(st.browser.Tabs()) != 2 && time.Now().Before(until) {
				time.Sleep(10 * time.Millisecond)
			}
			st.mu.Lock()
			st.syncTabs()
			childID := ""
			for _, id := range st.order {
				if id != opened.Active {
					childID = id
				}
			}
			child := st.tabs[childID]
			st.mu.Unlock()
			if child == nil {
				t.Fatal("script-owned child missing")
			}
			call(t, "browser_tabs", map[string]any{"session_id": opened.ID, "action": "select", "tab_id": childID, "observe": "none"})
			call(t, "browser_tabs", map[string]any{"session_id": opened.ID, "action": "close", "tab_id": opened.Active, "observe": "none"})
			_, err = child.Evaluate(`(async()=>{
				document.cookie='profile_close=latest-cookie; Path=/; Secure; SameSite=Lax';
				localStorage.setItem('profile-close','latest-storage');
				await new Promise((resolve,reject)=>{
					const request=indexedDB.open('profile-close',1);
					request.onupgradeneeded=()=>request.result.createObjectStore('records');
					request.onerror=()=>reject(request.error);
					request.onsuccess=()=>{const db=request.result,tx=db.transaction('records','readwrite');tx.objectStore('records').put('latest-database','key');tx.oncomplete=()=>{db.close();resolve()};tx.onerror=()=>reject(tx.error)};
				});
				return true;
			})()`)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = child.Evaluate("window.close();true"); err != nil && !strings.Contains(err.Error(), "closed") && !strings.Contains(err.Error(), "canceled") {
				t.Fatal(err)
			}
			until = time.Now().Add(5 * time.Second)
			for len(st.browser.Tabs()) != 0 && time.Now().Before(until) {
				time.Sleep(10 * time.Millisecond)
			}
			if len(st.browser.Tabs()) != 0 {
				t.Fatal("last script-owned window did not close")
			}
			call(t, tc.tool, map[string]any{"session_id": opened.ID, "action": tc.action})
			s.mu.Lock()
			present := s.sessions[opened.ID] != nil
			s.mu.Unlock()
			if present || st.browser.Alive() {
				t.Fatal("closed profile still owns its context")
			}
			saved, err := s.profiles.load(tc.name, "demo")
			if err != nil || saved == nil || len(saved.Tabs) != 1 || saved.Active != 0 {
				t.Fatalf("profile has no valid fallback restore tab: %+v (%v)", saved, err)
			}
			reopened := call(t, "browser_open", map[string]any{"profile": tc.name, "resume": true})
			s.mu.Lock()
			restored := s.sessions[reopened.ID]
			s.mu.Unlock()
			restored.mu.Lock()
			tab := restored.tabs[restored.active]
			restored.mu.Unlock()
			if reopened.ID == opened.ID || tab == nil {
				t.Fatal("profile was not restored in a fresh context")
			}
			got, err := tab.Evaluate(`(async()=>{
				const value=await new Promise((resolve,reject)=>{const r=indexedDB.open('profile-close');r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result,tx=db.transaction('records','readonly'),get=tx.objectStore('records').get('key');get.onsuccess=()=>resolve(get.result);get.onerror=()=>reject(get.error);tx.oncomplete=()=>db.close()}});
				return {cookie:document.cookie.includes('profile_close=latest-cookie'),local:localStorage.getItem('profile-close'),database:value};
			})()`)
			if err != nil || got != `{"cookie":true,"local":"latest-storage","database":"latest-database"}` {
				t.Fatalf("latest profile state was lost: %s (%v)", got, err)
			}
			call(t, "browser_tabs", map[string]any{"session_id": reopened.ID, "action": "close_session"})
		})
	}
}

// A legacy consumer needs an HTTP(S) resume hint even when the authoritative
// saved active tab is blank. Run its real profile loader and browser code.
func TestBlankPublicProfileLegacyResume(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("set PATH to a Node runtime for the legacy consumer")
	}
	legacy := os.Getenv("DOM_MIRROR_LEGACY_ENGINE_DIR")
	if legacy == "" {
		legacy = "../../../engine"
	}
	legacy, err := filepath.Abs(legacy)
	if err != nil {
		t.Fatal(err)
	}
	for _, previous := range []string{"", "https://www.iana.org/previous-profile"} {
		name := "new"
		if previous != "" {
			name = "known"
		}
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
			defer cancel()
			e, err := engine.New(ctx, chrome, []byte("<title>Blank profile</title>"), 1, 1, engine.WithPublicWeb())
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			s := &stage{engine: e, sessions: map[string]*session{}, profiles: testProfileStore(t), sites: newSiteRegistry(""), admission: engine.AdmissionConfig{SessionLimit: 1, OwnerLimit: 1}}
			defer s.shutdownSessions()
			if previous != "" {
				if err = s.profiles.saveLast(name, "public", previous); err != nil {
					t.Fatal(err)
				}
			}
			closeBlank := func(id string, st *session) {
				t.Helper()
				st.mu.Lock()
				defer st.mu.Unlock()
				raw, err := st.tabs[st.active].URL()
				if err != nil || raw != "about:blank" {
					t.Fatalf("public profile startup fetched a destination: %q (%v)", raw, err)
				}
				s.expire(id, st)
				if !st.closed {
					t.Fatal("blank profile did not close")
				}
			}
			id, st, err := s.openMCP(toolArgs{Profile: name, Service: "public"})
			if err != nil {
				t.Fatal(err)
			}
			closeBlank(id, st)
			last, err := s.profiles.loadLast(name)
			if err != nil || last == nil || last.Scope != "public" || engine.ValidatePublicURL(last.URL) != nil {
				t.Fatalf("legacy public profile resume hint is unusable: %+v (%v)", last, err)
			}
			if previous != "" && last.URL != previous {
				t.Fatalf("previous public resume hint changed: %q", last.URL)
			}
			yes := true
			id, st, err = s.openMCP(toolArgs{Profile: name, Resume: &yes})
			if err != nil {
				t.Fatal(err)
			}
			closeBlank(id, st)
			const consumer = `
import assert from 'node:assert/strict';
import http from 'node:http';
import {pathToFileURL} from 'node:url';
let requests=0;
const proxy=http.createServer((req,res)=>{requests++;res.writeHead(503);res.end()});
proxy.on('connect',(req,socket)=>{requests++;socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')});
await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
// This supported egress configuration removes public DNS from the test and
// counts any unexpected HTTP/CONNECT request. The blank restore needs neither.
process.env.DOM_MIRROR_UPSTREAM_PROXY='http://127.0.0.1:'+proxy.address().port;
const browser=await import(pathToFileURL(process.argv[1]).href);
try{
 const state=await browser.open(process.argv[2],{profile:process.argv[3],resume:true});
 assert.equal(state.service,'public');
 assert.equal(state.url,'about:blank');
 assert.equal(requests,0,'legacy blank profile unexpectedly loaded its resume hint');
 console.log(JSON.stringify({ok:true,url:state.url,service:state.service,upstreamRequests:requests}));
}finally{
 await browser.shutdown();
 proxy.closeAllConnections();
 await new Promise(resolve=>proxy.close(resolve));
}
`
			cmd := exec.CommandContext(ctx, "node", "--input-type=module", "-e", consumer, filepath.Join(legacy, "browser.mjs"), profileOwner, name)
			cmd.Env = append(os.Environ(), "DOM_MIRROR_PROFILE_DIR="+s.profiles.root, "CHROME_BIN="+chrome)
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("legacy Node could not resume the Go blank profile: %s (%v)", out, err)
			}
			if !strings.Contains(string(out), `"ok":true`) || !strings.Contains(string(out), `"upstreamRequests":0`) {
				t.Fatalf("legacy consumer did not confirm a blank restore: %s", out)
			}
			t.Log(strings.TrimSpace(string(out)))
		})
	}
}
