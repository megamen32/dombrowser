package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

func TestStorageQuiescenceRejectedFreezeRollbackLive(t *testing.T) {
	f, transport := startupContinueFaultFixture(t)
	s, tab := quiescenceWorkerPage(t, f.engine)
	seed := "(()=>{globalThis.rejectedFreezeDocument=document;globalThis.rejectedFreezeHeap={value:'kept'};globalThis.rejectedFreezeOriginal=rejectedFreezeHeap;globalThis.nativeFreezeEvents=0;document.addEventListener('freeze',()=>nativeFreezeEvents++);return true})()"
	if value := quiescenceWorkerEval(t, tab, seed); string(value) != "true" {
		t.Fatal("source identity was not captured", string(value))
	}
	transport.mu.Lock()
	transport.rejectFreeze = true
	transport.mu.Unlock()
	lease, err := s.QuiesceStorage()
	if lease != nil {
		defer lease.Resume()
	}
	if err == nil || !strings.Contains(err.Error(), "Unidentified lifecycle state") || lease != nil {
		t.Fatalf("definite native rejection retained an impossible freeze promise: lease=%v error=%v", lease, err)
	}
	transport.mu.Lock()
	rejected := transport.rejectedFreeze
	transport.mu.Unlock()
	if !rejected || !s.Alive() {
		t.Fatal("native rejection path was not exercised on a retained source")
	}
	kept := "document===rejectedFreezeDocument&&rejectedFreezeHeap===rejectedFreezeOriginal&&rejectedFreezeHeap.value==='kept'&&localStorage.getItem('worker-source')==='kept'&&nativeFreezeEvents===0"
	if value := quiescenceWorkerEval(t, tab, kept); string(value) != "true" {
		t.Fatal("rejected native freeze changed original source", string(value))
	}
	if value := quiescenceWorkerEval(t, tab, "new Promise(resolve=>setTimeout(()=>resolve(true),0))"); string(value) != "true" {
		t.Fatal("definite native rejection did not leave source task queue active")
	}
	lease, err = s.QuiesceStorage()
	if err != nil || lease == nil {
		t.Fatal("normal lease after rejected freeze", err)
	}
	defer lease.Resume()
	if len(lease.tabs) != 1 || !lease.tabs[0].freezeSettled || lease.tabs[0].freezeNotApplied {
		t.Fatal("real native freeze did not keep its settlement acknowledgement")
	}
	if value := quiescenceWorkerEval(t, tab, "nativeFreezeEvents"); string(value) != "1" {
		t.Fatal("normal retry did not reach exactly one real freeze event", string(value))
	}
	if err := lease.Resume(); err != nil {
		t.Fatal("normal native source restart after rejection", err)
	}
	t.Log("Chrome rejected the invalid lifecycle command before mutation; rollback required Active but did not await a nonexistent freeze")
}

