//go:build linux

package main

import (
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
	ticket := prepareQuiescenceReturn(t, s, id)
	native.call(t, "Page.bringToFront", map[string]any{})
	visibility := string(native.evaluate(t, "document.visibilityState", false))
	native.evaluate(t, "document.addEventListener('freeze',()=>sessionStorage.setItem('late-unsaved-return','kept'),{once:true});true", false)
	reply := clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": ticket}, clientTestSecret)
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
