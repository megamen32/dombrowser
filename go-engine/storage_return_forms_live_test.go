package engine

import (
	"context"
	"strings"
	"testing"
)

func TestStorageReturnDocumentChangeLive(t *testing.T) {
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	if _, err := tab.Evaluate(`document.dispatchEvent(new Event('change', {bubbles:true}))`); err != nil {
		t.Fatal(err)
	}
	boundary, err := s.QuiesceStorage()
	if boundary != nil {
		defer boundary.Resume()
	}
	if err != nil {
		t.Fatal("document notification blocked return", err)
	}
}

func TestStorageReturnPreservesClosedShadowEditLive(t *testing.T) {
	testStorageReturnEditedControl(t, true)
}

func TestStorageReturnPreservesMutableDefaultEditLive(t *testing.T) {
	testStorageReturnEditedControl(t, false)
}

func testStorageReturnEditedControl(t *testing.T, closedShadow bool) {
	t.Helper()
	s, tab := controlledFrameTab(t)
	awaitReturnFixtureIdle(t, s)
	seed := `(()=>{
  globalThis.__returnFormDocument=document;
  globalThis.__returnFormHeap={value:'kept'};
  globalThis.__returnFormHeapOriginal=__returnFormHeap;
  const host=document.createElement('div');
  document.body.appendChild(host);
  globalThis.__returnFormHost=host;
  const input=document.createElement('input');
  input.type='text';input.setAttribute('value','');
  globalThis.__returnFormInput=input;
 `
	if closedShadow {
		seed += `const root=host.attachShadow({mode:'closed'});root.appendChild(input);`
	} else {
		seed += `host.appendChild(input);input.addEventListener('input',()=>input.setAttribute('value',input.value));`
	}
	seed += `return true})()`
	if value, err := tab.Evaluate(seed); err != nil || value != "true" {
		t.Fatal("form fixture setup", value, err)
	}
	// An untouched control is a required positive control. The guard must not
	// simply reject every input, author shadow root, or application input handler.
	baseline, err := s.QuiesceStorage()
	if err != nil {
		if baseline != nil {
			_ = baseline.Resume()
		}
		t.Fatal("untouched native form was refused", err)
	}
	if err := baseline.Resume(); err != nil {
		t.Fatal("resume untouched form", err)
	}
	if value, err := tab.Evaluate("(()=>{__returnFormInput.focus();return document===__returnFormDocument})()"); err != nil || value != "true" {
		t.Fatal("focus original native form", value, err)
	}
	ctx, cancel := context.WithTimeout(tab.ctx, timeout)
	err = tab.frames.main.client.Call(ctx, "Page.bringToFront", map[string]any{}, nil)
	if err == nil {
		err = tab.frames.main.client.Call(ctx, "Input.insertText", map[string]any{"text": "unsaved native edit"}, nil)
	}
	cancel()
	if err != nil {
		t.Fatal("actual native text insertion", err)
	}
	check := "__returnFormInput.value==='unsaved native edit'"
	if closedShadow {
		check += "&&__returnFormHost.shadowRoot===null&&__returnFormInput.defaultValue===''"
	} else {
		check += "&&__returnFormInput.defaultValue===__returnFormInput.value&&__returnFormInput.getAttribute('value')===__returnFormInput.value"
	}
	if value, err := tab.Evaluate(check); err != nil || value != "true" {
		t.Fatal("native edit did not reach the intended hidden/baseline state", value, err)
	}
	lease, err := s.QuiesceStorage()
	if lease != nil {
		_ = lease.Resume()
	}
	if err == nil || !strings.Contains(err.Error(), "edited form") {
		t.Fatalf("native unsaved form edit was accepted: closedShadow=%v error=%v", closedShadow, err)
	}
	if !s.Alive() {
		t.Fatal("form refusal destroyed original source")
	}
	if value, err := tab.Evaluate(`new Promise(resolve=>setTimeout(()=>resolve(document===__returnFormDocument&&__returnFormInput.value==='unsaved native edit'&&__returnFormHeap===__returnFormHeapOriginal&&__returnFormHeap.value==='kept'),0))`); err != nil || value != "true" {
		t.Fatal("form refusal lost the original Document, input, heap, or task queue", value, err)
	}
}
