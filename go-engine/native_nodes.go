package engine

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/dom"
	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"
)

// These fixed functions preserve engine/native-actions.mjs behavior. Values
// cross the CDP argument boundary as JSON; no caller code is interpolated.
func invokeNode(ctx context.Context, c *chromedp.Target, obj runtime.RemoteObjectID, fn string, args ...any) ([]byte, error) {
	values := make([]*runtime.CallArgument, 0, len(args))
	for _, value := range args {
		encoded, err := json.Marshal(value)
		if err != nil {
			return nil, err
		}
		values = append(values, &runtime.CallArgument{Value: encoded})
	}
	yes := true
	r, err := cdp.Call(ctx, c, runtime.CallFunctionOn, runtime.CallFunctionOnParams{ObjectID: obj, FunctionDeclaration: fn, Arguments: values, ReturnByValue: &yes, AwaitPromise: &yes})
	if err != nil {
		return nil, err
	}
	if r.ExceptionDetails != nil || r.Result == nil {
		return nil, errors.New("native element action failed")
	}
	return []byte(r.Result.Value), nil
}

const validateNodeFunction = `function(edit){
 if(this.nodeType!==1||!this.isConnected)throw Error('Element no longer exists');
 if(this.matches(':disabled')||this.closest('[inert],[aria-disabled=true]'))throw Error('Element is disabled');
 if(edit&&this.readOnly)throw Error('Element is read only');
 if(!this.getClientRects().length||getComputedStyle(this).visibility==='hidden')throw Error('Element is not visible');
 return true;
}`

func validateNode(ctx context.Context, c *chromedp.Target, obj runtime.RemoteObjectID, edit bool) error {
	_, err := invokeNode(ctx, c, obj, validateNodeFunction, edit)
	return err
}
func fillNode(ctx context.Context, c *chromedp.Target, obj runtime.RemoteObjectID, value string) error {
	if err := validateNode(ctx, c, obj, true); err != nil {
		return err
	}
	raw, err := invokeNode(ctx, c, obj, `function(value){
  this.focus();
  if(this.isContentEditable){
   const r=this.ownerDocument.createRange();r.selectNodeContents(this);
   const selection=this.ownerDocument.getSelection();selection.removeAllRanges();selection.addRange(r);return 'text';
  }
  if(!['INPUT','TEXTAREA'].includes(this.tagName))throw Error('Element is not editable');
  if(this.tagName==='INPUT'&&['checkbox','radio','file','button','submit','reset','hidden','image','range','color'].includes(this.type))throw Error('Unsupported input type');
  if(this.tagName==='INPUT'&&['date','datetime-local','month','time','week','number'].includes(this.type)){
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(this,value);
   if(value!==''&&this.value==='')throw Error('Invalid value');
   this.dispatchEvent(new Event('input',{bubbles:true,composed:true}));this.dispatchEvent(new Event('change',{bubbles:true}));return 'done';
  }
  this.select();return 'text';
 }`, value)
	if err != nil {
		return err
	}
	var kind string
	if err = json.Unmarshal(raw, &kind); err != nil {
		return err
	}
	if kind == "done" {
		return nil
	}
	if value == "" {
		_, err = chromedp.KeyEvent(kb.Backspace)(ctx, nativeInputTarget(ctx, c))
	} else {
		_, err = cdp.Call(ctx, nativeInputTarget(ctx, c), input.InsertText, input.InsertTextParams{Text: value})
	}
	return err
}
func selectNode(ctx context.Context, c *chromedp.Target, obj runtime.RemoteObjectID, value string) error {
	if err := validateNode(ctx, c, obj, false); err != nil {
		return err
	}
	_, err := invokeNode(ctx, c, obj, `function(value){
  if(this.tagName!=='SELECT')throw Error('Element is not a native select');
  const option=[...this.options].find(o=>o.value===value&&!o.disabled&&!o.parentElement?.disabled);
  if(!option)throw Error('Option is not available');
  this.focus();Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(this,value);
  this.dispatchEvent(new Event('input',{bubbles:true,composed:true}));this.dispatchEvent(new Event('change',{bubbles:true}));return true;
 }`, value)
	return err
}
func backendObject(ctx context.Context, c *chromedp.Target, id cdp.BackendNodeID) (runtime.RemoteObjectID, error) {
	r, err := cdp.Call(ctx, c, dom.ResolveNode, dom.ResolveNodeParams{BackendNodeID: id, ExecutionContextID: nativeExecutionContext(ctx)})
	if err != nil {
		return "", err
	}
	if r.Object == nil || r.Object.ObjectID == "" {
		return "", errors.New("stale native node")
	}
	return r.Object.ObjectID, nil
}

