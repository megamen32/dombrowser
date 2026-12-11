import {lookup} from 'node:dns/promises';
import {validRoute} from './routing.mjs';
import {validWorkerInstance,validTransferJournal} from './open-operations.mjs';
function origin(raw){
 const u=new URL(raw);
 if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('Worker must be an HTTP(S) origin');
 return u.origin;
}
export function privateWorkerOrigin(raw){
 const url=new URL(origin(raw));
 if(url.protocol==='http:'&&!['127.0.0.1','localhost','[::1]'].includes(url.hostname))
  throw Object.assign(Error('Remote Go pool upstreams require verified HTTPS'),{status:503,code:'worker_transport_unavailable'});
 return url.origin;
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
export function createRegistry({discover,secret,engineSecret,ttlMs=2000,probeTimeoutMs=1500,fetcher=fetch,now=Date.now}){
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
      const url=engineSecret===undefined?e.url:privateWorkerOrigin(e.url);
      const r=await fetcher(url+'/internal/pool/status',{headers:{Authorization:'Pool '+secret},redirect:'error',signal:AbortSignal.timeout(probeTimeoutMs)});
     if(!r.ok)return null;
     const s=await r.json();
     if(s.version!==1||!validRoute(s.routeId)||s.kind!==e.kind||!integer(s.availableSlots)||!integer(s.sessions)||('mcpAvailableSlots' in s&&!integer(s.mcpAvailableSlots))||(s.kind==='client'&&!integer(s.availableClients)))return null;
      return {...s,url};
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
 function select({kind,route,newSession=false,clientMint=false,clientHandoff=false,openRecovery=false,committedRecovery=false,serverOpen=false,displayMode}){
  if(route){
   const s=records.get(route);return s&&(!kind||s.kind===kind)?s:null;
  }
  // MCP sessions share an operator owner limit; client handoffs use the pool's
  // physical slots. Legacy workers omit the owner-specific availability field.
  const slots=s=>Math.min(s.availableSlots,kind==='mcp'&&!clientHandoff?(s.mcpAvailableSlots??s.availableSlots):s.availableSlots)-reserved(s.routeId,'browser');
  const clients=s=>s.availableClients-reserved(s.routeId,'client');
  return [...records.values()].filter(s=>s.kind===kind&&(!clientHandoff||s.clientHandoff===true)&&(!openRecovery||validWorkerInstance(s.instanceId))&&(!serverOpen||s.serverOpenVersion===1&&validWorkerInstance(s.instanceId)&&Array.isArray(s.allowedModes)&&(!displayMode||s.allowedModes.includes(displayMode)))&&(!committedRecovery||s.committedStorageTransferVersion===1&&validTransferJournal(s.transferJournalId))&&(!newSession||slots(s)>0)&&(!clientMint||clients(s)>0))
   .sort((a,b)=>slots(b)-slots(a)||(clientMint?clients(b)-clients(a):0)||a.sessions-b.sessions||a.routeId.localeCompare(b.routeId))[0]||null;
 }
 async function choose(target){
  await refresh();
  if(target.route&&!records.has(target.route))await refresh(true);
  return select(target);
 }
 async function acquire(target,type){
  await refresh();
  let worker=select(target);
  // A session can close between status refreshes. If cached capacity is full,
  // refresh once before refusing a new allocation; never replay an operation.
  if(!worker){await refresh(true);worker=select(target);}
  return worker?{worker,release:reserve(worker,type)}:null;
 }
 function reserve(worker,type){
  const key=worker.routeId+':'+type;reservations.set(key,(reservations.get(key)||0)+1);
  let done=false;
  return ()=>{if(done)return;done=true;const n=reservations.get(key)-1;if(n)reservations.set(key,n);else reservations.delete(key);updated=-Infinity;};
 }
 // A client-front status probe can itself ask this gateway for Go capacity.
 // Never make that nested request wait for the refresh which owns its probe.
 async function capacityRecords(){return refreshing?records:refresh();}
 return {refresh,capacityRecords,choose,acquire,reserve};
}
