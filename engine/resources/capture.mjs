import {allowedMime,normalizeURL} from './cache.mjs';
const types=new Set(['stylesheet','image','font']);
const timeout=ms=>new Promise(r=>{const t=setTimeout(r,ms);t.unref?.()});
// Each page owns a bounded queue. No second upstream fetch, no access to credentials.
export function attachCapture(page,cache,scope,{onReady=()=>{},isActive=()=>true,maxQueue=128,concurrency=2,gate={active:0,limit:4}}={}){
 let closed=false,running=0;const queue=[],tasks=new Set();const stats={captured:0,failed:0,skipped:0};
 function pump(){
  while(!closed&&running<concurrency&&queue.length&&gate.active<gate.limit){
   const response=queue.shift();running++;gate.active++;
   const p=(async()=>{
    try{
     if(!isActive()||closed)return;
     const request=response.request(),mime=response.headers()['content-type']||'';
     if(response.status()!==200||!allowedMime(mime)){stats.skipped++;return}
     const len=Number(response.headers()['content-length']);
     if(Number.isFinite(len)&&len>cache.maxResourceBytes){stats.skipped++;return}
     if(await response.finished()||closed||!isActive())return;
     // request.sizes is available after completion, including chunked responses.
     const sizes=await request.sizes().catch(()=>null);
     if(!sizes||sizes.responseBodySize>cache.maxResourceBytes){stats.skipped++;return}
     const body=await response.body();
     if(closed||!isActive())return;
     const finalUrl=normalizeURL(response.url());if(!finalUrl)return;
     const aliases=new Set([finalUrl]);
     let prev=request.redirectedFrom();
     for(let i=0;prev&&i<12;i++,prev=prev.redirectedFrom()){const u=normalizeURL(prev.url());if(u)aliases.add(u)}
     let ready=false;
     for(const url of aliases)ready=cache.put(scope,url,mime,body,finalUrl)||ready;
     if(ready){stats.captured++;onReady()}else stats.skipped++;
    }catch{stats.failed++}
   })();
   tasks.add(p);
   void p.finally(()=>{tasks.delete(p);running--;gate.active--;pump();for(const wake of gate.waiters||[])wake()});
  }
 }
 gate.waiters??=new Set();gate.waiters.add(pump);
 const listener=response=>{
  if(closed||!isActive()||!types.has(response.request().resourceType()))return;
  if(queue.length>=maxQueue){stats.skipped++;return}
  queue.push(response);pump();
 };
 page.on('response',listener);
 return {
  stats,
  async waitIdle(ms=800){
   const until=Date.now()+ms;
   while(!closed&&(tasks.size||queue.length)&&Date.now()<until){await Promise.race([Promise.allSettled([...tasks]),timeout(50)]);if(!tasks.size&&queue.length)await timeout(20)}
  },
  close(){closed=true;queue.length=0;gate.waiters.delete(pump);page.off('response',listener);cache.releaseScope(scope)}
 };
}
