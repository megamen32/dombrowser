package main

import (
	"context"
	"errors"
	"net"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	engine "github.com/megamen32/dombrowser/go-engine"
)

// A legacy resume hint is metadata. Go must never turn it into the navigation
// plan, a default new tab, or the restore tab after a script closes its window.
func TestBlankPublicProfileResumeRecoveryStaysOffline(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	for _, mode := range []string{"default_tabs", "close_and_restore", "reuse_empty"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
			defer cancel()
			var lookups atomic.Int32
			// New captures this resolver in its public guard. Restore the global
			// immediately; this engine's external DNS remains denied and counted.
			previousResolver := net.DefaultResolver
			net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(context.Context, string, string) (net.Conn, error) {
				lookups.Add(1)
				return nil, errors.New("external DNS forbidden in blank profile regression")
			}}
			e, err := engine.New(ctx, chrome, []byte("<title>Offline blank profile</title>"), 1, 2, engine.WithPublicWeb())
			net.DefaultResolver = previousResolver
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			store := testProfileStore(t)
			seed := &savedProfile{
				Version: 1, Scope: "public", Tabs: []string{"about:blank"}, Active: 0,
				StorageState: engine.StorageState{
					Cookies: []engine.StorageCookie{{Name: "blank-recovery", Value: "latest-cookie", Domain: "www.iana.org", Path: "/", Expires: -1, Secure: true, SameSite: "Lax"}},
					// The literal public origin needs no DNS, and the engine's
					// storage document intercepts all requests without egress.
					Origins: []engine.StorageOrigin{{Origin: "https://1.1.1.1", LocalStorage: []engine.StorageEntry{{Name: "blank-recovery", Value: "latest-storage"}}}},
				},
			}
			if err := store.save("blank", "public", seed); err != nil {
				t.Fatal(err)
			}
			const hint = "https://www.iana.org/previous-profile"
			if err := store.saveLast("blank", "public", hint); err != nil {
				t.Fatal(err)
			}
			s := &stage{engine: e, sessions: map[string]*session{}, profiles: store, sites: newSiteRegistry(""), admission: engine.AdmissionConfig{SessionLimit: 1, OwnerLimit: 1}}
			defer s.shutdownSessions()
			yes := true
			id, st, err := s.openMCP(toolArgs{Profile: "blank", Resume: &yes})
			if err != nil {
				t.Fatal(err)
			}
			checkBlank := func(st *session) {
				t.Helper()
				st.mu.Lock()
				defer st.mu.Unlock()
				tab := st.tabs[st.active]
				if tab == nil {
					t.Fatal("blank profile has no active tab")
				}
				raw, err := tab.URL()
				if err != nil || raw != "about:blank" {
					t.Fatalf("compatibility hint became a navigation destination: %q (%v)", raw, err)
				}
			}
			call := func(name string, a toolArgs) {
				t.Helper()
				if _, err := s.tool(ctx, name, a); err != nil {
					t.Fatalf("%s failed (external DNS attempts=%d): %v", name, lookups.Load(), err)
				}
			}
			checkBlank(st)
			if mode == "default_tabs" {
				// Both MCP and the original canonical viewer consult startURL.
				for _, viewer := range []bool{false, true} {
					if viewer {
						st.mu.Lock()
						_, err = st.viewAction(id, viewArgs{Action: "tab_new"})
						st.mu.Unlock()
						if err != nil {
							t.Fatalf("canonical new tab loaded the compatibility hint: %v", err)
						}
					} else {
						call("browser_tabs", toolArgs{SessionID: id, Action: "new", Observe: "none"})
					}
					checkBlank(st)
					st.mu.Lock()
					added := st.active
					st.mu.Unlock()
					call("browser_tabs", toolArgs{SessionID: id, Action: "close", TabID: added, Observe: "none"})
				}
			} else {
				st.mu.Lock()
				parentID, parent := st.active, st.tabs[st.active]
				st.mu.Unlock()
				if _, err = parent.Evaluate(`document.body.innerHTML='<button id="open">Open child</button>';document.querySelector('#open').onclick=()=>window.open('about:blank','_blank');true`); err != nil {
					t.Fatal(err)
				}
				if err = parent.Click("#open"); err != nil {
					t.Fatal(err)
				}
				until := time.Now().Add(5 * time.Second)
				for len(st.browser.Tabs()) != 2 && time.Now().Before(until) {
					time.Sleep(10 * time.Millisecond)
				}
				st.mu.Lock()
				st.syncTabs()
				childID := ""
				for _, tabID := range st.order {
					if tabID != parentID {
						childID = tabID
					}
				}
				child := st.tabs[childID]
				st.mu.Unlock()
				if child == nil {
					t.Fatal("blank script-owned child was not registered")
				}
				call("browser_tabs", toolArgs{SessionID: id, Action: "select", TabID: childID, Observe: "none"})
				call("browser_tabs", toolArgs{SessionID: id, Action: "close", TabID: parentID, Observe: "none"})
				if _, err = child.Evaluate("window.close();true"); err != nil && !strings.Contains(err.Error(), "closed") && !strings.Contains(err.Error(), "canceled") {
					t.Fatal(err)
				}
				until = time.Now().Add(5 * time.Second)
				for len(st.browser.Tabs()) != 0 && time.Now().Before(until) {
					time.Sleep(10 * time.Millisecond)
				}
				if len(st.browser.Tabs()) != 0 {
					t.Fatal("script-owned final blank window did not close")
				}
				if mode == "close_and_restore" {
					call("browser_tabs", toolArgs{SessionID: id, Action: "close_session"})
					saved, err := store.load("blank", "public")
					if err != nil || saved == nil || len(saved.Tabs) != 1 || saved.Tabs[0] != "about:blank" {
						t.Errorf("empty-context checkpoint persisted the compatibility hint: %+v (%v)", saved, err)
					}
				}
				nextID, restored, err := s.openMCP(toolArgs{Profile: "blank", Resume: &yes})
				if err != nil {
					t.Fatalf("blank recovery attempted external DNS %d times: %v", lookups.Load(), err)
				}
				if (mode == "reuse_empty") != (nextID == id) {
					t.Fatal("profile recovery used the wrong context lifecycle")
				}
				id, st = nextID, restored
				checkBlank(st)
			}
			state, err := st.browser.StorageState()
			if err != nil {
				t.Fatal(err)
			}
			cookie, local := false, false
			for _, value := range state.Cookies {
				cookie = cookie || value.Name == "blank-recovery" && value.Value == "latest-cookie"
			}
			for _, origin := range state.Origins {
				for _, value := range origin.LocalStorage {
					local = local || origin.Origin == "https://1.1.1.1" && value.Name == "blank-recovery" && value.Value == "latest-storage"
				}
			}
			if !cookie || !local {
				t.Fatal("blank lifecycle lost retained profile storage")
			}
			call("browser_tabs", toolArgs{SessionID: id, Action: "close_session"})
			last, err := store.loadLast("blank")
			if err != nil || last == nil || last.URL != hint {
				t.Fatalf("legacy HTTP(S) resume hint changed: %+v (%v)", last, err)
			}
			// Chromium may try background Google requests. The resolver denies
			// all DNS egress, including those unrelated requests. A navigation
			// to the HTTP hint would synchronously fail the operations above.
			t.Logf("blank recovery completed with external DNS denied (%d blocked attempts)", lookups.Load())
		})
	}
}
