import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import vm from 'node:vm';

const directory=resolve(process.env.DOM_LAUNCHER_TEST_SOURCE||new URL('.',import.meta.url).pathname);
const source=readFileSync(resolve(directory,'live-host.js'),'utf8');
const {buildHomeScript}=await import(pathToFileURL(resolve(directory,'home.mjs')));
const tick=async()=>{for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));};
function storage(initial={}){const values=new Map(Object.entries(initial));return{getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,String(v)),removeItem:k=>values.delete(k),values};}
function fixture({hash='',savedGrant='',savedView='',respond,localStore,publicLaunch=true}={}){
 const nodes=new Map(),calls=[],notifications=[],replaced=[],listeners=new Map();
 class Element{
  constructor(id=''){this.id=id;this.dataset={};this.style={};this.children=[];this.handlers=new Map();this.hidden=false;this.disabled=false;this.value='';this.textContent='';if(id)nodes.set(id,this);}
  set id(value){this._id=value;if(value)nodes.set(value,this);}
  get id(){return this._id;}
  set innerHTML(value){this.html=value;for(const m of value.matchAll(/id="([^"]+)"/g))new Element(m[1]);}
  setAttribute(name,value){this[name]=value;}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.children=children;}
  addEventListener(name,fn){const list=this.handlers.get(name)||[];list.push(fn);this.handlers.set(name,list);}
  querySelector(selector){if(selector.startsWith('#'))return nodes.get(selector.slice(1));this.parts??=new Map();if(!this.parts.has(selector))this.parts.set(selector,new Element());return this.parts.get(selector);}
  remove(){}
  focus(){context.document.activeElement=this;}
  setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}
  dispatch(name){let stopped=false;const event={preventDefault(){},stopImmediatePropagation(){stopped=true;}};for(const fn of this.handlers.get(name)||[]){fn(event);if(stopped)break;}this['on'+name]?.(event);}
 }
 for(const name of ['nav','address','surface','state','error'])new Element(name);
 const body=new Element();body.dataset={canonicalEntry:'/',allowedModes:'dom pixels'};body.hasAttribute=name=>['data-three-modes','data-server-viewer'].includes(name);
 const local=localStore||storage(savedGrant?{'dombrowser:launcher-grant':savedGrant}:{}),session=storage(savedView?{'dombrowser:view-token':savedView}:{});
 const location={hash,pathname:'/',origin:'https://browser.invalid',href:'https://browser.invalid/'+hash,replace(){throw Error('unexpected redirect');}};
 const context={document:{body,hidden:true,createElement:()=>new Element(),querySelector:s=>nodes.get(s.slice(1)),getElementById:id=>nodes.get(id),addEventListener:(name,fn)=>listeners.set(name,fn)},
  location,history:{replaceState(_state,_title,url){replaced.push(url);location.hash=new URL(url,location.href).hash;location.href=new URL(url,location.href).href;}},
  localStorage:local,sessionStorage:session,URL,AbortController,setTimeout:(fn,ms)=>ms<30000?queueMicrotask(fn):setTimeout(fn,ms),clearTimeout,console,
  DOMBrowserBootstrap:{startURL:'https://airlockrun.ru/',allowedModes:['dom','pixels'],publicLaunch},
  DOMBrowserModes:{restrict(){},allows:mode=>mode!=='scramjet'},addEventListener(){},
  fetch:async(path,options)=>{const entry={path,...options,body:JSON.parse(options.body)};calls.push(entry);const response=await respond?.(entry,calls.length);const status=response?.status||200;return{status,ok:status>=200&&status<300,json:async()=>response?.value||(path==='/view-api/launcher'?{launcher_token:'automatic-grant'}:path==='/view-api/start'?active().value:{structuredContent:{session_id:'native-one',mode:'control',allowedModes:['dom','pixels'],url:'about:blank'}})};}};
 context.window=context;vm.createContext(context);vm.runInContext(source,context);vm.runInContext(buildHomeScript(),context);
 context.DOMBrowserTransport.subscribe(message=>{notifications.push(message);if(message.method==='ui/notifications/tool-result'){
  // The actual widget owns this existing home binding after successful attach.
  context.DOMBrowserHome.configure(url=>context.DOMBrowserTransport.call('browser_action',{session_id:message.params.structuredContent.session_id,action:'navigate',url}),true);context.DOMBrowserHome.hide();
 }});
 context.DOMBrowserTransport.start();
 return{context,calls,notifications,replaced,nodes,local,session,home:nodes.get('browser-home'),async enter(url){nodes.get('home-search').value=url;nodes.get('browser-home').querySelector('form').dispatch('submit');await tick();}};
}
const active=()=>({value:{url:'https://browser.invalid/#new-view',session_id:'native-one',reused:false}});

