package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/chromedp/cdproto"
	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
)

// The first engine init script owns this immutable inspection function. Object
// listeners are recorded without reading handleEvent: Chromium's native event
// inventory may execute that getter and omit the listener when it is not a
// function. Ambiguous removal/options conservatively preserve the source.
const lifecycleGuardProperty = "__dombrowserLifecycleGuard"
const lifecyclePrelude = `
;(()=>{
 const win=globalThis, key='__dombrowserLifecycleGuard';
 const define=Object.defineProperty, descriptor=Object.getOwnPropertyDescriptor;
 if(descriptor(win,key))return;
 const apply=Reflect.apply, proto=EventTarget.prototype;
 const add=proto.addEventListener, remove=proto.removeEventListener;
 const push=Array.prototype.push, splice=Array.prototype.splice;
 const docGetter=descriptor(win,'document')?.get;
 const viewGetter=descriptor(Document.prototype,'defaultView')?.get;
 const records=[];let uncertain=false;
 const editedDocuments=new WeakSet, weakAdd=WeakSet.prototype.add, weakHas=WeakSet.prototype.has;
 const eventTargetGetter=descriptor(Event.prototype,'target')?.get;
 const ownerDocumentGetter=descriptor(Node.prototype,'ownerDocument')?.get;
 let formUncertain=false;
 function __dombrowserMarkFormEdit(event){
  try{
   const target=apply(eventTargetGetter,event,[]);
   // Document notifications have no editable target. Keep shadow hosts conservative.
   if(target===win||target===apply(docGetter,win,[]))return;
   const owner=apply(ownerDocumentGetter,target,[])||target;
   apply(weakAdd,editedDocuments,[owner]);
  }catch{formUncertain=true}
 }
 for(const type of ['beforeinput','input','change'])apply(add,win,[type,__dombrowserMarkFormEdit,true]);
 const inspected=target=>{
  if(target===win||target===document)return true;
  try{if(docGetter){apply(docGetter,target,[]);return true}}catch{}
  try{if(viewGetter){apply(viewGetter,target,[]);return true}}catch{}
  return false;
 };
 const NativeProxy=Proxy, get=Reflect.get;
 function registration(method,target,args){
  const options=args[2];
  let cap=false;
  if(options!==null&&(typeof options==='object'||typeof options==='function')){
   // Observe Chromium's own dictionary read; a second getter call can disagree.
   args[2]=new NativeProxy({},{get(_,key){
    const value=get(options,key);
    if(key==='capture')cap=!!value;
    return value;
   }});
  }else cap=!!options;
  apply(method,target,args);
  return cap;
 }
 function addEventListener(type,listener,options){
  if(!listener||typeof listener!=='object'||!inspected(this))return apply(add,this,arguments);
  const cap=registration(add,this,arguments);
  if(typeof type!=='string'){uncertain=true;return}
  for(let i=0;i<records.length;i++){const r=records[i];if(r.target===this&&r.type===type&&r.listener===listener&&r.capture===cap)return}
  if(records.length>=256){uncertain=true;return}
  apply(push,records,[{target:this,type,listener,capture:cap}]);
 }
 function removeEventListener(type,listener,options){
  if(!listener||typeof listener!=='object'||!inspected(this))return apply(remove,this,arguments);
  const cap=registration(remove,this,arguments);
  if(typeof type==='string'){
   for(let i=records.length-1;i>=0;i--){const r=records[i];if(r.target===this&&r.type===type&&r.listener===listener&&r.capture===cap)apply(splice,records,[i,1])}
  }
 }
 const addDescriptor=descriptor(proto,'addEventListener'),removeDescriptor=descriptor(proto,'removeEventListener');
 define(proto,'addEventListener',{...addDescriptor,value:addEventListener});
 define(proto,'removeEventListener',{...removeDescriptor,value:removeEventListener});
 function inspectLifecycle(){
  return {intact:descriptor(proto,'addEventListener')?.value===addEventListener&&descriptor(proto,'removeEventListener')?.value===removeEventListener&&typeof __dombrowserMarkFormEdit==='function'&&!!docGetter&&!!eventTargetGetter&&!!ownerDocumentGetter,opaque:records.length,uncertain,editedFormState:formUncertain||!docGetter||apply(weakHas,editedDocuments,[apply(docGetter,win,[])])};
 }
 define(win,key,{value:inspectLifecycle,writable:false,configurable:false,enumerable:false});
})();`

