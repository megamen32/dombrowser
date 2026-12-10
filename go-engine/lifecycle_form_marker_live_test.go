package engine

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/chromedp"
)

type formProbeRemote struct {
	Type        string          `json:"type"`
	Subtype     string          `json:"subtype"`
	Description string          `json:"description"`
	ObjectID    string          `json:"objectId"`
	Value       json.RawMessage `json:"value"`
}
type formProbeProperties struct {
	Result []struct {
		Name  string           `json:"name"`
		Value *formProbeRemote `json:"value"`
		Get   *formProbeRemote `json:"get"`
	} `json:"result"`
	InternalProperties []struct {
		Name  string           `json:"name"`
		Value *formProbeRemote `json:"value"`
	} `json:"internalProperties"`
}

func formProbePrivateFunction(t *testing.T, ctx context.Context, session cdp.Session, guard, name string) string {
	t.Helper()
	properties := func(id string) formProbeProperties {
		var result formProbeProperties
		if err := session.Call(ctx, "Runtime.getProperties", map[string]any{"objectId": id, "ownProperties": true}, &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	owned := properties(guard)
	var scopeList string
	for _, internal := range owned.InternalProperties {
		if internal.Name == "[[Scopes]]" && internal.Value != nil {
			scopeList = internal.Value.ObjectID
		}
	}
	if scopeList == "" {
		t.Fatal("exact native guard has no inspectable closure scope")
	}
	scopes := properties(scopeList)
	var private string
	for _, scope := range scopes.Result {
		if scope.Value == nil || scope.Value.ObjectID == "" {
			continue
		}
		t.Logf("native scope shape: name=%q type=%q subtype=%q description=%q", scope.Name, scope.Value.Type, scope.Value.Subtype, scope.Value.Description)
		if scope.Value.Subtype != "internal#scope" || !strings.HasPrefix(scope.Value.Description, "Closure") {
			continue
		}
		values := properties(scope.Value.ObjectID)
		for _, member := range values.Result {
			if member.Name != name {
				continue
			}
			if private != "" || member.Get != nil || member.Value == nil || member.Value.Type != "function" || member.Value.ObjectID == "" {
				t.Fatal("private marker native closure binding was absent or ambiguous")
			}
			private = member.Value.ObjectID
		}
	}
	if private == "" {
		t.Fatal("native private marker binding was not retained by the guard")
	}
	return private
}

func formProbeMarkerListeners(t *testing.T, ctx context.Context, session cdp.Session, window, marker string) map[string]int {
	t.Helper()
	var inventory struct {
		Listeners []struct {
			Type            string           `json:"type"`
			UseCapture      bool             `json:"useCapture"`
			Handler         *formProbeRemote `json:"handler"`
			OriginalHandler *formProbeRemote `json:"originalHandler"`
		} `json:"listeners"`
	}
	if err := session.Call(ctx, "DOMDebugger.getEventListeners", map[string]any{"objectId": window}, &inventory); err != nil {
		t.Fatal(err)
	}
	exact := map[string]int{}
	for _, listener := range inventory.Listeners {
		if !listener.UseCapture || (listener.Type != "beforeinput" && listener.Type != "input" && listener.Type != "change") {
			continue
		}
		matches := false
		for _, handler := range []*formProbeRemote{listener.Handler, listener.OriginalHandler} {
			if handler == nil || handler.ObjectID == "" {
				continue
			}
			var result struct {
				Result           *formProbeRemote `json:"result"`
				ExceptionDetails json.RawMessage  `json:"exceptionDetails"`
			}
			err := session.Call(ctx, "Runtime.callFunctionOn", map[string]any{
				"objectId": marker, "functionDeclaration": "function(candidate){return this===candidate;}",
				"arguments": []map[string]any{{"objectId": handler.ObjectID}}, "returnByValue": true,
			}, &result)
			if err != nil || result.Result == nil || len(result.ExceptionDetails) != 0 {
				t.Fatal("native callback identity comparison failed", err)
			}
			var same bool
			if json.Unmarshal(result.Result.Value, &same) != nil {
				t.Fatal("native callback identity reply was not boolean")
			}
			matches = matches || same
		}
		if matches {
			exact[listener.Type]++
		}
	}
	return exact
}

// This test probes the pinned native inspector's object/scope shape; it does
// not install the production form marker or count a conservative refusal as a
// successful transfer. The private callback is never invoked or exposed to the
// guest; only exact native function identity is compared.
func TestLifecyclePrivateFormCallbackIdentityLive(t *testing.T) {
	_, tab, _ := recorderResumeAckFixture(t)
	ctx, stop := context.WithTimeout(tab.ctx, 10*time.Second)
	defer stop()
	session := chromedp.FromContext(tab.ctx).Target
	group := "DOMBrowser private form marker probe"
	defer session.Call(ctx, "Runtime.releaseObjectGroup", map[string]any{"objectGroup": group}, nil)
	evaluate := func(expression string) *formProbeRemote {
		var result struct {
			Result           *formProbeRemote `json:"result"`
			ExceptionDetails json.RawMessage  `json:"exceptionDetails"`
		}
		err := session.Call(ctx, "Runtime.evaluate", map[string]any{"expression": expression, "returnByValue": false, "objectGroup": group}, &result)
		if err != nil || result.Result == nil || result.Result.ObjectID == "" || len(result.ExceptionDetails) != 0 {
			t.Fatal("native probe object unavailable", err)
		}
		return result.Result
	}
	guard := evaluate("(()=>{let calls=0;function __dombrowserPrivateMarkerProbe(){calls++}for(const type of ['beforeinput','input','change'])window.addEventListener(type,__dombrowserPrivateMarkerProbe,true);window.addEventListener('input',function unrelatedInput(){},true);return function probeGuard(action){if(action==='count')return calls;return typeof __dombrowserPrivateMarkerProbe==='function'}})()")
	window := evaluate("this")
	marker := formProbePrivateFunction(t, ctx, session, guard.ObjectID, "__dombrowserPrivateMarkerProbe")
	exact := formProbeMarkerListeners(t, ctx, session, window.ObjectID, marker)
	for _, kind := range []string{"beforeinput", "input", "change"} {
		if exact[kind] != 1 {
			t.Fatalf("exact private capture callback missing: %s=%d", kind, exact[kind])
		}
	}
	if err := session.Call(ctx, "Runtime.callFunctionOn", map[string]any{
		"objectId": window.ObjectID, "functionDeclaration": "function(listener){this.removeEventListener('input',listener,true);}",
		"arguments": []map[string]any{{"objectId": marker}},
	}, nil); err != nil {
		t.Fatal(err)
	}
	exact = formProbeMarkerListeners(t, ctx, session, window.ObjectID, marker)
	if exact["input"] != 0 || exact["beforeinput"] != 1 || exact["change"] != 1 {
		t.Fatal("native inventory did not distinguish the missing exact callback from an unrelated input listener", exact)
	}
	var count struct {
		Result *formProbeRemote `json:"result"`
	}
	if err := session.Call(ctx, "Runtime.callFunctionOn", map[string]any{
		"objectId": guard.ObjectID, "functionDeclaration": "function(){return this('count');}", "returnByValue": true,
	}, &count); err != nil || count.Result == nil || string(count.Result.Value) != "0" {
		t.Fatal("private callback was executed during native inspection", err)
	}
	t.Log("native closure binding and exact private capture listener identity confirmed; missing listener refused without executing callback")
}

func TestStorageReturnPreservesDocumentOpenFormEditLive(t *testing.T) {
	s, tab, _ := recorderResumeAckFixture(t)
	awaitReturnFixtureIdle(t, s)
	lifecycleRecorderBaseline(t, s)
	replacement := "(()=>{globalThis.openMarkerHeap={value:'kept'};globalThis.openMarkerOriginal=openMarkerHeap;document.open();document.write('<!doctype html><title>Retained form source</title><input id=\"open-input\">');document.close();globalThis.openMarkerDocument=document;globalThis.openMarkerInput=document.getElementById('open-input');return true})()"
	if value, err := tab.Evaluate(replacement); err != nil || value != "true" {
		t.Fatal("explicit owned Document.open fixture", value, err)
	}
	if err := tab.Click("#open-input"); err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithTimeout(tab.ctx, 5*time.Second)
	defer stop()
	session := chromedp.FromContext(tab.ctx).Target
	if err := session.Call(ctx, "Input.insertText", map[string]any{"text": "kept-native-input"}, nil); err != nil {
		t.Fatal("native input after Document.open", err)
	}
	reset := "(()=>{const el=document.getElementById('open-input');el.defaultValue=el.value;return el.value==='kept-native-input'&&el.defaultValue===el.value&&document.__dombrowserRecorderController('state').sameDocument&&!globalThis.__dombrowserLifecycleGuard().editedFormState})()"
	if value, err := tab.Evaluate(reset); err != nil || value != "true" {
		t.Fatal("fixture did not isolate missing tracker from a mutable baseline", value, err)
	}
	group := "DOMBrowser removed form tracker probe"
	defer session.Call(ctx, "Runtime.releaseObjectGroup", map[string]any{"objectGroup": group}, nil)
	object := func(expression string) string {
		var out struct {
			Result *formProbeRemote `json:"result"`
		}
		if err := session.Call(ctx, "Runtime.evaluate", map[string]any{"expression": expression, "returnByValue": false, "objectGroup": group}, &out); err != nil || out.Result == nil || out.Result.ObjectID == "" {
			t.Fatal("native continuity probe object missing", err)
		}
		return out.Result.ObjectID
	}
	guard, window := object("this.__dombrowserLifecycleGuard"), object("this")
	marker := formProbePrivateFunction(t, ctx, session, guard, "__dombrowserMarkFormEdit")
	exact := formProbeMarkerListeners(t, ctx, session, window, marker)
	if exact["beforeinput"] != 0 || exact["input"] != 0 || exact["change"] != 0 {
		t.Fatal("Document.open fixture did not actually remove private capture listeners", exact)
	}
	lease, err := s.QuiesceStorage()
	if lease != nil {
		defer lease.Resume()
	}
	if err == nil || !strings.Contains(err.Error(), "native form tracker listener is missing") {
		t.Fatalf("source with a missing native tracker was accepted: lease=%v error=%v", lease, err)
	}
	if !s.Alive() {
		t.Fatal("tracker continuity refusal destroyed source")
	}
	kept := "document===openMarkerDocument&&document.getElementById('open-input')===openMarkerInput&&openMarkerHeap===openMarkerOriginal&&openMarkerHeap.value==='kept'&&openMarkerInput.value==='kept-native-input'&&openMarkerInput.defaultValue===openMarkerInput.value"
	if value, err := tab.Evaluate(kept); err != nil || value != "true" {
		t.Fatal("tracker continuity refusal changed exact edited source", value, err)
	}
	if value, err := tab.Evaluate("new Promise(resolve=>setTimeout(()=>resolve(true),0))"); err != nil || value != "true" {
		t.Fatal("tracker continuity refusal did not resume source task queue", value, err)
	}
	t.Log("actual Document.open removed the private callbacks; later native input/default reset was refused while exact edited Document, input, heap and task queue were preserved")
}