func installRetryChildRecorder(t *testing.T, tab *Tab, d frameDocument) {
	t.Helper()
	ctx, stop := context.WithTimeout(tab.ctx, 5*time.Second)
	defer stop()
	client := d.target.client
	// A delegated descendant can legitimately lack its own controller after
	// replacing its initial Document. Construct the present-controller case with
	// the real native binding and unchanged production recorder source.
	if string(lifecycleEval(t, tab, d, "typeof globalThis.__dombrowserRecord")) != `"function"` {
		if err := client.Call(ctx, "Runtime.addBinding", map[string]any{"name": mirrorBinding, "executionContextId": d.execution}, nil); err != nil {
			t.Fatal("bind actual child recorder", err)
		}
	}
	expression := lifecycleSource(tab.session.engine.recorder) + "\n;(()=>{})"
	const group = "DOMBrowser retry child recorder fixture"
	var evaluated struct {
		Result           *lifecycleRemote `json:"result"`
		ExceptionDetails json.RawMessage  `json:"exceptionDetails"`
	}
	if err := client.Call(ctx, "Runtime.evaluate", map[string]any{"contextId": d.execution, "expression": expression, "returnByValue": false, "objectGroup": group}, &evaluated); err != nil {
		t.Fatal("install actual child recorder", err)
	}
	defer client.Call(ctx, "Runtime.releaseObjectGroup", map[string]any{"objectGroup": group}, nil)
	if evaluated.Result == nil || evaluated.Result.Type != "function" || evaluated.Result.ObjectID == "" || len(evaluated.ExceptionDetails) != 0 && string(evaluated.ExceptionDetails) != "null" {
		t.Fatal("native child recorder initialization did not return its provenance marker")
	}
	// As in evaluateRecorder, the intentionally returned function authenticates
	// this exact native engine evaluation. No guest sourceURL or fake controller
	// grants ownership. Bind it to the already observed actual child lifetime.
	location, err := nativeLifecycleLocation(ctx, client, evaluated.Result.ObjectID)
	if err != nil {
		t.Fatal(err)
	}
	observer := tab.lifecycleObserver(client)
	if observer == nil {
		t.Fatal("actual child lifecycle observer missing")
	}
	observer.mu.Lock()
	parsed, known := observer.recent[location.ScriptID]
	current := observer.contexts[parsed.context]
	authenticated := known && parsed.context == int64(d.execution) && current != nil &&
		current.unique == d.unique && current.unique == parsed.unique && !current.retired && len(observer.scripts) < 256
	if authenticated {
		observer.scripts[location.ScriptID] = &lifecycleScript{context: parsed.context, unique: parsed.unique, source: expression}
	}
	observer.mu.Unlock()
	if !authenticated {
		t.Fatal("child recorder operation lost its exact native script/context identity")
	}
	// Installing the real recorder emits a fresh mirror token. Its exact native
	// Document/default context remains the identity used for this fixture check.
	control, err := tab.documentRecorderControl(ctx, d, group, true)
	if err != nil || control == nil {
		t.Fatal("actual immutable child recorder was not authenticated", err)
	}
	if err := client.Call(ctx, "Runtime.callFunctionOn", map[string]any{
		"objectId": control.objectID, "functionDeclaration": "function(){return this('state');}", "returnByValue": true,
	}, &evaluated); err != nil {
		t.Fatal(err)
	}
	var state recorderControlState
	if evaluated.Result == nil || len(evaluated.ExceptionDetails) != 0 && string(evaluated.ExceptionDetails) != "null" ||
		json.Unmarshal(evaluated.Result.Value, &state) != nil || state.Version != 1 || !state.SameDocument ||
		state.Owned || state.Running || state.Paused || state.Busy || state.Failed {
		t.Fatalf("actual child controller does not retain native ancestor delegation: %+v", state)
	}
	t.Log("actual immutable child controller authenticated in its native default context; owned=false delegation preserved")
}

