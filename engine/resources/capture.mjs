import {allowedMime,normalizeURL} from './cache.mjs';
const types=new Set(['stylesheet','image','font']);
const normalizedMime=value=>String(value).split(';')[0].trim().toLowerCase();
const genericFont=(type,mime)=>type==='font'&&normalizedMime(mime)==='application/octet-stream';
// Some CDNs serve WOFF2 as octet-stream. Accept only a bounded, structurally
// plausible WOFF/WOFF2 header on an actual font request; never serve generic bytes.
export function sniffFont(body){
 if(!Buffer.isBuffer(body)||body.length<44)return null;
 const signature=body.toString('ascii',0,4);
 const header=signature==='wOF2'?48:signature==='wOFF'?44:0;
 if(!header||body.length<header||body.readUInt32BE(8)!==body.length||
    body.readUInt16BE(12)===0||body.readUInt16BE(14)!==0)return null;
 const decoded=body.readUInt32BE(16);
 if(decoded===0||decoded>32*1024*1024)return null;
 if(signature==='wOF2'){
  const compressed=body.readUInt32BE(20);
  if(!compressed||compressed>body.length-header)return null;
 }
 return signature==='wOF2'?'font/woff2':'font/woff';
}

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
     const maySniffFont=genericFont(request.resourceType(),mime);
     if(response.status()!==200||(!allowedMime(mime)&&!maySniffFont)){stats.skipped++;return}
     const control=String(response.headers()['cache-control']||''),vary=String(response.headers().vary||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
     const age=/(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(control);
     const proxyReusable=!/\b(no-store|no-cache)\b/i.test(control)&&vary.every(x=>x==='accept-encoding');
     const proxyUntil=age?Date.now()+Math.min(Number(age[1]),86400)*1000:undefined;
     const len=Number(response.headers()['content-length']);
     if(Number.isFinite(len)&&len>cache.maxResourceBytes){stats.skipped++;return}
     if(await response.finished()||closed||!isActive())return;
     // request.sizes is available after completion, including chunked responses.
     const sizes=await request.sizes().catch(()=>null);
     if(!sizes||sizes.responseBodySize>cache.maxResourceBytes){stats.skipped++;return}
     const body=await response.body();
     if(closed||!isActive())return;
     const effectiveMime=maySniffFont?sniffFont(body):mime;
     if(!effectiveMime){stats.skipped++;return}
     const finalUrl=normalizeURL(response.url());if(!finalUrl)return;
     const aliases=new Set([finalUrl]);
     let prev=request.redirectedFrom();
     for(let i=0;prev&&i<12;i++,prev=prev.redirectedFrom()){const u=normalizeURL(prev.url());if(u)aliases.add(u)}
     let ready=false;
     for(const url of aliases)ready=cache.put(scope,url,effectiveMime,body,finalUrl,{proxyReusable,proxyUntil})||ready;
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