type tabLifecycle struct {
	cleanup sync.Once
}
type lifecycleContext struct {
	frame        string
	unique       string
	firstAllowed bool
	firstSeen    bool
	retired      bool // exact native context lifetime; retained rollback handles observe this
}
type lifecycleParsed struct {
	context int64
	unique  string
}
type lifecycleScript struct {
	context  int64
	unique   string
	source   string
	verified bool
}
type lifecycleObserver struct {
	mu          sync.Mutex
	tab         *Tab
	sid         target.SessionID
	initSource  string
	armed       bool
	contexts    map[int64]*lifecycleContext
	scripts     map[string]*lifecycleScript
	recent      map[string]lifecycleParsed
	recentOrder []string
}

func lifecycleSource(recorder string) string { return lifecyclePrelude + "\n" + recorder }

func lifecycleSessionID(session cdp.Session) target.SessionID {
	switch c := session.(type) {
	case *chromedp.Target:
		return c.SessionID
	case *bootstrapControl:
		return c.session
	case *popupBatch:
		return c.session
	}
	return ""
}

func (t *Tab) enableLifecycleObserver(ctx context.Context, session cdp.Session) error {
	sid := lifecycleSessionID(session)
	if sid == "" || t.session.pages == nil || t.session.pages.bootstrap == nil {
		return errors.New("lifecycle native session is unavailable")
	}
	wire := t.session.pages.bootstrap
	t.lifecycleOnce.Do(func() { t.lifecycle = &tabLifecycle{} })
	observer := &lifecycleObserver{tab: t, sid: sid, contexts: map[int64]*lifecycleContext{}, scripts: map[string]*lifecycleScript{}, recent: map[string]lifecycleParsed{}}
	// Already existing contexts cannot acquire first-script provenance from
	// Debugger.enable's replay. Explicit engine evaluations authenticate them.
	client, managed := session.(*chromedp.Target)
	if t.frames != nil && managed {
		t.frames.mu.Lock()
		for ref, contexts := range t.frames.contexts {
			if t.frames.frameTargetIDLocked(ref) == client.TargetID && t.frames.frameTargetCurrentLocked(ref) {
				for id, c := range contexts {
					observer.contexts[int64(id)] = &lifecycleContext{frame: string(c.frame), unique: c.unique}
				}
			}
		}
		t.frames.mu.Unlock()
	}
	wire.mu.Lock()
	if wire.lifecycle == nil {
		wire.lifecycle = map[target.SessionID]*lifecycleObserver{}
	}
	if previous := wire.lifecycle[sid]; previous != nil {
		wire.mu.Unlock()
		if previous.tab != t {
			return errors.New("lifecycle native session ownership changed")
		}
		return nil
	}
	if len(wire.lifecycle) >= 1024 {
		wire.mu.Unlock()
		return errors.New("lifecycle observer capacity reached")
	}
	wire.lifecycle[sid] = observer
	wire.mu.Unlock()
	if t.ctx != nil {
		t.lifecycle.cleanup.Do(func() {
			go func() {
				<-t.ctx.Done()
				wire.mu.Lock()
				for id, owned := range wire.lifecycle {
					if owned.tab == t {
						delete(wire.lifecycle, id)
					}
				}
				wire.mu.Unlock()
			}()
		})
	}
	// The debugger supplies script provenance only. Configure every owned
	// observer while its startup fence is retained, before application scripts.
	// Chrome 152 clears skipAllPauses on navigation commit; persistent blackbox
	// settings also cover a session restored in a fresh renderer/isolate.
	if err := session.Call(ctx, "Debugger.setBlackboxPatterns", map[string]any{"patterns": []string{".*"}, "skipAnonymous": true}, nil); err != nil {
		return err
	}
	if err := session.Call(ctx, "Debugger.setSkipAllPauses", map[string]any{"skip": true}, nil); err != nil {
		return err
	}
	if err := session.Call(ctx, "Debugger.enable", map[string]any{}, nil); err != nil {
		return err
	}
	if err := session.Call(ctx, "Debugger.setBreakpointsActive", map[string]any{"active": false}, nil); err != nil {
		return err
	}
	return session.Call(ctx, "Debugger.setSkipAllPauses", map[string]any{"skip": true}, nil)
}
func (t *Tab) lifecycleObserver(session cdp.Session) *lifecycleObserver {
	if t.session.pages == nil || t.session.pages.bootstrap == nil {
		return nil
	}
	w := t.session.pages.bootstrap
	w.mu.Lock()
	o := w.lifecycle[lifecycleSessionID(session)]
	w.mu.Unlock()
	if o == nil || o.tab != t {
		return nil
	}
	return o
}
func (t *Tab) armLifecycleRecorder(session cdp.Session, source string) error {
	o := t.lifecycleObserver(session)
	if o == nil {
		return errors.New("lifecycle initializer was not observed")
	}
	o.mu.Lock()
	o.initSource = source
	o.armed = true
	o.mu.Unlock()
	return nil
}

