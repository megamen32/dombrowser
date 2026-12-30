import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import vm from 'node:vm';

const directory=resolve(process.env.DOM_TAB_STRIP_SOURCE||new URL('.',import.meta.url).pathname);
const widget=readFileSync(resolve(directory,'widget.js'),'utf8');
const chrome=readFileSync(resolve(directory,'tab-strip.js'),'utf8')+'\n;'+readFileSync(resolve(directory,'mode-picker.js'),'utf8');
const html=readFileSync(resolve(directory,'widget.html'),'utf8');
const update=widget.slice(widget.indexOf('  function updateTabs(batch){'),widget.indexOf('  function installWebMCP(){'));
assert.ok(update.startsWith('  function updateTabs(batch){'),'Extract the actual shared tab renderer');

function fixture({preferences={},local=false,embedded=false,storage,sessionStorage,origin}={}){
 const nodes=new Map(),windowEvents=new Map(),timers=new Map(),actions=[],scrolled=[];
 let clock=0,nextTimer=0,context;
 const attributeKey=name=>name.slice(5).replace(/-([a-z])/g,(_m,c)=>c.toUpperCase());
 class Element{
  constructor(tag='div',id=''){this.tagName=tag.toUpperCase();this.dataset={};this.attributes=new Map();this.children=[];this.handlers=new Map();this.style={};this.hidden=false;this.disabled=false;this.tabIndex=0;this.value='';this.textContent='';this.id=id;
   const classes=new Set();this.classList={toggle:(k,on)=>{if(on??!classes.has(k))classes.add(k);else classes.delete(k);},contains:k=>classes.has(k)};}
  set id(value){this._id=value;if(value)nodes.set(value,this);}get id(){return this._id;}
  set innerHTML(value){this.html=value;for(const m of value.matchAll(/id="([^"]+)"/g))this.append(new Element('span',m[1]));}
  setAttribute(name,value){if(name.startsWith('data-'))this.dataset[attributeKey(name)]=String(value);else this.attributes.set(name,String(value));}
  getAttribute(name){return name.startsWith('data-')?this.dataset[attributeKey(name)]??null:this.attributes.get(name)??null;}
  hasAttribute(name){return name.startsWith('data-')?Object.hasOwn(this.dataset,attributeKey(name)):this.attributes.has(name);}
  removeAttribute(name){if(name.startsWith('data-'))delete this.dataset[attributeKey(name)];else this.attributes.delete(name);}
  toggleAttribute(name,on){if(on??!this.hasAttribute(name))this.setAttribute(name,'');else this.removeAttribute(name);}
  append(...children){for(const child of children){child.remove();child.parentElement=this;this.children.push(child);}}
  insertBefore(child,before){child.remove();child.parentElement=this;const at=this.children.indexOf(before);this.children.splice(at<0?this.children.length:at,0,child);}
  replaceChildren(...children){for(const child of [...this.children])child.remove();this.append(...children);}
  remove(){if(this.parentElement){const list=this.parentElement.children;list.splice(list.indexOf(this),1);this.parentElement=null;}}
  contains(child){return child===this||this.children.some(c=>c.contains(child));}
  get isConnected(){return this===context.document.body||context.document.body.contains(this);}
  get firstElementChild(){return this.children[0]||null;}
  get nextElementSibling(){const siblings=this.parentElement?.children||[];return siblings[siblings.indexOf(this)+1]||null;}
  querySelectorAll(selector){const all=this.children.flatMap(c=>[c,...c.querySelectorAll('*')]);if(selector==='*')return all;
   if(selector==='button[data-mode]')return all.filter(n=>n.tagName==='BUTTON'&&n.dataset.mode);
   if(selector==='[role="tab"]')return all.filter(n=>n.getAttribute('role')==='tab');
   if(selector.startsWith('button:not('))return all.filter(n=>n.tagName==='BUTTON'&&!n.disabled&&!n.hidden);
   return all.filter(n=>n.tagName.toLowerCase()===selector);}
  querySelector(selector){if(selector.startsWith('#'))return nodes.get(selector.slice(1));const found=this.querySelectorAll(selector)[0];if(found)return found;
   if(selector==='small'){const part=new Element('small');this.append(part);return part;}return null;}
  closest(selector){for(let node=this;node;node=node.parentElement){if(selector==='.browser-tab'&&node.className==='browser-tab'||selector==='button'&&node.tagName==='BUTTON')return node;}return null;}
  matches(selector){return selector.split(',').some(s=>s.trim()==='#'+this.id);}
  addEventListener(name,fn){const list=this.handlers.get(name)||[];list.push(fn);this.handlers.set(name,list);}
  fire(name,init={}){const event={target:this,pointerType:'mouse',button:0,defaultPrevented:false,preventDefault(){this.defaultPrevented=true;},stopPropagation(){},...init};for(const fn of this.handlers.get(name)||[])fn(event);this['on'+name]?.(event);return event;}
  focus(){const previous=context.document.activeElement;context.document.activeElement=this;for(let n=previous;n;n=n.parentElement)n.fire('focusout',{target:previous,relatedTarget:this});for(let n=this;n;n=n.parentElement)n.fire('focusin',{target:this,relatedTarget:previous});}
  scrollIntoView(options){scrolled.push({element:this,options});}
 }
 const body=new Element('body'),nav=new Element('form','nav'),bar=new Element('div','tabbar'),foot=new Element('div','foot'),strip=new Element('div','tab-list');
 body.dataset.threeModes='';body.dataset[local?'clientFirst':'serverViewer']='';bar.hidden=true;
 body.append(nav,bar,foot,new Element('div','surface'),new Element('input','site-input'));
 bar.append(new Element('select','tabs'),strip,new Element('button','tab-new'),new Element('button','tab-close'));
 for(const name of ['address','back','forward','reload','home-search'])nav.append(new Element(name.includes('address')||name.includes('search')?'input':'button',name));
 for(const [id,mode] of [['mode-scramjet','scramjet'],['mode-dom','dom'],['display','pixels']]){const item=new Element('button',id);item.dataset.mode=mode;item.setAttribute('aria-pressed',String(mode==='dom'));nav.append(item);}
 let saved=JSON.stringify(preferences);const originalSaved=saved;
 context={document:{body,activeElement:null,querySelector:s=>s==='.foot'?foot:nodes.get(s.slice(1)),getElementById:id=>nodes.get(id),createElement:tag=>new Element(tag),addEventListener(){}},
  localStorage:storage??{getItem:()=>saved,setItem:(_key,value)=>{saved=value;}},innerWidth:1280,innerHeight:900,queueMicrotask:fn=>fn(),
  setTimeout:(fn,delay)=>{const id=++nextTimer;timers.set(id,{fn,at:clock+delay});return id;},clearTimeout:id=>timers.delete(id),
  addEventListener:(name,fn)=>{const list=windowEvents.get(name)||[];list.push(fn);windowEvents.set(name,list);},MutationObserver:class{observe(){}},
  DOMBrowserModes:{subscribe(){}},console,requestAnimationFrame:fn=>fn(),
  action:value=>actions.push(JSON.parse(JSON.stringify(value))),inputSync:{reset(){}},root:nodes.get('surface')};
 context.URL=URL;context.crypto=globalThis.crypto;context.sessionStorage=sessionStorage;context.location={ancestorOrigins:[origin]};
 context.window=context;context.parent=embedded?{postMessage(){}}:context;vm.createContext(context);vm.runInContext(chrome,context);
 vm.runInContext('let webTabs=[],webTabIds=new Map(),nextWebTab=0,activeTab,resizeEpoch=0,lastSize="",session="owned",tabNodes=new Map();\nfunction embeddedState(){}\n'+update+'\nglobalThis.publish=updateTabs;',context);
 function advance(ms){const end=clock+ms;while(true){const next=[...timers].filter(([,v])=>v.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;clock=next[1].at;timers.delete(next[0]);next[1].fn();}clock=end;}
 return{context,body,bar,strip,nodes,actions,scrolled,advance,originalSaved,saved:()=>saved,
  publish:batch=>context.publish(batch),visible:()=>body.hasAttribute('data-tabs-peek'),
  buttons:()=>strip.querySelectorAll('[role="tab"]'),
  emitWindow:(name,init={})=>{for(const fn of windowEvents.get(name)||[])fn(init);}};
}
const tab=(id,title=id)=>({id,title,url:'https://example.invalid/'+id,can_back:false,can_forward:false});

test('only the embedding parent can add a pinned app to the native strip and expose connections',()=>{
 const f=fixture(),events=[];
 const parent=f.context.parent={postMessage:(data,origin)=>events.push([data.type,origin])};
 const config={origin:'https://provider.test',source:parent,data:{type:'dombrowser.workspace',label:'Аналитика'}};
 const batch={tabs:[tab('a')],active_tab:'a',tab_policy:'single'};
 f.publish(batch);
 for(const change of [{source:{}},{origin:'null'}])f.emitWindow('message',{...config,...change});
 assert.equal(f.buttons().length,1);
 f.emitWindow('message',config);f.publish(batch);
 const [app,site]=f.buttons();assert.equal(app.textContent,'Аналитика');
 assert.equal(f.nodes.get('nav').inert,false);
 f.advance(10001);assert.equal(f.body.hasAttribute('data-chrome-idle'),false);
 assert.equal(app.getAttribute('aria-selected'),'true');assert.equal(site.getAttribute('aria-selected'),'false');
 assert.equal(f.body.hasAttribute('data-single-tab-only'),false);
 app.fire('keydown',{key:'Delete'});site.fire('click');
 assert.deepEqual(events.at(-1),['dombrowser.site',config.origin]);
 assert.equal(site.getAttribute('aria-selected'),'true');assert.deepEqual(f.actions,[]);
 f.nodes.get('settings-connections').fire('click');
 assert.deepEqual(events.at(-1),['dombrowser.connections',config.origin]);
 app.fire('click');f.publish(batch);assert.deepEqual(events.at(-1),['dombrowser.app',config.origin]);
 assert.equal(f.buttons()[0],app);assert.equal(app.getAttribute('aria-selected'),'true');
});

test('one selected tab owns the address, Enter, reload and history even during background updates',()=>{
 const f=fixture({embedded:true}),sent=[],web=[],origin='https://app.test';
 const parent=f.context.parent={postMessage:msg=>sent.push(msg)};
 const url=origin+'/issue?key=QA',site=tab('a'),address=f.nodes.get('address');
 const publish=()=>f.publish({tabs:[site],active_tab:'a'});
 f.context.DOMBrowserChrome.navigation.bind((action,url)=>web.push([action,url]));
 f.emitWindow('message',{source:parent,origin,data:{type:'dombrowser.workspace',label:'Tasks',url,can_back:true}});
 publish();assert.equal(address.value,url);assert.equal(f.nodes.get('back').hidden,false);
 f.nodes.get('nav').fire('submit');assert.equal(sent.at(-1).action,'reload');assert.deepEqual(web,[]);
 f.nodes.get('back').fire('click');assert.equal(sent.at(-1).action,'back');
 address.focus();address.value='https://new.test/';publish();assert.equal(address.value,'https://new.test/');
 f.nodes.get('nav').fire('submit');assert.deepEqual(web,[['navigate','https://new.test/']]);
 assert.equal(f.buttons()[1].getAttribute('aria-selected'),'true');
 address.value=url;f.nodes.get('nav').fire('submit');assert.equal(sent.at(-1).type,'dombrowser.app');
 assert.equal(web.length,1);assert.equal(address.value,url);
 f.buttons()[1].fire('click');assert.equal(address.value,site.url);
 f.nodes.get('reload').fire('click');assert.equal(web.at(-1)[0],'reload');
});

test('switches retain the pinned app and selected website only in the same embedding origin',()=>{
 const values=new Map(),sessionStorage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
 const origin='https://provider.test',options={embedded:true,origin,sessionStorage};
 const first=fixture(options),workspace=first.context.DOMBrowserChrome.workspace;
 first.emitWindow('message',{source:first.context.parent,origin,data:{type:'dombrowser.workspace',label:'Аналитика'}});
 workspace.select(false);workspace.saveSwitch();
 const local=fixture({...options,local:true}).context.DOMBrowserChrome.workspace;
 assert.equal(local.label,'Аналитика');assert.equal(local.active,false);
 local.saveSwitch();
 const back=fixture(options);back.publish({tabs:[tab('a')],active_tab:'a',tab_policy:'single'});
 assert.equal(back.buttons()[0].textContent,'Аналитика');assert.equal(back.buttons()[1].getAttribute('aria-selected'),'true');
 back.context.DOMBrowserChrome.workspace.saveSwitch();
 assert.equal(fixture({...options,origin:'https://different.test'}).context.DOMBrowserChrome.workspace.label,'');
});

test('one app opting into auto-hide does not hide another app’s address bar',()=>{
 const values=new Map(),storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)};
 const open=origin=>{
  const f=fixture({embedded:true,storage});
  const source=f.context.parent={postMessage(){}};
  f.emitWindow('message',{origin,source,data:{type:'dombrowser.workspace',label:'App'}});
  return f;
 };
 open('https://one.test').nodes.get('settings-auto-fade').onclick();
 assert.equal(open('https://one.test').context.DOMBrowserChrome.preferences().fade,true);
 assert.equal(open('https://two.test').context.DOMBrowserChrome.preferences().fade,false);
});

