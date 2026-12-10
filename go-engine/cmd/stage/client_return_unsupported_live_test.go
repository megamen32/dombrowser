//go:build linux

package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestClientManualReturnPreservesUnsupportedState(t *testing.T) {
	cases := []struct{ name, seed, readback string }{
		{"session_storage", "sessionStorage.setItem('unsaved-return','kept');true", "sessionStorage.getItem('unsaved-return')==='kept'"},
		{"cache_storage", "(async()=>{const c=await caches.open('unsaved-return');await c.put(location.href,new Response('kept'));return true})()", "(async()=>{const c=await caches.open('unsaved-return');return await (await c.match(location.href)).text()==='kept'})()"},
		{"form", "document.body.insertAdjacentHTML('beforeend','<input id=unsaved-return>');document.getElementById('unsaved-return').value='kept';true", "document.getElementById('unsaved-return').value==='kept'"},
		{"editable", "document.body.insertAdjacentHTML('beforeend','<div contenteditable id=unsaved-return>kept</div>');true", "document.getElementById('unsaved-return').textContent==='kept'"},
		{"editable_emptied", "document.body.insertAdjacentHTML('beforeend','<div contenteditable id=unsaved-return>original</div>');document.getElementById('unsaved-return').textContent='';true", "document.getElementById('unsaved-return').textContent===''"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, id, st, _, native := returnQuiescenceFixture(t)
			if string(native.evaluate(t, tc.seed, true)) != "true" {
				t.Fatal("owned unsupported state was not seeded")
			}
			reply := clientCall(s, "prepare-return", map[string]any{"session_id": id, "storageTransferVersion": 2}, clientTestSecret)
			if reply.Code != 409 || !strings.Contains(reply.Body.String(), "not transferable") {
				t.Fatalf("manual return accepted unsupported %s instead of preserving source: HTTP %d", tc.name, reply.Code)
			}
			if !st.browser.Alive() {
				t.Fatal("refusal closed original source")
			}
			if string(native.evaluate(t, tc.readback, true)) != "true" {
				t.Fatal("refusal lost original unsupported state")
			}
		})
	}
}

func TestClientManualReturnPreservesFreezeSessionStorage(t *testing.T) {
	s, id, st, _, native := returnQuiescenceFixture(t)
	native.call(t, "Page.bringToFront", map[string]any{})
	visibility := string(native.evaluate(t, "document.visibilityState", false))
	native.evaluate(t, "document.addEventListener('freeze',()=>sessionStorage.setItem('late-unsaved-return','kept'),{once:true});true", false)
	// This adapter deliberately omits SS1. Its freeze handler runs during
	// preparation, before the retained source snapshot can be issued.
	reply := clientCall(s, "prepare-return", map[string]any{"session_id": id, "storageTransferVersion": 2}, clientTestSecret)
	if reply.Code != 409 || !st.browser.Alive() || !strings.Contains(reply.Body.String(), "not transferable") {
		t.Fatalf("freeze-handler unsupported state was discarded: HTTP %d", reply.Code)
	}
	if string(native.evaluate(t, "new Promise(resolve=>setTimeout(()=>resolve(sessionStorage.getItem('late-unsaved-return')==='kept'),0))", true)) != "true" {
		t.Fatal("source state or resumed task queue was lost")
	}
	if after := string(native.evaluate(t, "document.visibilityState", false)); after != visibility {
		t.Fatalf("source visibility changed: before %s after %s", visibility, after)
	}
	if st.returning != nil {
		t.Fatal("unsupported final state retained a stale return ticket")
	}
}

func TestClientReturnStorageV2Drift(t *testing.T) {
	for name, mutation := range map[string]string{
		"indexeddb":          "",
		"partitioned_cookie": "document.cookie='partitioned_cookie=changed; Path=/; Secure; SameSite=None; Partitioned';true",
	} {
		t.Run(name, func(t *testing.T) {
			var s *stage
			var id string
			var st *session
			var native *returnNativeCDP
			if name == "indexeddb" {
				s, id, st, _, native = returnQuiescenceFixture(t)
			} else {
				_, s, id, st = storageReturnFixture(t)
			}
			if value, err := st.tabs[st.active].Evaluate(`(()=>{globalThis.__richDriftDocument=document;globalThis.__richDriftHeap={value:'kept'};globalThis.__richDriftOriginal=__richDriftHeap;return true})()`); err != nil || value != "true" {
				t.Fatal("seed rich-state source identity", value, err)
			}
			original := returnFixtureState(t, st)
			prepared := prepareVersionedFixtureReturn(t, s, id)
			if value, err := st.tabs[st.active].Evaluate(`(()=>{globalThis.__richDriftTimerFired=false;setTimeout(()=>{__richDriftTimerFired=true},0);return true})()`); err != nil || value != "true" {
				t.Fatal("seed timer in retained frozen source", value, err)
			}
			if native != nil {
				origin := ""
				for _, scope := range original.Origins {
					if len(scope.IndexedDB) > 0 && string(scope.IndexedDB) != "[]" {
						if origin != "" {
							t.Fatal("IDB drift fixture has multiple rich origins")
						}
						origin = scope.Origin
					}
				}
				if origin == "" {
					t.Fatal("IDB drift fixture has no database")
				}
				// Preparation retains native freeze. Waiting for source-page IDB
				// callbacks here would deadlock the fixture. This explicit privileged
				// fault changes its backing store through the exact owned page session;
				// Chrome completes it in the browser process without resuming the page.
				native.call(t, "Storage.clearDataForOrigin", map[string]any{"origin": origin, "storageTypes": "indexeddb"})
			} else if _, err := st.tabs[st.active].Evaluate(mutation); err != nil {
				t.Fatal("inject native rich-state mutation", err)
			}
			changed := returnFixtureState(t, st)
			if bytes.Equal(returnFixtureJSON(t, original), returnFixtureJSON(t, changed)) {
				t.Fatal("fixture did not mutate the full original state")
			}
			if native != nil {
				for _, scope := range changed.Origins {
					if len(scope.IndexedDB) > 0 && string(scope.IndexedDB) != "[]" {
						t.Fatal("native IDB clear did not change the captured database contents")
					}
				}
			}
			if value, err := st.tabs[st.active].Evaluate("__richDriftTimerFired===false"); err != nil || value != "true" {
				t.Fatal("drift injection resumed the retained source", value, err)
			}
			reply := clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": prepared.Token}, clientTestSecret)
			if reply.Code != 409 || !strings.Contains(reply.Body.String(), "storage changed during transfer") {
				t.Fatalf("rich-state mutation did not reject commit: HTTP %d %s", reply.Code, reply.Body.String())
			}
			assertReturnFixtureAlive(t, s, id, st, changed)
			if value, err := st.tabs[st.active].Evaluate(`new Promise(resolve=>setTimeout(()=>resolve(document===__richDriftDocument&&__richDriftHeap===__richDriftOriginal&&__richDriftHeap.value==='kept'&&__richDriftTimerFired),0))`); err != nil || value != "true" {
				t.Fatal("drift refusal replaced source or failed to resume task queue", value, err)
			}
			if st.returning != nil {
				t.Fatal("failed commit kept its outdated ticket")
			}
		})
	}
}
