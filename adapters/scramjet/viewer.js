// The local browser executes the site. No server Chromium until handoff.
(()=>{
const status=document.querySelector('#state'),error=document.querySelector('#error'),foot=document.querySelector('.foot'),root=document.querySelector('#surface'),address=document.querySelector('#address'),display=document.querySelector('#display'),tabbar=document.querySelector('#tabbar'),select=document.querySelector('#tabs');
const localButton=document.querySelector('#mode-scramjet'),domButton=document.querySelector('#mode-dom');
const modePolicy=globalThis.DOMBrowserModes,modeAllowed=mode=>modePolicy?.allows(mode)!==false;
let transferMode=null;
const startPage=globalThis.DOMBrowserHome,iconAttempts=new Set();
localButton.setAttribute('aria-pressed','true');
localButton.title='Scramjet: локальный браузер';
domButton.disabled=display.disabled=true;
const navigation=globalThis.DOMBrowserNavigation,embed=globalThis.DOMBrowserEmbed;
const defaultSessionKey='dombrowser:client-session:v1',sessionKey=embed?.key(defaultSessionKey)||defaultSessionKey;
let token='',rememberedURL='';
const returnSourceSessionId=new URLSearchParams(location.search).get('return')||'';
function pageAddress(raw){try{const u=new URL(raw||'');return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password?u.href:'';}catch{return ''}}
const requestedURL=pageAddress(new URLSearchParams(location.search).get('url'));
// A window that continues in the owner's session already shows the address it was
// opened with, so the host's first navigation there does nothing.
let openedURL=globalThis.DOMBrowserEmbed&&returnSourceSessionId?requestedURL:'';
try{token=decodeURIComponent(location.hash.slice(1))}catch{}
const suppliedToken=token;
try{
 const saved=JSON.parse(sessionStorage.getItem(sessionKey)||'null');
 if(!token&&typeof saved?.token==='string')token=saved.token;
 if(token&&token===saved?.token&&typeof saved.url==='string')rememberedURL=saved.url;
 if(token)sessionStorage.setItem(sessionKey,JSON.stringify({token,url:rememberedURL}));
}catch{}
history.replaceState(null,'',location.pathname+location.search);
window.addEventListener('hashchange',()=>{if(location.hash.length>1)location.reload()});
function rememberClientURL(url){
 try{sessionStorage.setItem(sessionKey,JSON.stringify({token,url}))}catch{}
}
function beginNavigation(tab,url){
 tab.navigationURL=url;tab.navigationError=false;
 tab.navigationTicket=navigation?.begin('Открываю '+new URL(url).hostname+'…');
}
function failNavigation(tab,message){
 if(!tab?.navigationTicket)return;
 tab.navigationError=true;navigation?.finish(tab.navigationTicket,message,true);if(tab===active)embed?.fail();
}
let storageBridge,storageScope,cookieState,canonicalTabStorage,sessionStorageTransferVersion=0,deferredActivationVersion=0,forwardRecoveryKey='';
let committedStorageTransferVersion=0,committedRecoveryKey='',committedRuntime,committedJournal,committedNetworkOwner,committedDOMFenceFactory,committedReturnRuntime,committedReturnCoordinator;
const validScope=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const retirementPrefix='dombrowser:retired-storage:v2:';
const retiringCurrent=new Set();
const pendingRetirementMemory=new Set(),confirmedRetirementMemory=new Set(),restoreWork=new WeakMap();
let pageState,controller,active,home,phase='starting',inFlight=0,writes=0,canHandoff=false,instance=crypto.randomUUID(),nextTab=0;
const tabs=[];
const say=(message,failed=false,hide=false)=>{status.textContent=failed?'':message;error.textContent=failed?message:'';foot.hidden=hide&&!failed;document.body.dataset.phase=phase};
const setPhase=(next,message)=>{
 if(next!=='client')globalThis.BezBrowserWebMCP?.paintCursor?.('clear');
 phase=next;localButton.disabled=next!=='client'||!modeAllowed('scramjet');select.disabled=next!=='client';
 address.disabled=next!=='client';document.querySelector('#nav button[type=submit]').disabled=next!=='client';
 for(const b of [domButton,display]){b.disabled=next!=='client'||!!committedReturnCoordinator||!canHandoff||!modeAllowed(b.dataset.mode);b.setAttribute('aria-busy',String((next==='transferring'||next==='draining')&&b.dataset.mode===transferMode));}
 say(message);
 if(next==='failed')embed?.fail();
};
const tabNodes=new Map();
function embeddedState(){
 if(!embed||phase!=='client')return;
 const tab=active;
 let icon=null;
 try{
  const href=tab?.element.contentDocument?.querySelector('link[rel~="icon"]')?.getAttribute('href')||'/favicon.ico';
  if(tab?.url)icon=new URL(href,tab.url).href;
 }catch{}
 const cached=tab?.url&&startPage?.entries().find(item=>item.url===new URL(tab.url).origin+'/')?.icon;
 embed.publish({
  navigate:go,
  tools:tab?.url&&!tab.home&&!tab.navigationTicket&&!tab.navigationError?embedTools:null,
  mode:requested=>{if(requested!=='scramjet'&&!root.inert&&canHandoff&&modeAllowed(requested))void transfer(requested)}
 },{
  page:tab?.url&&!tab.home&&!tab.navigationError?{url:tab.url,title:tab.title,icon:cached||icon}:null,
  mode:'local',loading:!!tab?.navigationTicket,
  allowed:[localButton,domButton,display].filter(button=>!button.disabled).map(button=>button.dataset.mode)
 });
}
function updateTabs(){
 select.replaceChildren(...tabs.map(t=>{const o=document.createElement('option');o.value=t.id;o.textContent=t.title||t.url||'Новая вкладка';return o}));
 if(active)select.value=active.id;
 tabbar.hidden=!tabs.length;
 const workspace=globalThis.DOMBrowserChrome?.workspace;
 if(workspace){
  const added=active&&!tabNodes.has(active.id);
  workspace.render=()=>renderBrowserTabs(document.querySelector('#tab-list'),tabNodes,tabs,active?.id,workspace,
   id=>{if(phase==='client'&&active?.id!==id)selectTab(tabs.find(t=>t.id===id))},
   id=>{if(phase==='client')closeTab(tabs.find(t=>t.id===id))});
  if(workspace.label)workspace.render();
  else tabNavigation.update(tabs,active?.id,id=>selectTab(tabs.find(t=>t.id===id)));
  if(added&&workspace.label)globalThis.DOMBrowserChrome.revealTabs();
 }
 document.querySelector('#tab-new').disabled=tabs.length>=8;
 embeddedState();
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
  if(icon){startPage.remember(url,icon);if(tab===active)embeddedState();}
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
 if(embed)doc.addEventListener('pointerdown',embed.focus,true);
  win.addEventListener('popstate',()=>{if(tabs.includes(tab))refreshTab(tab,true)});
  win.addEventListener('hashchange',()=>{if(tabs.includes(tab))refreshTab(tab)});
  const n=win.navigation;
  n?.addEventListener('currententrychange',()=>{if(tabs.includes(tab))refreshTab(tab)});
  n?.addEventListener('navigatesuccess',()=>{if(tabs.includes(tab))refreshNavigation(tab)});
  n?.addEventListener('navigate',event=>{
   if(phase!=='client'||event.hashChange||event.destination?.sameDocument||!tabs.includes(tab))return;
   try{
    let url=new URL(event.destination.url),prefix=new URL(tab.frame.prefix,location.href).pathname;
    if(url.origin===location.origin&&url.pathname.startsWith(prefix))url=new URL(decodeURIComponent(url.pathname.slice(prefix.length)));
    if(['http:','https:'].includes(url.protocol)&&!tab.navigationTicket)beginNavigation(tab,url.href);
   }catch{}
  });
 }catch{}
}
function refreshTab(tab,traverse=false,loaded=false){
 bindNavigation(tab);
 try{
  tab.url=currentURL(tab).href;
  if(loaded){
   const responseStatus=tab.element.contentWindow.performance.getEntriesByType('navigation')[0]?.responseStatus;
   if(responseStatus>=400)failNavigation(tab,'Не удалось открыть '+new URL(tab.url).hostname+': HTTP '+responseStatus+'. Повтори переход.');
  }
  if(loaded&&!tab.navigationError&&tab.element.contentDocument?.readyState==='complete'){
   navigation?.finish(tab.navigationTicket);tab.navigationTicket=null;tab.lastRequested=undefined;
   if(tab===active)rememberClientURL(tab.url);
  }
  recordNavigation(tab,tab.url,traverse);
  tab.title=tab.element.contentDocument?.title||tab.url;void rememberTab(tab,tab.url);
  if(tab===active&&!tab.navigationTicket&&!tab.navigationError)say('Клиент управляет: '+new URL(tab.url).hostname,false,true);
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
 if(active!==tab)globalThis.BezBrowserWebMCP?.paintCursor?.('clear');
 active=tab;
 for(const t of tabs){t.element.hidden=t!==tab;if(t===tab)t.element.id='page';else t.element.removeAttribute('id')}
 updateTabs();refreshNavigation(tab);
 if(tab.home||!tab.url){startPage?.show();}else startPage?.hide();
}
function newTab(url=''){
 if(tabs.length>=8)return;
 const element=document.createElement('iframe');element.title='Client-first browser';element.setAttribute('allow',"tools 'none'");root.append(element);
 const tab={id:String(++nextTab),element,frame:controller.createFrame(element),url:'',title:''};
 tabs.push(tab);element.addEventListener('load',()=>{if(active===tab)globalThis.BezBrowserWebMCP?.paintCursor?.('clear');if(phase==='client'&&tabs.includes(tab))refreshTab(tab,false,true)});
 selectTab(tab);if(url)go(url,true);
}
function closeTab(closing=active){
 if(!closing)return;
 const index=tabs.indexOf(closing);
 // Remove the executor and the controller's live frame reference together.
 closing.element.remove();
 const frameIndex=controller.frames.indexOf(closing.frame);if(frameIndex>=0)controller.frames.splice(frameIndex,1);
 tabs.splice(index,1);
 if(!tabs.length)newTab();else if(closing===active)selectTab(tabs[Math.max(0,index-1)]);else updateTabs();
}
select.onchange=()=>{if(phase==='client')selectTab(tabs.find(t=>t.id===select.value));else if(active)select.value=active.id};
document.querySelector('#tab-new').onclick=()=>{if(phase==='client')newTab()};
document.querySelector('#tab-close').onclick=()=>{if(phase==='client')closeTab()};

const encode=bytes=>{let s='';for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(s)};
const decode=s=>JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s),c=>c.charCodeAt(0))));
const headers={'Content-Type':'application/json','Authorization':'Client '+token,'X-Client-Instance':instance};
let socketOrigin;
const localSockets=new Set();
async function api(path,data={},signal){
 const r=await fetch(path,{method:'POST',headers,body:JSON.stringify(data),signal,cache:'no-store'});
 if(path==='/hello'&&r.ok)socketOrigin=r.headers.get('X-DB-Socket-Origin');
 if(!r.ok){if(r.status===401&&!returnSourceSessionId&&!readForwardRecord()&&!readCommittedPointer())try{const saved=JSON.parse(sessionStorage.getItem(sessionKey)||'null');if(saved?.token===token)sessionStorage.removeItem(sessionKey)}catch{}const message=await r.json().catch(()=>({}));throw Object.assign(Error(message.error||'HTTP '+r.status),{status:r.status,code:message.code,...(validScope(message.retiredStorageScope)?{retiredStorageScope:message.retiredStorageScope}:{})})}
 return r;
}
const transport={ready:true,async init(){},
 connect(url,protocols,siteHeaders,open,message,close,onerror){
  if(phase!=='client'||!socketOrigin||!['ws:','wss:'].includes(url.protocol)){
   queueMicrotask(()=>onerror('WebSocket unavailable for this session'));return [()=>{},()=>{}];
  }
  const ws=new WebSocket(socketOrigin.replace(/^http/,'ws')+'/view-api/ws',['local-v1','client.'+token,'instance.'+instance]);
  localSockets.add(ws);ws.binaryType='arraybuffer';let connected=false;
  ws.onopen=()=>ws.send(JSON.stringify({url:url.href,protocols,headers:siteHeaders}));
  ws.onmessage=event=>{
   if(connected)return message(event.data);
   const hello=JSON.parse(event.data);connected=true;open(hello.protocol,'');
  };
  ws.onclose=event=>{localSockets.delete(ws);if(liveStop&&!hasLiveSource())restoreLiveSource();if(!connected)onerror('WebSocket handshake failed');else close(event.code,event.reason)};
  return [data=>ws.send(data),(code,reason)=>ws.close(code,reason)];
 },
 async request(url,method,body,requestHeaders,signal){
  if(phase!=='client'&&!committedNetworkOwner?.permitsTransport)throw Error('Клиент больше не управляет страницей');
  inFlight++;const write=!['GET','HEAD','OPTIONS'].includes(method);if(write)writes++;
  try{
   const data=body==null?null:encode(new Uint8Array(await new Response(body).arrayBuffer()));
   const connection=committedNetworkOwner?.signal;
   const r=await api('/transport',{url:url.href,method,headers:requestHeaders,body:data},
    connection&&signal?AbortSignal.any([connection,signal]):connection||signal);
   const meta=decode(r.headers.get('X-DB-Response'));
   if(meta.status>=400){const tab=tabs.find(t=>t.navigationURL===url.href);failNavigation(tab,'Не удалось открыть '+url.hostname+': сайт вернул HTTP '+meta.status+'.');}
   // Scramjet 2.1's controller is reliable with ArrayBuffer transfers.
   // Keep the experiment's client-side body bounded.
   const reader=r.body?.getReader(),chunks=[];let total=0;
   if(reader)for(;;){const part=await reader.read();if(part.done)break;total+=part.value.byteLength;if(total>32*1024*1024){await reader.cancel();throw Error('Resource exceeds client budget')}chunks.push(part.value)}
   const bytes=new Uint8Array(total);let offset=0;
   for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length}
   return {...meta,body:bytes.buffer};
  }catch(e){const tab=tabs.find(t=>t.navigationURL===url.href);failNavigation(tab,'Не удалось открыть '+url.hostname+'. '+(e.message||'Ошибка соединения'));throw e}
  finally{inFlight--;if(write)writes--}
 }
};
function go(raw,first=false){
 if(phase!=='client'||!active){say(phase==='starting'?'Браузер ещё подключается…':'Нет действующей сессии. Открой ссылку запуска браузера.',true);return;}
 try{if(startPage?.visible())raw=startPage.address(raw);const u=new URL(/^https?:\/\//i.test(raw.trim())?raw.trim():'https://'+raw.trim());if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Нужен HTTP(S) URL');if(!first){if(openedURL&&u.href===active.url){openedURL='';return;}openedURL='';}active.url=u.href;active.title='';active.home=false;active.lastRequested=u.href;if(active.history)active.history.pending=null;startPage?.hide();beginNavigation(active,u.href);active.frame.go(u.href);updateTabs();say('Открываю '+u.hostname+'…')}
 catch(e){say(e.message,true)}
}
const tabNavigation=globalThis.DOMBrowserChrome.navigation;
let embeddedHome='';
if(window.parent!==window)try{
 const url=new URL(sessionStorage.getItem('dombrowser:integration-home'));
 if(url.protocol==='https:'&&!url.username&&!url.password)embeddedHome=url.href;
}catch{}
function showNative(url){
 globalThis.DOMBrowserChrome?.workspace.saveSwitch();
 const target=embeddedHome?url+'&home='+encodeURIComponent(embeddedHome):url;
 location.replace(embed?.withScope(target)||target);
}
document.querySelector('#demo').title='Начальная страница';
document.querySelector('#demo').setAttribute('aria-label','Начальная страница');
tabNavigation.bind((name,url)=>{
 if(name==='navigate')return go(url);
 if(name==='home'){if(embeddedHome)return go(embeddedHome);if(active)active.home=true;startPage?.show(phase==='client'?'':'Открой действующую ссылку запуска браузера');return}
 if(phase!=='client'||!active?.url)return;
 if(startPage?.visible()){active.home=false;startPage.hide();if(name==='back')return}
 const tab=active,h=tab.history;
 if(name!=='reload'&&!tab.element.contentWindow.navigation&&h){
  const index=h.index+(name==='back'?-1:1);
  if(index<0||index>=h.urls.length||h.pending)return;
  h.pending={index,until:Date.now()+10000};tab.lastRequested=undefined;
 }
 beginNavigation(tab,tab.url);tab.frame[name]();refreshNavigation(tab);
});
async function releaseLocalScope(){
 // A positive Go ownership response is required before retiring this copy.
 await confirmRetirements(true);
}
function rememberForward(data,stage){
 if(deferredActivationVersion!==1)return;
 if(!forwardRecoveryKey)throw Error('Не удалось подготовить восстановление переключения');
 const previous=readForwardRecord(),operationId=data?.openOperationId||previous?.operationId;
 const digest=data?.openPayloadDigest||previous?.digest||'',expires=data?.openExpiresAt||previous?.expires;
 const url=data?.url||previous?.url;
 if(!validOpenOperationId(operationId)||typeof url!=='string'||data?.handoffRevision&&data.handoffRevision!==operationId||
   data?.handoffOwner&&data.handoffOwner!==instance||data?.storageScope&&data.storageScope!==storageScope||
   previous&&(previous.operationId!==operationId||previous.owner!==instance||previous.scope!==storageScope||
    previous.digest&&digest!==previous.digest||previous.expires&&expires!==previous.expires)||
   stage!=='source'&&(!/^[a-f0-9]{64}$/.test(digest)||!Number.isSafeInteger(expires)))throw Error('Подтверждение подготовки не соответствует исходной сессии');
 const record={version:2,operationId,owner:instance,scope:storageScope,revision:operationId,url,digest,...(expires?{expires}:{}),stage};
 const raw=JSON.stringify(record);
 sessionStorage.setItem(forwardRecoveryKey,raw);
 if(sessionStorage.getItem(forwardRecoveryKey)!==raw)throw Error('Не удалось сохранить подтверждение переключения');
}
function validOpenOperationId(value){
 // Legacy UUIDs remain recoverable on a direct Go backend; new pool operations
 // carry their creation time so an expired bounded journal cannot place them again.
 return typeof value==='string'&&/^(?:op-[1-9][0-9]{12}-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}
function readForwardRecord(){
 try{
  const record=JSON.parse(sessionStorage.getItem(forwardRecoveryKey)||'null');
  if(record?.version!==2||!validScope(record.owner)||!validScope(record.scope)||!validOpenOperationId(record.operationId)||record.revision!==record.operationId||
    typeof record.url!=='string'||!/^https?:\/\//.test(record.url)||!['source','retiring','retired'].includes(record.stage)||
    typeof record.digest!=='string'||record.digest&&!/^[a-f0-9]{64}$/.test(record.digest)||
    record.expires!==undefined&&!Number.isSafeInteger(record.expires))return null;
  if(record.stage!=='source'&&(!record.digest||!record.expires))return null;
  return record;
 }catch{return null}
}
function clearForward(){try{sessionStorage.removeItem(forwardRecoveryKey)}catch{}}
function matchesForwardRecord(data,record){
 return data?.deferredActivationVersion===1&&data.openOperationId===record.operationId&&data.handoffOwner===record.owner&&
  data.storageScope===record.scope&&data.handoffRevision===record.revision&&(!record.digest||data.openPayloadDigest===record.digest)&&
  (!record.expires||data.openExpiresAt===record.expires);
}
async function recoverForward(record=readForwardRecord()){
 if(!record||record.owner!==instance)throw Error('Нет точного подтверждения сохранённой подготовки');
 const data=await (await api('/recover-handoff',{openOperationId:record.operationId,revision:record.revision,storageScope:record.scope,
  url:record.url,stage:record.stage,...(record.digest?{openPayloadDigest:record.digest}:{}),...(record.expires?{openExpiresAt:record.expires}:{})})).json();
 if(!matchesForwardRecord(data,record))throw Error('Сохранённая подготовка не соответствует подтверждению сервера');
 return data;
}
async function activateRetiredForward(data){
 const record=readForwardRecord();
 if(!record||record.stage!=='retired'||record.owner!==instance||record.scope!==storageScope||!matchesForwardRecord(data,record)||data.phase!=='transferred'||data.handoffStatus!=='completed')throw Error('Нет точного подтверждения завершения исходной страницы');
 setPhase('activating','Запускаю подготовленную серверную сессию…');
 const until=Date.now()+55000;
 for(;;){
  try{
   const active=await (await api('/activate-handoff',{revision:record.revision,storageScope,sourceRetired:true})).json();
   if(matchesForwardRecord(active,record)&&active.phase==='client'&&active.handoffStatus==='aborted'&&active.handoffActivationState==='aborted'){
    clearForward();location.reload();return null;
   }
   if(!matchesForwardRecord(active,record)||active.phase!=='transferred'||active.handoffStatus!=='completed'||active.handoffActivationState!=='activated'||!active.viewer_url)throw Object.assign(Error('Запуск серверной сессии ещё не подтверждён'),{code:'handoff_activation_pending'});
   return active;
  }catch(error){
   if(error.status===401&&Date.now()<until){await recoverForward(record);continue;}
   if(Date.now()>=until||error.status&&error.status<500&&!['handoff_busy','handoff_activation_pending'].includes(error.code))throw error;
   await new Promise(resolve=>setTimeout(resolve,750));
  }
 }
}
function readCommittedPointer(){
 if(!committedRecoveryKey)return null;
 const raw=sessionStorage.getItem(committedRecoveryKey);if(!raw)return null;
 const value=JSON.parse(raw);
 if(value?.version!==1||!validScope(value.owner)||!validScope(value.scope)||!validOpenOperationId(value.operationId)||!value.operationId.startsWith('op-'))throw Error('Сохранённая передача данных повреждена');
 return value;
}
function committedTailKey(operationId){return 'dombrowser:committed-tail:v1:'+operationId;}
function committedTabKey(scope){return 'dombrowser:committed-tab:v1:'+scope;}
function committedIdentity(record){
 const value=record.receipt;
 if(!value)throw Error('Нет подтверждения подготовленных данных');
 return {committedStorageTransferVersion:1,openOperationId:record.operationId,storageScope:record.scope,nativeJournalId:value.nativeJournalId,
  commitToken:value.commitToken,baselineDigest:value.baselineDigest,transferRevision:value.transferRevision};
}
async function committedAPI(path,body){
 try{return await(await api(path,body)).json();}
 catch(error){
  if(error.status!==401||path==='/transfer-status')throw error;
  const pointer=readCommittedPointer(),record=pointer&&await committedJournal.read(pointer.operationId);
  if(!record?.receipt)throw error;
  await api('/transfer-status',committedIdentity(record));
  return await(await api(path,body)).json();
 }
}
async function committedStep(work){
 const deadline=Date.now()+55000;
 for(;;)try{return await work();}catch(error){
  if(Date.now()>=deadline||error.status&&error.status<500&&error.status!==401&&!['handoff_busy','committed_transfer_pending'].includes(error.code))throw error;
  await new Promise(resolve=>setTimeout(resolve,750));
 }
}
async function runCommittedTransfer(operationId,sourceContext){
 let record=await committedJournal.read(operationId);
 if(!record||record.owner!==instance||record.scope!==storageScope)throw Error('Не удалось подтвердить журнал передачи данных');
 const retired=()=>sourceContext?sourceContext.frames.every(tab=>tab.element.isConnected===false):['finalizing','finalized','activated','acknowledged'].includes(record.phase);
 const coordinator=committedRuntime.createCommittedTransfer({journal:committedJournal,api:committedAPI,operationId,owner:instance,scope:storageScope,
  source:{retired,retire(){
   if(!sourceContext)throw Object.assign(Error('Окончание исходной страницы ещё не подтверждено'),{code:'committed_transfer_pending'});
   storageBridge.assertTransferableNow(storageScope,controller.frames,{committedStorageTransferVersion:1,pageDocument:sourceContext.active.element.contentDocument});
   sourceContext.finalURL=currentURL(sourceContext.active).href;
   sourceContext.pageState=pageState(sourceContext.active.element.contentDocument,sourceContext.finalURL);
   for(const tab of sourceContext.frames)tab.element.remove();
   if(!retired())throw Error('Исходная страница ещё работает');
   sourceContext.domFence?.settle();committedNetworkOwner.retire(true,{disconnect:true});
  }},
  captureFinal:async()=>{
   if(!sourceContext)throw Object.assign(Error('Исходная страница была перезагружена до сохранения окончательных данных; журнал и резервные данные сохранены'),{code:'committed_transfer_pending'});
   await committedNetworkOwner.drain({timeoutMs:30000});
   const state=await storageBridge.collectCommitted(storageScope,sourceContext.frames);
   await controller.persistCookies();
   const cookies=JSON.parse(await DOMBrowserCookieBridge.readPersistedCookies(storageScope));
   if(canonicalJSON(cookieSnapshot(cookies))!==canonicalJSON(cookieSnapshot(JSON.parse(controller.cookieJar.dump()))))throw Error('Окончательные cookies ещё сохраняются');
   return {...state,cookies,url:sourceContext.finalURL,pageState:sourceContext.pageState,mode:record.baseline.mode,environment:record.baseline.environment};
  }});
 if(record.phase==='preparing'){
  setPhase('transferring','Подтверждаю подготовку данных…');await committedStep(()=>coordinator.prepare());record=await coordinator.read();
 }
 if(['prepared','commit-pending','committed','retiring'].includes(record.phase)){
  setPhase('transferring','Сохраняю подтверждение переключения…');await committedStep(()=>coordinator.commitAndRetire());record=await coordinator.read();
 }
 if(['retired','finalizing'].includes(record.phase)){
  setPhase('transferring','Сохраняю окончательные данные сайта…');await committedStep(()=>coordinator.finalize());record=await coordinator.read();
 }
 setPhase('activating','Запускаю серверную сессию…');
 const activated=await committedStep(()=>coordinator.activate());
 await committedStep(()=>coordinator.acknowledgeAndRelease(async()=>{await releaseLocalScope();}));
 sessionStorage.removeItem(committedRecoveryKey);
 try{localStorage.removeItem(committedTailKey(operationId));sessionStorage.removeItem(committedTabKey(storageScope));}catch{}
 showNative(activated.viewer_url);
}
async function issueOperationId(){
 const {operationId}=await (await api('/operation-id')).json();
 if(!/^op-\d{13}-[a-f0-9-]{36}$/.test(operationId))throw Error('Сервер не подтвердил идентификатор передачи');
 return operationId;
}
async function transferCommitted(mode){
 if(phase!=='client'||!canHandoff)return;
 if(tabs.length!==1){say('Перед передачей оставь одну активную вкладку.',true);return;}
 let baseline,operationId;
 try{
  operationId=await issueOperationId();
  await storageBridge.assertTransferable(storageScope,controller.frames,{committedStorageTransferVersion:1,pageDocument:active.element.contentDocument});
  const state=await storageBridge.collect(storageScope);
  await controller.persistCookies();
  baseline={...state,storageScope,cookies:JSON.parse(controller.cookieJar.dump()),url:currentURL().href,pageState:pageState(active.element.contentDocument,currentURL().href),mode,
   environment:{userAgent:navigator.userAgent,language:navigator.language,languages:Array.from(navigator.languages||[]),timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone},
   recent:startPage?.entries()||[],chrome:globalThis.DOMBrowserChrome?.preferences()};
 }catch(error){say(error.code==='unsupported_runtime_state'?'Данные этой страницы пока нельзя перенести полностью. Текущая сессия сохранена.':error.message,true);return;}
 const witness=crypto.randomUUID(),sourceContext={frames:tabs.slice(),active,finalURL:baseline.url};
 try{
  const pointer={version:1,operationId,owner:instance,scope:storageScope,witness};
  sessionStorage.setItem(committedTabKey(storageScope),witness);sessionStorage.setItem(committedRecoveryKey,JSON.stringify(pointer));
  if(sessionStorage.getItem(committedRecoveryKey)!==JSON.stringify(pointer))throw Error('Не удалось сохранить журнал переключения');
  committedNetworkOwner.beginTerminal(tail=>{const value=JSON.stringify({...pointer,tail});localStorage.setItem(committedTailKey(operationId),value);if(localStorage.getItem(committedTailKey(operationId))!==value)throw Error('Terminal journal readback failed');});
  sourceContext.domFence=committedDOMFenceFactory({frames:sourceContext.frames,owner:committedNetworkOwner});
  transferMode=mode;root.inert=true;root.style.pointerEvents='none';startPage?.hide();setPhase('transferring','Сохраняю данные сайта…');
  const coordinator=committedRuntime.createCommittedTransfer({journal:committedJournal,api:committedAPI,operationId,owner:instance,scope:storageScope,tabWitness:witness,
   source:{retired:()=>false,retire(){throw Error('Source retirement is not available during preparation');}},captureFinal:()=>{throw Error('Final capture is not available during preparation');}});
  await committedStep(async()=>{
   const existing=await committedJournal.read(operationId);
   return existing?.phase==='prepared'?existing.receipt:existing?await coordinator.prepare():await coordinator.prepare(baseline);
  });
  await runCommittedTransfer(operationId,sourceContext);
 }catch(error){
  root.inert=true;root.style.pointerEvents='none';setPhase('handoff-pending','Переключение ещё не подтверждено');
  say('Журнал и резервные данные сохранены. '+(error.message||'Окончательные данные ещё сохраняются.'),true);
 }
}
function hasLiveSource(){
 const media=active?.element.contentDocument?.querySelectorAll('audio,video')||[];
 return localSockets.size>0||Array.from(media).some(el=>el.srcObject?.active===true);
}
async function transfer(mode){
 if(hasLiveSource()){await presentLive(mode);return;}
 if(committedReturnCoordinator){say('Завершается восстановление страницы. Повторите переключение через несколько секунд.',true);return;}
 if(!modeAllowed(mode)||!modeAllowed('scramjet')){say('Этот режим отключён в приложении.',true);return;}
 if(committedStorageTransferVersion===1)return transferCommitted(mode);
 if(phase!=='client'||!canHandoff)return;
 if(tabs.length!==1){say('Перед передачей оставь одну активную вкладку.',true);return}
 let sent=false,prepared=null,sourceState,sealedStamp,mayFinish=false,sourceRetired=false;
 let operationId='';
 const activityKey=Symbol('storage activity');
 const sourceTabs=tabs.slice(),sourceActive=active;
 const changed=()=>Object.assign(Error('Данные сайта изменились во время передачи. Исходная страница сохранена.'),{code:'source_changed'});
 const stamp=()=>{
  const value=storageBridge.activity(storageScope);
  if(!value||!Number.isSafeInteger(value.epoch)||value.pending||value.untracked)throw changed();
  return value;
 };
 const sameActivity=(a,b)=>a&&b&&a.epoch===b.epoch&&!a.pending&&!b.pending&&!a.untracked&&!b.untracked;
 const assertStamp=expected=>{if(!sameActivity(expected,stamp()))throw changed();};
 const resume=message=>{
  transferMode=null;root.inert=false;root.style.pointerEvents='';
  setPhase('client','Scramjet');
  if(sourceTabs.every(tab=>tabs.includes(tab))&&tabs.includes(sourceActive))selectTab(sourceActive);
  if(message)say(message,true);
 };
 const unsupportedMessage=e=>{
  if(e?.code!=='unsupported_runtime_state')return e?.message||'Переключение не завершено. Исходная страница сохранена.';
  return e.reason==='unsaved form'||e.reason==='editable document'
   ?'На странице есть несохранённый ввод. Текущая страница сохранена.'
   :'Данные этой страницы пока нельзя перенести полностью. Текущая сессия сохранена.';
 };
 const receipt=data=>data&&data.handoffOwner===instance&&data.storageScope===storageScope&&typeof data.handoffRevision==='string'&&
  (!prepared||data.handoffRevision===prepared.handoffRevision)&&(deferredActivationVersion!==1||data.openOperationId===operationId&&data.handoffRevision===operationId);
 async function finish(data){
  if(data.phase!=='transferred'||data.handoffStatus!=='completed'||!receipt(data)||!data.viewer_url)throw Error('Сервер не подтвердил точную передачу');
  if(deferredActivationVersion===1&&(data.deferredActivationVersion!==1||data.handoffActivationState!=='prepared'))throw Error('Подготовленная серверная сессия не изолирована');
  if(!mayFinish||currentURL().href!==sourceState.url)throw changed();
  rememberForward(data,'retiring');
  storageBridge.assertTransferableNow(storageScope,controller.frames);
  assertStamp(sealedStamp);
  // No await is allowed between the final check and source realm removal.
  // The native destination is still an inert, verified about:blank target.
  for(const tab of sourceTabs){tab.element.remove();sourceRetired=true;}
  if(sourceTabs.some(tab=>tab.element.isConnected))throw Error('Исходная страница ещё не завершена');
  rememberForward(data,'retired');
  const activated=deferredActivationVersion===1?await activateRetiredForward(data):data;
  if(!activated)return;
  // Persistent Local backup survives every uncertain activation outcome.
  try{await releaseLocalScope()}catch{}
  clearForward();showNative(activated.viewer_url);
 }
 async function capture(){
  const before=stamp();
  await storageBridge.assertTransferable(storageScope,controller.frames);
  await bounded(globalThis.DOMBrowserCookieBridge.flush(controller),30000,'Не удалось завершить сохранение cookies');
  const storage=await storageBridge.collect(storageScope);
  if(sessionStorageTransferVersion===1&&storage.sessionStorageTransferVersion!==1)throw Error('Tab storage capture was not confirmed');
  await controller.persistCookies();
  const cookies=JSON.parse(controller.cookieJar.dump());
  const committed=JSON.parse(await globalThis.DOMBrowserCookieBridge.readPersistedCookies(storageScope));
  if(canonicalJSON(cookieSnapshot(cookies))!==canonicalJSON(cookieSnapshot(committed)))throw Error('Cookies ещё сохраняются. Исходная страница сохранена.');
  await storageBridge.assertTransferable(storageScope,controller.frames);
  assertStamp(before);
  const state={...storage,storageScope,cookies,url:currentURL().href};
  Object.defineProperty(state,activityKey,{value:before});
  return state;
 }
 function sealedAPI(path,data={}){
  // The final same-origin receipt is a short synchronous critical section.
  // Guest frames share this event loop; yielding here would allow a new write
  // after the verified snapshot but before source disposal.
  const request=new XMLHttpRequest();
  request.open('POST',path,false);
  for(const [name,value] of Object.entries(headers))request.setRequestHeader(name,value);
  request.send(JSON.stringify(data));
  let value;
  try{value=JSON.parse(request.responseText)}catch{throw Error('Не удалось прочитать подтверждение переключения');}
  if(request.status<200||request.status>=300)throw Object.assign(Error(value?.error||'HTTP '+request.status),{status:request.status,code:value?.code});
  return value;
 }
 const unchanged=current=>sameActivity(current[activityKey],sourceState[activityKey])&&current.url===sourceState.url&&
  canonicalJSON(storageSnapshot(current))===canonicalJSON(storageSnapshot(sourceState))&&
  canonicalJSON(cookieSnapshot(current.cookies))===canonicalJSON(cookieSnapshot(sourceState.cookies));
 async function sealAndFinish(current){
  if(!unchanged(current))throw changed();
  storageBridge.assertTransferableNow(storageScope,controller.frames);
  sealedStamp=current[activityKey];assertStamp(sealedStamp);mayFinish=true;
  let completed;
  try{completed=sealedAPI('/complete-handoff',{revision:prepared.handoffRevision,storageScope})}
  catch(error){
   // Resolve a lost final ACK without executing another source task first.
   try{
    const known=sealedAPI('/hello');
    if(known.phase!=='transferred'||known.handoffStatus!=='completed'||!receipt(known))throw error;
    completed=known;
   }catch{mayFinish=false;throw error;}
  }
  await finish(completed);return true;
 }
 async function reconcile(){
  const until=Date.now()+55000;
  for(;;){
   try{
    const data=deferredActivationVersion===1?await recoverForward():await (await api('/hello')).json();
    if(['handoff-prepared','transferred'].includes(data.phase)&&receipt(data)){
     prepared=data;
     if(deferredActivationVersion===1&&data.deferredActivationVersion===1&&data.handoffActivationState==='prepared'&&!data.handoffRecoveryOnly&&['prepared','completed'].includes(data.handoffStatus)){
      // Re-capture after yielding, then repeat the same-task final seal.
      // Drift cancels only a native-proven copy which never ran the app.
      let current;try{current=await capture()}catch{}
      if(current&&unchanged(current))return await sealAndFinish(current);
     }else if(data.phase==='transferred')throw changed();
     const cancelled=await (await api('/abort-handoff',{revision:data.handoffRevision,storageScope})).json();
     if(cancelled.phase==='client'&&cancelled.handoffStatus==='aborted'&&receipt(cancelled))return false;
     throw Error('Отмена передачи ещё не подтверждена');
    }
    if(data.phase==='client'&&data.storageScope===storageScope&&(deferredActivationVersion!==1||data.handoffStatus==='aborted'&&receipt(data)))return false;
    throw Error('Владелец сессии ещё не определён');
   }catch(e){
    if(sourceRetired||Date.now()>=until||['client_owner','handoff_revision','handoff_scope','source_changed','open_operation_conflict'].includes(e.code))throw e;
    await new Promise(resolve=>setTimeout(resolve,750));
   }
  }
 }
 try{
  // Reject unsupported state before pausing input or touching any source realm.
  await storageBridge.assertTransferable(storageScope,controller.frames);
  startPage?.hide();transferMode=mode;root.inert=true;root.style.pointerEvents='none';
  setPhase('draining','Завершаю запросы перед передачей…');
  if(deferredActivationVersion===1)operationId=await issueOperationId();
  const until=Date.now()+30000;
  while(inFlight>0&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,50));
  if(inFlight>0)throw Error('Сайт ещё завершает запросы. Исходная страница сохранена.');
  setPhase('transferring','Сохраняю данные сайта…');
  sourceState=await capture();
  const environment={userAgent:navigator.userAgent,language:navigator.language,languages:Array.from(navigator.languages||[]),timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone};
  const state={...sourceState,...(operationId?{openOperationId:operationId}:{}),mode,environment,recent:startPage?.entries()||[],chrome:globalThis.DOMBrowserChrome?.preferences()};
  state.storage=(state.origins.find(o=>o.origin===new URL(state.url).origin&&!o.partition)?.localStorage||[]).map(({name,value})=>[name,value]);
  rememberForward({openOperationId:operationId,handoffRevision:operationId,url:state.url},'source');
  sent=true;
  const data=await (await api('/handoff',state)).json();
  if(data.phase!=='handoff-prepared'||data.handoffStatus!=='prepared'||!receipt(data))throw Error('Сервер не подтвердил подготовку данных');
  prepared=data;rememberForward(data,'source');
  const current=await capture();
  await sealAndFinish(current);
 }catch(e){
  mayFinish=false;
  if(sent){
   try{
    if(sourceRetired||e.code==='open_operation_conflict')throw e;
    if(await reconcile())return;
   }catch{
    root.inert=true;root.style.pointerEvents='none';
    setPhase('handoff-pending','Переключение не подтверждено');
    say(sourceRetired
     ?'Подготовленная серверная сессия сохранена. Подтверждение запуска пока недоступно; резервные данные остаются в браузере.'
     :'Не удалось подтвердить переключение. Исходная страница сохранена; доступ к ней пока приостановлен.',true);
    return;
   }
  }
  clearForward();resume(unsupportedMessage(e));
 }
}
localButton.onclick=()=>{if(liveStop)restoreLiveSource()};
let liveStop;
function liveMode(mode){
 for(const b of [localButton,domButton,display]){b.setAttribute('aria-pressed',String(b.dataset.mode===mode));b.setAttribute('aria-busy','false')}
}
function restoreLiveSource(){
 liveStop?.();liveStop=null;liveMode('scramjet');say('Клиент управляет браузером');
}
async function presentLive(mode){
 if(phase!=='client'||!active||!modeAllowed(mode)||committedReturnCoordinator)return;
 if(!returnSourceSessionId){say('Активное соединение остаётся на устройстве.',true);return}
 const {presentationRoute,startPresentation}=await import('/live-presentation.mjs');
 if(presentationRoute(mode,hasLiveSource())!=='mirror'||phase!=='client')return;
 restoreLiveSource();
 (mode==='dom'?domButton:display).setAttribute('aria-busy','true');
 liveStop=startPresentation({source:active.element,root,mode,request:api,
  ready(){liveMode(mode);say('Звонок на устройстве · '+(mode==='dom'?'DOM':'Экран'))},
  failed(){restoreLiveSource();say('Не удалось отобразить страницу. Звонок остался на устройстве.',true)}});
}
domButton.onclick=()=>void transfer('dom');
display.onclick=()=>void transfer('pixels');
function localNodes(snapshot,text){
 const nodes=snapshot.nodes.map(({role,name,flags,ref,actions})=>({role,name,flags,...(actions.length?{ref}:{})}));
 for(const name of text.split(/\n/).filter(Boolean))nodes.push({role:'StaticText',name});
 return nodes;
}
function projectLocal(browser,frame,event){
 if(active.element!==frame||phase!=='client')return;
 const box=frame.getBoundingClientRect(),sx=box.width/frame.offsetWidth,sy=box.height/frame.offsetHeight;
 const point=browser.cursorPoint(event,{left:box.left+frame.clientLeft*sx,top:box.top+frame.clientTop*sy,width:frame.clientWidth*sx,height:frame.clientHeight*sy});
 if(point)browser.paintCursor(event.action,point.x,point.y);
}
function localDriver(browser,frame){
 return browser.connect({document:frame.contentDocument,sessionId:returnSourceSessionId||'local',tabId:active.id,
  storage:sessionStorage,getURL:()=>currentURL().href,onCursor:event=>projectLocal(browser,frame,event)});
}
function embeddedPage(){
 const api=globalThis.BezBrowserWebMCP,tab=active,frame=tab?.element;
 if(!api||phase!=='client'||tab?.home||tab?.navigationTicket||tab?.navigationError||
    committedReturnCoordinator||!frame?.contentDocument?.body)throw Error('Local page unavailable');
 return {page:localDriver(api,frame),tab:tab.id};
}
const embedTools={
 read(signal){
  signal.throwIfAborted();
  const {page,tab}=embeddedPage();
  return {...page.snapshot(),tab};
 },
 write(name,args,seen,signal){
  signal.throwIfAborted();
  const {page,tab}=embeddedPage();
  if(tab!==seen.tab)throw Error('Stale tab');
  return page.execute({tabId:seen.tabId,documentId:seen.documentId,revision:seen.revision,
   operationId:crypto.randomUUID(),name,args});
 }
};
async function serveLocalTools(browser,driver){
 let observation;
 while(phase==='client'){
  let command;
  try{command=await(await api('/local-tool')).json()}catch(error){
   if(error.status===401||error.status===409)return;
   await new Promise(resolve=>setTimeout(resolve,1500));continue;
  }
  if(!command.id)continue;
  if(phase!=='client'||committedReturnCoordinator)return;
  const reply={id:command.id};
  try{
   if(command.name==='browser_tabs'||command.name==='browser_navigate'||tabNavigation.current()==='app'){
    Object.assign(reply,await tabNavigation.command(command,cmd=>{
     if(cmd.action==='close'&&tabs.length===1)throw Error();
     return driver.tabAction({action:cmd.action==='new'?'create':'close',tabId:Number(cmd.tabId),url:cmd.url});
    }));
   }else{
   const doc=active.element.contentDocument,url=currentURL().href;
   if(!doc?.body||doc.readyState==='loading')throw Error();
   const page=localDriver(browser,active.element);
   if(command.name==='browser_read')reply.text=browser.snapshot(doc).text;
   else if(command.name==='browser_snapshot'){
    observation=page.snapshot({limit:500});
    while(observation.nextOffset!=null&&observation.nodes.length<5000){
     const next=page.snapshot({offset:observation.nextOffset,limit:500});
     if(next.revision!==observation.revision)throw Error('Document changed');
     observation.nodes.push(...next.nodes);observation.nextOffset=next.nextOffset;
    }
    reply.truncated=observation.nextOffset!=null;
    reply.url=url;reply.title=observation.title;
    reply.nodes=localNodes(observation,browser.snapshot(doc).text);
   }else{
    if(!command.ref)observation=page.snapshot();
    const result=await page.execute({...observation,name:command.name,operationId:command.operationId||command.id,args:{...command.args,...command,name:command.find}});
    reply.status=result.status;
    if(!['applied','verified'].includes(result.status))reply.failed=true;
   }
   }
  }catch{reply.failed=true}
  try{await api('/local-tool',{reply})}catch{ /* Never retry an action after a lost reply. */ }
 }
}
function installWebMCP(){
 const api=globalThis.BezBrowserWebMCP,context=document.modelContext||navigator.modelContext;
 if(!api)return;
 const ready=()=>{if(phase!=='client')throw Error('Client does not own this browser session')};
 const find=id=>{ready();const tab=tabs.find(t=>Number(t.id)===id);if(!tab)throw Error('Unknown tab');return tab};
 const list=()=>{ready();return tabs.map(t=>({tabId:Number(t.id),url:t.url||'about:blank',title:t.title,active:t===active}))};
 function navigate(id,url){
  const tab=find(id),u=new URL(url);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Expected HTTP(S) URL');
  selectTab(tab);go(u.href);return {ok:true,tabId:id,url:u.href,accepted:true};
 }
 const observations=new WeakMap();
 const driver={tabs:list,navigate,
  async remote(id,name,args){
   const tab=find(id);if(tab!==active)throw Error('Select the tab first');
   const frame=tab.element,doc=frame.contentDocument;if(!doc?.body)throw Error('Document not ready');
   const page=localDriver(api,frame);
   if(name==='browser_snapshot'){
    observations.set(tab,page.snapshot());
    return {tabId:id,url:tab.url,...api.snapshot(doc)};
   }
   const observed=observations.get(tab)??page.snapshot();
   const r=await page.execute({...observed,operationId:crypto.randomUUID(),name,args});
   return {ok:['applied','verified'].includes(r.status),status:r.status};
  },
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
 if(returnSourceSessionId)void serveLocalTools(api,driver);
 if(context)void api.register(context,tabNavigation.driver(driver)).then(reg=>window.addEventListener('pagehide',()=>reg.dispose(),{once:true})).catch(e=>console.warn('WebMCP registration failed:',e.message));
}
function bounded(promise,ms,message){
 let timer;
 return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(message)),ms)})]).finally(()=>clearTimeout(timer));
}
function canonicalJSON(value){
 const sort=v=>{
  if(Array.isArray(v))return v.map(sort);
  if(v&&typeof v==='object'){const out=Object.create(null);for(const key of Object.keys(v).sort())out[key]=sort(v[key]);return out}
  return v;
 };
 return JSON.stringify(sort(value));
}
function cookieSnapshot(jar){
 // Cookie jars may regroup records by partition/host-only bucket on load.
 // Compare the entire set by native identity, retaining every attribute.
 const cookies=cookieState(jar);
 const key=c=>[c.domain,c.path,c.name,c.partitionKey??'',c._crHasCrossSiteAncestor===true?1:c._crHasCrossSiteAncestor===false?0:-1];
 cookies.sort((a,b)=>{const x=key(a),y=key(b);for(let n=0;n<x.length;n++)if(x[n]!==y[n])return x[n]<y[n]?-1:1;return 0});
 return cookies;
}
function storageSnapshot(state){
 if(!state||state.storageVersion!==2||!Array.isArray(state.origins)||state.origins.some(o=>!o||!Array.isArray(o.localStorage)||!Array.isArray(o.indexedDB)))throw Error('Invalid versioned browser storage');
 const origins=state.origins.map(o=>({...o}));
 const key=o=>[o.origin,o.partition?.topLevelSite||'',o.partition?.hasCrossSiteAncestor?1:0];
 origins.sort((a,b)=>{const x=key(a),y=key(b);for(let n=0;n<x.length;n++)if(x[n]!==y[n])return x[n]<y[n]?-1:1;return 0});
 const hasTabVersion=Object.hasOwn(state,'sessionStorageTransferVersion'),hasTabState=Object.hasOwn(state,'sessionStorage');
 if(hasTabVersion||hasTabState){
  if(!hasTabVersion||!hasTabState||state.sessionStorageTransferVersion!==1||typeof canonicalTabStorage!=='function')throw Error('Invalid sessionStorage transfer');
  return {storageVersion:2,origins,sessionStorageTransferVersion:1,sessionStorage:canonicalTabStorage(state.sessionStorage)};
 }
 return {storageVersion:2,origins};
}
let capabilityHashPromise;
function capabilityHash(){
 // Capabilities stay secret: native lock names and recovery keys use a digest.
 return capabilityHashPromise??=(async()=>{
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)));
  return Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('');
 })();
}
const runtimeLocks=[];
function retainRuntimeLock(kind,identity){
 if(typeof navigator.locks?.request!=='function')throw Error('Для безопасного запуска требуется браузер с блокировкой вкладок.');
 return new Promise((resolve,reject)=>{
  const lifetime=navigator.locks.request('dombrowser:runtime:'+kind+':'+identity,{mode:'exclusive',ifAvailable:true},lock=>{
   if(!lock){reject(Error('Эта сессия уже открыта в другой вкладке. Продолжи работу там или закрой её перед переходом.'));return;}
   resolve();
   // This promise deliberately lives with the document. Releasing on pagehide
   // would let a cached source realm keep writing after another tab takes over.
   return new Promise(()=>{});
  });
  runtimeLocks.push(lifetime);
  lifetime.catch(reject);
 });
}
let recoveryKeyPromise;
function recoveryKey(){
 return recoveryKeyPromise??=capabilityHash().then(hash=>'dombrowser:restore-retries:'+hash);
}
function recoveryRecord(key){
 const empty=()=>({attempts:0,started:Date.now(),scopes:[]});
 try{
  const saved=JSON.parse(sessionStorage.getItem(key));
  if(!saved||!Number.isInteger(saved.attempts)||saved.attempts<0||saved.attempts>3||!Number.isFinite(saved.started)||!Array.isArray(saved.scopes)||saved.scopes.length>128||saved.scopes.some(s=>!validScope(s)))return empty();
  if(Date.now()-saved.started>=120000)return {...empty(),scopes:saved.scopes};
  return saved;
 }catch{return empty()}
}
async function rememberRetirements(scopes,bestEffort=false){
 if(!Array.isArray(scopes)||scopes.some(scope=>!validScope(scope)))throw Error('Invalid retired storage scopes');
 for(const scope of scopes)pendingRetirementMemory.add(scope);
 try{
  const key=await recoveryKey(),saved=recoveryRecord(key);
  saved.scopes=[...new Set([...saved.scopes,...pendingRetirementMemory])];
  if(saved.scopes.length>128)throw Error('Too many pending storage retirements');
  sessionStorage.setItem(key,JSON.stringify(saved));
 }catch(error){if(!bestEffort)throw error}
}
function deleteRetiredCookieScope(scope){
 const request=indexedDB.deleteDatabase(globalThis.DOMBrowserCookieBridge.scopedName('__scramjet_controller',scope));
 return new Promise((resolve,reject)=>{
  request.onsuccess=()=>resolve();
  request.onerror=request.onblocked=()=>reject(Error('Retired cookie storage could not be cleared'));
 });
}
function confirmedRetirements(only){
 const result=new Set(confirmedRetirementMemory);
 try{for(let n=0;n<localStorage.length;n++){
  const key=localStorage.key(n);if(!key?.startsWith(retirementPrefix))continue;
  const scope=key.slice(retirementPrefix.length);
  if(validScope(scope)&&localStorage.getItem(key)==='1')result.add(scope);
 }}catch{}
 return [...result].filter(scope=>(!only||only.includes(scope))&&(scope!==storageScope||retiringCurrent.has(scope)));
}
async function clearCurrentCookies(){
 controller.cookieJar.clear();await controller.persistCookies();
 const committed=JSON.parse(await globalThis.DOMBrowserCookieBridge.readPersistedCookies(storageScope));
 if(cookieSnapshot(committed).length)throw Error('Cookie cleanup is still pending');
}
let retirementEpoch=0,retirementTimer,retirementWork=Promise.resolve();
async function retirementBurst(only){
 const epoch=++retirementEpoch,attempts=new Map();let passes=0;
 clearTimeout(retirementTimer);
 async function pass(){
  if(epoch!==retirementEpoch)return;
  passes++;
  const work=retirementWork.then(async()=>{
   if(epoch!==retirementEpoch)return false;
   const scopes=confirmedRetirements(only).sort((a,b)=>(attempts.get(a)||0)-(attempts.get(b)||0)).slice(0,8);
   await Promise.allSettled(scopes.map(async scope=>{
    attempts.set(scope,(attempts.get(scope)||0)+1);
    // A previous quota failure may disappear after independent data retires.
    try{localStorage.setItem(retirementPrefix+scope,'1')}catch{}
    const results=await Promise.allSettled([
     bounded(storageBridge.clear(scope,{retired:true}),5000,'Storage cleanup is still pending'),
     bounded(scope===storageScope?clearCurrentCookies():deleteRetiredCookieScope(scope),5000,'Cookie cleanup is still pending')
    ]);
    if(results.some(result=>result.status==='rejected'))return;
    localStorage.removeItem(retirementPrefix+scope);
    const key=await recoveryKey(),saved=recoveryRecord(key);
    saved.scopes=saved.scopes.filter(value=>value!==scope);
    if(saved.scopes.length)sessionStorage.setItem(key,JSON.stringify(saved));else sessionStorage.removeItem(key);
    confirmedRetirementMemory.delete(scope);pendingRetirementMemory.delete(scope);
   }));
   return confirmedRetirements(only).length>0;
  });
  retirementWork=work.catch(()=>{});
  const pending=await work;
  if(pending&&passes<3&&epoch===retirementEpoch)retirementTimer=setTimeout(()=>void pass().catch(()=>{}),passes===1?1500:5000);
 }
 await pass();
}
async function confirmRetirements(includeCurrent=false,deferCleanup=false){
 let key,saved={attempts:0,started:Date.now(),scopes:[]};
 try{key=await recoveryKey();saved=recoveryRecord(key)}catch{}
 const scopes=new Set([...saved.scopes,...pendingRetirementMemory]);
 if(includeCurrent){scopes.add(storageScope);retiringCurrent.add(storageScope)}else scopes.delete(storageScope);
 saved.scopes=[...scopes];
 // Only confirmed ownership may create these cross-reload cleanup flags.
 // An uncertain ACK leaves the entire staged copy unmarked and intact.
 for(const scope of scopes)confirmedRetirementMemory.add(scope);
 if(!includeCurrent)pendingRetirementMemory.delete(storageScope);
 // Ownership already moved. Bookkeeping failure must not undo activation or
 // redirect; keep the ledger first and attempt each independent cleanup.
 try{if(key){if(saved.scopes.length)sessionStorage.setItem(key,JSON.stringify(saved));else sessionStorage.removeItem(key)}}catch{}
 for(const scope of scopes)try{localStorage.setItem(retirementPrefix+scope,'1')}catch{}
 // An abandoned restore may still have native writes in flight. Preserve
 // the confirmed cleanup flags until a later document can delete that scope.
 if(!deferCleanup)await retirementBurst().catch(()=>{});
}
async function retireProvenRestore(data,error){
 if(data.phase!=='returning'||!['client_owner','return_scope'].includes(error.code)||error.retiredStorageScope!==data.storageScope)return;
 // Generic ownership loss is insufficient: a lost successful ACK can have
 // activated this exact scope for the newer client. Require explicit proof.
 await rememberRetirements([data.storageScope],true);
 confirmedRetirementMemory.add(data.storageScope);
 try{localStorage.setItem(retirementPrefix+data.storageScope,'1')}catch{}
 retiringCurrent.add(data.storageScope);
 await retirementBurst([data.storageScope]).catch(()=>{});
}
async function abandonRestore(data){
 const work=restoreWork.get(data);
 await work?.lease?.stop(false);
 let cancelled;
 try{cancelled=await (await api('/cancel-return',{revision:data.returnRevision,storageScope:data.storageScope})).json()}
 catch(error){await retireProvenRestore(data,error);throw error}
 if(!cancelled.viewer_url)throw Error('Не удалось восстановить исходную серверную сессию');
 await confirmRetirements(true,work?.pending===true);
  restoreWork.delete(data);showNative(cancelled.viewer_url);return false;
}
function returnLease(data){
 const until=Date.now()+120000;
 let stopped=false,timer,budgetTimer,inFlight=Promise.resolve(),renewController,failure,rejectFailure;
 const failed=new Promise((_,reject)=>rejectFailure=reject);
 failed.catch(()=>{});
 const timeoutError=()=>Error('Время восстановления истекло; подтверждение переключения не получено');
 const fail=error=>{
  if(failure)return;
  failure=error;clearTimeout(timer);renewController?.abort();rejectFailure(error);
 };
 const check=()=>{
  if(!failure&&Date.now()>=until)fail(timeoutError());
  if(failure)throw failure;
 };
 function renew(){
  check();
  renewController=new AbortController();
  const controller=renewController,deadline=setTimeout(()=>controller.abort(),5000);
  inFlight=(async()=>{
   try{
    const result=await (await api('/renew-return',{revision:data.returnRevision,storageScope:data.storageScope},controller.signal)).json();
    if(result.renewed!==true||result.revision!==data.returnRevision||result.storageScope!==data.storageScope)throw Error('Продление исходной сессии не подтверждено');
    check();
   }finally{clearTimeout(deadline);if(renewController===controller)renewController=null;}
  })();
  inFlight.catch(fail);return inFlight;
 }
 function schedule(){
  if(stopped||failure)return;
  timer=setTimeout(()=>{if(stopped)return;try{void renew().then(schedule,()=>{});}catch(error){fail(error);}},5000);
 }
 return {
  async start(){
   budgetTimer=setTimeout(()=>fail(timeoutError()),Math.max(0,until-Date.now()));
   await renew();schedule();
  },
  check,
  wait:promise=>Promise.race([promise,failed]),
  async stop(requireValid=true){
   stopped=true;clearTimeout(timer);clearTimeout(budgetTimer);
   await inFlight.catch(fail);
   if(requireValid)check();
  }
 };
}
async function restoreClientState(data,lease){
 setPhase('restoring','Восстанавливаю данные сайта…');
 const work={lease,pending:true};restoreWork.set(data,work);
 const restoring=(async()=>{
  lease?.check();
  // Legacy native returns have already refused nonempty tab state. Their
  // explicit empty destination can use the current bridge without changing
  // the old consumer's safety contract.
  const legacyEmpty=sessionStorageTransferVersion===1&&!Object.hasOwn(data.bootstrap,'sessionStorageTransferVersion')&&!Object.hasOwn(data.bootstrap,'sessionStorage')
   ?{sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[]}}:{};
  const expected=storageSnapshot({...data.bootstrap,...legacyEmpty});
  await storageBridge.restore(storageScope,expected);lease?.check();
  controller.cookieJar.clear();controller.cookieJar.load(JSON.stringify(data.bootstrap.cookies));
  await controller.persistCookies();lease?.check();
  const actual=storageSnapshot(await storageBridge.collect(storageScope));lease?.check();
  if(canonicalJSON(actual)!==canonicalJSON(expected))throw Error('Browser storage readback did not match the prepared state');
  const committed=JSON.parse(await globalThis.DOMBrowserCookieBridge.readPersistedCookies(storageScope));
  if(canonicalJSON(cookieSnapshot(committed))!==canonicalJSON(cookieSnapshot(data.bootstrap.cookies)))throw Error('Cookie readback did not match the prepared state');
  lease?.check();
 })();
 restoring.then(()=>{work.pending=false;},()=>{work.pending=false;});
 try{
  await (lease?lease.wait(restoring):restoring);
  await lease?.stop();
 }catch(error){
  if(data.phase==='returning')return abandonRestore(data);
  throw error;
 }
 if(data.phase!=='returning'){restoreWork.delete(data);return true;}
 setPhase('restoring','Завершаю переключение…');
 const started=Date.now();
 for(;;){
  let done;
  try{
   done=await (await api('/complete-return',{revision:data.returnRevision,storageScope:data.storageScope})).json();
  }catch(error){
   await retireProvenRestore(data,error);
   if(error.code==='return_restage'){
    const key=await recoveryKey(),retry=recoveryRecord(key);
    if(retry.attempts>=3||retry.scopes.length>=128)return abandonRestore(data);
    retry.attempts++;retry.scopes=[...new Set([...retry.scopes,storageScope])];
    sessionStorage.setItem(key,JSON.stringify(retry));
    // Keep the entire old copy while a fresh scope is being prepared.
    // Clear it only after replacement readback and the successful ACK.
    history.replaceState(null,'','/#'+encodeURIComponent(token));location.reload();return false;
   }
   if((error.code==='return_pending'||error.code==='return_busy'||!error.status)&&Date.now()-started<55000){
    await new Promise(resolve=>setTimeout(resolve,1000));continue;
   }
   throw error;
  }
  if(done.phase!=='client'||done.storageScope!==storageScope)throw Error('Invalid browser ownership acknowledgement');
  restoreWork.delete(data);await confirmRetirements();return true;
 }
}
async function returnAPI(path,body){
 try{return await(await api(path,body)).json();}
 catch(error){
  if(error.status!==401||path==='/transfer-status')throw error;
  await api('/transfer-status',body);return await(await api(path,body)).json();
 }
}
function returnTabKey(operationId){return 'dombrowser:committed-return-tab:'+operationId;}
async function prepareCommittedReturn(data){
 committedReturnRuntime??=await import('/committed-return.mjs');
 const existing=await committedJournal.read(data.openOperationId);
 // A verified or running destination already owns one native tab namespace.
 // Its persisted journal cannot replace that tab's current sessionStorage.
 if(existing&&['finalized','activated','acknowledged'].includes(existing.phase)&&sessionStorage.getItem(returnTabKey(data.openOperationId))!==existing.scope)
  throw Error('Эта возвращённая сессия принадлежит другой вкладке. Сохранённые данные не изменены.');
 if(data.transferPhase==='acknowledged'&&!existing){
  if(!validScope(data.destinationScope))throw Error('Нет подтверждения возврата страницы');
  if(sessionStorage.getItem(returnTabKey(data.openOperationId))!==data.destinationScope){
   const {viewer_url}=await(await api('/hello',{returnSourceSessionId,resumeProfile:true})).json();
   if(!viewer_url?.startsWith(location.origin+'/view#'))throw Error('Не удалось возобновить профиль');
   return {resumeViewer:viewer_url};
  }
  const resumed=await(await api('/hello',{returnSourceSessionId,destinationScope:data.destinationScope})).json();
  if(resumed.openOperationId!==data.openOperationId||resumed.destinationScope!==data.destinationScope||resumed.transferPhase!=='acknowledged')throw Error('Сменился владелец страницы');
  return {...resumed,url:rememberedURL||resumed.url,transferDirection:undefined,phase:'client',storageScope:data.destinationScope};
 }
 const destinationScope=existing?.scope||data.destinationScope||crypto.randomUUID();
 if(existing){instance=existing.owner;headers['X-Client-Instance']=instance;await api('/hello',{returnSourceSessionId,destinationScope});}
 committedReturnCoordinator=committedReturnRuntime.createCommittedReturn({journal:committedJournal,api:returnAPI,operationId:data.openOperationId,owner:instance,scope:destinationScope});
 const record=await committedReturnCoordinator.prepare(data);
 sessionStorage.setItem(returnTabKey(data.openOperationId),record.scope);
 if(sessionStorage.getItem(returnTabKey(data.openOperationId))!==record.scope)throw Error('Не удалось сохранить область возвращённой вкладки');
 return {...data,storageScope:record.scope};
}
async function restoreCommittedReturn(){
 let record=await committedReturnCoordinator.read();
 if(['preparing','prepared','commit-pending'].includes(record.phase)){
  setPhase('restoring','Сохраняю подтверждение возврата…');await committedStep(()=>committedReturnCoordinator.retire());record=await committedReturnCoordinator.read();
 }
 if(['committed','retiring'].includes(record.phase)){
  setPhase('restoring','Сохраняю окончательные данные серверной страницы…');await committedStep(()=>committedReturnCoordinator.final());record=await committedReturnCoordinator.read();
 }
 if(['retired','finalizing'].includes(record.phase)){
  setPhase('restoring','Восстанавливаю окончательные данные сайта…');
  await committedStep(()=>committedReturnCoordinator.restore(async state=>{
   if(controller.frames.length||tabs.length)throw Error('Восстановление требует новой пустой области');
   await storageBridge.restore(storageScope,state);controller.cookieJar.load(JSON.stringify(state.cookies));await controller.persistCookies();
   const actual=await storageBridge.collect(storageScope),cookies=JSON.parse(await DOMBrowserCookieBridge.readPersistedCookies(storageScope));
   if(canonicalJSON(storageSnapshot(actual))!==canonicalJSON(storageSnapshot(state))||canonicalJSON(cookieSnapshot(cookies))!==canonicalJSON(cookieSnapshot(state.cookies)))throw Error('Полное чтение окончательных данных ещё не совпадает');
  }));
 }
 setPhase('restoring','Подтверждаю окончательные данные…');await committedStep(()=>committedReturnCoordinator.closeSource());
 let liveDocument,liveTab,liveProof;
 const isCurrent=proof=>proof===liveProof&&liveTab?.element.isConnected===true&&liveTab.element.contentDocument===liveDocument&&
  liveDocument?.readyState==='complete'&&liveTab.element.contentWindow?.DOMBrowserCookieBridge?.scope===storageScope;
 await committedStep(()=>committedReturnCoordinator.activate(async state=>{
  root.inert=false;root.style.pointerEvents='';setPhase('client','Клиент управляет браузером');startPage?.configure(go,true);
  if(!active)newTab(state.url);liveTab=active;
  const deadline=Date.now()+30000;
  for(;;){
   const document=liveTab.element.contentDocument;
   if(liveTab.element.isConnected&&document?.readyState==='complete'&&liveTab.element.contentWindow?.DOMBrowserCookieBridge?.scope===storageScope){
    try{
     const url=currentURL(liveTab).href;
     if(state.pageState)pageState(document,url,state.pageState);
     liveDocument=document;liveProof={alive:true,source_instance:instance,document_id:crypto.randomUUID()};return liveProof;
    }catch{}
   }
   if(Date.now()>=deadline)throw Error('Запуск возвращённой страницы ещё не подтверждён');
   await new Promise(resolve=>setTimeout(resolve,50));
  }
 },isCurrent));
 committedReturnCoordinator=null;
 setPhase('client','Клиент управляет браузером');
 installWebMCP();
}
async function start(){
 if(!modeAllowed('scramjet'))throw Error('Локальный режим отключён в этом приложении');
 if(!token&&!returnSourceSessionId){
  const launch=await fetch('/view-api/launcher',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(requestedURL?{url:requestedURL}:{}),cache:'no-store'});
  if(launch.ok){
   const grant=await launch.json();
   // The signed-in owner's window continues in their own session, not a new one.
   if(typeof grant.owner_url==='string'&&/^https?:\/\/[^#]+#[A-Za-z0-9_.-]+$/.test(grant.owner_url)&&new URL(grant.owner_url).origin===location.origin){
    const target=globalThis.DOMBrowserEmbed?.withScope(grant.owner_url)||grant.owner_url;
    location.replace(target);return;
   }
   if(typeof grant.client_token==='string'&&/^[A-Za-z0-9_-]{43}$/.test(grant.client_token)){
    token=grant.client_token;headers.Authorization='Client '+token;rememberClientURL('');
   }
  }
 }
 if(!token){setPhase('failed','Нет активной сессии');startPage?.show('Открой персональную ссылку запуска браузера');return;}
 const capability=await capabilityHash();
 await retainRuntimeLock('capability',capability);
 forwardRecoveryKey='dombrowser:forward-handoff:'+capability;
 committedRecoveryKey='dombrowser:committed-handoff:'+capability;
 const committedPointer=readCommittedPointer();
 let committedRecovery;
 if(committedPointer){committedRuntime=await import('/committed-transfer.mjs');committedJournal=committedRuntime.createCommittedJournal(indexedDB);committedRecovery=await committedJournal.read(committedPointer.operationId);if(!committedRecovery||committedRecovery.owner!==committedPointer.owner||committedRecovery.scope!==committedPointer.scope)throw Error('Журнал сохранённой передачи недоступен');instance=committedRecovery.owner;headers['X-Client-Instance']=instance;}
 const recovery=committedPointer?null:readForwardRecord();
 // A reload may recover only the exact owner recorded by this capability.
 // The native Web Lock proves its old document no longer owns the runtime.
 if(recovery){instance=recovery.owner;headers['X-Client-Instance']=instance;}
  let lockedStorageScope;
  if(committedRecovery){storageScope=committedRecovery.scope;await retainRuntimeLock('storage',storageScope);lockedStorageScope=storageScope;}
  if(recovery){
   storageScope=recovery.scope;deferredActivationVersion=1;
   await retainRuntimeLock('storage',storageScope);lockedStorageScope=storageScope;
  }
  let data=committedRecovery?.receipt?await committedAPI('/transfer-status',committedIdentity(committedRecovery)):committedRecovery?await committedAPI('/handoff',{...committedRecovery.baseline,committedStorageTransferVersion:1,openOperationId:committedRecovery.operationId,storageScope:committedRecovery.scope}):recovery?await recoverForward(recovery):await (await api('/hello',returnSourceSessionId?{returnSourceSessionId}:{})).json();
  if(recovery){
   if(data.phase==='client'&&data.handoffStatus==='aborted'&&matchesForwardRecord(data,recovery)&&(recovery.stage!=='retired'||data.handoffActivationState==='aborted')){
    clearForward();data=await (await api('/hello')).json();
   }else{
    if(!matchesForwardRecord(data,recovery)||!['handoff-prepared','transferred'].includes(data.phase))throw Error('Не удалось подтвердить сохранённое переключение');
    if(recovery.stage==='retired'){
     const activated=await activateRetiredForward(data);
     if(!activated)return;
     await confirmRetirements(true);clearForward();showNative(activated.viewer_url);return;
    }
    if(!['opening','prepared','unverified'].includes(data.handoffActivationState))throw Error('Запуск серверной сессии ещё не подтверждён; сохранённые данные остаются на месте');
    const cancelled=await (await api('/abort-handoff',{revision:data.handoffRevision,storageScope})).json();
    if(cancelled.phase!=='client'||cancelled.handoffStatus!=='aborted'||!matchesForwardRecord(cancelled,recovery))throw Error('Отмена подготовленной копии ещё не подтверждена');
    clearForward();data=await (await api('/hello')).json();
   }
  }
 if(data.viewer_url&&!committedRecovery){
  if(data.deferredActivationVersion===1&&data.handoffActivationState!=='activated')throw Error('Нет точного подтверждения завершения исходной страницы');
  showNative(data.viewer_url);return;
 }
 if(data.storageTransferVersion!==2)throw Error('Требуется актуальная версия передачи данных');
 if(data.sessionStorageTransferVersion!==undefined&&data.sessionStorageTransferVersion!==1)throw Error('Неподдерживаемая версия передачи данных вкладки');
 sessionStorageTransferVersion=data.sessionStorageTransferVersion||0;
 if(data.deferredActivationVersion!==undefined&&data.deferredActivationVersion!==1)throw Error('Неподдерживаемая версия запуска серверной сессии');
 deferredActivationVersion=data.deferredActivationVersion||0;
 if(data.committedStorageTransferVersion!==undefined&&data.committedStorageTransferVersion!==1)throw Error('Неподдерживаемая версия журнала передачи');
 committedStorageTransferVersion=data.committedStorageTransferVersion||0;
 if(committedStorageTransferVersion===1){committedRuntime??=await import('/committed-transfer.mjs');committedJournal??=committedRuntime.createCommittedJournal(indexedDB);}
 if(data.transferDirection==='to-local')data=await prepareCommittedReturn(data);
 if(data.resumeViewer){showNative(data.resumeViewer);return}
 const committedReturn=data.transferDirection==='to-local';
 modePolicy?.restrict(data.allowedModes);
 if(!modeAllowed('scramjet'))throw Error('Локальный режим отключён в этом приложении');
 const {url,handoff:available,bootstrap,recent,chrome}=data;
 if(!committedRecovery&&!committedReturn&&!['client','returning'].includes(data.phase)||(data.phase==='returning'&&(!bootstrap||typeof data.returnRevision!=='string')))throw Error('Некорректное состояние передачи браузера');
 canHandoff=available===true;home=url;startPage?.merge(recent);globalThis.DOMBrowserChrome?.restorePreferences(chrome);
 storageScope=data.storageScope;
 if(!validScope(storageScope))throw Error('Некорректная область хранения браузера');
 if(lockedStorageScope!==storageScope)await retainRuntimeLock('storage',storageScope);
 const retired=data.retiredStorageScopes??[];
 if(!Array.isArray(retired)||retired.length>64)throw Error('Invalid retired storage scopes');
 try{
  await rememberRetirements(retired,data.phase==='client');
  if(data.phase==='returning')await rememberRetirements([storageScope]);
 }catch(error){
  // The destination has not started a website or restored data yet. Release
  // only this exact prepared Go lease, and redirect only after confirmation.
  if(data.phase==='returning')return abandonRestore(data);
  throw error;
 }
 const lease=data.phase==='returning'?returnLease(data):null;
 let restorationStarted=false;
 const ready=promise=>lease?lease.wait(promise):promise;
 try{
  if(lease){restoreWork.set(data,{lease,pending:false});await lease.start();}
 for(const b of [domButton,display])if(!canHandoff)b.title='Передача на сервер пока недоступна';
 if(!navigator.serviceWorker)throw Error('Service Worker недоступен в этом браузере');
 if(typeof data.clientAssetVersion!=='string'||!/^[a-f0-9]{64}$/.test(data.clientAssetVersion))throw Error('Некорректная версия браузера');
 const workerURL=new URL('/sw.js?v='+data.clientAssetVersion,location.href).href;
 await ready(navigator.serviceWorker.register(workerURL,{scope:'/',updateViaCache:'none'}));
 await ready(navigator.serviceWorker.ready);
 if(navigator.serviceWorker.controller?.scriptURL!==workerURL)await ready(new Promise((resolve,reject)=>{
  const finish=()=>{if(navigator.serviceWorker.controller?.scriptURL===workerURL){clearTimeout(timer);navigator.serviceWorker.removeEventListener('controllerchange',finish);resolve();}};
  const timer=setTimeout(()=>{navigator.serviceWorker.removeEventListener('controllerchange',finish);reject(Error('Service Worker не обновился'));},20000);
  navigator.serviceWorker.addEventListener('controllerchange',finish);finish();
 }));
 const [codec,{createStorageBridge},{cookiesToStorageState}]=await ready(Promise.all([import('/storage-transfer.js'),import('/storage-bridge.js'),import('/cookie-bridge.mjs')]));
 storageBridge=createStorageBridge(codec);cookieState=cookiesToStorageState;canonicalTabStorage=codec.canonicalSessionStorageTransfer;
 globalThis.DOMBrowserCookieBridge.configure({scope:storageScope});
 controller=new $scramjetController.Controller({serviceworker:navigator.serviceWorker.controller,transport});
 navigator.serviceWorker.addEventListener('message',event=>{
  const prefix=event.data?.dombrowserControllerRevive?.prefix;
  if(event.source!==navigator.serviceWorker.controller||prefix!==new URL(controller.prefix,location.href).pathname)return;
  // The upstream startup guard deliberately ignores generic revive messages
  // for five seconds. An exact route miss is a stronger signal; reconnect
  // this controller and suppress the later generic startup broadcast.
  controller.guardServiceWorkerRevive=true;
  controller.serviceWorkerController=event.source;
  controller.setupMessagePort();
 });
 await ready(controller.wait());storageBridge.configure(controller,storageScope,{infrastructureWorkerURL:workerURL,...(sessionStorageTransferVersion===1?{sessionStorageTransferVersion:1}:{}),...(committedStorageTransferVersion===1?{committedStorageTransferVersion:1}:{})});
 if(committedStorageTransferVersion===1){
  ({pageState}=await import('/page-state.js'));
  const {createCommittedNetworkOwner,createCommittedDOMFence}=await import('/committed-network.mjs');committedDOMFenceFactory=createCommittedDOMFence;
  committedNetworkOwner=createCommittedNetworkOwner({scope:storageScope,prefix:new URL(controller.prefix,location.href).href,applyCookies(payload){
   if(payload.options?.cookieScope!==storageScope)throw Error('Cookie scope mismatch');
   controller.applyCookieSyncEntries(payload.cookies);const persisted=controller.persistCookies();
   void controller.propagateCookieSync(payload.cookies,payload.options).catch(()=>{});return persisted;
  }});DOMBrowserCookieBridge.installCommittedOwner(storageScope,committedNetworkOwner);
 }
 if(committedRecovery){root.inert=true;root.style.pointerEvents='none';await runCommittedTransfer(committedRecovery.operationId,null);return;}
 if(committedReturn){await restoreCommittedReturn();return;}

 if(bootstrap){restorationStarted=true;if(!(await restoreClientState(data,lease)))return;}
 if(data.phase==='client')await confirmRetirements();
 setPhase('client','Клиент управляет браузером');startPage?.configure(go,true);
 const initialURL=!suppliedToken&&!bootstrap&&rememberedURL?rememberedURL:url;
 newTab(initialURL||'');if(!initialURL)startPage?.show();installWebMCP();
 }catch(error){
  await lease?.stop(false);
  if(data.phase==='returning'&&!restorationStarted)return abandonRestore(data);
  throw error;
 }finally{await lease?.stop(false);}
}
setPhase('starting','Подключение…');startPage?.show('Подключение…');
start().catch(e=>{setPhase('failed',e.message);say(e.message,true);startPage?.configure(null,false);startPage?.show(returnSourceSessionId?e.message:'Сессия недоступна. Открой новую ссылку запуска.');});
})();