// Bootstrap and managed sessions can observe the same live V8 context. Copy
// only native script identities already tied to this exact popup/context.
func (t *Tab) adoptLifecycleProvenance(bootstrap *popupBootstrap) {
	if bootstrap == nil || bootstrap.policy.session != t.session || t.frames.main.client.TargetID != bootstrap.target {
		return
	}
	old := bootstrap.policy.lifecycleObserver(bootstrap.control)
	next := t.lifecycleObserver(t.frames.main.client)
	if old == nil || next == nil {
		return
	}
	type candidate struct {
		id     string
		frame  string
		unique string
		source string
	}
	values := []candidate{}
	old.mu.Lock()
	for id, entry := range old.scripts {
		if c := old.contexts[entry.context]; c != nil && c.unique == entry.unique {
			values = append(values, candidate{id, c.frame, c.unique, entry.source})
		}
	}
	old.mu.Unlock()
	next.mu.Lock()
	defer next.mu.Unlock()
	for _, value := range values {
		for id, c := range next.contexts {
			if c.frame == value.frame && c.unique == value.unique {
				next.scripts[value.id] = &lifecycleScript{context: id, unique: c.unique, source: value.source}
				break
			}
		}
	}
}
func (w *bootstrapTransport) observeLifecycle(message *cdproto.Message) {
	method := string(message.Method)
	if method == "Target.detachedFromTarget" {
		var event struct {
			SessionID target.SessionID `json:"sessionId"`
		}
		if json.Unmarshal(message.Params, &event) == nil && event.SessionID != "" {
			w.mu.Lock()
			// Retire only this native CDP session's observer. Detach does not
			// prove the underlying Document died, so do not mark its context
			// lifetimes retired. Popup provenance is copied before its detach.
			delete(w.lifecycle, event.SessionID)
			w.mu.Unlock()
		}
		return
	}
	if method != "Runtime.executionContextCreated" && method != "Runtime.executionContextDestroyed" && method != "Runtime.executionContextsCleared" && method != "Debugger.scriptParsed" {
		return
	}
	w.mu.Lock()
	o := w.lifecycle[message.SessionID]
	w.mu.Unlock()
	if o == nil {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	switch method {
	case "Runtime.executionContextCreated":
		var event struct {
			Context struct {
				ID       int64  `json:"id"`
				UniqueID string `json:"uniqueId"`
				AuxData  struct {
					FrameID   string `json:"frameId"`
					IsDefault bool   `json:"isDefault"`
				}
			} `json:"context"`
		}
		if json.Unmarshal(message.Params, &event) != nil || !event.Context.AuxData.IsDefault || event.Context.UniqueID == "" {
			return
		}
		c := event.Context
		if old := o.contexts[c.ID]; old != nil && old.unique == c.UniqueID {
			return
		}
		o.forgetContext(c.ID)
		o.contexts[c.ID] = &lifecycleContext{frame: c.AuxData.FrameID, unique: c.UniqueID, firstAllowed: o.armed}
	case "Runtime.executionContextDestroyed":
		var event struct {
			ExecutionContextID       int64  `json:"executionContextId"`
			ExecutionContextUniqueID string `json:"executionContextUniqueId"`
		}
		if json.Unmarshal(message.Params, &event) != nil {
			return
		}
		for id, c := range o.contexts {
			if c.unique == event.ExecutionContextUniqueID || (event.ExecutionContextUniqueID == "" && id == event.ExecutionContextID) {
				o.forgetContext(id)
			}
		}
	case "Runtime.executionContextsCleared":
		for id := range o.contexts {
			o.forgetContext(id)
		}
		clear(o.scripts)
		clear(o.recent)
		o.recentOrder = nil
	case "Debugger.scriptParsed":
		var event struct {
			ScriptID           string `json:"scriptId"`
			ExecutionContextID int64  `json:"executionContextId"`
		}
		if json.Unmarshal(message.Params, &event) != nil || event.ScriptID == "" {
			return
		}
		c := o.contexts[event.ExecutionContextID]
		if c == nil {
			return
		}
		o.recent[event.ScriptID] = lifecycleParsed{context: event.ExecutionContextID, unique: c.unique}
		o.recentOrder = append(o.recentOrder, event.ScriptID)
		if len(o.recentOrder) > 256 {
			delete(o.recent, o.recentOrder[0])
			o.recentOrder = o.recentOrder[1:]
		}
		if c.firstAllowed && !c.firstSeen {
			c.firstSeen = true
			// Only this first native script may match the registered initializer.
			// Later guest copies are never promoted by a hash or source match.
			o.scripts[event.ScriptID] = &lifecycleScript{context: event.ExecutionContextID, unique: c.unique, source: o.initSource}
		}
	}
}
func (o *lifecycleObserver) forgetContext(id int64) {
	if lifetime := o.contexts[id]; lifetime != nil {
		lifetime.retired = true
	}
	delete(o.contexts, id)
	for script, owned := range o.scripts {
		if owned.context == id {
			delete(o.scripts, script)
		}
	}
	for script, parsed := range o.recent {
		if parsed.context == id {
			delete(o.recent, script)
		}
	}
}

type lifecycleRemote struct {
	Type        string          `json:"type"`
	Subtype     string          `json:"subtype"`
	Description string          `json:"description"`
	ObjectID    string          `json:"objectId"`
	Value       json.RawMessage `json:"value"`
}
type lifecycleProperties struct {
	Result []struct {
		Name         string           `json:"name"`
		Value        *lifecycleRemote `json:"value"`
		Get          *lifecycleRemote `json:"get"`
		Writable     bool             `json:"writable"`
		Configurable bool             `json:"configurable"`
	} `json:"result"`
	InternalProperties []struct {
		Name  string           `json:"name"`
		Value *lifecycleRemote `json:"value"`
	} `json:"internalProperties"`
}
type lifecycleLocation struct {
	ScriptID     string `json:"scriptId"`
	LineNumber   int64  `json:"lineNumber"`
	ColumnNumber int64  `json:"columnNumber"`
}

func nativeLifecycleLocation(ctx context.Context, session cdp.Session, id string) (lifecycleLocation, error) {
	var properties lifecycleProperties
	if err := session.Call(ctx, "Runtime.getProperties", map[string]any{"objectId": id, "ownProperties": true}, &properties); err != nil {
		return lifecycleLocation{}, err
	}
	for _, p := range properties.InternalProperties {
		if p.Name == "[[FunctionLocation]]" && p.Value != nil {
			var out lifecycleLocation
			if json.Unmarshal(p.Value.Value, &out) == nil && out.ScriptID != "" {
				return out, nil
			}
		}
	}
	return lifecycleLocation{}, errors.New("lifecycle function has no native location")
}

// Native scope objects expose the exact callback captured by an authenticated
// engine guard. They do not expose that callback to page JavaScript or invoke it.
func nativeLifecyclePrivateFunction(ctx context.Context, session cdp.Session, guard, name string) (*lifecycleRemote, error) {
	properties := func(id string) (lifecycleProperties, error) {
		var result lifecycleProperties
		err := session.Call(ctx, "Runtime.getProperties", map[string]any{"objectId": id, "ownProperties": true}, &result)
		return result, err
	}
	owned, err := properties(guard)
	if err != nil {
		return nil, err
	}
	var scopeList string
	for _, internal := range owned.InternalProperties {
		if internal.Name == "[[Scopes]]" && internal.Value != nil {
			scopeList = internal.Value.ObjectID
		}
	}
	if scopeList == "" {
		return nil, errors.New("native form tracker closure is unavailable")
	}
	scopes, err := properties(scopeList)
	if err != nil {
		return nil, err
	}
	if len(scopes.Result) > 16 {
		return nil, errors.New("native form tracker closure is ambiguous")
	}
	var private *lifecycleRemote
	for _, scope := range scopes.Result {
		if scope.Value == nil || scope.Value.ObjectID == "" || scope.Value.Subtype != "internal#scope" || !strings.HasPrefix(scope.Value.Description, "Closure") {
			continue
		}
		values, err := properties(scope.Value.ObjectID)
		if err != nil {
			return nil, err
		}
		for _, member := range values.Result {
			if member.Name != name {
				continue
			}
			if private != nil || member.Get != nil || member.Value == nil || member.Value.Type != "function" || member.Value.ObjectID == "" {
				return nil, errors.New("native form tracker callback is ambiguous")
			}
			private = member.Value
		}
	}
	if private == nil {
		return nil, errors.New("native form tracker callback is unavailable")
	}
	return private, nil
}

func nativeLifecycleFunctionsEqual(ctx context.Context, session cdp.Session, owned, candidate string) (bool, error) {
	var result struct {
		Result           *lifecycleRemote `json:"result"`
		ExceptionDetails json.RawMessage  `json:"exceptionDetails"`
	}
	err := session.Call(ctx, "Runtime.callFunctionOn", map[string]any{
		"objectId": owned, "functionDeclaration": "function(candidate){return this===candidate;}",
		"arguments": []map[string]any{{"objectId": candidate}}, "returnByValue": true,
	}, &result)
	if err != nil {
		return false, err
	}
	var same bool
	if result.Result == nil || (len(result.ExceptionDetails) != 0 && string(result.ExceptionDetails) != "null") || json.Unmarshal(result.Result.Value, &same) != nil {
		return false, errors.New("native form tracker identity could not be inspected")
	}
	return same, nil
}

// Native Runtime.evaluate returns a function compiled by this exact engine
// operation. Its [[FunctionLocation]] binds reinjection without trusting any
// scriptParsed source match or a guest-visible URL.
func (t *Tab) evaluateRecorder(ctx context.Context, session cdp.Session, recorder string) error {
	expression := lifecycleSource(recorder) + "\n;(()=>{})"
	var evaluated struct {
		Result           *lifecycleRemote `json:"result"`
		ExceptionDetails json.RawMessage  `json:"exceptionDetails"`
	}
	if err := session.Call(ctx, "Runtime.evaluate", map[string]any{"expression": expression, "returnByValue": false}, &evaluated); err != nil {
		return err
	}
	if len(evaluated.ExceptionDetails) != 0 && string(evaluated.ExceptionDetails) != "null" {
		return errors.New("recorder lifecycle initialization failed")
	}
	if evaluated.Result == nil || evaluated.Result.ObjectID == "" {
		return errors.New("recorder native function identity missing")
	}
	defer session.Call(ctx, "Runtime.releaseObject", map[string]any{"objectId": evaluated.Result.ObjectID}, nil)
	location, err := nativeLifecycleLocation(ctx, session, evaluated.Result.ObjectID)
	if err != nil {
		return err
	}
	o := t.lifecycleObserver(session)
	if o == nil {
		return errors.New("recorder lifecycle observer missing")
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	parsed, ok := o.recent[location.ScriptID]
	current := o.contexts[parsed.context]
	if !ok || current == nil || current.unique != parsed.unique {
		return errors.New("recorder native execution context changed")
	}
	if len(o.scripts) >= 256 {
		return errors.New("recorder lifecycle provenance capacity reached")
	}
	o.scripts[location.ScriptID] = &lifecycleScript{context: parsed.context, unique: parsed.unique, source: expression}
	return nil
}
func (o *lifecycleObserver) trustedSource(ctx context.Context, session cdp.Session, scriptID string) (string, error) {
	o.mu.Lock()
	entry := o.scripts[scriptID]
	if entry == nil {
		o.mu.Unlock()
		return "", nil
	}
	c := o.contexts[entry.context]
	if c == nil || c.unique != entry.unique {
		o.mu.Unlock()
		return "", nil
	}
	source, verified := entry.source, entry.verified
	o.mu.Unlock()
	if !verified {
		var result struct {
			ScriptSource string `json:"scriptSource"`
		}
		if err := session.Call(ctx, "Debugger.getScriptSource", map[string]any{"scriptId": scriptID}, &result); err != nil {
			return "", err
		}
		if result.ScriptSource != source {
			return "", nil
		}
		o.mu.Lock()
		if o.scripts[scriptID] == entry {
			entry.verified = true
		}
		o.mu.Unlock()
	}
	return source, nil
}

type lifecycleListener struct {
	Type            string           `json:"type"`
	ScriptID        string           `json:"scriptId"`
	LineNumber      int64            `json:"lineNumber"`
	ColumnNumber    int64            `json:"columnNumber"`
	UseCapture      bool             `json:"useCapture"`
	Handler         *lifecycleRemote `json:"handler"`
	OriginalHandler *lifecycleRemote `json:"originalHandler"`
}

func lifecycleRefusal(reason string) error {
	return fmt.Errorf("lifecycle state cannot be transferred (%s); current session is preserved", reason)
}

func (t *Tab) inspectReturnLifecycle(ctx context.Context, d frameDocument) error {
	session := d.target.client
	o := t.lifecycleObserver(session)
	if o == nil {
		return lifecycleRefusal("native observer missing")
	}
	const group = "DOMBrowser lifecycle inspection"
	defer session.Call(ctx, "Runtime.releaseObjectGroup", map[string]any{"objectGroup": group}, nil)
	evaluateObject := func(expression string) (*lifecycleRemote, error) {
		var result struct {
			Result           *lifecycleRemote `json:"result"`
			ExceptionDetails json.RawMessage  `json:"exceptionDetails"`
		}
		err := session.Call(ctx, "Runtime.evaluate", map[string]any{"expression": expression, "contextId": d.execution, "returnByValue": false, "objectGroup": group}, &result)
		if err != nil {
			return nil, err
		}
		if result.Result == nil || result.Result.ObjectID == "" || len(result.ExceptionDetails) > 0 {
			return nil, errors.New("native lifecycle object unavailable")
		}
		return result.Result, nil
	}
	window, err := evaluateObject("this")
	if err != nil {
		return lifecycleRefusal(err.Error())
	}
	var properties lifecycleProperties
	if err = session.Call(ctx, "Runtime.getProperties", map[string]any{"objectId": window.ObjectID, "ownProperties": true}, &properties); err != nil {
		return lifecycleRefusal(err.Error())
	}
	var guard *lifecycleRemote
	for _, p := range properties.Result {
		if p.Name == lifecycleGuardProperty && p.Get == nil && !p.Writable && !p.Configurable && p.Value != nil && p.Value.Type == "function" {
			guard = p.Value
		}
	}
	if guard == nil {
		return lifecycleRefusal("pre-site listener record missing")
	}
	location, err := nativeLifecycleLocation(ctx, session, guard.ObjectID)
	if err != nil {
		return lifecycleRefusal(err.Error())
	}
	source, err := o.trustedSource(ctx, session, location.ScriptID)
	if err != nil || source == "" {
		return lifecycleRefusal("pre-site listener record is not engine-owned")
	}
	var snapshot struct {
		Result           *lifecycleRemote `json:"result"`
		ExceptionDetails json.RawMessage  `json:"exceptionDetails"`
	}
	if err = session.Call(ctx, "Runtime.callFunctionOn", map[string]any{"objectId": guard.ObjectID, "functionDeclaration": "function(){return this();}", "returnByValue": true}, &snapshot); err != nil {
		return lifecycleRefusal(err.Error())
	}
	var state struct {
		Intact          bool `json:"intact"`
		Opaque          int  `json:"opaque"`
		Uncertain       bool `json:"uncertain"`
		EditedFormState bool `json:"editedFormState"`
	}
	if snapshot.Result == nil || len(snapshot.ExceptionDetails) > 0 || json.Unmarshal(snapshot.Result.Value, &state) != nil || !state.Intact || state.Uncertain {
		return lifecycleRefusal("listener registration record is incomplete")
	}
	if state.EditedFormState {
		return lifecycleRefusal("edited form values are not transferable")
	}
	if state.Opaque != 0 {
		return lifecycleRefusal("opaque event listener is present")
	}
	marker, err := nativeLifecyclePrivateFunction(ctx, session, guard.ObjectID, "__dombrowserMarkFormEdit")
	if err != nil {
		return lifecycleRefusal(err.Error())
	}
	formSeen := map[string]bool{"beforeinput": false, "input": false, "change": false}
	// Chromium resolves every event type's effective callback, including ones
	// unrelated to teardown. Never call it while opaque listeners are present.
	document, err := evaluateObject("this.document")
	if err != nil {
		return lifecycleRefusal(err.Error())
	}
	for _, object := range []*lifecycleRemote{window, document} {
		var inventory struct {
			Listeners []lifecycleListener `json:"listeners"`
		}
		if err = session.Call(ctx, "DOMDebugger.getEventListeners", map[string]any{"objectId": object.ObjectID}, &inventory); err != nil {
			return lifecycleRefusal(err.Error())
		}
		for _, listener := range inventory.Listeners {
			if listener.Type == "pagehide" || listener.Type == "unload" || listener.Type == "beforeunload" {
				return lifecycleRefusal("application " + listener.Type + " handler is present")
			}
			_, formEvent := formSeen[listener.Type]
			if object != window || !formEvent || !listener.UseCapture || formSeen[listener.Type] {
				continue
			}
			for _, handler := range []*lifecycleRemote{listener.Handler, listener.OriginalHandler} {
				if handler == nil || handler.ObjectID == "" {
					continue
				}
				same, err := nativeLifecycleFunctionsEqual(ctx, session, marker.ObjectID, handler.ObjectID)
				if err != nil {
					return lifecycleRefusal(err.Error())
				}
				if same {
					formSeen[listener.Type] = true
					break
				}
			}
		}
	}
	for _, kind := range []string{"beforeinput", "input", "change"} {
		if !formSeen[kind] {
			// document.open can remove Window listeners while retaining the
			// same global and its immutable guard. An intact property alone
			// cannot establish that input tracking remained installed.
			return lifecycleRefusal("native form tracker listener is missing")
		}
	}
	return nil
}
