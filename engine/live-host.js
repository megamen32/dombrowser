// Standalone live viewer transport. Public deployments create the browser
// session automatically from the canonical root; capabilities stay internal.
// The mirror uses WebSocket/SSE and falls back to polling the same RPC.
(() => {
 const canonicalEntry=document.body.dataset.canonicalEntry||location.pathname;
 const bootstrap=globalThis.DOMBrowserBootstrap||{},embed=globalThis.DOMBrowserEmbed;
 const key=name=>embed?.key(name)||name,viewKey=key('dombrowser:view-token'),launcherKey=key('dombrowser:launcher-grant');
 const entry=embed?.withScope(canonicalEntry,false)||canonicalEntry;
 const publicLaunch=bootstrap.publicLaunch===true;
 const [raw,encodedHome]=location.hash.slice(1).split('&home=');
 let fragment='';try{fragment=decodeURIComponent(raw);}catch{}
 const launcherFragment=fragment.startsWith('launcher=');
 let grant=launcherFragment?fragment.slice('launcher='.length):'',grantRetained=!launcherFragment;
 try{
  if(grant){localStorage.setItem(launcherKey,grant);grantRetained=localStorage.getItem(launcherKey)===grant;}
  else grant=localStorage.getItem(launcherKey)||'';
 }catch{}
 let token=launcherFragment?'':fragment,tokenRetained=!token;
 try{
  if(token){sessionStorage.setItem(viewKey,token);tokenRetained=sessionStorage.getItem(viewKey)===token;}
  else{token=sessionStorage.getItem(viewKey)||'';tokenRetained=true;}
 }catch{}
 const homeKey='dombrowser:integration-home';
 let homeURL='';
 if(window.parent&&window.parent!==window&&token&&!launcherFragment){
  try{
   const url=new URL(fragment?decodeURIComponent((encodedHome||'').replace(/\+/g,' ')):sessionStorage.getItem(homeKey));
   if(url.protocol==='https:'&&!url.username&&!url.password)homeURL=url.href;
  }catch{}
 }
 if(fragment)try{if(homeURL)sessionStorage.setItem(homeKey,homeURL);else sessionStorage.removeItem(homeKey)}catch{tokenRetained=false}
 if(tokenRetained&&grantRetained)history.replaceState(null,'',entry);
 let listener,session='',mode='push',stream=null,retry,started=false,wsDisabled=false,launchVisible=false,launchPromise=null,entryMessage='',queuedURL='';
 const emit=(method,params)=>listener?.({jsonrpc:'2.0',method,params});
 const error=e=>{const el=document.querySelector('#error');if(el)el.textContent=' '+(e?.message||String(e));};
 const viewHeaders=()=>({'Content-Type':'application/json','Authorization':'View '+token});
 function showLauncher(message){
  launchVisible=true;
  entryMessage=message||'Введи адрес или выбери сайт, чтобы начать серверный сеанс.';
  const home=globalThis.DOMBrowserHome;
  home?.configure(url=>{void launch(url);},!!grant||publicLaunch);
  home?.show(entryMessage);
  const address=document.querySelector('#address');
  if(address){address.disabled=false;if(address.value==='about:blank')address.value='';}
  const button=document.querySelector('#start-session');
  if(button){
   if(!button.dataset.launchBound){button.dataset.launchBound='1';button.addEventListener('click',()=>{void launch(address?.value);});}
   button.hidden=!!launchPromise||(!grant&&!publicLaunch);button.disabled=!!launchPromise;
  }
  const state=document.querySelector('#state');if(state)state.textContent=launchPromise?'Запуск…':grant||publicLaunch?'Готов к запуску':'Запуск недоступен';
 }
 function unavailable(message){
  stop();session='';
  embed?.fail();
  emit('dom-browser/session-unavailable',{});
  showLauncher(message||'Сеанс завершён. Можно начать новый по адресу в строке браузера.');
 }
 async function request(path,body,signal){
  const usedToken=token;
  const send=path==='/view-api/hello'&&!signal?launchRequest:fetch;
  const r=await send(path,{method:'POST',headers:viewHeaders(),body:JSON.stringify(body),signal,cache:'no-store'});
  if([401,404,410].includes(r.status)){
   if(usedToken===token)unavailable('Сеанс завершён или ссылка просмотра истекла. Начни новый сеанс.');
   throw Error('Ссылка просмотра недействительна или истекла');
  }
  if(!r.ok)throw Error('HTTP '+r.status);
  return r;
 }
 const retryDelay=(status,attempt)=>[409,502,503,504].includes(status)?[600,1800][attempt]:undefined;
 async function launchRequest(path,options){
  for(let attempt=0;;attempt++){
   let response;
   try{response=await fetch(path,options);}
   catch(e){if(e.name!=='TypeError'||options.signal?.aborted||attempt>=2)throw e;}
   const delay=retryDelay(response?.status??503,attempt);
   if(!delay)return response;
   if(path!=='/view-api/hello')showLauncher('Подключаемся к браузеру…');
   await new Promise(resolve=>setTimeout(resolve,delay));
   options.signal?.throwIfAborted();
  }
 }
 async function ensureGrant(signal,renew=false){
  if(renew){grant='';try{localStorage.removeItem(launcherKey);}catch{}}
  if(grant)return;
  const r=await launchRequest('/view-api/launcher',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',signal,cache:'no-store'});
  const result=await r.json();
  if(!r.ok)throw Error('Сервер запуска временно недоступен. Повтори попытку.');
  if(typeof result.launcher_token!=='string'||!result.launcher_token||result.launcher_token.length>8192||/\s/.test(result.launcher_token))throw Error('Не удалось подготовить запуск браузера. Повтори попытку.');
  grant=result.launcher_token;grantRetained=false;
  try{localStorage.setItem(launcherKey,grant);grantRetained=localStorage.getItem(launcherKey)===grant;}catch{}
 }
 function launch(rawURL){
  if(rawURL?.trim()){
   try{queuedURL=globalThis.DOMBrowserHome?.address(rawURL.trim())||rawURL.trim();}
   catch{showLauncher('Проверь адрес сайта');return Promise.resolve();}
   const address=document.querySelector('#address');if(address)address.value=queuedURL;
  }
  if(launchPromise)return launchPromise;
  if(!grant&&!publicLaunch){showLauncher('Запуск браузера сейчас недоступен в этом приложении.');return Promise.resolve();}
  const ctl=new AbortController(),deadline=setTimeout(()=>ctl.abort(),30000);
  launchPromise=(async()=>{
   try{
    await ensureGrant(ctl.signal);
    // Admission must not depend on the destination site's DNS or availability.
    const start=()=>launchRequest('/view-api/start',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Launch '+grant},body:JSON.stringify({url:''}),signal:ctl.signal,cache:'no-store'});
    let r=await start(),result=await r.json();
    // A rejected grant never allocated a session. Renew it once on public entry;
    // uncertain allocation outcomes keep their original durable identity.
    if(r.status===401&&publicLaunch){await ensureGrant(ctl.signal,true);r=await start();result=await r.json();}
    if(!r.ok){
     const messages={401:'Не удалось подтвердить запуск браузера. Повтори попытку.',403:'Запрошенный режим отключён в приложении.',409:'Запуск ещё не подтверждён. Повтори попытку: будет проверен тот же сеанс.',503:'Сервер запуска временно недоступен. Повтори попытку.'};
     throw Error(messages[r.status]||result.error||'Не удалось начать сеанс');
    }
    const url=new URL(result.url,location.href);
    if(url.origin!==location.origin||url.pathname!==canonicalEntry||url.search||!url.hash||url.hash.startsWith('#launcher='))throw Error('Получена неверная ссылка просмотра');
    const next=decodeURIComponent(url.hash.slice(1));if(!next||/\s/.test(next))throw Error('Получена неверная ссылка просмотра');
    stop();token=next;let retained=false;
    try{sessionStorage.setItem(viewKey,token);retained=sessionStorage.getItem(viewKey)===token;}catch{}
    if(!launcherFragment||grantRetained)history.replaceState(null,'',entry+(retained?'':'#'+encodeURIComponent(token)));
    wsDisabled=false;
    await connect();
    while(queuedURL){
     const requestedURL=queuedURL;queuedURL='';
     try{
      const navigation=await (await request('/view-api/rpc',{name:'browser_action',arguments:{session_id:session,action:'navigate',url:requestedURL}})).json();
      if(navigation.isError)throw Error(navigation.content?.[0]?.text||'Не удалось открыть страницу');
     }catch(e){error(e);if(session)globalThis.DOMBrowserHome?.show('Не удалось открыть сайт. Введи другой адрес или повтори попытку.');}
    }
   }catch(e){unavailable(e.name==='AbortError'?'Запуск ещё не подтверждён. Повтори попытку: будет проверен тот же сеанс.':e.message);}
   finally{clearTimeout(deadline);launchPromise=null;if(launchVisible)showLauncher(entryMessage);}
  })();
  showLauncher('Запускаем серверный браузер…');
  return launchPromise;
 }
 document.querySelector('#nav')?.addEventListener('submit',e=>{
  if(!launchVisible)return;e.preventDefault();e.stopImmediatePropagation();void launch(document.querySelector('#address')?.value);
 },true);
 function transport(next){if(mode!==next){mode=next;globalThis.DOMBrowserDebug?.log('transport '+next);emit('dom-browser/transport',{mode});}}
 function receive(event,value){
  if(event==='mirror'&&value.session_id===session)emit('dom-browser/batch',value);
  else if(event==='browser-error'){globalThis.DOMBrowserDebug?.log('server stream error');error(value.message)}
 }
 function decodeBinary(buffer){
  if(buffer.byteLength<4)throw Error('Invalid viewer frame');
  const size=new DataView(buffer).getUint32(0);
  if(size>buffer.byteLength-4||size>16000000)throw Error('Invalid viewer header');
  const message=JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,4,size)));
  let offset=4+size;
  for(const region of message.value?.pixels?.regions||[]){
   const n=region.jpeg_size;
   if(!Number.isSafeInteger(n)||n<1||n>buffer.byteLength-offset)throw Error('Invalid JPEG region');
   region.jpegBytes=new Uint8Array(buffer,offset,n);delete region.jpeg_size;offset+=n;
  }
  if(offset!==buffer.byteLength)throw Error('Unexpected viewer payload');
  return message;
 }
 function socketStream(signal){
  return new Promise(resolve=>{
   if(signal.aborted)return resolve();
   const url=new URL('/view-api/ws',location.href);url.protocol=url.protocol==='https:'?'wss:':'ws:';
   const ws=new WebSocket(url,['dombrowser-v1','view.'+token]);ws.binaryType='arraybuffer';
   let settled=false;
   const finish=()=>{
    if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',finish);
    ws.onopen=ws.onmessage=ws.onclose=ws.onerror=null;
    if(ws.readyState<2)try{ws.close();}catch{}
    resolve();
   };
   const timer=setTimeout(finish,3000);
   signal.addEventListener('abort',finish,{once:true});
   ws.onopen=()=>{clearTimeout(timer);transport('push');};
   ws.onmessage=e=>{try{const m=typeof e.data==='string'?JSON.parse(e.data):decodeBinary(e.data);receive(m.event,m.value);}catch{finish();}};
   ws.onclose=ws.onerror=finish;
  });
 }
 function resumeLocal(hello){
  globalThis.DOMBrowserModes?.restrict(hello.structuredContent?.allowedModes);
  const url=hello.structuredContent?.return_url;
  if(!url)return false;
  if(globalThis.DOMBrowserModes?.allows('scramjet')===false)throw Error('Локальный режим отключён в этом приложении');
  globalThis.DOMBrowserChrome?.workspace?.saveSwitch();
  stop();location.replace(embed?.withScope(url)||url);return true;
 }
 async function startStream(){
  if(!session||stream||document.hidden)return;
  const ctl=new AbortController();stream=ctl;
  try{
   if(document.body.hasAttribute('data-three-modes')){
    const hello=await (await request('/view-api/hello',{},ctl.signal)).json();
    if(resumeLocal(hello))return;
    if(hello.isError)throw Error(hello.content?.[0]?.text||'Сессия браузера недоступна');
   }
   if(!wsDisabled&&typeof WebSocket==='function'){
    try{await socketStream(ctl.signal);}catch{}
    if(ctl.signal.aborted)return;
    wsDisabled=true;
   }
   const r=await request('/view-api/events',{},ctl.signal);
   const reader=r.body.pipeThrough(new TextDecoderStream()).getReader();
   transport('push');
   let buf='';
   for(;;){
    const {value,done}=await reader.read();if(done)break;
    buf+=value;let cut;
    while((cut=buf.indexOf('\n\n'))>=0){
     const block=buf.slice(0,cut);buf=buf.slice(cut+2);
     const event=/^event: (.*)$/m.exec(block)?.[1],data=/^data: (.*)$/m.exec(block)?.[1];
     if(!data)continue;
     const value=JSON.parse(data);
     receive(event,value);
    }
   }
  }catch(e){if(!ctl.signal.aborted)error(e);}
  finally{
   if(stream===ctl){stream=null;transport('poll');if(session&&!launchVisible&&!document.hidden)retry=setTimeout(startStream,3000);}
  }
 }
 function stop(){clearTimeout(retry);const s=stream;stream=null;s?.abort();}
 window.DOMBrowserTransport=Object.freeze({
  subscribe(fn){listener=fn;},
  async workspace(body,signal){return (await request('/view-api/workspace',body,signal)).json()},
  async call(name,args,signal){return (await request('/view-api/rpc',{name,arguments:args},signal)).json();},
  async returnClient(){
   if(globalThis.DOMBrowserModes?.allows('scramjet')===false)throw Error('Локальный режим отключён в этом приложении');
   const payload={recent:globalThis.DOMBrowserHome?.entries()||[],chrome:globalThis.DOMBrowserChrome?.preferences()};
   const r=await fetch('/view-api/return-client',{method:'POST',headers:viewHeaders(),body:JSON.stringify(payload),cache:'no-store'});
   const result=await r.json();
   if(!r.ok||!result.viewer_url)throw Error(result.error||'Не удалось передать управление');
   stop();return result;
  },
  homeURL,
  start(){if(!started){started=true;void boot()}},
 });
 async function connect(){
   const hello=await (await request('/view-api/hello',{})).json();
   if(resumeLocal(hello))return;
   if(hello.isError)throw Error(hello.content?.[0]?.text||'Сессия браузера недоступна');
   session=hello.structuredContent.session_id;
   if(!session)throw Error('Сессия браузера недоступна');
   launchVisible=false;const launchButton=document.querySelector('#start-session');if(launchButton)launchButton.hidden=true;
   if(hello.structuredContent.mode==='watch')document.body.dataset.readonly='';
   else delete document.body.dataset.readonly;
   const err=document.querySelector('#error');if(err)err.textContent='';
   const home=globalThis.DOMBrowserHome,address=document.querySelector('#address'),search=document.querySelector('#home-search');
   const keepHome=hello.structuredContent.url==='about:blank'&&!queuedURL;
   const addressDraft=address?.value,searchDraft=search?.value;
   const focused=document.activeElement,selection=focused===address||focused===search?[focused.selectionStart,focused.selectionEnd]:null;
   emit('ui/notifications/tool-result',hello);
   if(keepHome){
    home?.show();if(address)address.value=addressDraft||'';if(search)search.value=searchDraft||'';
    if(selection){focused.focus({preventScroll:true});if(selection.every(Number.isInteger))focused.setSelectionRange(...selection);}
   }
   if(hello.structuredContent.return_error)error(hello.structuredContent.return_error);
   void startStream();
 }
 async function boot(){
  if(token){try{await connect();return;}catch(e){error(e);}}
  if(grant||publicLaunch){await launch('');return;}
  unavailable('Запуск браузера сейчас недоступен в этом приложении.');
 }
 document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();else void startStream();});
 window.addEventListener('pagehide',stop);
})();
