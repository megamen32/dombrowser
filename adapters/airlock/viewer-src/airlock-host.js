// Same-origin adapter: no extra iframe between Airlock and the replayed site.
(() => {
 let listener,active='',mode='push',source=null,busy=false,started=false,deadline,reconnect;
 const emit=(method,params)=>listener?.({jsonrpc:'2.0',method,params});
 const error=e=>{const el=document.querySelector('#error');if(el)el.textContent=' '+(e?.message||String(e));};
 async function request(body){
  const r=await fetch('/browser/rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!r.ok)throw Error('Airlock HTTP '+r.status);
  const data=await r.json();if(data.isError)throw Error(data.content?.[0]?.text||'DOMBrowser недоступен');return data;
 }
 function update(data){
  const id=data?.structuredContent?.session_id;
  if(id&&id!==active){active=id;emit('ui/notifications/tool-result',data);}
 }
 function transport(next){if(mode!==next){mode=next;emit('dom-browser/transport',{mode});}}
 async function ensure(){if(busy)return;busy=true;try{update(await request({kind:'ensure'}));}catch(e){error(e);}finally{busy=false;}}
 function stop(){source?.close();source=null;clearTimeout(deadline);clearTimeout(reconnect);}
 function fallback(){stop();transport('poll');void ensure();reconnect=setTimeout(startStream,6000);}
 function startStream(){
  if(!started||source||document.hidden)return;
  clearTimeout(reconnect);
  const s=new EventSource('/browser/events');source=s;
  deadline=setTimeout(()=>{if(source===s)fallback();},8000);
  s.addEventListener('session',event=>{
   if(source!==s)return;try{clearTimeout(deadline);transport('push');update(JSON.parse(event.data));}catch(e){error(e);}
  });
  s.addEventListener('mirror',event=>{
   if(source!==s)return;try{const batch=JSON.parse(event.data);if(batch.session_id===active)emit('dom-browser/batch',batch);}catch(e){error(e);}
  });
  s.addEventListener('browser-error',event=>{
   if(source!==s)return;try{error(JSON.parse(event.data).message);}catch{}fallback();
  });
  s.onerror=()=>{if(source===s){clearTimeout(deadline);deadline=setTimeout(()=>{if(source===s)fallback();},3000);}};
 }
 window.DOMBrowserTransport=Object.freeze({
  subscribe(fn){listener=fn;},
  async call(name,args){const result=await request({kind:'tool',name,arguments:args});update(result);return result;},
  start(){if(started)return;started=true;startStream();}
 });
 setInterval(async()=>{
  if(!started||mode!=='poll'||busy||document.hidden)return;
  try{const r=await request({kind:'current'});if(r.structuredContent?.session_id)update(r);else{active='';void ensure();}}catch{}
 },1400);
 document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();else startStream();});
 window.addEventListener('pagehide',stop);
})();