// The local browser executes the site. No server Chromium until handoff.
(()=>{
const status=document.querySelector('#status'),surface=document.querySelector('#page'),address=document.querySelector('#url'),handoff=document.querySelector('#handoff');
const token=decodeURIComponent(location.hash.slice(1));history.replaceState(null,'',location.pathname);
let controller,frame,phase='starting',inFlight=0,writes=0,canHandoff=false,instance=crypto.randomUUID();
const say=(message,error=false)=>{status.textContent=message;status.classList.toggle('error',error);document.body.dataset.phase=phase};
const setPhase=(next,message)=>{phase=next;handoff.disabled=next!=='client'||!canHandoff;say(message)};
const encode=bytes=>{let s='';for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(s)};
const decode=s=>JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s),c=>c.charCodeAt(0))));
const headers={'Content-Type':'application/json','Authorization':'Client '+token,'X-Client-Instance':instance};
async function api(path,data={},signal){
 const r=await fetch(path,{method:'POST',headers,body:JSON.stringify(data),signal,cache:'no-store'});
 if(!r.ok){const message=await r.json().catch(()=>({}));throw Error(message.error||'HTTP '+r.status)}
 return r;
}
function currentURL(){
 const raw=new URL(surface.contentWindow.location.href);
 const prefix=new URL(frame.prefix,location.href).pathname;
 if(raw.origin!==location.origin||!raw.pathname.startsWith(prefix))throw Error('Страница ещё не готова');
 const url=new URL(decodeURIComponent(raw.pathname.slice(prefix.length)));
 if(!['http:','https:'].includes(url.protocol))throw Error('Неподдерживаемый URL');
 if(raw.hash)url.hash=raw.hash;
 return url;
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
 if(phase!=='client')return;
 try{const u=new URL(raw);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Нужен HTTP(S) URL');address.value=u.href;frame.go(u.href);say('Открываю '+u.hostname+'…')}
 catch(e){say(e.message,true)}
}
document.querySelector('#navigation').onsubmit=e=>{e.preventDefault();go(address.value)};
for(const name of ['back','forward','reload'])document.querySelector('#'+name).onclick=()=>{if(phase==='client')frame[name]()};
surface.addEventListener('load',()=>{if(phase==='client')try{const u=currentURL();address.value=u.href;say('Клиент управляет: '+u.hostname)}catch{}});
handoff.onclick=async()=>{
 if(phase!=='client')return;
 if(writes>0){say('Дождись завершения отправки данных и повтори передачу.',true);return}
 let state;
 try{
  const url=currentURL(),cookies=JSON.parse(controller.cookieJar.dump()),storage=Object.entries(surface.contentWindow.localStorage);
  state={url:url.href,cookies,storage};
 }catch(e){say(e.message,true);return}
 setPhase('transferring','Передаю управление серверу…');
 // Remove the client executor before the server starts another browser.
 surface.remove();
 try{
  const r=await api('/handoff',state);
  const data=await r.json();location.replace(data.viewer_url);
 }catch(e){setPhase('failed','Передача не завершена: '+e.message+'. Открой исходную ссылку заново.')}
};
async function start(){
 if(!token)throw Error('Открой персональную ссылку запуска, а не только адрес домена.');
 const {url,handoff:available}=await (await api('/hello')).json();canHandoff=available===true;
 if(!canHandoff)handoff.title='Передача на сервер пока недоступна';
 if(!navigator.serviceWorker)throw Error('Service Worker недоступен в этом браузере');
 await navigator.serviceWorker.register('/sw.js',{scope:'/'});
 await navigator.serviceWorker.ready;
 if(!navigator.serviceWorker.controller)await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Service Worker не подключился')),10000);
  navigator.serviceWorker.addEventListener('controllerchange',()=>{clearTimeout(timer);resolve()},{once:true});
 });
 controller=new $scramjetController.Controller({serviceworker:navigator.serviceWorker.controller,transport});
 await controller.wait();controller.cookieJar.clear();await controller.persistCookies();
 frame=controller.createFrame(surface);
 setPhase('client','Клиент управляет браузером');go(url);
}
start().catch(e=>{setPhase('failed',e.message);status.classList.add('error')});
})();