test('embedded viewers start with a persistent address, auto-hide remains opt-in',()=>{
 for(const [preferences,hidden] of [[{},false],[{fade:false},false],[{fade:true},true]]){
  const f=fixture({preferences,embedded:true});f.advance(10001);
  assert.equal(f.body.hasAttribute('data-chrome-idle'),hidden);
 }
});

test('server markup supplies a horizontal accessible list and retains the Local select',()=>{
 assert.match(html,/<[^>]+id="tab-list"[^>]+role="tablist"/);
 assert.match(html,/<select id="tabs"/);assert.match(html,/id="tab-new"/);
});
test('background popup reveals its new tab without selecting it or taking page focus',()=>{
 const f=fixture();f.publish({tabs:[tab('a')],active_tab:'a'});f.nodes.get('site-input').focus();f.advance(10001);
 assert.equal(f.visible(),false);
 f.publish({tabs:[tab('a'),tab('b','Background popup')],active_tab:'a'});
 assert.equal(f.buttons().length,2);assert.equal(f.visible(),true);assert.equal(f.actions.length,0);
 assert.equal(f.buttons()[0].getAttribute('aria-selected'),'true');assert.equal(f.buttons()[1].getAttribute('aria-selected'),'false');
 assert.equal(f.context.document.activeElement,f.nodes.get('site-input'));
 assert.equal(f.scrolled.at(-1).element,f.buttons()[1]);
});
test('ordinary title updates keep keyed buttons/focus and do not postpone idle hide',()=>{
 const f=fixture();f.publish({tabs:[tab('a'),tab('b')],active_tab:'a'});const [a,b]=f.buttons();
 f.advance(9000);f.publish({tabs:[tab('a','New title'),tab('b')],active_tab:'a'});f.advance(1001);
 assert.equal(f.visible(),false);assert.equal(f.buttons()[0],a);assert.equal(f.buttons()[1],b);
 assert.equal(a.textContent,'New title');
 b.focus();f.publish({tabs:[tab('a'),tab('b','Background title')],active_tab:'a'});
 assert.equal(f.context.document.activeElement,b);assert.equal(f.visible(),true);
});
test('tab selection and per-tab close send exact IDs and await native selection',()=>{
 const f=fixture();f.publish({tabs:[tab('a'),tab('b')],active_tab:'a'});const [a,b]=f.buttons();
 b.fire('click');assert.deepEqual(f.actions,[{action:'tab_select',tab_id:'b'}]);assert.equal(a.getAttribute('aria-selected'),'true');
 const close=f.strip.children[1].children.find(n=>n.dataset.tabClose==='b');assert.ok(close);close.fire('click');
 assert.deepEqual(f.actions.at(-1),{action:'tab_close',tab_id:'b'});assert.equal(f.actions.length,2);
 f.nodes.get('site-input').focus();f.advance(10001);f.publish({tabs:[tab('a'),tab('b')],active_tab:'b'});
 assert.equal(f.visible(),true);assert.equal(b.getAttribute('aria-selected'),'true');assert.equal(a.getAttribute('aria-selected'),'false');
 assert.equal(f.context.document.activeElement,f.nodes.get('site-input'));
});
test('keyboard navigation focuses tabs without changing native selection and close repairs lost chrome focus',()=>{
 const f=fixture();f.publish({tabs:[tab('a'),tab('b')],active_tab:'a'});const [a,b]=f.buttons();a.focus();
 a.fire('keydown',{key:'ArrowRight'});assert.equal(f.context.document.activeElement,b);assert.equal(f.actions.length,0);
 b.fire('keydown',{key:'Delete'});assert.deepEqual(f.actions.at(-1),{action:'tab_close',tab_id:'b'});
 f.publish({tabs:[tab('a')],active_tab:'a'});assert.equal(f.context.document.activeElement,a);assert.equal(f.buttons().length,1);
});
test('temporary reveal overrides saved hidden/collapsed tabs without altering preferences or bottom chrome',()=>{
 const f=fixture({preferences:{tabs:false,collapsed:true,fade:true,x:.2,y:.8}});
 assert.equal(typeof f.context.DOMBrowserChrome.revealTabs,'function');f.bar.hidden=false;f.context.DOMBrowserChrome.revealTabs();
 assert.equal(f.visible(),true);assert.equal(f.body.hasAttribute('data-tabs-hidden'),true);assert.equal(f.body.hasAttribute('data-chrome-collapsed'),true);
 assert.equal(f.saved(),f.originalSaved);f.advance(10001);assert.equal(f.visible(),false);
});
test('pointer tab controls preserve page focus while keyboard focus is not forcibly blurred',()=>{
 const f=fixture();f.publish({tabs:[tab('a'),tab('b')],active_tab:'a'});const page=f.nodes.get('site-input');page.focus();
 const e=f.bar.fire('pointerdown',{target:f.buttons()[1],pointerId:5});assert.equal(e.defaultPrevented,true);
 f.buttons()[1].fire('click');f.emitWindow('pointerup',{pointerId:5});assert.equal(f.context.document.activeElement,page);
 f.buttons()[0].focus();f.advance(20001);assert.equal(f.visible(),true);assert.equal(f.context.document.activeElement,f.buttons()[0]);
});
test('hover, keyboard focus and pressed touch hold tabs; top edge reveals after idle',()=>{
 const f=fixture();f.publish({tabs:[tab('a')],active_tab:'a'});const edge=f.nodes.get('tabs-reveal');assert.ok(edge);
 f.bar.fire('pointerenter');f.advance(20001);assert.equal(f.visible(),true);
 f.bar.fire('pointerleave');f.advance(10001);assert.equal(f.visible(),false);
 edge.fire('pointerenter');assert.equal(f.visible(),true);f.buttons()[0].focus();f.advance(20001);assert.equal(f.visible(),true);
 f.nodes.get('site-input').focus();f.advance(10001);assert.equal(f.visible(),false);
 edge.fire('pointerdown',{pointerType:'touch',pointerId:7});f.advance(20001);assert.equal(f.visible(),true);
 f.emitWindow('pointerup',{pointerType:'touch',pointerId:7});f.advance(10001);assert.equal(f.visible(),false);
 assert.equal(f.actions.length,0);
});
test('the Local compatibility chrome keeps its select and has no server tab edge overlay',()=>{
 const f=fixture({local:true});assert.equal(f.nodes.has('tabs-reveal'),false);assert.equal(f.body.hasAttribute('data-client-first'),true);
 assert.equal(f.saved(),f.originalSaved);
});
test('keyboard Hide tabs moves focus to a visible stable control without immediately revealing tabs again',()=>{
 for(const collapsed of [false,true]){
  const f=fixture({preferences:{collapsed}});f.publish({tabs:[tab('a')],active_tab:'a'});
  const hide=f.nodes.get('tabs-hide');hide.focus();hide.fire('click',{detail:0});
  assert.equal(f.visible(),false);
  assert.equal(f.context.document.activeElement,f.nodes.get(collapsed?'chrome-restore':'address'));
 }
});

