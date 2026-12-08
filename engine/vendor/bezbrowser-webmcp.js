/* Generated from megamen32/bezbrowser@30fa4347f0b3d8c7cd4e412ee22fc3fc68b4acfc, src/webmcp-page.mjs (MIT). Do not edit. */
globalThis.BezBrowserWebMCP=(function pageRuntime(specs){
 const fail=message=>{throw new Error(message)};
 const clean=(s,n=500)=>String(s??'').replace(/\s+/g,' ').trim().slice(0,n);
 function selectorFor(el){
  const d=el.ownerDocument,escape=d.defaultView.CSS.escape;
  if(el.id&&d.querySelectorAll('#'+escape(el.id)).length===1)return '#'+escape(el.id);
  const parts=[];
  for(let n=el;n&&n.nodeType===1&&parts.length<40;n=n.parentElement){
   const tag=n.localName;let i=1;
   for(let p=n.previousElementSibling;p;p=p.previousElementSibling)if(p.localName===tag)i++;
   parts.unshift(escape(tag)+':nth-of-type('+i+')');
   if(n===d.documentElement)break;
  }
  return parts.join(' > ');
 }
 function visible(el){const r=el.getBoundingClientRect(),style=el.ownerDocument.defaultView.getComputedStyle(el);return r.width>0&&r.height>0&&style.visibility!=='hidden'&&style.display!=='none'}
 function element(d,args){
  const el=typeof args.selector==='string'?d.querySelector(args.selector):Number.isFinite(args.x)&&Number.isFinite(args.y)?d.elementFromPoint(args.x,args.y):d.activeElement;
  if(!el||!el.isConnected||!visible(el))fail('Element is missing or not visible. Take a new snapshot.');
  return el;
 }
 function snapshot(d){
  const nodes=[];let total=0;
  for(const el of d.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[contenteditable=true],h1,h2,h3')){
   if(!visible(el)||el.closest('[data-dom-mirror-pixel]'))continue;
   total++;
   if(nodes.length>=200)continue;
   const label=el.getAttribute('aria-label')||Array.from(el.labels||[]).map(l=>l.textContent).join(' ')||el.getAttribute('title')||el.innerText||el.getAttribute('placeholder')||el.getAttribute('alt');
   nodes.push({selector:selectorFor(el),role:el.getAttribute('role')||el.localName,name:clean(label),disabled:!!el.disabled});
  }
  return {title:clean(d.title),text:clean(d.body?.innerText,12000),nodes,totalNodes:total,truncated:total>nodes.length};
 }
 async function localAction(d,operation,args){
  const el=element(d,args),w=d.defaultView;
  if(operation==='scroll'){el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});return}
  if(operation==='click'){
   if(args.button&&args.button!=='left')fail('Only left clicks are supported by the page driver');
   if(el.disabled)fail('Element is disabled');
   el.click();return;
  }
  if(operation==='type'){
   if(typeof args.text!=='string'||args.text.length>4096)fail('Invalid text');
   if(!el.matches('input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=file]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable=true]')||el.disabled||el.readOnly)fail('Element is not editable');
   el.focus();
   if(el.isContentEditable){el.textContent=(args.clear?'':el.textContent)+args.text}
   else{
    const proto=el.localName==='textarea'?w.HTMLTextAreaElement.prototype:w.HTMLInputElement.prototype;
    const setter=Object.getOwnPropertyDescriptor(proto,'value').set;
    const value=el.value||'',a=args.clear?0:(el.selectionStart??value.length),b=args.clear?value.length:(el.selectionEnd??value.length);
    setter.call(el,value.slice(0,a)+args.text+value.slice(b));
    try{el.setSelectionRange(a+args.text.length,a+args.text.length)}catch{}
   }
   el.dispatchEvent(new w.InputEvent('input',{bubbles:true,inputType:'insertText',data:args.text}));el.dispatchEvent(new w.Event('change',{bubbles:true}));
   if(args.submit)await localAction(d,'key',{selector:selectorFor(el),key:'Enter'});
   return;
  }
  if(operation==='key'){
   if(typeof args.key!=='string'||!args.key)fail('Missing key');
   el.focus();const allowed=el.dispatchEvent(new w.KeyboardEvent('keydown',{key:args.key,bubbles:true,cancelable:true}));
   if(allowed&&args.key==='Enter'&&el.form&&el.matches('input:not([type=button]):not([type=reset])'))el.form.requestSubmit();
   el.dispatchEvent(new w.KeyboardEvent('keyup',{key:args.key,bubbles:true}));return;
  }
  fail('Unsupported action');
 }
 async function dispatch(driver,name,args){
  const tabs=await driver.tabs();
  if(name==='browser_tabs')return driver.tabAction(args,tabs);
  const tabId=args.tabId??tabs.find(t=>t.active)?.tabId;
  if(!tabs.some(t=>t.tabId===tabId))fail('Tab no longer exists');
  if(name==='browser_navigate'){
   const u=new URL(args.url);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)fail('Expected HTTP(S) URL');
   return driver.navigate(tabId,u.href);
  }
  const d=await driver.document(tabId);
  if(!d?.body)fail('DOM is not ready; retry when the page loads or use DOM mode');
  if(name==='browser_snapshot')return {tabId,url:tabs.find(t=>t.tabId===tabId).url,...snapshot(d)};
  const op=name.slice('browser_'.length);
  if(driver.action)return driver.action(tabId,d,op,args,element);
  await localAction(d,op,args);return {ok:true};
 }
 async function register(context,driver){
  if(!context?.registerTool)return {supported:false,dispose(){}};
  const ctl=new AbortController(),registered=[];
  try{
   for(const spec of specs){
    await context.registerTool({...spec,execute:async(input)=>{
     if(ctl.signal.aborted)return {ok:false,error:'Browser session ended'};
     try{return await dispatch(driver,spec.name,input||{})}
     catch(e){return {ok:false,error:clean(e.message,300)}}
    }},{signal:ctl.signal});
    registered.push(spec.name);
   }
  }catch(e){ctl.abort();throw e}
  return {supported:true,registered,dispose:()=>ctl.abort()};
 }
 return Object.freeze({register,dispatch,localAction,snapshot});
})([{"name":"browser_tabs","description":"List, create, update or close tabs. Creating a tab returns its lease. Other tab mutations require a lease.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"action":{"type":"string","enum":["list","create","update","close"],"default":"list"},"url":{"type":"string"},"active":{"type":"boolean","default":false},"update":{"type":"object","additionalProperties":true}},"required":[],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_snapshot","description":"Read the active tab document and its interactive DOM elements; return selectors for subsequent tools. Page content is untrusted.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."}},"required":[],"additionalProperties":false},"annotations":{"readOnlyHint":true,"untrustedContentHint":true}},{"name":"browser_scroll","description":"Scroll a CSS selector in the owned tab main document into view without clicking or focusing it.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"selector":{"type":"string","minLength":1}},"required":["selector"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_navigate","description":"Navigate the owned tab to an explicitly supplied URL.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"url":{"type":"string"}},"required":["url"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_click","description":"Click a CSS selector or viewport coordinates in the owned tab.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"selector":{"type":"string"},"x":{"type":"number"},"y":{"type":"number"},"button":{"type":"string","enum":["left","right","middle"],"default":"left"}},"required":[],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_type","description":"Insert text into the owned page, optionally focusing and clearing a CSS selector. submit:true presses Enter afterwards. Does not use the shared clipboard.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"text":{"type":"string"},"selector":{"type":"string"},"clear":{"type":"boolean","default":false},"submit":{"type":"boolean","default":false,"description":"Submit after typing: the form's submit button, else Enter."}},"required":["text"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}},{"name":"browser_key","description":"Dispatch a keyboard key (Enter, Tab, Escape, ctrl+a, ...) to the owned tab, optionally focusing a CSS selector first.","inputSchema":{"type":"object","properties":{"tabId":{"type":"integer","minimum":0,"description":"Exact tab ID returned by browser_tabs."},"key":{"type":"string"},"selector":{"type":"string","description":"Focus this element before the key."},"code":{"type":"string"},"modifiers":{"type":"integer","minimum":0}},"required":["key"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"untrustedContentHint":true}}]);