// nativeClickablePoint performs the same viewport clipping and hit test as the
// existing JavaScript native action. The caller sends trusted input only after
// this function confirms that the intended element receives it.
func nativeClickablePoint(ctx context.Context, c *chromedp.Target, obj runtime.RemoteObjectID) (float64, float64, error) {
	if err := validateNode(ctx, c, obj, false); err != nil {
		return 0, 0, err
	}
	if _, err := cdp.Call(ctx, c, dom.ScrollIntoViewIfNeeded, dom.ScrollIntoViewIfNeededParams{ObjectID: obj}); err != nil {
		return 0, 0, err
	}
	call, hasCall := ctx.Value(nativeCallKey{}).(nativeCall)
	allowFrame := hasCall && call.doc.parent != ""
	if _, err := invokeNode(ctx, c, obj, stableNodeFunction); err != nil {
		return 0, 0, err
	}
	// Read Chromium's native quad after layout stability, as the original
	// native action does, before trusting compositor-backed pointer geometry.
	quad, err := cdp.Call(ctx, c, dom.GetContentQuads, dom.GetContentQuadsParams{ObjectID: obj})
	if err != nil || len(quad.Quads) == 0 || len(quad.Quads[0]) != 8 {
		return 0, 0, errors.New("element has no native quad")
	}

	raw, err := invokeNode(ctx, c, obj, `function(allowFrame){
  const r=this.getBoundingClientRect(),v=this.ownerDocument.defaultView;
  if(v!==v.top&&!allowFrame)throw Error('Frame-specific native action requires a frame reference');
  const left=Math.max(0,r.left),right=Math.min(v.innerWidth,r.right),top=Math.max(0,r.top),bottom=Math.min(v.innerHeight,r.bottom);
  if(right-left<1||bottom-top<1)throw Error('Element is outside viewport');
  const x=(left+right)/2,y=(top+bottom)/2;
  let hit=this.ownerDocument.elementFromPoint(x,y);
  while(hit?.shadowRoot?.elementFromPoint){const n=hit.shadowRoot.elementFromPoint(x,y);if(!n||n===hit)break;hit=n;}
  for(let n=hit;n;n=n.parentNode||n.host)if(n===this)return {x,y};
  throw Error('Element is covered by another element');
 }`, allowFrame)
	if err != nil {
		return 0, 0, err
	}
	var point struct{ X, Y float64 }
	if err = json.Unmarshal(raw, &point); err != nil {
		return 0, 0, err
	}
	if allowFrame {
		d := call.doc
		for depth := 0; d.parent != ""; depth++ {
			if depth >= maxSemanticFrames {
				return 0, 0, errors.New("frame nesting limit")
			}
			parent, err := call.tab.frameParent(d)
			if err != nil {
				return 0, 0, err
			}
			obj, err := call.tab.frameOwner(ctx, d, parent)
			if err != nil {
				return 0, 0, err
			}
			pc := parent.target.client
			_, err = invokeNode(ctx, pc, obj, stableNodeFunction)
			if err == nil {
				raw, err = invokeNode(ctx, pc, obj, `function(p){
     const r=this.getBoundingClientRect(),v=this.ownerDocument.defaultView;
     if(!this.isConnected||!this.offsetWidth||!this.offsetHeight)throw Error('Frame is not visible');
     const transform=getComputedStyle(this).transform;
     if(transform&&transform!=='none'){const m=new DOMMatrix(transform);if(Math.abs(m.b)>0.001||Math.abs(m.c)>0.001)throw Error('Rotated frame requires pixel interaction')}
     const x=r.left+(this.clientLeft+p.x)*r.width/this.offsetWidth,y=r.top+(this.clientTop+p.y)*r.height/this.offsetHeight;
     if(x<Math.max(0,r.left)||y<Math.max(0,r.top)||x>=Math.min(v.innerWidth,r.right)||y>=Math.min(v.innerHeight,r.bottom))throw Error('Frame point is outside its visible bounds');
     let hit=this.ownerDocument.elementFromPoint(x,y);
     while(hit?.shadowRoot?.elementFromPoint){const n=hit.shadowRoot.elementFromPoint(x,y);if(!n||n===hit)break;hit=n;}
     if(hit!==this)throw Error('Frame is covered by another element');
     return {x,y};
    }`, map[string]float64{"x": point.X, "y": point.Y})
			}
			cdp.Call(ctx, pc, runtime.ReleaseObject, runtime.ReleaseObjectParams{ObjectID: obj})
			if err != nil {
				return 0, 0, err
			}
			if err = json.Unmarshal(raw, &point); err != nil {
				return 0, 0, err
			}
			d = parent
		}
	}
	return point.X, point.Y, nil
}

// Match Playwright's visible-element stability gate before trusted pointer
// input. A changing iframe box must settle before its coordinates are used.
const stableNodeFunction = `function(){
 const node=this,v=this.ownerDocument.defaultView;
 return new Promise((resolve,reject)=>{
  let last=null,stable=0,finished=false,raf=0;
  const finish=(error)=>{if(finished)return;finished=true;clearTimeout(timer);v.cancelAnimationFrame(raf);error?reject(error):resolve(true)};
  const timer=setTimeout(()=>finish(Error('Element is not stable')),4000);
  const check=()=>{
   if(finished)return;
   if(!node.isConnected){finish(Error('Detached element'));return}
   const r=node.getBoundingClientRect(),now=[r.x,r.y,r.width,r.height];
   if(last&&now.every((value,i)=>value===last[i])){if(++stable>=2){finish();return}}else stable=0;
   last=now;raf=v.requestAnimationFrame(check);
  };
  raf=v.requestAnimationFrame(check);
 });
}`
