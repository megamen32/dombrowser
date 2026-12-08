import {lookup} from 'node:dns/promises';
import {validRoute} from './routing.mjs';
function origin(raw){
 const u=new URL(raw);
 if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('Worker must be an HTTP(S) origin');
 return u.origin;
}
export function staticWorkers(raw='[]'){
 const list=JSON.parse(raw);
 if(!Array.isArray(list)||list.length>256)throw Error('Invalid DOM_POOL_WORKERS');
 return list.map(({kind,url})=>{
  if(!['mcp','client'].includes(kind))throw Error('Invalid worker kind');
  return {kind,url:origin(url)};
 });
}
export async function dnsWorkers(dns,resolve=lookup){
 const results=await Promise.all(dns.map(async ({kind,hostname,port})=>{
  try{
   const records=await resolve(hostname,{all:true});
   return records.map(({address,family})=>({kind,url:origin('http://'+(family===6?'['+address+']':address)+':'+port)}));
  }catch{return [];}
 }));
 return results.flat();
}
const integer=n=>Number.isSafeInteger(n)&&n>=0;
export function createRegistry({discover,secret,ttlMs=2000,probeTimeoutMs=1500,fetcher=fetch,now=Date.now}){
 let records=new Map(),updated=-Infinity,refreshing;
 const reservations=new Map();
 async function refresh(force=false){
  if(refreshing)return refreshing;
  if(!force&&now()-updated<ttlMs)return records;
  refreshing=(async()=>{
   let endpoints;try{endpoints=await discover();}catch{endpoints=[];}
   const unique=[...new Map(endpoints.map(e=>[e.kind+' '+e.url,e])).values()].slice(0,256);
   const statuses=await Promise.all(unique.map(async e=>{
    try{
     const r=await fetcher(e.url+'/internal/pool/status',{headers:{Authorization:'Pool '+secret},redirect:'error',signal:AbortSignal.timeout(probeTimeoutMs)});
     if(!r.ok)return null;
     const s=await r.json();
     if(s.version!==1||!validRoute(s.routeId)||s.kind!==e.kind||!integer(s.availableSlots)||!integer(s.sessions)||(s.kind==='client'&&!integer(s.availableClients)))return null;
     return {...s,url:e.url};
    }catch{return null;}
   }));
   const next=new Map(),duplicates=new Set();
   for(const s of statuses.filter(Boolean)){
    if(next.has(s.routeId)){duplicates.add(s.routeId);continue;}
    next.set(s.routeId,s);
   }
   for(const id of duplicates)next.delete(id);
   records=next;updated=now();return records;
  })().finally(()=>{refreshing=undefined;});
  return refreshing;
 }
 const reserved=(id,type)=>reservations.get(id+':'+type)||0;
 function select({kind,route,newSession=false,clientMint=false}){
  if(route){
   const s=records.get(route);return s&&(!kind||s.kind===kind)?s:null;
  }
  const slots=s=>s.availableSlots-reserved(s.routeId,'browser');
  const clients=s=>s.availableClients-reserved(s.routeId,'client');
  return [...records.values()].filter(s=>s.kind===kind&&(!newSession||slots(s)>0)&&(!clientMint||clients(s)>0))
   .sort((a,b)=>slots(b)-slots(a)||(clientMint?clients(b)-clients(a):0)||a.sessions-b.sessions||a.routeId.localeCompare(b.routeId))[0]||null;
 }
 async function choose(target){
  await refresh();
  if(target.route&&!records.has(target.route))await refresh(true);
  return select(target);
 }
 async function acquire(target,type){
  await refresh();
  const worker=select(target);
  return worker?{worker,release:reserve(worker,type)}:null;
 }
 function reserve(worker,type){
  const key=worker.routeId+':'+type;reservations.set(key,(reservations.get(key)||0)+1);
  let done=false;
  return ()=>{if(done)return;done=true;const n=reservations.get(key)-1;if(n)reservations.set(key,n);else reservations.delete(key);updated=-Infinity;};
 }
 return {refresh,choose,acquire,reserve};
}
