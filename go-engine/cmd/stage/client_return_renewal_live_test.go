package main

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"
)

// This test uses the real 20-second lease and native frozen task queue. It does
// not shorten or rewrite deadlines to manufacture an expiry or renewal.
func TestClientReturnRenewalKeepsNativeLeaseLive(t *testing.T) {
	_, s, id, st := storageReturnFixture(t)
	tab := st.tabs[st.active]
	evaluate := func(expression string) []byte {
		t.Helper()
		value, err := tab.Evaluate(expression)
		if err != nil {
			t.Fatal("inspect original renewal source", err)
		}
		return []byte(value)
	}
	evaluate(`globalThis.renewalSourceDocument=document;globalThis.renewalSourceHeap={value:'kept'};globalThis.renewalSourceHeapIdentity=renewalSourceHeap;globalThis.renewalSourceTicks=0;setInterval(()=>renewalSourceTicks++,5);true`)
	if string(evaluate(`new Promise(resolve=>setTimeout(()=>resolve(renewalSourceTicks>0),25))`)) != "true" {
		t.Fatal("native source task queue did not start")
	}
	original := returnFixtureState(t, st)

	assertRejected := func(ticket string) {
		t.Helper()
		st.mu.Lock()
		before := st.returning
		var expiry, cap time.Time
		if before != nil {
			expiry, cap = before.Expires, before.RenewUntil
		}
		st.mu.Unlock()
		reply := clientCall(s, "renew-return", map[string]any{"session_id": id, "return_token": ticket}, clientTestSecret)
		if reply.Code != 409 {
			t.Fatalf("stale/wrong renewal: HTTP %d %s", reply.Code, reply.Body.String())
		}
		st.mu.Lock()
		unchanged := st.returning == before
		if before != nil {
			unchanged = unchanged && before.Expires.Equal(expiry) && before.RenewUntil.Equal(cap)
		}
		st.mu.Unlock()
		if !unchanged {
			t.Fatal("rejected token revived or changed the current return owner")
		}
	}

	old := prepareVersionedFixtureReturn(t, s, id)
	cancelled := clientCall(s, "cancel-return", map[string]any{"session_id": id, "return_token": old.Token}, clientTestSecret)
	if cancelled.Code != 200 {
		t.Fatalf("cancel first native return: HTTP %d %s", cancelled.Code, cancelled.Body.String())
	}
	st.mu.Lock()
	cancelledOwnerGone := st.returning == nil
	st.mu.Unlock()
	if !cancelledOwnerGone {
		t.Fatal("cancelled lease still owns the source")
	}
	assertRejected(old.Token)
	if string(evaluate(`new Promise(resolve=>{const before=renewalSourceTicks;setTimeout(()=>resolve(renewalSourceTicks>before&&document===renewalSourceDocument&&renewalSourceHeap===renewalSourceHeapIdentity),25)})`)) != "true" {
		t.Fatal("rejected stale token revived a cancelled freeze or changed the original source")
	}
	assertReturnFixtureAlive(t, s, id, st, original)

	prepared := prepareVersionedFixtureReturn(t, s, id)
	if prepared.Token == old.Token {
		t.Fatal("fresh preparation reused the cancelled token")
	}
	if !bytes.Equal(returnFixtureJSON(t, original), returnFixtureJSON(t, prepared.State)) {
		t.Fatal("fresh preparation changed the original rich storage")
	}
	st.mu.Lock()
	owner := st.returning
	if owner == nil || owner.quiescence == nil || owner.Token != prepared.Token {
		st.mu.Unlock()
		t.Fatal("prepared source has no exact native owner")
	}
	lease, firstExpiry, absoluteCap := owner.quiescence, owner.Expires, owner.RenewUntil
	st.mu.Unlock()
	if absoluteCap.Sub(firstExpiry) != 100*time.Second {
		t.Fatal("fixture does not have the production 20-second sliding / 120-second absolute bounds")
	}

	type nativeState struct {
		SameDocument bool   `json:"sameDocument"`
		SameHeap     bool   `json:"sameHeap"`
		Value        string `json:"value"`
		Visibility   string `json:"visibility"`
		Ticks        int    `json:"ticks"`
	}
	readNative := func() nativeState {
		t.Helper()
		var state nativeState
		if err := json.Unmarshal(evaluate(`({sameDocument:document===renewalSourceDocument,sameHeap:renewalSourceHeap===renewalSourceHeapIdentity,value:renewalSourceHeap.value,visibility:document.visibilityState,ticks:renewalSourceTicks})`), &state); err != nil {
			t.Fatal("decode native renewal source", err)
		}
		return state
	}
	frozen := readNative()
	assertFrozen := func() {
		t.Helper()
		st.mu.Lock()
		sameOwner := st.returning == owner && owner.Token == prepared.Token && owner.quiescence == lease &&
			!owner.closing && !owner.resuming && owner.RenewUntil.Equal(absoluteCap) &&
			time.Now().Before(owner.Expires) && !owner.Expires.After(absoluteCap)
		st.mu.Unlock()
		if !sameOwner || !st.browser.Alive() {
			t.Fatal("renewal released, replaced or expired the original native owner")
		}
		now := readNative()
		if !now.SameDocument || !now.SameHeap || now.Value != "kept" || now.Visibility != "hidden" || now.Ticks != frozen.Ticks {
			t.Fatalf("native source ran or changed while renewal retained it: before=%+v after=%+v", frozen, now)
		}
	}
	assertRejected(old.Token)
	assertRejected("wrong-return-token")
	assertFrozen()
	started := time.Now()
	lastExpiry := firstExpiry
	for step := 1; step <= 4; step++ {
		time.Sleep(5 * time.Second)
		assertFrozen()
		reply := clientCall(s, "renew-return", map[string]any{"session_id": id, "return_token": prepared.Token}, clientTestSecret)
		var renewed struct {
			Renewed bool `json:"renewed"`
		}
		if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &renewed) != nil || !renewed.Renewed {
			t.Fatalf("native renewal %d: HTTP %d %s", step, reply.Code, reply.Body.String())
		}
		st.mu.Lock()
		nextExpiry := owner.Expires
		st.mu.Unlock()
		if !nextExpiry.After(lastExpiry) {
			t.Fatalf("native renewal %d did not extend the same lease", step)
		}
		lastExpiry = nextExpiry
		assertFrozen()
	}
	if remaining := time.Until(started.Add(22 * time.Second)); remaining > 0 {
		time.Sleep(remaining)
	}
	if !time.Now().After(firstExpiry) {
		t.Fatal("real renewal test never crossed the original expiry")
	}
	assertRejected(old.Token)
	assertRejected("wrong-return-token")
	assertFrozen()
	assertReturnFixtureAlive(t, s, id, st, original)
	t.Logf("original native lease remained frozen for %s; four actual sequential 5s renewals crossed initial expiry by %s", time.Since(started).Round(time.Millisecond), time.Since(firstExpiry).Round(time.Millisecond))

	committed := clientCall(s, "commit-return", map[string]any{"session_id": id, "return_token": prepared.Token}, clientTestSecret)
	var closed struct {
		Closed bool `json:"closed"`
	}
	if committed.Code != 200 || json.Unmarshal(committed.Body.Bytes(), &closed) != nil || !closed.Closed {
		t.Fatalf("commit renewed native lease: HTTP %d %s", committed.Code, committed.Body.String())
	}
	s.mu.Lock()
	registered := s.sessions[id] != nil
	s.mu.Unlock()
	if registered || st.browser.Alive() {
		t.Fatal("successful renewed commit retained the disposed source")
	}
}
