package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

// These are concrete states a reload cannot preserve. This is intentionally not
// a promise that an arbitrary application heap or arbitrary DOM mutations can
// be serialized. Read native APIs in an isolated world, not app replacements.
// Every editable region is conservatively retained: an empty region may be a
// user's deletion, which a reload would reverse without a recorded baseline.
const returnPageStateFunction = `(allowSessionStorage)=>{
 if(document.readyState!=='complete')return 'a frame is still loading';
 if(!allowSessionStorage){try{if(sessionStorage.length)return 'sessionStorage is not transferable';}catch{return 'sessionStorage could not be inspected';}}
 const roots=[document];
 for(let i=0;i<roots.length;i++){
  for(const el of roots[i].querySelectorAll('*')){
   if(el.shadowRoot)roots.push(el.shadowRoot);
   if(el.isContentEditable)return 'editable page content is not transferable';
   if(!el.matches('input,textarea,select'))continue;
   if(el.type==='file'&&el.files?.length)return 'selected files are not transferable';
   if(el.type==='checkbox'||el.type==='radio'){
    if(el.checked!==el.defaultChecked)return 'edited form values are not transferable';
   }else if(el.tagName==='SELECT'){
    if([...el.options].some(o=>o.selected!==o.defaultSelected)&&(el.multiple||[...el.options].some(o=>o.defaultSelected)||el.selectedIndex!==0))return 'edited form values are not transferable';
   }else{
    let initial=el.defaultValue;
    if(el.tagName==='INPUT'){
     const original=document.createElement('input');original.type=el.type;
     for(const name of ['value','min','max','step','multiple'])if(el.hasAttribute(name))original.setAttribute(name,el.getAttribute(name));
     initial=original.value;
    }
    if(el.value!==initial)return 'edited form values are not transferable';
   }
  }
 }
 if(document.designMode==='on')return 'editable page content is not transferable';
 return '';
}`

const returnPageStateCheck = "(" + returnPageStateFunction + ")(false)"

// ValidateReturnPageState inspects a retained source after its own recorder
// has been paused by QuiesceStorage. Call it before final storage rereads: native
// listener inspection may execute getters and must never happen inside Seal.
func (s *Session) ValidateReturnPageState() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.validateReturnPageStateLocked()
}

func (t *Tab) returnStateDocuments() ([]frameDocument, error) {
	h := t.frames
	if h == nil {
		return nil, ErrClosed
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.docs) == 0 || len(h.attaching) != 0 {
		return nil, errors.New("frame state is still changing; current session is preserved")
	}
	docs := make([]frameDocument, 0, len(h.docs))
	for _, d := range h.docs {
		if d.target == nil || d.execution == 0 || d.unique == "" || !h.frameTargetCurrentLocked(d.target) {
			return nil, errors.New("a frame could not be inspected; current session is preserved")
		}
		docs = append(docs, *d)
	}
	sort.Slice(docs, func(i, j int) bool { return string(docs[i].id) < string(docs[j].id) })
	return docs, nil
}

// The caller holds Session.mu. Actual frame documents carry tab sessionStorage
// and unsaved controls; temporary native storage helpers must not substitute for
// them. Retained origin/partition helpers additionally detect historical caches.
func (s *Session) validateReturnPageStateLocked() error {
	if s.contextClosed() {
		return ErrClosed
	}
	expression := returnPageStateCheck
	if s.sessionStorageVersion == SessionStorageTransferVersion {
		expression = "(" + returnPageStateFunction + ")(true)"
	}
	for tab := range s.tabs {
		docs, err := tab.returnStateDocuments()
		if err != nil {
			return err
		}
		for _, d := range docs {
			if !tab.frameCurrent(d) {
				return errors.New("frame changed during state inspection; current session is preserved")
			}
			ctx, stop := context.WithTimeout(d.target.ctx, timeout)
			if err := tab.inspectReturnLifecycle(ctx, d); err != nil {
				stop()
				return err
			}
			world, err := cdp.Call(ctx, d.target.client, page.CreateIsolatedWorld, page.CreateIsolatedWorldParams{FrameID: d.id, WorldName: "DOMBrowser return state inspection"})
			if err == nil {
				err = inspectReturnState(ctx, d.target.client, world.ExecutionContextID, expression)
			}
			stop()
			if err != nil {
				return err
			}
			if !tab.frameCurrent(d) {
				return errors.New("frame changed during state inspection; current session is preserved")
			}
		}
		current, err := tab.returnStateDocuments()
		if err != nil || len(current) != len(docs) {
			return errors.New("frames changed during state inspection; current session is preserved")
		}
		for i, d := range docs {
			if current[i].id != d.id || current[i].unique != d.unique || current[i].target != d.target {
				return errors.New("frames changed during state inspection; current session is preserved")
			}
		}
	}
	scopes, err := s.observedStorageScopes()
	if err != nil {
		return err
	}
	for _, scope := range scopes {
		if err := s.withStorageScope(scope, func(ctx context.Context, client *chromedp.Target, execution runtime.ExecutionContextID) error {
			return inspectReturnState(ctx, client, execution, "(async()=>typeof caches!=='undefined'&&(await caches.keys()).length?'CacheStorage is not transferable':'')()")
		}); err != nil {
			return err
		}
	}
	return nil
}

func inspectReturnState(ctx context.Context, client *chromedp.Target, execution runtime.ExecutionContextID, expression string) error {
	yes := true
	result, err := cdp.Call(ctx, client, runtime.Evaluate, runtime.EvaluateParams{ContextID: execution, Expression: expression, AwaitPromise: &yes, ReturnByValue: &yes, Timeout: 5000})
	if err != nil {
		return fmt.Errorf("page state could not be inspected; current session is preserved: %w", err)
	}
	var reason string
	if result.ExceptionDetails != nil || result.Result == nil || json.Unmarshal(result.Result.Value, &reason) != nil {
		return errors.New("page state could not be inspected; current session is preserved")
	}
	if reason != "" {
		return fmt.Errorf("%s; current session is preserved", reason)
	}
	return nil
}
