// The local browser executes the site. No server Chromium until handoff.
(()=>{
const status=document.querySelector('#state'),error=document.querySelector('#error'),foot=document.querySelector('.foot'),root=document.querySelector('#surface'),address=document.querySelector('#address'),display=document.querySelector('#display'),tabbar=document.querySelector('#tabbar'),select=document.querySelector('#tabs');
const menu=document.createElement('div');menu.id='mode-menu';menu.hidden=true;menu.setAttribute('role','menu');menu.setAttribute('aria-label','Режим браузера');
for(const [mode,label] of [['scramjet','Scramjet'],['dom','DOM'],['pixels','Экран']]){
 const b=document.createElement('button');b.type='button';b.dataset.mode=mode;b.setAttribute('role','menuitemradio');b.setAttribute('aria-checked',String(mode==='scramjet'));b.textContent=label;b.disabled=mode!=='scramjet';menu.append(b);
}
const hint=document.createElement('small');hint.textContent='Передача на сервер пока недоступна';menu.append(hint);document.body.append(menu);
display.title='Scramjet / DOM / Экран';display.setAttribute('aria-label','Режим браузера: Scramjet');display.setAttribute('aria-haspopup','menu');display.setAttribute('aria-expanded','false');display.setAttribute('aria-pressed','true');
const token=decodeURIComponent(location.hash.slice(1));history.replaceState(null,'',location.pathname);
let controller,active,home,phase='starting',inFlight=0,writes=0,canHandoff=false,instance=crypto.randomUUID(),nextTab=0;
const tabs=[];
const say=(message,failed=false,hide=false)=>{status.textContent=failed?'':message;error.textContent=failed?message:'';foot.hidden=hide&&!failed;document.body.dataset.phase=phase};
const setPhase=(next,message)=>{phase=next;display.disabled=next!=='client';display.setAttribute('aria-busy',String(next==='transferring'));say(message)};
function toggleMenu(show=menu.hidden){menu.hidden=!show;display.setAttribute('aria-expanded',String(show));}
display.onclick=()=>toggleMenu();
document.addEventListener('pointerdown',e=>{if(!menu.hidden&&!menu.contains(e.target)&&!display.contains(e.target))toggleMenu(false)});
document.addEventListener('keydown',e=>{if(e.key==='Escape')toggleMenu(false)});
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
function refreshTab(tab){
 try{tab.url=currentURL(tab).href;tab.title=tab.element.contentDocument?.title||tab.url;if(tab===active){if(document.activeElement!==address)address.value=tab.url;say('Клиент управляет: '+new URL(tab.url).hostname,false,true)}}catch{}
 updateTabs();
}
function selectTab(tab){
 if(!tab||!tabs.includes(tab))return;
 active=tab;
 for(const t of tabs){t.element.hidden=t!==tab;if(t===tab)t.element.id='page';else t.element.removeAttribute('id')}
 address.value=tab.url||'';updateTabs();
 if(!tab.url)address.focus();
}
function newTab(url=''){
 if(tabs.length>=8)return;
 const element=document.createElement('iframe');element.title='Client-first browser';root.append(element);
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
select.onchange=()=>selectTab(tabs.find(t=>t.id===select.value));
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
 try{const u=new URL(/^https?:\/\//i.test(raw.trim())?raw.trim():'https://'+raw.trim());if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Нужен HTTP(S) URL');address.value=u.href;active.url=u.href;active.title='';active.frame.go(u.href);updateTabs();say('Открываю '+u.hostname+'…')}
 catch(e){say(e.message,true)}
}
document.querySelector('#nav').onsubmit=e=>{e.preventDefault();go(address.value)};
document.querySelector('#demo').onclick=()=>go(home);
document.querySelector('#demo').title='Начальная страница';
document.querySelector('#demo').setAttribute('aria-label','Начальная страница');
for(const name of ['back','forward','reload'])document.querySelector('#'+name).onclick=()=>{if(phase==='client'&&active?.url)active.frame[name]()};
async function transfer(mode){
 if(phase!=='client'||!canHandoff)return;
 if(tabs.length!==1){say('Перед передачей оставь одну активную вкладку.',true);return}
 if(writes>0){say('Дождись завершения отправки данных и повтори передачу.',true);return}
 let state;
 try{
  const url=currentURL(),cookies=JSON.parse(controller.cookieJar.dump()),storage=Object.entries(active.element.contentWindow.localStorage);
  state={url:url.href,cookies,storage,mode};
 }catch(e){say(e.message,true);return}
 toggleMenu(false);setPhase('transferring','Передаю управление серверу…');
 // Remove the local executor before starting the server-side one.
 for(const tab of tabs)tab.element.remove();
 try{
  const r=await api('/handoff',state);
  const data=await r.json();location.replace(data.viewer_url);
 }catch(e){setPhase('failed','Передача не завершена');say(e.message+'. Открой исходную ссылку заново.',true)}
}
menu.addEventListener('click',e=>{const mode=e.target.closest('button')?.dataset.mode;if(mode==='scramjet')toggleMenu(false);else if(mode)void transfer(mode)});
async function start(){
 if(!token)throw Error('Открой персональную ссылку запуска, а не только адрес домена.');
 const {url,handoff:available}=await (await api('/hello')).json();canHandoff=available===true;home=url;
 for(const b of menu.querySelectorAll('button[data-mode]'))b.disabled=b.dataset.mode!=='scramjet'&&!canHandoff;
 hint.hidden=canHandoff;
 if(!navigator.serviceWorker)throw Error('Service Worker недоступен в этом браузере');
 await navigator.serviceWorker.register('/sw.js',{scope:'/'});
 await navigator.serviceWorker.ready;
 if(!navigator.serviceWorker.controller)await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Service Worker не подключился')),10000);
  navigator.serviceWorker.addEventListener('controllerchange',()=>{clearTimeout(timer);resolve()},{once:true});
 });
 controller=new $scramjetController.Controller({serviceworker:navigator.serviceWorker.controller,transport});
 await controller.wait();controller.cookieJar.clear();await controller.persistCookies();
 setPhase('client','Клиент управляет браузером');newTab(url);
}
start().catch(e=>{setPhase('failed',e.message);say(e.message,true)});
})();