func TestStorageReturnRecorderRetiredDocumentRetryLive(t *testing.T) {
	for _, kind := range []string{"child_navigation", "root_navigation"} {
		t.Run(kind, func(t *testing.T) {
			s, tab, transport := recorderResumeAckFixture(t)
			seed := "(()=>{globalThis.retrySourceDocument=document;globalThis.retrySourceHeap={value:'kept'};globalThis.retrySourceOriginal=retrySourceHeap;return true})()"
			if value, err := tab.Evaluate(seed); err != nil || value != "true" {
				t.Fatal("source identity seed", value, err)
			}
			if kind == "child_navigation" {
				// The ordinary fixture deliberately forbids frames by CSP. This
				// disposable native rollback fixture explicitly permits its owned
				// same-origin child; the fixture-only network policy stays active.
				ctx, stop := context.WithTimeout(tab.ctx, 5*time.Second)
				err := chromedp.FromContext(tab.ctx).Target.Call(ctx, "Page.setBypassCSP", map[string]any{"enabled": true}, nil)
				stop()
				if err != nil {
					t.Fatal("enable owned child fixture", err)
				}
				// This regression needs a real same-target child Document, not
				// a second network load of the top-level fixture.
				createChild := `(()=>new Promise(resolve=>{const child=document.createElement('iframe');child.id='retry-child';child.onload=()=>{if(child.contentDocument.getElementById('source-child')){child.onload=null;resolve(true)}};child.srcdoc='<p id=source-child>Child recorder source</p>';document.body.appendChild(child)}))()`
				if value, err := tab.Evaluate(createChild); err != nil || value != "true" {
					t.Fatal("load actual same-origin srcdoc child", value, err)
				}
				var childDocument frameDocument
				lastDocuments := ""
				t.Cleanup(func() {
					if t.Failed() {
						t.Log("last native child context inventory:", lastDocuments)
					}
				})
				popupWait(t, "same-target child default context did not load", func() bool {
					docs, err := tab.returnStateDocuments()
					lastDocuments = fmt.Sprintf("error=%v", err)
					if err != nil {
						return false
					}
					for _, d := range docs {
						lastDocuments += fmt.Sprintf(" [parent=%s url=%q main=%t execution=%d]", d.parent, d.url, d.target == tab.frames.main, d.execution)
						if d.parent != "" && d.url == "about:srcdoc" && d.target == tab.frames.main && d.execution != 0 {
							childDocument = d
							return true
						}
					}
					return false
				})
				installRetryChildRecorder(t, tab, childDocument)
			}
			awaitReturnFixtureIdle(t, s)
			lease, err := s.QuiesceStorage()
			if err != nil || lease == nil {
				t.Fatalf("ordinary source could not be frozen: lease=%v error=%v", lease, err)
			}
			defer lease.Resume()
			var original *quiescentRecorder
			for _, control := range lease.recorders {
				child := control.document.parent != ""
				if child == (kind == "child_navigation") {
					original = control
					break
				}
			}
			if original == nil {
				t.Fatal("exact native recorder controller missing", kind)
			}
			transport.mu.Lock()
			transport.objectID, transport.armed = original.objectID, true
			transport.mu.Unlock()
			if err := lease.Resume(); err == nil {
				t.Fatal("lost native recorder resume ACK incorrectly completed rollback")
			}
			transport.mu.Lock()
			injected, native := transport.injected, transport.nativeState
			transport.mu.Unlock()
			if !injected || !native.SameDocument || native.Paused || original.resumed || !lease.resumePending {
				t.Fatalf("native lost ACK was not retained: injected=%t state=%+v resumed=%t pending=%t", injected, native, original.resumed, lease.resumePending)
			}
			if !lease.tabs[0].freezeSettled {
				t.Fatal("completed native freeze acknowledgement was lost")
			}
			if kind == "child_navigation" {
				replaceChild := `(()=>new Promise(resolve=>{const child=document.getElementById('retry-child');child.onload=()=>{if(child.contentDocument.getElementById('replacement-child')){child.onload=null;resolve(true)}};child.srcdoc='<p id=replacement-child>Replacement child</p>'}))()`
				if value, err := tab.Evaluate(replaceChild); err != nil || value != "true" {
					t.Fatal("replace actual child Document", value, err)
				}
			} else if err := tab.Navigate(FixtureURL); err != nil {
				t.Fatal("explicit source navigation after incomplete rollback", err)
			}
			popupWait(t, "old native default context did not retire after navigation", original.nativeContextRetired)
			if original.document.target.ctx.Err() != nil {
				t.Fatal("fixture retired the target instead of replacing its Document")
			}
			if err := lease.Resume(); err != nil {
				t.Fatal("same retained lease could not complete after proved native Document retirement", err)
			}
			if lease.resumePending || len(lease.recorders) != 0 || len(lease.recorderTargets) != 0 || !s.Alive() {
				t.Fatal("confirmed retirement retry retained stale owner or destroyed source")
			}
			if kind == "child_navigation" {
				kept := "document===retrySourceDocument&&retrySourceHeap===retrySourceOriginal&&retrySourceHeap.value==='kept'&&document.getElementById('retry-child').contentDocument.getElementById('replacement-child')?.textContent==='Replacement child'"
				if value, err := tab.Evaluate(kept); err != nil || value != "true" {
					t.Fatal("child retirement changed original parent source", value, err)
				}
			} else {
				// Navigation is an explicit source action in this fixture. It
				// intentionally replaces the old Document, not a transfer effect.
				if value, err := tab.Evaluate("document.querySelector('h1').textContent==='Original source'"); err != nil || value != "true" {
					t.Fatal("new native source Document was not preserved", value, err)
				}
			}
			if value, err := tab.Evaluate("new Promise(resolve=>setTimeout(()=>resolve(true),0))"); err != nil || value != "true" {
				t.Fatal("retirement retry did not leave the same source task queue usable", value, err)
			}
			t.Logf("%s: lost recorder ACK retained, exact old native context retired, same lease retry cleared without touching replacement source", kind)
		})
	}
}

