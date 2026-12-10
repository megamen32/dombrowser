package engine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// A trusted click supplies real transient activation. The application opens a
// same-context popup from its freeze handler; the popup's first script commits
// both localStorage and IndexedDB. No test-side target creation or guard flag is
// used to manufacture the admission event.
func TestStorageQuiescenceRejectsFreezePopupLive(t *testing.T) {
	chrome, codecPath := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || codecPath == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(codecPath)
	if err != nil {
		t.Fatal(err)
	}
	source := []byte(`<!doctype html><title>Quiescence popup source</title>
<button id="open" onclick="window.open('https://demo.invalid/fixture/next','_blank')">Open popup</button>
<button id="arm" onclick="globalThis.freezeActivation=navigator.userActivation.isActive;document.addEventListener('freeze',()=>{globalThis.freezeHandlerEntered=true;globalThis.freezeChild=window.open('https://demo.invalid/fixture/next','_blank');globalThis.freezeHandlerFinished=true},{once:true})">Arm freeze popup</button>
<script>localStorage.setItem('source-kept','yes');globalThis.sourceTicks=0;setInterval(()=>sourceTicks++,5);</script>`)
	child := []byte(`<!doctype html><title>Quiescence popup canary</title><p>Owned popup</p><script>
const opening=indexedDB.open('popup-lease',1);
opening.onupgradeneeded=()=>opening.result.createObjectStore('records');
opening.onsuccess=()=>{const db=opening.result;let pending=false;const commit=()=>{if(pending)return;pending=true;const count=Number(localStorage.getItem('popup-starts')||0)+1;localStorage.setItem('popup-starts',String(count));const tx=db.transaction('records','readwrite');tx.objectStore('records').put(count,'popup');tx.oncomplete=()=>{localStorage.setItem('popup-committed',String(count));pending=false};tx.onabort=()=>{pending=false}};commit();setInterval(commit,20)};
</script>`)
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	e, err := New(ctx, chrome, source, 2, 3, WithNextFixture(child), WithStorageCodec(codec))
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	// Cancel before teardown even on a failed assertion, so a held admission or
	// a blocked freeze cannot turn this isolated test into an unbounded cleanup.
	defer func() { cancel(); e.Close() }()
	open := func() (*Session, *Tab) {
		t.Helper()
		s, err := e.Open()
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
		if _, err = tab.Evaluate(`new Promise((resolve,reject)=>{const r=indexedDB.open('popup-lease',1);r.onupgradeneeded=()=>r.result.createObjectStore('records');r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result,tx=db.transaction('records','readwrite');tx.objectStore('records').put('source kept','owner');tx.oncomplete=()=>{db.close();resolve(true)};tx.onabort=()=>reject(tx.error)}})`); err != nil {
			t.Fatal(err)
		}
		return s, tab
	}
	own, opener := open()
	foreign, other := open()
	committed := func(tab *Tab) bool {
		value, err := tab.Evaluate(`localStorage.getItem('popup-committed')!==null`)
		return err == nil && value == "true"
	}
	assertSourceSnapshot := func() {
		t.Helper()
		state, err := own.StorageState()
		if err != nil {
			t.Fatal("explicit trusted storage helper could not run through the lease", err)
		}
		found := false
		for _, origin := range state.Origins {
			if origin.Origin != "https://demo.invalid" {
				continue
			}
			for _, entry := range origin.LocalStorage {
				if entry.Name == "source-kept" && entry.Value == "yes" {
					found = true
				}
				if entry.Name == "popup-starts" || entry.Name == "popup-committed" {
					t.Fatal("an unrelated context's popup changed the leased source")
				}
			}
			if !nonemptyJSON(origin.IndexedDB) {
				t.Fatal("trusted helper omitted the source's native IndexedDB")
			}
		}
		if !found {
			t.Fatal("trusted helper lost the source's native localStorage")
		}
	}

	// Positive controls under a real lease: trusted same-context export helpers
	// still run, and a different context's actual popup remains usable.
	control, err := own.QuiesceStorage()
	if err != nil || control == nil {
		t.Fatalf("clean source could not acquire its control lease: %v", err)
	}
	assertSourceSnapshot()
	if err = other.Click("#open"); err != nil {
		t.Fatal(err)
	}
	popupWait(t, "foreign application popup did not commit while the source was leased", func() bool { return committed(other) })
	if !foreign.Alive() {
		t.Fatal("source lease closed the foreign context")
	}
	assertSourceSnapshot()
	if err = control.Resume(); err != nil {
		t.Fatal(err)
	}

	// Observe the browser's real paused application target, independently of
	// the engine's admission bookkeeping. The event must belong to this opener.
	attached := make(chan target.ID, 1)
	if err = chromedp.ListenBrowser(own.root, func(event any) {
		p, ok := event.(*target.EventAttachedToTarget)
		if !ok || p.TargetInfo == nil || !p.WaitingForDebugger ||
			p.TargetInfo.Type != "page" || p.TargetInfo.BrowserContextID != own.id ||
			p.TargetInfo.OpenerID != target.ID(opener.ID()) {
			return
		}
		select {
		case attached <- p.TargetInfo.TargetID:
		default:
		}
	}); err != nil {
		t.Fatal(err)
	}
	call, stop := context.WithTimeout(opener.ctx, 5*time.Second)
	_, err = cdp.Call(call, chromedp.FromContext(opener.ctx).Target, page.BringToFront, cdp.Empty{})
	stop()
	if err != nil {
		t.Fatal(err)
	}
	if err = opener.Click("#arm"); err != nil {
		t.Fatal(err)
	}
	if value, err := opener.Evaluate("globalThis.freezeActivation"); err != nil || value != "true" {
		t.Fatalf("native click did not supply popup activation: %s %v", value, err)
	}
	type result struct {
		lease *StorageQuiescence
		err   error
	}
	done := make(chan result, 1)
	go func() { lease, err := own.QuiesceStorage(); done <- result{lease, err} }()
	var freezeTarget target.ID
	select {
	case freezeTarget = <-attached:
	case <-time.After(8 * time.Second):
		t.Fatal("freeze handler did not create its native application popup")
	}
	var outcome result
	select {
	case outcome = <-done:
	case <-time.After(8 * time.Second):
		t.Fatal("popup admission deadlocked the source freeze instead of refusing and resuming it")
	}
	if outcome.err == nil {
		if outcome.lease == nil {
			t.Fatal("quiescence returned neither a refusal nor a lease")
		}
		// Baseline proof: take the counter only after the lease succeeds, then
		// observe the popup advance both native stores without any test write.
		beforeRaw, err := opener.Evaluate(`Number(localStorage.getItem('popup-committed')||0)`)
		var before int
		if err != nil || json.Unmarshal([]byte(beforeRaw), &before) != nil {
			t.Fatalf("could not read initial native popup counter: %s %v", beforeRaw, err)
		}
		popupWait(t, "accepted lease retained a pending application popup without refusing it", func() bool {
			value, err := opener.Evaluate(`Number(localStorage.getItem('popup-committed')||0)`)
			var after int
			return err == nil && json.Unmarshal([]byte(value), &after) == nil && after > before
		})
		var after int
		// The opener remains frozen, including its IDB event callbacks. Read
		// the committed record in the same native scope through a trusted helper.
		own.mu.Lock()
		readErr := own.withStorageScope(StorageOrigin{Origin: "https://demo.invalid"}, func(ctx context.Context, client *chromedp.Target, execution runtime.ExecutionContextID) error {
			yes := true
			result, err := cdp.Call(ctx, client, runtime.Evaluate, runtime.EvaluateParams{
				ContextID: execution, AwaitPromise: &yes, ReturnByValue: &yes,
				Expression: `new Promise((resolve,reject)=>{const r=indexedDB.open('popup-lease',1);r.onupgradeneeded=()=>r.transaction.abort();r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result,tx=db.transaction('records','readonly'),q=tx.objectStore('records').get('popup');q.onsuccess=()=>{const value=q.result;tx.oncomplete=()=>{db.close();resolve(value)}};q.onerror=()=>reject(q.error);tx.onabort=()=>{db.close();reject(tx.error)}}})`,
			})
			if err != nil {
				return err
			}
			if result.ExceptionDetails != nil || result.Result == nil {
				return errors.New("trusted popup storage read failed")
			}
			return json.Unmarshal(result.Result.Value, &after)
		})
		own.mu.Unlock()
		if readErr != nil || after <= before {
			t.Fatalf("popup's native storage canary did not advance through the held lease: before=%d after=%d error=%v", before, after, readErr)
		}
		if err := outcome.lease.Resume(); err != nil {
			t.Fatal(err)
		}
		t.Fatal("same-context popup committed localStorage and IndexedDB through an accepted storage lease")
	}
	if outcome.lease != nil {
		if err = outcome.lease.Resume(); err != nil {
			t.Fatal(err)
		}
	}
	if !own.Alive() || !foreign.Alive() {
		t.Fatal("refused popup admission closed a source or foreign context")
	}
	value, err := opener.Evaluate(`new Promise(resolve=>setTimeout(()=>resolve({finished:globalThis.freezeHandlerFinished===true,source:localStorage.getItem('source-kept')}),0))`)
	var resumed struct {
		Finished bool   `json:"finished"`
		Source   string `json:"source"`
	}
	if err != nil || json.Unmarshal([]byte(value), &resumed) != nil || !resumed.Finished || resumed.Source != "yes" {
		// Failure-only diagnostics must not await a callback in the possibly
		// frozen opener or wait indefinitely behind a lifecycle lock.
		diagnostic := map[string]any{"quiescence_error": outcome.err.Error(), "opener_context_error": opener.ctx.Err()}
		probe, stop := context.WithTimeout(opener.ctx, 2*time.Second)
		yes := true
		observed, probeErr := cdp.Call(probe, chromedp.FromContext(opener.ctx).Target, runtime.Evaluate, runtime.EvaluateParams{
			ReturnByValue: &yes,
			Expression:    `({entered:globalThis.freezeHandlerEntered===true,finished:globalThis.freezeHandlerFinished===true,visibility:document.visibilityState,readyState:document.readyState,ticks:globalThis.sourceTicks,childPresent:!!globalThis.freezeChild,childClosed:globalThis.freezeChild?globalThis.freezeChild.closed:null,sourceKept:localStorage.getItem('source-kept')==='yes'})`,
		})
		stop()
		if probeErr != nil {
			diagnostic["synchronous_probe_error"] = probeErr.Error()
		} else if observed.ExceptionDetails != nil || observed.Result == nil {
			diagnostic["synchronous_probe_exception"] = true
		} else {
			diagnostic["opener"] = json.RawMessage(observed.Result.Value)
		}
		if locked := own.mu.TryLock(); locked {
			var tabs []map[string]any
			for tab := range own.tabs {
				tabs = append(tabs, map[string]any{"id": tab.ID(), "context_live": tab.ctx.Err() == nil})
			}
			diagnostic["published_tabs"] = tabs
			diagnostic["session_closed"] = own.closed
			own.mu.Unlock()
		} else {
			diagnostic["session_lock_busy"] = true
		}
		guard := own.pages
		if locked := guard.mu.TryLock(); locked {
			var starts []map[string]any
			for id, start := range guard.startups {
				if start.event.TargetInfo.BrowserContextID == own.id {
					starts = append(starts, map[string]any{"id": id, "type": start.event.TargetInfo.Type, "held": start.held != nil, "original_waiting": start.event.WaitingForDebugger})
				}
			}
			diagnostic["guard_startups"] = starts
			diagnostic["guard_lease_present"] = guard.storageLeases[own.id] != nil
			if owner := guard.owners[own.id]; owner != nil {
				diagnostic["guard_pending"] = owner.pending
				diagnostic["guard_tab_count"] = len(owner.tabs)
			}
			guard.mu.Unlock()
		} else {
			diagnostic["guard_lock_busy"] = true
		}
		if encoded, encodeErr := json.Marshal(diagnostic); encodeErr == nil {
			t.Logf("popup rollback diagnostic: %s", encoded)
		}
		t.Fatalf("refusal did not safely resume the original application: %s %v", value, err)
	}
	// Either the held child resumes or a quarantined child was safely refused.
	// A fresh real user action must still be able to open and use a popup.
	if err = opener.Click("#open"); err != nil {
		t.Fatal(err)
	}
	select {
	case next := <-attached:
		if next == freezeTarget {
			t.Fatal("rollback did not admit a fresh native popup")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("popup admission remained blocked after rollback")
	}
	popupWait(t, "popup path remained unusable after rollback", func() bool { return committed(opener) })
	t.Log("actual freeze-handler popup refused without closing source; callbacks, foreign popup and trusted storage helpers remained usable")
}