test('private first entry warms once in the background and preserves the existing home',async()=>{
 const f=fixture({hash:'#launcher=private-grant'});await tick();
 assert.equal(f.local.getItem('dombrowser:launcher-grant'),'private-grant');assert.equal(f.context.location.hash,'');
 assert.deepEqual(f.calls.map(q=>q.path),['/view-api/start','/view-api/hello']);assert.deepEqual(f.calls[0].body,{url:''});
 assert.equal(f.nodes.get('home-search').disabled,false);assert.equal(f.context.DOMBrowserHome.visible(),true);assert.equal(f.context.DOMBrowserHome.entries().length,0);
 const tile=f.home.querySelector('.home-grid').children[0];assert.equal(tile.children[1].textContent,'Airlock Run');assert.equal(f.local.getItem('dombrowser:recent-sites:v1'),null);
});
test('new tab uses saved grant, then typed URL navigates the already-warm session',async()=>{
 const f=fixture({savedGrant:'saved-private'});await tick();await f.enter('www.iana.org/domains/reserved');
 assert.deepEqual(f.calls.map(q=>q.path),['/view-api/start','/view-api/hello','/view-api/rpc']);assert.deepEqual(f.calls[0].body,{url:''});
 assert.equal(f.calls[0].headers.Authorization,'Launch saved-private');assert.equal(f.calls[2].headers.Authorization,'View new-view');assert.equal(f.calls[2].body.arguments.url,'https://www.iana.org/domains/reserved');
 assert.equal(f.session.getItem('dombrowser:view-token'),'new-view');assert.equal(f.context.location.hash,'');
});
test('latest URL submitted during pending warmup is not dropped or allocated twice',async()=>{
 let release;const held=new Promise(resolve=>{release=resolve;});
 const f=fixture({savedGrant:'saved-private',respond:async q=>q.path==='/view-api/start'?await held:undefined});await tick();
 assert.equal(f.nodes.get('home-search').disabled,false);assert.equal(f.nodes.get('address').disabled,false);
 await f.enter('https://first.example/');await f.enter('https://www.iana.org/domains/reserved');assert.equal(f.calls.length,1);
 release(active());await tick();
 const actions=f.calls.filter(q=>q.path==='/view-api/rpc');assert.equal(actions.length,1);assert.equal(actions[0].body.arguments.url,'https://www.iana.org/domains/reserved');assert.equal(actions[0].body.arguments.session_id,'native-one');
 assert.equal(f.calls.filter(q=>q.path==='/view-api/start').length,1);
});
test('blank warmup completion preserves an unsubmitted Home draft',async()=>{
 let release;const held=new Promise(resolve=>{release=resolve;});const f=fixture({savedGrant:'saved-private',respond:async q=>q.path==='/view-api/start'?await held:undefined});await tick();
 const search=f.nodes.get('home-search');search.value='unfinished.example/path';search.focus();search.setSelectionRange(10,10);
 f.nodes.get('address').value='another unfinished draft';release(active());await tick();
 assert.equal(search.value,'unfinished.example/path');assert.equal(f.nodes.get('address').value,'another unfinished draft');assert.equal(f.context.DOMBrowserHome.visible(),true);assert.equal(f.calls.length,2);
 assert.equal(f.context.document.activeElement,search);assert.equal(search.selectionStart,10);assert.equal(search.selectionEnd,10);
});
test('Airlock shortcut navigates only on user click, never during warmup',async()=>{
 const f=fixture({savedGrant:'saved-private'});await tick();assert.equal(f.calls.filter(q=>q.path==='/view-api/rpc').length,0);
 f.home.querySelector('.home-grid').children[0].onclick();await tick();assert.equal(f.calls.at(-1).body.arguments.url,'https://airlockrun.ru/');
});
test('network change during mirror attach retries only the same View',async()=>{
 const f=fixture({savedView:'existing-view',publicLaunch:false,respond:(_,n)=>{if(n===1)throw TypeError('Failed to fetch');}});await tick();
 assert.deepEqual(f.calls.map(q=>[q.path,q.headers.Authorization]),Array(2).fill(['/view-api/hello','View existing-view']));
 assert.equal(f.notifications.at(-1).params.structuredContent.session_id,'native-one');
});
test('View capability refresh remains independent of the launcher',async()=>{
 const f=fixture({savedView:'existing-view'});await tick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].path,'/view-api/hello');assert.equal(f.calls[0].headers.Authorization,'View existing-view');assert.equal(f.notifications.at(-1).params.structuredContent.session_id,'native-one');
});
test('expired View warms with the same grant and leaves an enabled home',async()=>{
 const f=fixture({savedGrant:'saved-private',savedView:'expired-view',respond:q=>q.headers.Authorization==='View expired-view'?{status:404,value:{error:'session unavailable'}}:undefined});await tick();
 assert.deepEqual(f.calls.map(q=>q.path),['/view-api/hello','/view-api/start','/view-api/hello']);assert.equal(f.nodes.get('home-search').disabled,false);assert.equal(f.nodes.get('address').disabled,false);
 assert.equal(f.session.getItem('dombrowser:view-token'),'new-view');assert.equal(f.context.DOMBrowserHome.visible(),true);
});
test('pending launch retries automatically with the exact grant',async()=>{
 let starts=0;const f=fixture({savedGrant:'saved-private',respond:q=>q.path==='/view-api/start'?(++starts===1?{status:409,value:{error:'launch_pending'}}:active()):undefined});await tick();
 assert.equal(starts,2);assert.ok(f.calls.filter(q=>q.path==='/view-api/start').every(q=>q.headers.Authorization==='Launch saved-private'));
 assert.equal(f.session.getItem('dombrowser:view-token'),'new-view');
});
test('failed queued destination load retains the already-admitted usable browser',async()=>{
 let release;const held=new Promise(resolve=>{release=resolve;});
 const f=fixture({savedGrant:'saved-private',respond:async q=>q.path==='/view-api/start'?await held:q.path==='/view-api/rpc'?{value:{isError:true,content:[{text:'context deadline exceeded'}]}}:undefined});await tick();await f.enter('https://airlockrun.ru/');release(active());await tick();
 assert.equal(f.calls.filter(q=>q.path==='/view-api/start').length,1);assert.equal(f.nodes.get('home-search').disabled,false);assert.equal(f.nodes.get('address').disabled,false);
 const attached=f.notifications.findIndex(q=>q.method==='ui/notifications/tool-result');assert.ok(attached>=0);assert.equal(f.notifications.slice(attached+1).filter(q=>q.method==='dom-browser/session-unavailable').length,0);
 assert.match(f.nodes.get('error').textContent,/deadline/);assert.equal(f.session.getItem('dombrowser:view-token'),'new-view');
});
test('a clean canonical root starts automatically without a link or saved capability',async()=>{
 const f=fixture();await tick();
 assert.deepEqual(f.calls.map(q=>q.path),['/view-api/launcher','/view-api/start','/view-api/hello']);
 assert.deepEqual(f.calls[0].body,{});assert.equal(f.calls[0].headers.Authorization,undefined);
 assert.equal(f.calls[1].headers.Authorization,'Launch automatic-grant');assert.deepEqual(f.calls[1].body,{url:''});
 assert.equal(f.local.getItem('dombrowser:launcher-grant'),'automatic-grant');assert.equal(f.context.location.hash,'');
 assert.equal(f.nodes.get('home-search').disabled,false);assert.equal(f.nodes.get('address').disabled,false);assert.equal(f.context.DOMBrowserHome.visible(),true);
 assert.doesNotMatch(f.home.querySelector('.home-message').textContent,/приватн|владельц/i);
});
test('URL entry remains enabled while the automatic launcher is being issued',async()=>{
 let release;const held=new Promise(resolve=>{release=resolve;});
 const f=fixture({respond:async q=>q.path==='/view-api/launcher'?await held:undefined});await tick();
 assert.equal(f.nodes.get('home-search').disabled,false);assert.equal(f.nodes.get('address').disabled,false);
 await f.enter('https://first.example/');await f.enter('www.iana.org/domains/reserved');
 assert.deepEqual(f.calls.map(q=>q.path),['/view-api/launcher']);
 release({value:{launcher_token:'automatic-grant'}});await tick();
 assert.deepEqual(f.calls.map(q=>q.path),['/view-api/launcher','/view-api/start','/view-api/hello','/view-api/rpc']);
 assert.equal(f.calls.at(-1).body.arguments.url,'https://www.iana.org/domains/reserved');
});
test('expired launcher is replaced automatically once without requesting a private link',async()=>{
 const f=fixture({savedGrant:'expired-grant',respond:q=>q.headers.Authorization==='Launch expired-grant'?{status:401,value:{error:'expired'}}:undefined});await tick();
 assert.deepEqual(f.calls.map(q=>q.path),['/view-api/start','/view-api/launcher','/view-api/start','/view-api/hello']);
 assert.equal(f.calls[2].headers.Authorization,'Launch automatic-grant');assert.equal(f.local.getItem('dombrowser:launcher-grant'),'automatic-grant');
});
test('public launcher automatically recovers from a transient outage',async()=>{
 let issues=0;const f=fixture({respond:q=>q.path==='/view-api/launcher'&&++issues===1?{status:503,value:{error:'temporarily unavailable'}}:undefined});await tick();
 assert.equal(issues,2);assert.equal(f.session.getItem('dombrowser:view-token'),'new-view');
});
test('persistent outage stops automatic attempts and leaves manual retry usable',async()=>{
 let issues=0;const f=fixture({respond:q=>q.path==='/view-api/launcher'&&++issues<=3?{status:503,value:{error:'temporarily unavailable'}}:undefined});await tick();
 assert.equal(issues,3);assert.equal(f.calls.filter(q=>q.path==='/view-api/start').length,0);
 assert.equal(f.nodes.get('home-search').disabled,false);assert.equal(f.nodes.get('start-session').hidden,false);assert.equal(f.nodes.get('start-session').disabled,false);
 await f.enter('www.iana.org/domains/reserved');assert.equal(issues,4);assert.equal(f.calls.filter(q=>q.path==='/view-api/start').length,1);
});
test('a deployment with public launch disabled does not create an anonymous session',async()=>{
 const f=fixture({publicLaunch:false});await tick();await f.enter('https://www.iana.org/');
 assert.equal(f.calls.length,0);assert.equal(f.nodes.get('start-session').hidden,true);
 assert.doesNotMatch(f.home.querySelector('.home-message').textContent,/приватн|владельц/i);
});
test('cross-origin launch results cannot receive the View capability',async()=>{
 const f=fixture({savedGrant:'saved-private',respond:()=>({value:{url:'https://other.invalid/#secret-view'}})});await tick();
 assert.deepEqual(f.calls.map(q=>q.path),['/view-api/start']);assert.equal(f.session.getItem('dombrowser:view-token'),null);assert.equal(f.local.getItem('dombrowser:launcher-grant'),'saved-private');
});
test('launcher fragment is retained when durable browser storage rejects it',async()=>{
 const f=fixture({hash:'#launcher=private-grant',localStore:{getItem(){return null;},setItem(){throw Error('blocked');}}});await tick();assert.equal(f.context.location.hash,'#launcher=private-grant');assert.equal(f.calls[0].headers.Authorization,'Launch private-grant');
});