func TestStorageReturnRecorderLiveRegistryRetryLive(t *testing.T) {
	s, tab, _ := recorderResumeAckFixture(t)
	awaitReturnFixtureIdle(t, s)
	if _, err := tab.Evaluate("globalThis.registrySourceDocument=document;globalThis.registrySourceHeap={value:'kept'};globalThis.registrySourceOriginal=registrySourceHeap;true"); err != nil {
		t.Fatal(err)
	}
	lease, err := s.QuiesceStorage()
	if err != nil || lease == nil {
		t.Fatal("ordinary recorder source freeze", err)
	}
	defer lease.Resume()
	if len(lease.recorders) != 1 {
		t.Fatal("expected one exact main controller", len(lease.recorders))
	}
	control := lease.recorders[0]
	h := tab.frames
	h.mu.Lock()
	current := h.docs[control.document.id]
	originalToken := current.token
	current.token += "-explicit-registry-fault"
	h.mu.Unlock()
	restore := func() {
		h.mu.Lock()
		if h.docs[control.document.id] == current {
			current.token = originalToken
		}
		h.mu.Unlock()
	}
	defer restore()
	if tab.frameCurrent(control.document) || control.nativeContextRetired() {
		t.Fatal("fixture did not isolate registry churn from native context retirement")
	}
	if err := lease.Resume(); err != nil {
		t.Fatal("live captured controller retry after registry-only churn", err)
	}
	restore()
	if !control.resumed || lease.resumePending || control.nativeContextRetired() {
		t.Fatal("live recorder was abandoned instead of natively restarted")
	}
	kept := "(()=>{const state=document.__dombrowserRecorderController('state');return state.sameDocument&&state.running&&!state.paused&&!state.failed&&document===registrySourceDocument&&registrySourceHeap===registrySourceOriginal&&registrySourceHeap.value==='kept'})()"
	if value, err := tab.Evaluate(kept); err != nil || value != "true" {
		t.Fatal("native live recorder or original source was not restored", value, err)
	}
	t.Log("explicit registry-only currency fault did not retire a live paused native controller; exact handle restart acknowledged")
}

func TestLifecycleDetachedObserversRetiredLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	wire := s.pages.bootstrap
	mainID := tab.frames.main.client.SessionID
	ownedCount := func() int {
		wire.mu.Lock()
		defer wire.mu.Unlock()
		n := 0
		for _, observer := range wire.lifecycle {
			if observer.tab == tab {
				n++
			}
		}
		return n
	}
	baseline := ownedCount()
	if baseline < 3 {
		t.Fatal("native nested OOPIF observer fixture incomplete", baseline)
	}
	if _, err := tab.Evaluate("globalThis.observerSourceDocument=document;globalThis.observerSourceHeap={value:'kept'};globalThis.observerSourceOriginal=observerSourceHeap;true"); err != nil {
		t.Fatal(err)
	}
	for cycle := range 3 {
		tab.frames.mu.Lock()
		old := []target.SessionID{}
		for _, ref := range tab.frames.targets {
			if ref != tab.frames.main && ref.client != nil && ref.ctx.Err() == nil {
				old = append(old, ref.client.SessionID)
			}
		}
		tab.frames.mu.Unlock()
		if len(old) < 2 {
			t.Fatal("native child sessions missing before detach", cycle, old)
		}
		if _, err := tab.Evaluate("document.getElementById('outer').remove();true"); err != nil {
			t.Fatal(err)
		}
		popupWait(t, "detached native session observer was retained until parent closure", func() bool {
			wire.mu.Lock()
			defer wire.mu.Unlock()
			if owner := wire.lifecycle[mainID]; owner == nil || owner.tab != tab {
				return false
			}
			for _, id := range old {
				if wire.lifecycle[id] != nil {
					return false
				}
			}
			return true
		})
		expression := fmt.Sprintf("(()=>{const child=document.createElement('iframe');child.id='outer';child.src='https://frames.example.net/child';child.dataset.cycle='%d';document.body.appendChild(child);return true})()", cycle)
		if _, err := tab.Evaluate(expression); err != nil {
			t.Fatal(err)
		}
		popupWait(t, "native nested OOPIFs did not return after replacement", func() bool {
			tab.frames.mu.Lock()
			defer tab.frames.mu.Unlock()
			live := 0
			for _, ref := range tab.frames.targets {
				if ref.ctx.Err() == nil {
					live++
				}
			}
			return live >= 3 && len(tab.frames.attaching) == 0
		})
		awaitReturnFixtureIdle(t, s)
		popupWait(t, "native observer registry grew across retired child sessions", func() bool { return ownedCount() == baseline })
	}
	if value, err := tab.Evaluate("document===observerSourceDocument&&observerSourceHeap===observerSourceOriginal&&observerSourceHeap.value==='kept'"); err != nil || value != "true" {
		t.Fatal("exact child observer cleanup changed live parent source", value, err)
	}
	lifecycleRecorderBaseline(t, s)
	t.Logf("three actual nested OOPIF replacement cycles retired exact session observers; live parent/provenance retained; observer count=%d", baseline)
}
