// Standalone live viewer transport: the page at /view reads its capability
// token from the URL fragment (never sent to the server in a request line),
// pushes the mirror over SSE and falls back to polling the same RPC.
(() => {
 let token=decodeURIComponent(location.hash.slice(1));
 if(document.body.hasAttribute('data-three-modes'))try{
  if(token)sessionStorage.setItem('dombrowser:view-token',token);
  else token=sessionStorage.getItem('dombrowser:view-token')||'';
 }catch{}
 history.replaceState(null,'',location.pathname);
 let listener,session='',mode='push',stream=null,retry,started=false,wsDisabled=false;
 const emit=(method,params)=>listener?.({jsonrpc:'2.0',method,params});
 const error=e=>{const el=document.querySelector('#error');if(el)el.textContent=' '+(e?.message||String(e));};
 const headers={'Content-Type':'application/json','Authorization':'View '+token};
 async function request(path,body,signal){
  const r=await fetch(path,{method:'POST',headers,body:JSON.stringify(body),signal,cache:'no-store'});
  if(r.status===401)throw Error('Ссылка просмотра недействительна или истекла');
  if(!r.ok)throw Error('HTTP '+r.status);
  return r;
 }
 function transport(next){if(mode!==next){mode=next;emit('dom-browser/transport',{mode});}}
 function receive(event,value){
  if(event==='mirror'&&value.session_id===session)emit('dom-browser/batch',value);
  else if(event==='browser-error')error(value.message);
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
  const url=hello.structuredContent?.return_url;
  if(!url)return false;
  stop();location.replace(url);return true;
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
   if(stream===ctl){stream=null;transport('poll');if(!document.hidden)retry=setTimeout(startStream,3000);}
  }
 }
 function stop(){clearTimeout(retry);const s=stream;stream=null;s?.abort();}
 window.DOMBrowserTransport=Object.freeze({
  subscribe(fn){listener=fn;},
  async call(name,args){return (await request('/view-api/rpc',{name,arguments:args})).json();},
  async returnClient(){
   const send=async(discardUnsupportedStorage=false)=>{
    const payload={recent:globalThis.DOMBrowserHome?.entries()||[],chrome:globalThis.DOMBrowserChrome?.preferences()};
    if(discardUnsupportedStorage)payload.discardUnsupportedStorage=true;
    const r=await fetch('/view-api/return-client',{method:'POST',headers,body:JSON.stringify(payload),cache:'no-store'});
    return {r,result:await r.json()};
   };
   let {r,result}=await send();
   if(r.status===409&&result.code==='unsupported_client_storage'){
    const accepted=window.confirm('Часть данных этого сайта (IndexedDB и изолированные cookies) не переносится в локальный режим. Перейти без этих данных? Может потребоваться повторный вход. При успешном переходе серверная сессия закрывается. Отмена остановит переключение.');
    if(!accepted)throw Error('Переход отменён.');
    ({r,result}=await send(true));
   }
   if(!r.ok||!result.viewer_url)throw Error(result.error||'Не удалось передать управление');
   stop();return result;
  },
  start(){if(!started){started=true;void boot()}},
 });
 async function boot(){
  try{
   const hello=await (await request('/view-api/hello',{})).json();
   if(resumeLocal(hello))return;
   if(hello.isError)throw Error(hello.content?.[0]?.text||'Сессия браузера недоступна');
   session=hello.structuredContent.session_id;
   if(hello.structuredContent.mode==='watch')document.body.dataset.readonly='';
   emit('ui/notifications/tool-result',hello);
   void startStream();
  }catch(e){error(e);const home=globalThis.DOMBrowserHome;home?.configure(null,false);home?.show('Сессия недоступна. Открой новую ссылку запуска.');}
 }
 document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();else void startStream();});
 window.addEventListener('pagehide',stop);
})();
