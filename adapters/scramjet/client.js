/* Experimental fixture only. The controller is local; no server Chromium
 * runs until the user explicitly transfers ownership. */
const output=document.querySelector('#status'),frameElement=document.querySelector('#page');
const encode=bytes=>{let s='';for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(s)};
const decode=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
let controller,frame,phase='initializing',inFlight=0,fixtureOrigin;
const show=s=>{output.textContent=s;document.body.dataset.phase=phase};
const transport={
 ready:true,async init(){},
 connect(url,protocols,_headers,open,message,close,onerror){
  if(phase!=='client'||url.origin!==fixtureOrigin.replace(/^http/,'ws')){
   queueMicrotask(()=>onerror('Invalid fixture origin'));return [()=>{},()=>{}];
  }
  const ws=new WebSocket(url,protocols);ws.binaryType='arraybuffer';inFlight++;
  ws.onopen=()=>open(ws.protocol,ws.extensions);ws.onmessage=e=>message(e.data);
  ws.onerror=()=>onerror('Fixture connection failed');ws.onclose=e=>{inFlight--;close(e.code,e.reason)};
  return [data=>ws.send(data),(code,reason)=>ws.close(code,reason)];
 },
 async request(url,method,body,headers,signal){
  if(phase!=='client')throw Error('Client no longer owns browser');
  inFlight++;
  try{
   const data=body==null?null:encode(new Uint8Array(await new Response(body).arrayBuffer()));
   const r=await fetch('/transport',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:url.href,method,headers,body:data}),signal});
   if(!r.ok)throw Error('Fixture transport HTTP '+r.status);
   const res=await r.json();
   return {body:decode(res.body).buffer,headers:res.headers,status:res.status,statusText:res.statusText};
  }finally{inFlight--}
 }
};
async function start(){
 fixtureOrigin=(await (await fetch('/config')).json()).origin;
 if(!navigator.serviceWorker)throw Error('Service Worker unavailable in this host');
 await navigator.serviceWorker.register('/sw.js',{scope:'/'});
 await navigator.serviceWorker.ready;
 if(!navigator.serviceWorker.controller)await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Service worker did not take control')),8000);
  navigator.serviceWorker.addEventListener('controllerchange',()=>{clearTimeout(timer);resolve()},{once:true});
 });
 controller=new $scramjetController.Controller({serviceworker:navigator.serviceWorker.controller,transport});
 await controller.wait();
 frame=controller.createFrame(frameElement);
 phase='client';show('Client owns browser');
 frame.go(fixtureOrigin+'/');
}
window.transferClient=async()=>{
 if(phase!=='client'||inFlight)throw Error('Client is busy or no longer owns browser');
 phase='transferring';show('Transferring');
 const raw=frameElement.contentWindow.location.href;
 const encoded=new URL(raw).pathname.slice(frame.prefix.length);
 const url=new URL(decodeURIComponent(encoded));
 if(url.origin!==fixtureOrigin){phase='client';show('Invalid fixture origin');throw Error('Invalid fixture origin')}
 // CookieJar is the original-origin cookie store, not browser-host cookies.
 const cookies=JSON.parse(controller.cookieJar.dump());
 const storage=Object.entries(frameElement.contentWindow.localStorage);
 frameElement.remove(); // Stop the client executor before starting another.
 phase='transferred';show('Client stopped; state exported');
 return {url:url.href,cookies,storage};
};
start().catch(e=>{phase='failed';show(e.message);console.error(e)});