test('single-tab policy hides the strip but keeps a real popup accessible',async()=>{
 const f=fixture(),chrome=f.context.DOMBrowserChrome,chosen=[];
 f.publish({tabs:[tab('a')],active_tab:'a',tab_policy:'single'});
 assert.equal(f.body.hasAttribute('data-single-tab-only'),true);
 assert.equal(f.nodes.get('tab-new').hasAttribute('hidden'),true);
 assert.equal(f.nodes.get('settings-multiple-tabs').getAttribute('aria-checked'),'false');
 chrome.setTabPolicy('single',1,async value=>{chosen.push(value);chrome.setTabPolicy(value,1,null)});
 await f.nodes.get('settings-multiple-tabs').onclick();
 assert.deepEqual(chosen,['multi']);assert.equal(f.body.hasAttribute('data-single-tab-only'),false);
 f.publish({tabs:[tab('a'),tab('b')],active_tab:'b',tab_policy:'single'});
 assert.equal(f.body.hasAttribute('data-single-tab-only'),false);
 assert.equal(f.buttons()[1].getAttribute('aria-selected'),'true');
 assert.equal(f.nodes.get('tab-new').hasAttribute('hidden'),true);
 assert.equal(f.buttons().length,2);
});
test('tool selection and address bar use the same mounted document',async()=>{
 const f=fixture({embedded:true}),origin='https://app.test',url=origin+'/app';
 const parent=f.context.parent={postMessage(){}};
 f.emitWindow('message',{source:parent,origin,data:{type:'dombrowser.workspace',label:'Search',url}});
 f.publish({tabs:[tab('a')],active_tab:'a'});
 const nav=f.context.DOMBrowserChrome.navigation,seen=[];
 const driver=nav.driver({tabs:()=>[{tabId:1,active:true}],remote:()=>{throw Error('wrong document')}});
 f.context.DOMBrowserChrome.workspace.tool=async cmd=>{seen.push(cmd.name);return {text:'Search'}};
 const app=driver.tabs().find(t=>t.active);
 assert.equal(app.url,url);assert.equal((await driver.remote(app.tabId,'browser_snapshot',{})).text,'Search');
 assert.equal((await nav.command({name:'browser_tabs',action:'select',tabId:'a'})).active_tab,'a');
 assert.equal(f.nodes.get('address').value,tab('a').url);
 await nav.command({name:'browser_navigate',url});
 assert.equal((await nav.command({name:'browser_read'})).text,'Search');
 assert.deepEqual(seen,['browser_snapshot','browser_read']);
});
test('collapsed top edge stays clickable through hover, pointer down and focus',()=>{
 const f=fixture();f.publish({tabs:[tab('a'),tab('b')],active_tab:'a',tab_policy:'multi'});
 f.nodes.get('chrome-hide').fire('click');const edge=f.nodes.get('tabs-reveal');
 assert.equal(f.body.hasAttribute('data-chrome-collapsed'),true);assert.equal(f.visible(),false);
 edge.fire('pointerenter');edge.fire('pointerdown',{pointerId:8});edge.fire('focusin');
 assert.equal(f.visible(),false);assert.equal(f.body.hasAttribute('data-chrome-collapsed'),true);
 edge.fire('click');assert.equal(f.body.hasAttribute('data-chrome-collapsed'),false);
 assert.equal(f.visible(),true);
});
test('hide interface lives inside settings and top edge restores it',()=>{
 const f=fixture(),hide=f.nodes.get('chrome-hide');
 assert.equal(f.nodes.get('mode-menu').contains(hide),true);
 f.publish({tabs:[tab('a')],active_tab:'a',tab_policy:'single'});
 hide.fire('click');
 assert.equal(f.body.hasAttribute('data-chrome-collapsed'),true);
 assert.equal(f.nodes.get('tabs-reveal').hidden,false);
 f.nodes.get('tabs-reveal').fire('click');
 assert.equal(f.body.hasAttribute('data-chrome-collapsed'),false);
 assert.equal(f.nodes.get('tabs-reveal').hidden,true);
});
