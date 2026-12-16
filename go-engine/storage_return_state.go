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
const returnPageStateFunction = `(allowSessionStorage,inspectionRoot=document,manual=false)=>{
 if(document.readyState!=='complete')return 'a frame is still loading';
 if(!allowSessionStorage){try{if(sessionStorage.length)return 'sessionStorage is not transferable';}catch{return 'sessionStorage could not be inspected';}}
 const roots=[inspectionRoot];
 for(let i=0;i<roots.length;i++){
  for(const el of roots[i].querySelectorAll('*')){
   if(el.shadowRoot)roots.push(el.shadowRoot);
   if(el.isContentEditable)return 'editable page content is not transferable';
   if(!el.matches('input,textarea,select'))continue;
    if(el.type==='file'&&el.files?.length)return 'selected files are not transferable';
   if(manual && el.tagName==='TEXTAREA' && el.name==='g-recaptcha-response' && !el.getClientRects().length)continue;
   if(manual && window===top && el.getRootNode()===document && ['text','search','textarea'].includes(el.type))continue;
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
	return s.validateReturnPageStateModeLocked(false, false)
}

func (s *Session) validateReturnPageStateModeLocked(committed, manual bool) error {
	if s.contextClosed() {
		return ErrClosed
	}
	expression := returnPageStateCheck
	if s.sessionStorageVersion == SessionStorageTransferVersion {
		expression = "(" + returnPageStateFunction + ")(true)"
		if manual {
			expression = "(" + returnPageStateFunction + ")(true,document,true)"
		}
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
			if !committed {
				if err := tab.inspectReturnLifecycle(ctx, d); err != nil {
					stop()
					return err
				}
			}
			world, err := cdp.Call(ctx, d.target.client, page.CreateIsolatedWorld, page.CreateIsolatedWorldParams{FrameID: d.id, WorldName: "DOMBrowser return state inspection"})
			if err == nil {
				err = inspectReturnState(ctx, d.target.client, world.ExecutionContextID, expression)
			}
			if err == nil {
				err = inspectReturnClosedRoots(ctx, d.target.client, world.ExecutionContextID, s.sessionStorageVersion == SessionStorageTransferVersion)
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

type returnNativeDOMNode struct {
	BackendNodeID  cdp.BackendNodeID      `json:"backendNodeId"`
	NodeType       int                    `json:"nodeType"`
	ShadowRootType string                 `json:"shadowRootType"`
	Children       []*returnNativeDOMNode `json:"children"`
	ShadowRoots    []*returnNativeDOMNode `json:"shadowRoots"`
}

// Native DOM exposes author closed roots. Resolve them into the same isolated
// world as the ordinary form check; app shadowRoot getters cannot hide them.
func inspectReturnClosedRoots(ctx context.Context, client *chromedp.Target, execution runtime.ExecutionContextID, allowSessionStorage bool) error {
	group := fmt.Sprintf("DOMBrowser return form inspection %d", execution)
	defer client.Call(ctx, "Runtime.releaseObjectGroup", map[string]any{"objectGroup": group}, nil)
	var document struct {
		Result struct {
			ObjectID runtime.RemoteObjectID `json:"objectId"`
		} `json:"result"`
		Exception json.RawMessage `json:"exceptionDetails"`
	}
	if err := client.Call(ctx, "Runtime.evaluate", map[string]any{"expression": "document", "contextId": execution, "objectGroup": group, "returnByValue": false}, &document); err != nil {
		return fmt.Errorf("native form document could not be inspected; current session is preserved: %w", err)
	}
	if document.Result.ObjectID == "" || len(document.Exception) != 0 {
		return errors.New("native form document could not be inspected; current session is preserved")
	}
	var tree struct {
		Node *returnNativeDOMNode `json:"node"`
	}
	if err := client.Call(ctx, "DOM.describeNode", map[string]any{"objectId": document.Result.ObjectID, "depth": -1, "pierce": true}, &tree); err != nil {
		return fmt.Errorf("native form tree could not be inspected; current session is preserved: %w", err)
	}
	if tree.Node == nil || tree.Node.NodeType != 9 || tree.Node.BackendNodeID == 0 {
		return errors.New("native form tree identity is unavailable; current session is preserved")
	}
	nodes := []*returnNativeDOMNode{tree.Node}
	var closed []*returnNativeDOMNode
	for i := 0; i < len(nodes); i++ {
		if len(nodes) > 65536 {
			return errors.New("native form tree exceeds inspection budget; current session is preserved")
		}
		node := nodes[i]
		if node == nil {
			return errors.New("native form tree is incomplete; current session is preserved")
		}
		nodes = append(nodes, node.Children...)
		for _, shadow := range node.ShadowRoots {
			if shadow == nil {
				return errors.New("native shadow tree is incomplete; current session is preserved")
			}
			switch shadow.ShadowRootType {
			case "user-agent":
				continue
			case "closed":
				closed = append(closed, shadow)
			case "open":
			default:
				return errors.New("native shadow root type is unknown; current session is preserved")
			}
			nodes = append(nodes, shadow)
		}
	}

	for _, root := range closed {
		if root.BackendNodeID == 0 {
			return errors.New("closed shadow root identity is unavailable; current session is preserved")
		}
		var resolved struct {
			Object struct {
				ObjectID runtime.RemoteObjectID `json:"objectId"`
			} `json:"object"`
		}
		if err := client.Call(ctx, "DOM.resolveNode", map[string]any{"backendNodeId": root.BackendNodeID, "executionContextId": execution, "objectGroup": group}, &resolved); err != nil {
			return fmt.Errorf("closed shadow root could not be inspected; current session is preserved: %w", err)
		}
		if resolved.Object.ObjectID == "" {
			return errors.New("closed shadow root is unavailable; current session is preserved")
		}
		var result struct {
			Result struct {
				Value json.RawMessage `json:"value"`
			} `json:"result"`
			Exception json.RawMessage `json:"exceptionDetails"`
		}
		if err := client.Call(ctx, "Runtime.callFunctionOn", map[string]any{
			"objectId":            resolved.Object.ObjectID,
			"functionDeclaration": "function(allow){return (" + returnPageStateFunction + ")(allow,this);}",
			"arguments":           []map[string]any{{"value": allowSessionStorage}}, "returnByValue": true,
		}, &result); err != nil {
			return fmt.Errorf("closed shadow form state could not be inspected; current session is preserved: %w", err)
		}
		var reason string
		if len(result.Exception) != 0 || json.Unmarshal(result.Result.Value, &reason) != nil {
			return errors.New("closed shadow form state could not be inspected; current session is preserved")
		}
		if reason != "" {
			return fmt.Errorf("%s; current session is preserved", reason)
		}
	}
	return nil
}
