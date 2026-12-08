// Compare the actual Node DOM engine with the Go engine, not just CDP.
// Run only inside the isolated benchmark cgroup. No production service calls.
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {createInterface} from 'node:readline';
const source=process.env.BENCH_NODE_ENGINE;
if(!source)throw Error('Set BENCH_NODE_ENGINE to an immutable checkout of main/engine');
const {open,snapshot,act,shutdown}=await import(pathToFileURL(resolve(source,'browser.mjs')));
const owner='isolated-engine-benchmark';
const stages=[1,5,10,25].filter(n=>n<=Number(process.env.BENCH_MAX_CONTEXTS||25));
const tabs=[];
const line=createInterface({input:process.stdin,terminal:false})[Symbol.asyncIterator]();
const percentile=(v,p)=>[...v].sort((a,b)=>a-b)[Math.min(v.length-1,Math.ceil(v.length*p)-1)];
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function get(id,after){
 const r=await snapshot(owner,{session_id:id,view:'dom',...(after!==undefined?{after}:{}),immediate:true});
 return r.meta.mirror;
}
async function ready(id){
 for(const end=performance.now()+10000;performance.now()<end;){
  const b=await get(id);
  const region=b.pixels?.regions?.find(r=>r.width<600&&r.jpeg);
  if(!b.fallback&&region&&b.events?.some(e=>e.type===2))return {id,cursor:b.cursor,x:region.x+region.width/2,y:region.y+region.height/2,clicks:0};
  await pause(20);
 }
 throw Error('DOM+canvas did not become ready');
}
try{
 for(const n of stages){
  const opens=[];
  while(tabs.length<n){
   const t=performance.now(),p=await open(owner,{service:'demo'});
   tabs.push(await ready(p.session_id));opens.push(performance.now()-t);
  }
  const elapsed=[],action=[],payload=[];
  for(let i=0;i<25;i++){
   const t=tabs[i%tabs.length],start=performance.now();
   await act(owner,{session_id:t.id,action:'click_at',x:t.x,y:t.y,ui_ack:true});
   const actMs=performance.now()-start;
   const target='Canvas clicks: '+(++t.clicks);let found=false;
   for(const deadline=performance.now()+5000;performance.now()<deadline;){
    const b=await get(t.id,t.cursor);t.cursor=b.cursor;
    if(JSON.stringify(b.events||[]).includes(target)&&b.pixels?.regions?.length){
     found=true;payload.push(Buffer.byteLength(JSON.stringify(b.events||[])));break;
    }
    await pause(5);
   }
   if(!found)throw Error('Missing canvas mutation '+target);
   action.push(actMs);elapsed.push(performance.now()-start);
  }
  if(global.gc){global.gc();global.gc()}
  await pause(750);
  console.log(JSON.stringify({kind:'stage',n,opened:opens.length,open_ms_p50:percentile(opens,.5),action_p50_ms:percentile(action,.5),action_p95_ms:percentile(action,.95),dom_pixel_p50_ms:percentile(elapsed,.5),dom_pixel_p95_ms:percentile(elapsed,.95),event_bytes_p50:percentile(payload,.5)}));
  await line.next();
 }
}finally{await shutdown();process.stdin.destroy()}
