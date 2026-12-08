'use strict';
const $=id=>document.getElementById(id);
let tabs=[],active='',mode='dom',player=null,gen=0,cursor=0,epoch=0,frameURL='',ready=false,queue=Promise.resolve(),stopped=false,scale=1,socket=null,transport='HTTP',publicMode=false;
function status(s){$('status').textContent=s}
async function request(path,data){
 const r=await fetch(path,data===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json','X-DOMBrowser-Stage':'1'},body:JSON.stringify(data)});
 if(!r.ok){let msg='HTTP '+r.status;try{msg=(await r.json()).error||msg}catch{};throw Error(msg)}
 return r;
}
async function action(kind,more={}){return (await request('/api/action',{kind,tab:active,...more})).json()}
function send(kind,more={}){
 const id=active;
 queue=queue.then(()=>request('/api/action',{kind,tab:id,...more})).catch(e=>status(e.message));
 return queue;
}
function clear(){
 epoch++;gen=0;cursor=0;ready=false;
 if(socket){const old=socket;socket=null;old.close()}
 if(player){player.destroy();player=null}
 $('replay').replaceChildren();$('frame').hidden=true;$('placeholder').hidden=false;
 if(frameURL){URL.revokeObjectURL(frameURL);frameURL=''}
}
function switchTab(id){
 if(!id)return;
 active=id;clear();
 $('tabs').replaceChildren(...tabs.map((tab,i)=>{
  const b=document.createElement('button');b.textContent='Вкладка '+(i+1);b.classList.toggle('selected',tab===active);b.onclick=()=>switchTab(tab);return b
 }));
 $('close').disabled=tabs.length<2;$('new').disabled=tabs.length>=3;
 connect(epoch);
}
function fit(){scale=Math.min(1,$('viewport').clientWidth/920);$('surface').style.transform='scale('+scale+')';$('viewport').style.height=Math.round(650*scale)+'px'}
new ResizeObserver(fit).observe($('viewport'));fit();
function state(v){
 tabs=v.tabs;publicMode=Boolean(v.public);
 if(publicMode)mode='jpeg';
 $('dom').disabled=publicMode;$('next').disabled=publicMode;
 $('dom').classList.toggle('selected',mode==='dom');$('jpeg').classList.toggle('selected',mode==='jpeg');
 if(v.url)$('address').value=v.url;
 switchTab(v.active)
}
async function open(url,replace=false){
 stopped=false;$('restart').hidden=true;status('Подключение…');
 try{state(await (await request('/api/open',url?{url,replace}:{})).json())}catch(e){status(e.message);$('restart').hidden=false}
}
function selectMode(m){
 if(publicMode&&m==='dom')return;
 mode=m;$('dom').classList.toggle('selected',m==='dom');$('jpeg').classList.toggle('selected',m==='jpeg');
 clear();if(active&&!stopped)connect(epoch)
}
function applyJPEG(blob,ms){
 const old=frameURL;frameURL=URL.createObjectURL(blob);
 $('frame').src=frameURL;$('frame').hidden=false;$('replay').hidden=true;
 if(old)URL.revokeObjectURL(old);ready=true;$('placeholder').hidden=true;
 $('stats').textContent=transport+' · '+Math.round(blob.size/1024)+' KiB JPEG'+(ms===undefined?'':' · '+ms+' ms');
 status('Go · JPEG · '+transport);
}
function applyDOM(b,ms){
 $('replay').hidden=false;$('frame').hidden=true;
 if(b.ready){
  if(!player||b.reset||gen!==b.generation){
   if(player)player.destroy();$('replay').replaceChildren();ready=false;
   player=new rrweb.Replayer([],{root:$('replay'),liveMode:true,useVirtualDom:false,mouseTail:false,triggerFocus:false,showWarning:false});
   const current=player;player.on('fullsnapshot-rebuilded',()=>{if(current!==player)return;ready=true;$('placeholder').hidden=true;status('Go · DOM · '+transport)});
   player.startLive(Date.now());
  }
  for(const ev of b.events){if(ev.type===4&&ev.data?.href)$('address').value=ev.data.href;player.addEvent(ev)}
  $('stats').textContent=transport+' · rrweb · '+b.cursor+' events'+(ms===undefined?'':' · '+ms+' ms');
 }else{$('placeholder').hidden=false;ready=false}
 gen=b.generation;cursor=b.cursor;
 if(ready)status('Go · DOM · '+transport);
}
function connect(e){
 if(e!==epoch||stopped||!active)return;
 const url=new URL('/api/ws',location.href);url.protocol=url.protocol==='https:'?'wss:':'ws:';
 url.searchParams.set('tab',active);url.searchParams.set('mode',mode);
 transport='WS';
 let ws;
 try{ws=new WebSocket(url,'dombrowser-v1')}catch{transport='HTTP';poll(e);return}
 socket=ws;ws.binaryType='arraybuffer';
 const timer=setTimeout(()=>{if(ws.readyState!==WebSocket.OPEN)ws.close()},5000);
 ws.onopen=()=>{clearTimeout(timer);if(e===epoch)status('Go · WebSocket')};
 ws.onmessage=({data})=>{
  if(e!==epoch||socket!==ws)return;
  try{
   if(typeof data==='string'){
    const msg=JSON.parse(data);
    if(msg.event==='mirror'&&mode==='dom')applyDOM(msg.value);
   }else if(mode==='jpeg'){
    const v=new DataView(data);if(v.byteLength<4)throw Error('short frame');
    const n=v.getUint32(0);if(n>65536||4+n>v.byteLength)throw Error('invalid header');
    const h=JSON.parse(new TextDecoder().decode(new Uint8Array(data,4,n)));
    const region=h.value?.pixels?.regions?.[0];
    if(h.event!=='mirror'||!region||region.jpeg_size!==v.byteLength-4-n)throw Error('invalid JPEG');
    applyJPEG(new Blob([data.slice(4+n)],{type:'image/jpeg'}));
   }
  }catch(err){status(err.message);ws.close()}
 };
 ws.onerror=()=>ws.close();
 ws.onclose=()=>{
  clearTimeout(timer);
  if(e!==epoch||socket!==ws||stopped)return;
  socket=null;transport='HTTP';
  // A new HTTP baseline must not append duplicate incremental events.
  if(player){player.destroy();player=null;$('replay').replaceChildren()}
  gen=0;cursor=0;poll(e);
 };
}
async function poll(e){
 if(e!==epoch||stopped||!active)return;
 const start=performance.now();
 try{
  if(mode==='jpeg'){
   const r=await request('/api/frame?tab='+active);
   const blob=await r.blob();if(e!==epoch)return;
   applyJPEG(blob,Math.round(performance.now()-start));
  }else{
   const b=await (await request('/api/mirror?tab='+active+'&generation='+gen+'&cursor='+cursor)).json();if(e!==epoch)return;
   applyDOM(b,Math.round(performance.now()-start));
  }
 }catch(err){
  if(e!==epoch)return;status(err.message);
  if(/expired|closed/.test(err.message)){$('restart').hidden=false;stopped=true;return}
 }
 if(e===epoch&&!stopped)setTimeout(()=>poll(e),mode==='jpeg'?200:180);
}
const input=$('input');
function point(e){const r=input.getBoundingClientRect();return {x:Math.min(919.9,Math.max(0,(e.clientX-r.left)/scale)),y:Math.min(649.9,Math.max(0,(e.clientY-r.top)/scale))}}
input.addEventListener('click',e=>{if(ready){input.focus({preventScroll:true});send('click',point(e))}});
input.addEventListener('wheel',e=>{e.preventDefault();if(ready)send('scroll',{...point(e),dx:Math.max(-2000,Math.min(2000,e.deltaX)),dy:Math.max(-2000,Math.min(2000,e.deltaY))})},{passive:false});
input.addEventListener('keydown',e=>{
 if(e.ctrlKey||e.metaKey||e.altKey||!ready)return;
 e.preventDefault();
 if(e.key.length===1)send('text',{text:e.key});else if(['Enter','Backspace','Delete','Tab','Escape','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key))send('key',{key:e.key})
});
input.addEventListener('paste',e=>{e.preventDefault();if(ready)send('text',{text:e.clipboardData.getData('text/plain').slice(0,2000)})});
$('new').onclick=async()=>{try{state(await action('new'))}catch(e){status(e.message)}};
$('close').onclick=async()=>{try{state(await action('close'))}catch(e){status(e.message)}};
function fixtureURL(u){return u==='https://demo.invalid/fixture'||u==='https://demo.invalid/fixture/next'||u==='about:blank'}
async function navigate(url){
 try{
  if(!/^[a-z]+:/i.test(url))url='https://'+url;
  if(fixtureURL(url)===publicMode){
   clear();await open(url,true);return
  }
  $('address').value=url;await send('goto',{url});
 }catch(e){status(e.message)}
}
$('go').onclick=()=>navigate($('address').value.trim());
$('address').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();navigate(e.target.value.trim())}});
$('home').onclick=()=>navigate('https://demo.invalid/fixture');
$('next').onclick=()=>navigate('https://demo.invalid/fixture/next');
$('dom').onclick=()=>selectMode('dom');$('jpeg').onclick=()=>selectMode('jpeg');
$('ax').onclick=async()=>{if(!$('tree').hidden){$('tree').hidden=true;return}try{const data=await (await request('/api/ax?tab='+active)).json();$('tree').textContent=data.filter(n=>!n.ignored).map(n=>(n.role?.value||'')+'  '+(n.name?.value||'')+'  '+(n.value?.value||'')).join('\n');$('tree').hidden=false}catch(e){status(e.message)}};
$('end').onclick=async()=>{try{const v=await action('end');if(!v.closed)throw Error('Не удалось закрыть контекст');stopped=true;clear();$('restart').hidden=false;status('Сессия закрыта')}catch(e){status(e.message)}};
$('restart').onclick=()=>open();open();
