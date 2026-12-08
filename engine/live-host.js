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
 let listener,session='',mode='push',stream=null,retry,started=false;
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
 async function startStream(){
  if(!session||stream||document.hidden)return;
  const ctl=new AbortController();stream=ctl;
  try{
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
     if(event==='mirror'&&value.session_id===session)emit('dom-browser/batch',value);
     else if(event==='browser-error')error(value.message);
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
   const r=await fetch('/view-api/return-client',{method:'POST',headers,body:JSON.stringify({recent:globalThis.DOMBrowserHome?.entries()||[],chrome:globalThis.DOMBrowserChrome?.preferences()}),cache:'no-store'});
   const result=await r.json();
   if(!r.ok||!result.viewer_url)throw Error(result.error||'Не удалось передать управление');
   stop();return result;
  },
  start(){if(!started){started=true;void boot()}},
 });
 async function boot(){
  try{
   const hello=await (await request('/view-api/hello',{})).json();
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
