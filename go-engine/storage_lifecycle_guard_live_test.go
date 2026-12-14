package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"
)

func lifecycleEval(t *testing.T, tab *Tab, d frameDocument, expression string) json.RawMessage {
	t.Helper()
	var out json.RawMessage
	err := tab.withNativeTarget(d.handle(), func(ctx context.Context, c *chromedp.Target) error {
		var err error
		out, err = evalPageJSON(ctx, c, expression)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}
func lifecycleRecorderBaseline(t *testing.T, s *Session) {
	t.Helper()
	lease, err := s.QuiesceStorage()
	if err != nil {
		t.Fatal("ordinary recorder-only quiescence refused", err)
	}
	if err := s.ValidateReturnPageState(); err != nil {
		_ = lease.Resume()
		t.Fatal("ordinary recorder-only frozen validation refused", err)
	}
	if err := lease.Resume(); err != nil {
		t.Fatal("ordinary recorder-only source restart", err)
	}
}

func TestStorageReturnLifecycleSourcePreservedLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	lifecycleRecorderBaseline(t, s)
	docs, err := tab.returnStateDocuments()
	if err != nil {
		t.Fatal(err)
	}
	if len(docs) < 3 {
		t.Fatal("native frame fixture incomplete")
	}
	for _, d := range docs {
		for _, event := range []string{"pagehide", "unload", "beforeunload"} {
			t.Run(fmt.Sprintf("%s/%s", d.key, event), func(t *testing.T) {
				seed := fmt.Sprintf(`globalThis.__lifecycleHeap={value:'source-kept'};globalThis.__lifecycleHeapOriginal=__lifecycleHeap;localStorage.setItem('lifecycle-source','kept');globalThis.__lifecycleHandler=()=>localStorage.setItem('lifecycle-late','lost');window.addEventListener(%q,__lifecycleHandler);true`, event)
				if string(lifecycleEval(t, tab, d, seed)) != "true" {
					t.Fatal("fixture setup failed")
				}
				defer lifecycleEval(t, tab, d, fmt.Sprintf("window.removeEventListener(%q,__lifecycleHandler);true", event))
				lease, err := s.QuiesceStorage()
				if lease != nil {
					_ = lease.Resume()
				}
				if err == nil || !strings.Contains(err.Error(), "application "+event+" handler") {
					t.Fatalf("guest teardown callback was not refused after owned recorder pause: %v", err)
				}
				if !s.Alive() {
					t.Fatal("refusal destroyed source session")
				}
				kept := `__lifecycleHeap===__lifecycleHeapOriginal&&__lifecycleHeap.value==='source-kept'&&localStorage.getItem('lifecycle-source')==='kept'&&localStorage.getItem('lifecycle-late')===null`
				if string(lifecycleEval(t, tab, d, kept)) != "true" {
					t.Fatal("refusal changed original heap or storage")
				}
				if string(lifecycleEval(t, tab, d, "new Promise(resolve=>setTimeout(()=>resolve(true),0))")) != "true" {
					t.Fatal("source task queue did not resume")
				}
				for _, current := range docs {
					check := `(()=>{const s=document.__dombrowserRecorderController('state');return s.sameDocument&&!s.paused&&!s.failed&&(!s.owned||s.running)})()`
					if current.url == "https://root.example.com/same" {
						// This fixture replaces a delegated child's initial Document.
						// Its terminal guest handlers remain subject to the same guard.
						check = `!Object.getOwnPropertyDescriptor(document,'__dombrowserRecorderController')||(` + check + `)`
					}
					state := lifecycleEval(t, tab, current, check)
					if string(state) != "true" {
						t.Fatal("partial refusal did not restart an owned recorder", current.key, string(state))
					}
				}
			})
		}
	}
}

func TestStorageReturnLifecycleFinalValidationLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	if _, err := tab.Evaluate("globalThis.__finalHeap={value:'kept'};globalThis.__finalHeapOriginal=__finalHeap;localStorage.setItem('final-source','kept');true"); err != nil {
		t.Fatal(err)
	}
	lease, err := s.QuiesceStorage()
	if err != nil {
		t.Fatal("recorder-only frame quiescence", err)
	}
	defer lease.Resume()
	// Explicit native fault injection after preparation. Inspection precedes
	// final storage rereads; Seal itself must never execute a guest callback.
	if _, err := tab.Evaluate("globalThis.__lateLifecycle=()=>localStorage.setItem('late-seal','lost');window.addEventListener('pagehide',__lateLifecycle);true"); err != nil {
		t.Fatal(err)
	}
	if err := s.ValidateReturnPageState(); err == nil || !strings.Contains(err.Error(), "application pagehide handler") {
		t.Fatalf("final validation admitted a new teardown callback: %v", err)
	}
	if !s.Alive() {
		t.Fatal("failed final validation destroyed source")
	}
	kept, err := tab.Evaluate("__finalHeap===__finalHeapOriginal&&__finalHeap.value==='kept'&&localStorage.getItem('final-source')==='kept'&&localStorage.getItem('late-seal')===null")
	if err != nil || kept != "true" {
		t.Fatal("failed final validation changed original heap or storage", kept, err)
	}
	if _, err := tab.Evaluate("window.removeEventListener('pagehide',__lateLifecycle);true"); err != nil {
		t.Fatal(err)
	}
	if err := lease.Resume(); err != nil {
		t.Fatal("source resume after failed validation", err)
	}
	if value, err := tab.Evaluate("new Promise(resolve=>setTimeout(()=>resolve(true),0))"); err != nil || value != "true" {
		t.Fatal("source task queue did not resume", value, err)
	}
	fresh, err := s.QuiesceStorage()
	if err != nil {
		t.Fatal("fresh recorder-only lease", err)
	}
	if err := s.ValidateReturnPageState(); err != nil {
		_ = fresh.Resume()
		t.Fatal("fresh recorder-only final validation", err)
	}
	if err := fresh.Seal(); err != nil {
		_ = fresh.Resume()
		t.Fatal("fresh recorder-only final seal", err)
	}
}

func TestStorageReturnRemovedObjectListenerLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	lifecycleRecorderBaseline(t, s)
	value, err := tab.Evaluate(`(()=>{
 const listener={handleEvent(){}};
 let reads=0;
 const options={get capture(){if(this!==options)throw Error('wrong receiver');return ++reads>1}};
 window.addEventListener('pagehide',listener,options);
 window.removeEventListener('pagehide',listener,false);
 window.addEventListener('pagehide',listener,true);
 window.removeEventListener('pagehide',listener,{capture:true});
 return reads===1;
})()`)
	if err != nil || value != "true" {
		t.Fatal("capture must be read exactly once by the browser", value, err)
	}
	lifecycleRecorderBaseline(t, s)
}

func TestStorageReturnLifecycleUnsafeRegistrationLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	cases := []struct{ name, source string }{
		{"recorder_lookalike", `const t=window,i=()=>localStorage.setItem('unsafe-lifecycle','lost');globalThis.__unsafeLifecycle=c=>{var f;if(c.persisted)return;let d=t.document;i(),(f=this.unloadListener)==null||f.call(this,d)};`},
		{"opaque_nonfunction", `globalThis.__unsafeLifecycle={get handleEvent(){globalThis.__unsafeGetterReads++;localStorage.setItem('unsafe-lifecycle','lost');return __unsafeGetterReads===1?null:()=>localStorage.setItem('unsafe-late','lost')}};`},
		{"opaque_other_event", `globalThis.__unsafeLifecycle={get handleEvent(){globalThis.__unsafeGetterReads++;localStorage.setItem('unsafe-lifecycle','lost');return null}};`},
		{"opaque_throws", `globalThis.__unsafeLifecycle={get handleEvent(){globalThis.__unsafeGetterReads++;localStorage.setItem('unsafe-lifecycle','lost');throw Error('native inspector omission')}};`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			lifecycleRecorderBaseline(t, s)
			event := "pagehide"
			if tc.name == "opaque_other_event" {
				event = "dombrowser-unrelated-event"
			}
			source := "(()=>{globalThis.__unsafeGetterReads=0;" + tc.source + fmt.Sprintf("window.addEventListener(%q,__unsafeLifecycle);})();\n//# sourceURL=dombrowser-recorder.js", event)
			if _, err := tab.Evaluate(source); err != nil {
				t.Fatal(err)
			}
			defer tab.Evaluate(fmt.Sprintf("window.removeEventListener(%q,__unsafeLifecycle);true", event))
			lease, err := s.QuiesceStorage()
			if lease != nil {
				_ = lease.Resume()
			}
			if err == nil || !strings.Contains(err.Error(), "lifecycle") {
				t.Fatalf("unsafe lifecycle registration admitted: %v", err)
			}
			value, err := tab.Evaluate("__unsafeGetterReads===0&&localStorage.getItem('unsafe-lifecycle')===null")
			if err != nil || value != "true" {
				t.Fatal("lifecycle inspection invoked guest handleEvent getter or changed storage", value, err)
			}
			if _, err := tab.Evaluate(fmt.Sprintf("window.removeEventListener(%q,__unsafeLifecycle);debugger;true", event)); err != nil {
				resume, stop := context.WithTimeout(tab.ctx, timeout)
				resumeErr := tab.frames.main.client.Call(resume, "Debugger.resume", map[string]any{}, nil)
				stop()
				if resumeErr != nil {
					t.Log("owned debugger cleanup:", resumeErr)
				}
				t.Fatal("provenance instrumentation paused guest debugger statement", err)
			}
			lifecycleRecorderBaseline(t, s)
		})
	}
}
