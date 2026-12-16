package engine

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestBlankSandboxRecorderLive(t *testing.T) {
	_, tab := controlledFrameTab(t)
	// An opaque sandbox cannot read parent.document, even in a blank helper frame.
	if _, err := tab.Evaluate(`(()=>{const f=document.createElement('iframe');f.sandbox='allow-scripts';document.body.appendChild(f);return true})()`); err != nil {
		t.Fatal(err)
	}
	docs, err := tab.returnStateDocuments()
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range docs {
		if d.url == "about:blank" {
			if got := lifecycleEval(t, tab, d, `document.__dombrowserRecorderController('state').owned`); string(got) != "false" {
				t.Fatalf("blank helper started a nested recorder: %s", got)
			}
			return
		}
	}
	t.Fatal("sandbox document missing")
}

func TestStorageReturnRecorderControlLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	seed := `(()=>{
  globalThis.__recorderHeap={value:'kept'};globalThis.__recorderHeapOriginal=__recorderHeap;
  globalThis.__recorderNode=document.querySelector('h1');
  globalThis.__globalStopCalls=0;
  globalThis.__dombrowserStopRecorder=()=>{__globalStopCalls++;localStorage.setItem('bad-global-stop','lost')};
  const old=window.removeEventListener;
  globalThis.__removeDescriptor=Object.getOwnPropertyDescriptor(window,'removeEventListener');
  window.removeEventListener=function(){localStorage.setItem('recorder-cleanup-before-capture','kept');return Reflect.apply(old,this,arguments)};
  return true;
 })()`
	if value, err := tab.Evaluate(seed); err != nil || value != "true" {
		t.Fatal("fixture setup", value, err)
	}
	lease, err := s.QuiesceStorage()
	if err != nil {
		t.Fatal("owned recorder pause", err)
	}
	defer lease.Resume()
	if err := s.ValidateReturnPageState(); err != nil {
		t.Fatal("terminal callbacks survived owned recorder pause", err)
	}
	state, err := s.StorageState()
	if err != nil {
		t.Fatal("native snapshot after recorder cleanup", err)
	}
	encoded, err := json.Marshal(state)
	if err != nil || !strings.Contains(string(encoded), "recorder-cleanup-before-capture") {
		t.Fatal("cleanup write absent from captured native storage", string(encoded), err)
	}
	value, err := tab.Evaluate(`__globalStopCalls===0&&localStorage.getItem('bad-global-stop')===null&&__recorderHeap===__recorderHeapOriginal&&document.querySelector('h1')===__recorderNode`)
	if err != nil || value != "true" {
		t.Fatal("pause used guest global stop or replaced source", value, err)
	}
	if _, err := tab.Evaluate(`if(__removeDescriptor)Object.defineProperty(window,'removeEventListener',__removeDescriptor);else delete window.removeEventListener;true`); err != nil {
		t.Fatal(err)
	}
	if err := lease.Resume(); err != nil {
		t.Fatal("owned recorder restart", err)
	}
	if value, err := tab.Evaluate(`(()=>{const s=document.__dombrowserRecorderController('state');return s.owned&&s.running&&!s.paused&&!s.failed&&__recorderHeap===__recorderHeapOriginal&&document.querySelector('h1')===__recorderNode})()`); err != nil || value != "true" {
		t.Fatal("same source recorder did not restart", value, err)
	}
	if _, err := tab.Evaluate(`document.querySelector('h1').textContent='Recorder resumed native mutation';true`); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		batch, err := tab.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(batch.Events)
		if strings.Contains(string(raw), "Recorder resumed native mutation") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("resumed recorder did not observe a real DOM mutation")
		}
		time.Sleep(25 * time.Millisecond)
	}

	docs, err := tab.returnStateDocuments()
	if err != nil {
		t.Fatal(err)
	}
	var descendant frameDocument
	for _, d := range docs {
		if d.url == "https://root.example.com/same" {
			descendant = d
			break
		}
	}
	if descendant.execution == 0 {
		t.Fatal("delegated fixture document missing")
	}
	for _, test := range []struct{ name, source, reason string }{
		{"malformed_accessor", `globalThis.__controllerSpoofCalls=0;Object.defineProperty(document,'__dombrowserRecorderController',{configurable:true,get(){__controllerSpoofCalls++;return ()=>({version:1,sameDocument:true,paused:true})}});true`, "controller malformed"},
		{"untrusted_function", `globalThis.__controllerSpoofCalls=0;Object.defineProperty(document,'__dombrowserRecorderController',{configurable:false,writable:false,value:()=>{__controllerSpoofCalls++;return {version:1,sameDocument:true,paused:true}}});true`, "controller is not engine-owned"},
	} {
		t.Run(test.name, func(t *testing.T) {
			if string(lifecycleEval(t, tab, descendant, test.source)) != "true" {
				t.Fatal("controller negative setup")
			}
			q, err := s.QuiesceStorage()
			if q != nil {
				_ = q.Resume()
			}
			if err == nil || !strings.Contains(err.Error(), test.reason) {
				t.Fatalf("present invalid controller was treated as absent: %v", err)
			}
			if string(lifecycleEval(t, tab, descendant, "__controllerSpoofCalls===0")) != "true" {
				t.Fatal("untrusted controller or getter was invoked")
			}
			if !s.Alive() {
				t.Fatal("invalid controller refusal destroyed source")
			}
			if test.name == "malformed_accessor" {
				lifecycleEval(t, tab, descendant, "delete document.__dombrowserRecorderController;true")
			}
		})
	}
}

func TestStorageReturnRecorderGuestInstanceLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	source := `(()=>{
  globalThis.__guestHeap={value:'kept'};globalThis.__guestHeapOriginal=__guestHeap;
  globalThis.__guestCleanupCalls=0;
  globalThis.__guestRecorderStop=rrweb.record({emit:()=>{},recordCrossOriginIframes:false,plugins:[{
   name:'guest-teardown-marker',observer:()=>()=>{__guestCleanupCalls++;localStorage.setItem('guest-recorder-teardown','lost')}
  }]});
  return typeof __guestRecorderStop==='function';
 })()`
	if value, err := tab.Evaluate(source); err != nil || value != "true" {
		t.Fatal("guest recorder fixture", value, err)
	}
	defer tab.Evaluate("__guestRecorderStop();true")
	lease, err := s.QuiesceStorage()
	if lease != nil {
		_ = lease.Resume()
	}
	if err == nil || !strings.Contains(err.Error(), "application pagehide handler") {
		t.Fatalf("guest invocation of authenticated rrweb escaped terminal listener guard: %v", err)
	}
	if !s.Alive() {
		t.Fatal("refusal destroyed guest recorder source")
	}
	if value, err := tab.Evaluate(`__guestHeap===__guestHeapOriginal&&__guestCleanupCalls===0&&localStorage.getItem('guest-recorder-teardown')===null`); err != nil || value != "true" {
		t.Fatal("refusal invoked guest plugin cleanup or replaced heap", value, err)
	}
	if value, err := tab.Evaluate(`(()=>{const s=document.__dombrowserRecorderController('state');return s.running&&!s.paused&&!s.failed})()`); err != nil || value != "true" {
		t.Fatal("refusal did not restart the engine recorder", value, err)
	}
}

