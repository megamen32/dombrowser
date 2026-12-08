// The local browser executes the site. No server Chromium until handoff.
(()=>{
const status=document.querySelector('#state'),error=document.querySelector('#error'),foot=document.querySelector('.foot'),root=document.querySelector('#surface'),address=document.querySelector('#address'),display=document.querySelector('#display'),tabbar=document.querySelector('#tabbar'),select=document.querySelector('#tabs');
const localButton=document.querySelector('#mode-scramjet'),domButton=document.querySelector('#mode-dom');
let transferMode=null;
const startPage=globalThis.DOMBrowserHome,iconAttempts=new Set();
localButton.setAttribute('aria-pressed','true');
localButton.title='Scramjet: локальный браузер';
domButton.disabled=display.disabled=true;
const token=decodeURIComponent(location.hash.slice(1));history.replaceState(null,'',location.pathname);
let controller,active,home,phase='starting',inFlight=0,writes=0,canHandoff=false,instance=crypto.randomUUID(),nextTab=0;
const tabs=[];
const say=(message,failed=false,hide=false)=>{status.textContent=failed?'':message;error.textContent=failed?message:'';foot.hidden=hide&&!failed;document.body.dataset.phase=phase};
const setPhase=(next,message)=>{
 phase=next;localButton.disabled=next!=='client';select.disabled=next!=='client';
 for(const b of [domButton,display]){b.disabled=next!=='client'||!canHandoff;b.setAttribute('aria-busy',String((next==='transferring'||next==='draining')&&b.dataset.mode===transferMode));}
 say(message)
};
function updateTabs(){
 select.replaceChildren(...tabs.map(t=>{const o=document.createElement('option');o.value=t.id;o.textContent=t.title||t.url||'Новая вкладка';return o}));
 if(active)select.value=active.id;
 tabbar.hidden=!tabs.length;
 document.querySelector('#tab-new').disabled=tabs.length>=8;
}
function currentURL(tab=active){
 const raw=new URL(tab.element.contentWindow.location.href);
 const prefix=new URL(tab.frame.prefix,location.href).pathname;
 if(raw.origin!==location.origin||!raw.pathname.startsWith(prefix))throw Error('Страница ещё не готова');
 const url=new URL(decodeURIComponent(raw.pathname.slice(prefix.length)));
 if(!['http:','https:'].includes(url.protocol))throw Error('Неподдерживаемый URL');
 if(raw.hash)url.hash=raw.hash;
 return url;
}
async function rememberTab(tab,url){
 startPage?.remember(url);
 if(!startPage||startPage.entries().some(e=>e.url===new URL(url).origin+'/'&&e.icon))return;
 const u=new URL(url),origin=u.origin;
 if(iconAttempts.has(origin)||phase!=='client')return;
 iconAttempts.add(origin);
 try{
  const href=tab.element.contentDocument?.querySelector('link[rel~="icon"]')?.getAttribute('href');
  let iconURL=new URL(href||'/favicon.ico',u);
  if(iconURL.origin!==origin)iconURL=new URL('/favicon.ico',u);
  const result=await transport.request(iconURL,'GET',null,[['accept','image/*']],AbortSignal.timeout(8000));
  const mime=(result.headers||[]).find(([k])=>k.toLowerCase()==='content-type')?.[1]?.split(';')[0];
  if(result.status!==200||!mime)return;
  const icon=await startPage.thumbnail(result.body,mime);
  if(icon)startPage.remember(url,icon);
 }catch{}
}
// Chromium's Navigation API, when available, is authoritative. Older or
// rewritten documents expose only joint History.length; don't use that as
// a per-tab index. Track observed URLs for those documents.
function recordNavigation(tab,url,traverse=false){
 const h=tab.history??(tab.history={urls:[],index:-1,pending:null});
 const pending=h.pending;
 if(pending&&pending.until<Date.now())h.pending=null;
 if(h.pending){
  const target=h.pending.index;
  if(url!==h.urls[h.index]||url===h.urls[target]){
   h.index=target;h.urls[target]=url;h.pending=null;
  }
 }else if(h.urls[h.index]!==url){
  const existing=traverse?h.urls.findIndex((u,i)=>u===url&&i!==h.index):-1;
  if(existing>=0)h.index=existing;
  else{h.urls.splice(h.index+1);h.urls.push(url);h.index=h.urls.length-1}
  if(h.urls.length>100){h.urls.shift();h.index--}
 }
}
function refreshNavigation(tab=active){
 if(tab!==active)return;
 let back=false,forward=false;
 try{
  const n=tab?.element.contentWindow.navigation;
  if(n&&typeof n.canGoBack==='boolean'){back=n.canGoBack;forward=n.canGoForward}
  else if(tab?.history&&!tab.history.pending){
   back=tab.history.index>0;forward=tab.history.index+1<tab.history.urls.length;
  }
 }catch{}
 globalThis.DOMBrowserChrome?.setNavigation(back,forward,!!tab?.url);
}
function bindNavigation(tab){
 try{
  const win=tab.element.contentWindow,doc=tab.element.contentDocument;
  if(!doc||tab.navDocument===doc)return;
  tab.navDocument=doc;
  win.addEventListener('popstate',()=>{if(tabs.includes(tab))refreshTab(tab,true)});
  win.addEventListener('hashchange',()=>{if(tabs.includes(tab))refreshTab(tab)});
  const n=win.navigation;
  n?.addEventListener('currententrychange',()=>{if(tabs.includes(tab))refreshTab(tab)});
  n?.addEventListener('navigatesuccess',()=>{if(tabs.includes(tab))refreshNavigation(tab)});
 }catch{}
}
function refreshTab(tab,traverse=false){
 bindNavigation(tab);
 try{
  tab.url=currentURL(tab).href;tab.lastRequested=undefined;recordNavigation(tab,tab.url,traverse);
  tab.title=tab.element.contentDocument?.title||tab.url;void rememberTab(tab,tab.url);
  if(tab===active){if(document.activeElement!==address)address.value=tab.url;say('Клиент управляет: '+new URL(tab.url).hostname,false,true)}
 }catch{}
 updateTabs();refreshNavigation(tab);
}
// Same-document pushState may not emit load or popstate in a rewritten
// page. Inspect only the active local frame; no network polling.
setInterval(()=>{
 if(!active||phase!=='client'||document.hidden)return;
 try{const url=currentURL(active).href;
  if(url!==active.history?.urls[active.history?.index]&&url!==active.lastRequested)refreshTab(active);
  if(active.history?.pending?.until<Date.now()){active.history.pending=null;refreshNavigation(active)}
 }catch{}
},500);
function selectTab(tab){
 if(!tab||!tabs.includes(tab))return;
 active=tab;
 for(const t of tabs){t.element.hidden=t!==tab;if(t===tab)t.element.id='page';else t.element.removeAttribute('id')}
 address.value=tab.url||'';updateTabs();refreshNavigation(tab);
 if(tab.home||!tab.url){startPage?.show();}else startPage?.hide();
}
function newTab(url=''){
 if(tabs.length>=8)return;
 const element=document.createElement('iframe');element.title='Client-first browser';element.setAttribute('allow',"tools 'none'");root.append(element);
 const tab={id:String(++nextTab),element,frame:controller.createFrame(element),url:'',title:''};
 tabs.push(tab);element.addEventListener('load',()=>{if(phase==='client'&&tabs.includes(tab))refreshTab(tab)});
 selectTab(tab);if(url)go(url);
}
function closeTab(){
 if(!active)return;
 const closing=active,index=tabs.indexOf(closing);
 // Remove the executor and the controller's live frame reference together.
 closing.element.remove();
 const frameIndex=controller.frames.indexOf(closing.frame);if(frameIndex>=0)controller.frames.splice(frameIndex,1);
 tabs.splice(index,1);
 if(!tabs.length)newTab();else selectTab(tabs[Math.max(0,index-1)]);
}
select.onchange=()=>{if(phase==='client')selectTab(tabs.find(t=>t.id===select.value));else if(active)select.value=active.id};
document.querySelector('#tab-new').onclick=()=>{if(phase==='client')newTab()};
document.querySelector('#tab-close').onclick=()=>{if(phase==='client')closeTab()};

const encode=bytes=>{let s='';for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(s)};
const decode=s=>JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s),c=>c.charCodeAt(0))));
const headers={'Content-Type':'application/json','Authorization':'Client '+token,'X-Client-Instance':instance};
async function api(path,data={},signal){
 const r=await fetch(path,{method:'POST',headers,body:JSON.stringify(data),signal,cache:'no-store'});
 if(!r.ok){const message=await r.json().catch(()=>({}));throw Error(message.error||'HTTP '+r.status)}
 return r;
}
const transport={ready:true,async init(){},
 connect(_url,_protocols,_headers,_open,_message,_close,onerror){
  queueMicrotask(()=>onerror('WebSocket пока не поддерживается клиентским режимом'));return [()=>{},()=>{}];
 },
 async request(url,method,body,requestHeaders,signal){
  if(phase!=='client')throw Error('Клиент больше не управляет страницей');
  inFlight++;const write=!['GET','HEAD','OPTIONS'].includes(method);if(write)writes++;
  try{
   const data=body==null?null:encode(new Uint8Array(await new Response(body).arrayBuffer()));
   const r=await api('/transport',{url:url.href,method,headers:requestHeaders,body:data},signal);
   const meta=decode(r.headers.get('X-DB-Response'));
   // Scramjet 2.1's controller is reliable with ArrayBuffer transfers.
   // Keep the experiment's client-side body bounded.
   const reader=r.body?.getReader(),chunks=[];let total=0;
   if(reader)for(;;){const part=await reader.read();if(part.done)break;total+=part.value.byteLength;if(total>32*1024*1024){await reader.cancel();throw Error('Resource exceeds client budget')}chunks.push(part.value)}
   const bytes=new Uint8Array(total);let offset=0;
   for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length}
   return {...meta,body:bytes.buffer};
  }finally{inFlight--;if(write)writes--}
 }
};
function go(raw){
 if(phase!=='client'||!active)return;
 try{if(startPage?.visible())raw=startPage.address(raw);const u=new URL(/^https?:\/\//i.test(raw.trim())?raw.trim():'https://'+raw.trim());if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Нужен HTTP(S) URL');address.value=u.href;active.url=u.href;active.title='';active.home=false;active.lastRequested=u.href;if(active.history)active.history.pending=null;startPage?.hide();active.frame.go(u.href);updateTabs();say('Открываю '+u.hostname+'…')}
 catch(e){say(e.message,true)}
}
document.querySelector('#nav').onsubmit=e=>{e.preventDefault();go(address.value)};
document.querySelector('#demo').onclick=()=>{if(active)active.home=true;startPage?.show(phase==='client'?'':'Открой действующую ссылку запуска браузера')};
document.querySelector('#demo').title='Начальная страница';
document.querySelector('#demo').setAttribute('aria-label','Начальная страница');
for(const name of ['back','forward','reload'])document.querySelector('#'+name).onclick=()=>{
 if(phase!=='client'||!active?.url)return;
 if(startPage?.visible()){active.home=false;startPage.hide();if(name==='back')return}
 const tab=active,h=tab.history;
 if(name!=='reload'&&!tab.element.contentWindow.navigation&&h){
  const index=h.index+(name==='back'?-1:1);
  if(index<0||index>=h.urls.length||h.pending)return;
  h.pending={index,until:Date.now()+10000};tab.lastRequested=undefined;
 }
 tab.frame[name]();refreshNavigation(tab);
};
async function transfer(mode){
 if(phase!=='client'||!canHandoff)return;
 if(tabs.length!==1){say('Перед передачей оставь одну активную вкладку.',true);return}
 startPage?.hide();transferMode=mode;setPhase('draining','Завершаю запросы перед передачей…');
 root.style.pointerEvents='none';
 const until=Date.now()+15000;
 while(writes>0&&Date.now()<until)await new Promise(r=>setTimeout(r,100));
 if(writes>0){root.style.pointerEvents='';setPhase('client','Scramjet');say('Сайт ещё завершает отправку данных. Повтори переключение.',true);return}
 let state;
 try{
  const url=currentURL(),cookies=JSON.parse(controller.cookieJar.dump()),storage=Object.entries(active.element.contentWindow.localStorage);
  const environment={userAgent:navigator.userAgent,language:navigator.language,languages:Array.from(navigator.languages||[]),timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone};
  state={url:url.href,cookies,storage,mode,environment,recent:startPage?.entries()||[],chrome:globalThis.DOMBrowserChrome?.preferences()};
 }catch(e){root.style.pointerEvents='';setPhase('client','Scramjet');say(e.message,true);return}
 transferMode=mode;setPhase('transferring',mode==='pixels'?'Переключаю в экран…':'Передаю в DOM…');
 // Remove the local executor before starting the server-side one.
 for(const tab of tabs)tab.element.remove();
 async function recover(){
  const data=await (await api('/hello')).json();
  if(data.viewer_url){location.replace(data.viewer_url);return}
  if(data.phase!=='client')throw Error('Не удалось определить владельца сессии');
  controller.frames.splice(0);tabs.splice(0);active=null;transferMode=null;root.style.pointerEvents='';
  setPhase('client','Scramjet восстановлен');newTab(state.url);
 }
 try{
  const r=await api('/handoff',state);
  const data=await r.json();location.replace(data.viewer_url);
 }catch(e){
  try{await recover();if(phase==='client')say('Передача не удалась. Страница снова открыта в Scramjet.',true)}
  catch{setPhase('failed','Передача не завершена');say(e.message+'. Открой исходную ссылку заново.',true)}
 }
}
localButton.onclick=()=>{};
domButton.onclick=()=>void transfer('dom');
display.onclick=()=>void transfer('pixels');
function installWebMCP(){
 const api=globalThis.BezBrowserWebMCP,context=document.modelContext||navigator.modelContext;
 if(!api||!context)return;
 const ready=()=>{if(phase!=='client')throw Error('Client does not own this browser session')};
 const find=id=>{ready();const tab=tabs.find(t=>Number(t.id)===id);if(!tab)throw Error('Unknown tab');return tab};
 const list=()=>{ready();return tabs.map(t=>({tabId:Number(t.id),url:t.url||'about:blank',title:t.title,active:t===active}))};
 function navigate(id,url){
  const tab=find(id),u=new URL(url);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Expected HTTP(S) URL');
  selectTab(tab);go(u.href);return {ok:true,tabId:id,url:u.href,accepted:true};
 }
 const driver={tabs:list,navigate,document:id=>{const tab=find(id);if(tab!==active)throw Error('Select the tab first');return tab.element.contentDocument},
  tabAction(args){
   ready();const op=args.action||'list';if(op==='list')return list();
   if(op==='create'){
    if(tabs.length>=8)throw Error('Tab limit reached');
    if(args.url){const u=new URL(args.url);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Expected HTTP(S) URL')}
    const previous=active;newTab(args.url||'');const created=Number(active.id);if(args.active===false&&previous)selectTab(previous);
    return {ok:true,tabId:created,tabs:list()};
   }
   const tab=find(args.tabId);
   if(op==='close'){selectTab(tab);closeTab();return {ok:true,tabs:list()}}
   if(op==='update'){
    const update=args.update||{};if(Object.keys(update).some(k=>!['url','active'].includes(k)))throw Error('Unsupported tab update');
    if(update.url)navigate(args.tabId,update.url);else if(update.active===true)selectTab(tab);
    return {ok:true,tabs:list()};
   }
   throw Error('Unsupported tab action');
  }};
 void api.register(context,driver).then(reg=>window.addEventListener('pagehide',()=>reg.dispose(),{once:true})).catch(e=>console.warn('WebMCP registration failed:',e.message));
}
async function start(){
 if(!token){setPhase('failed','Нет активной сессии');startPage?.show('Открой персональную ссылку запуска браузера');return;}
 const {url,handoff:available,viewer_url,bootstrap,recent,chrome}=await (await api('/hello')).json();if(viewer_url){location.replace(viewer_url);return}canHandoff=available===true;home=url;startPage?.merge(recent);globalThis.DOMBrowserChrome?.restorePreferences(chrome);
 for(const b of [domButton,display])if(!canHandoff)b.title='Передача на сервер пока недоступна';
 if(!navigator.serviceWorker)throw Error('Service Worker недоступен в этом браузере');
 await navigator.serviceWorker.register('/sw.js',{scope:'/'});
 await navigator.serviceWorker.ready;
 if(!navigator.serviceWorker.controller)await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Service Worker не подключился')),10000);
  navigator.serviceWorker.addEventListener('controllerchange',()=>{clearTimeout(timer);resolve()},{once:true});
 });
 controller=new $scramjetController.Controller({serviceworker:navigator.serviceWorker.controller,transport});
 await controller.wait();controller.cookieJar.clear();
 if(bootstrap){
  // Scramjet 2.1 virtualizes Storage using host + '@' + key.
  // Seed the active site's storage BEFORE its first script runs.
  if(new URL(bootstrap.url).origin!==new URL(url).origin)throw Error('Handoff origin mismatch');
  const prefix=new URL(url).host+'@';
  for(const key of Object.keys(localStorage))if(key.startsWith(prefix))localStorage.removeItem(key);
  for(const [key,value] of bootstrap.storage)localStorage.setItem(prefix+key,value);
  controller.cookieJar.load(JSON.stringify(bootstrap.cookies));
 }
 await controller.persistCookies();
 setPhase('client','Клиент управляет браузером');startPage?.configure(go,true);newTab(url||'');if(!url)startPage?.show();installWebMCP();
}
startPage?.show('Подключение…');
start().catch(e=>{setPhase('failed',e.message);say(e.message,true);startPage?.configure(null,false);startPage?.show('Сессия недоступна. Открой новую ссылку запуска.');});
})();