func TestStorageReturnRecorderPartialPauseRestoresLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	source := `(()=>{
  globalThis.__partialHeap={value:'kept'};globalThis.__partialHeapOriginal=__partialHeap;
  globalThis.__partialDocument=document;globalThis.__partialNode=document.querySelector('h1');
  globalThis.__recorderPauseThrows=0;
  globalThis.__partialRemovePhases=[];globalThis.__partialRemoveCount=0;globalThis.__partialThrowPhase=null;
  const control=Object.getOwnPropertyDescriptor(document,'__dombrowserRecorderController').value;
  const old=window.removeEventListener;
  globalThis.__partialRemoveDescriptor=Object.getOwnPropertyDescriptor(window,'removeEventListener');
  window.removeEventListener=function(){
   const value=Reflect.apply(old,this,arguments);
   const state=control('state');
   const phase={event:String(arguments[0]),busy:state.busy,paused:state.paused,owned:state.owned,running:state.running};
   __partialRemoveCount++;if(__partialRemovePhases.length<32)__partialRemovePhases.push(phase);
   if(__recorderPauseThrows===0&&phase.event==='message'&&phase.busy&&phase.paused&&phase.owned&&phase.running){
    __recorderPauseThrows++;__partialThrowPhase=phase;throw Error('one explicit owned pause cleanup failure');
   }
   return value;
  };
  return true;
 })()`
	if value, err := tab.Evaluate(source); err != nil || value != "true" {
		t.Fatal("partial cleanup fixture", value, err)
	}
	lease, err := s.QuiesceStorage()
	if lease != nil {
		_ = lease.Resume()
	}
	// Pinned rrweb catches observer cleanup failures such as resize. Its
	// IframeManager.destroy removes the message listener outside that catch.
	// Target this escaping stop failure and retain the native phase evidence.
	phases, phaseErr := tab.Evaluate(`JSON.stringify({count:__partialRemoveCount,phases:__partialRemovePhases,thrown:__partialThrowPhase})`)
	t.Logf("owned recorder pause cleanup phases: %s (read error: %v)", phases, phaseErr)
	if err == nil || !strings.Contains(err.Error(), "recorder") {
		t.Fatalf("partial recorder cleanup failure was not preserved: %v", err)
	}
	if !s.Alive() {
		t.Fatal("partial cleanup failure destroyed source")
	}
	if value, err := tab.Evaluate(`(()=>{const s=document.__dombrowserRecorderController('state'),p=__partialThrowPhase;return __recorderPauseThrows===1&&p&&p.event==='message'&&p.busy&&p.paused&&p.owned&&p.running&&__partialHeap===__partialHeapOriginal&&document===__partialDocument&&document.querySelector('h1')===__partialNode&&s.running&&!s.paused&&!s.failed})()`); err != nil || value != "true" {
		t.Fatal("partial cleanup retry did not restart same source", value, err)
	}
	if value, err := tab.Evaluate("new Promise(resolve=>setTimeout(()=>resolve(true),0))"); err != nil || value != "true" {
		t.Fatal("partially paused source task queue did not resume", value, err)
	}
	if _, err := tab.Evaluate(`if(__partialRemoveDescriptor)Object.defineProperty(window,'removeEventListener',__partialRemoveDescriptor);else delete window.removeEventListener;true`); err != nil {
		t.Fatal(err)
	}
	if _, err := tab.Evaluate(`document.querySelector('h1').textContent='Partial recorder cleanup recovered mutation';true`); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		batch, err := tab.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(batch.Events)
		if strings.Contains(string(raw), "Partial recorder cleanup recovered mutation") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("recorder did not observe a real DOM mutation after partial cleanup recovery")
		}
		time.Sleep(25 * time.Millisecond)
	}
	lifecycleRecorderBaseline(t, s)
}

func TestStorageReturnRecorderEnsureFenceLive(t *testing.T) {
	s, tab, _ := recorderResumeAckFixture(t)
	awaitReturnFixtureIdle(t, s)
	seed := `(()=>{
  const original=document;
  globalThis.__ensureGetterReads=0;
  globalThis.__ensureHeap={value:'kept'};globalThis.__ensureHeapOriginal=__ensureHeap;
  Object.defineProperty(globalThis,'__dombrowserRecorderDocument',{
   configurable:true,
   get(){__ensureGetterReads++;localStorage.setItem('ensure-marker-read',String(__ensureGetterReads));return original}
  });
  return true;
 })()`
	if value, err := tab.Evaluate(seed); err != nil || value != "true" {
		t.Fatal("ensure getter fixture", value, err)
	}
	lease, err := s.QuiesceStorage()
	if err != nil {
		if lease != nil {
			_ = lease.Resume()
		}
		t.Fatal("quiescence before ensure", err)
	}
	defer lease.Resume()
	before, err := tab.Evaluate("__ensureGetterReads")
	if err != nil {
		t.Fatal(err)
	}
	state, err := s.StorageState()
	if err != nil {
		t.Fatal(err)
	}
	original, _ := json.Marshal(state)
	// This is the actual background entry point, under the retained source
	// lease after capture. It must not execute even the compatibility getter.
	tab.ensureRecorderDocument(tab.frames.main)
	after, err := tab.Evaluate("__ensureGetterReads")
	if err != nil || after != before {
		t.Fatal("background ensure executed guest getter under storage lease", before, after, err)
	}
	next, err := s.StorageState()
	if err != nil {
		t.Fatal(err)
	}
	captured, _ := json.Marshal(next)
	if string(captured) != string(original) {
		t.Fatal("background ensure changed native storage after capture")
	}
	if err := lease.Resume(); err != nil {
		t.Fatal("resume after fenced ensure", err)
	}
	activeBefore, err := tab.Evaluate("__ensureGetterReads")
	if err != nil {
		t.Fatal(err)
	}
	tab.ensureRecorderDocument(tab.frames.main)
	activeAfter, err := tab.Evaluate("__ensureGetterReads")
	if err != nil || activeAfter == activeBefore {
		t.Fatal("normal ensure did not run after lease release", activeBefore, activeAfter, err)
	}
	if value, err := tab.Evaluate("__ensureHeap===__ensureHeapOriginal&&__ensureHeap.value==='kept'"); err != nil || value != "true" {
		t.Fatal("ensure fence replaced original source heap", value, err)
	}
}
