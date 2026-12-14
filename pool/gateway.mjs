// Optional HTTP/WS gateway. DAV1 uses a bounded private affinity journal.
import http from 'node:http';
import https from 'node:https';
import {isIP} from 'node:net';
import {readFileSync} from 'node:fs';
import {mkdir,unlink,lstat,chmod} from 'node:fs/promises';
import {dirname} from 'node:path';
import {createHash,timingSafeEqual} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {verifyViewToken} from '../engine/view-token.mjs';
import {configuredModes,checkedModes,nativeMode,requireMode} from '../engine/mode-policy.mjs';
import {createServerLaunchTokens} from '../adapters/scramjet/server-launch-token.mjs';
import {createRegistry,staticWorkers,dnsWorkers,privateWorkerOrigin} from './registry.mjs';
import {createOpenOperations,validTransferJournal,validWorkerInstance} from './open-operations.mjs';
import {mcpTarget,resourceRoute,clientRoute,viewerRoute,viewerFrontRoute,wsRoute,capabilityRoute,validRoute} from './routing.mjs';

const err=(res,status,message,code)=>{if(!res.headersSent)res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({error:message,...(code?{code}:{})}));};
const equal=(a,b)=>{a=Buffer.from(a||'');b=Buffer.from(b||'');return a.length===b.length&&timingSafeEqual(a,b);};
function publicHost(value){
 if(!value)throw Error('Configure all four public origins');
 const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('Expected public HTTP(S) origin');
 return u.host;
}
function port(value,fallback){
 const n=value===undefined?fallback:Number(value);if(!Number.isSafeInteger(n)||n<1||n>65535)throw Error('Invalid pool port');return n;
}
export function configFromEnv(env=process.env){
 const hosts={mcp:publicHost(env.DOM_POOL_MCP_ORIGIN),client:publicHost(env.DOM_POOL_CLIENT_ORIGIN),mirror:publicHost(env.DOM_POOL_MIRROR_ORIGIN),resource:publicHost(env.DOM_POOL_RESOURCE_ORIGIN)};
 if(new Set(Object.values(hosts)).size!==4)throw Error('Pool public origins must be distinct');
 const configured=staticWorkers(env.DOM_POOL_WORKERS),dns=[];
 if(env.DOM_POOL_MCP_DNS)dns.push({kind:'mcp',hostname:env.DOM_POOL_MCP_DNS,port:port(env.DOM_POOL_MCP_PORT,37863)});
 if(env.DOM_POOL_CLIENT_DNS)dns.push({kind:'client',hostname:env.DOM_POOL_CLIENT_DNS,port:port(env.DOM_POOL_CLIENT_PORT,37865)});
 if(!configured.length&&!dns.length)throw Error('Configure static workers or DNS discovery');
 const secret=readFileSync(env.DOM_POOL_SECRET_FILE,'utf8').trim(),mcpSecret=readFileSync(env.DOM_MIRROR_SECRET_FILE,'utf8').trim();
 if(secret.length<32||mcpSecret.length<32||secret===mcpSecret)throw Error('Use two separate private pool and MCP credentials');
 const engineSecret=env.DOM_GO_ENGINE_TOKEN_FILE?readFileSync(env.DOM_GO_ENGINE_TOKEN_FILE,'utf8').trim():undefined;
 if(engineSecret!==undefined&&(!/^[\x21-\x7e]{32,4096}$/.test(engineSecret)||engineSecret===secret||engineSecret===mcpSecret))throw Error('Use a separate private Go adapter credential');
 if(engineSecret!==undefined&&!env.DOM_POOL_OPEN_OPERATIONS_DIR)throw Error('DOM_POOL_OPEN_OPERATIONS_DIR is required for Go handoff recovery');
 if(engineSecret!==undefined){
  for(const worker of configured)privateWorkerOrigin(worker.url);
  if(dns.length)throw Error('Go pools require static verified HTTPS upstreams; HTTP DNS discovery is unavailable');
 }
 return {hosts,secret,mcpSecret,engineSecret,allowedModes:configuredModes(env),openOperationsDir:env.DOM_POOL_OPEN_OPERATIONS_DIR,profileRoute:env.DOM_POOL_PROFILE_ROUTE,discover:async()=>[...configured,...await dnsWorkers(dns)],
   bind:env.DOM_POOL_BIND||'127.0.0.1',port:port(env.PORT,37866),controlPath:env.DOM_POOL_SOCKET||'/run/dombrowser-pool/control.sock'};
}
async function body(req,limit){
 const chunks=[];let n=0;
 for await(const c of req){n+=c.length;if(n>limit)throw Error('Request too large');chunks.push(c);}
 return Buffer.concat(chunks,n);
}
const hop=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade','proxy-connection']);
function headersOf(headers){
 const names=new Set([...hop,...String(headers.connection||'').toLowerCase().split(',').map(v=>v.trim())]);
 return Object.fromEntries(Object.entries(headers).filter(([k,v])=>v!==undefined&&!names.has(k)&&!k.startsWith('x-forwarded-')&&k!=='forwarded'&&k!=='cookie'));
}
function upstreamTLS(url){
 if(url.protocol!=='https:')return {};
 const hostname=url.hostname.replace(/^\[|\]$/g,'');
 return {servername:isIP(hostname)?'':hostname};
}
function forward(worker,req,res,{payload,path=req.url,headers=req.headers}={}){
 return new Promise(resolve=>{
  let settled=false;const finish=()=>{if(!settled){settled=true;resolve();}};
  const url=new URL(worker.url),outHeaders=headersOf(headers);
  if(payload!==undefined)outHeaders['content-length']=String(payload.length);
   const remote=(url.protocol==='https:'?https:http).request(url,{...upstreamTLS(url),path,method:req.method,headers:outHeaders},up=>{
   res.writeHead(up.statusCode,headersOf(up.headers));
   void pipeline(up,res).catch(()=>{}).finally(finish);
  });
  const abort=()=>remote.destroy();
  res.once('close',abort);
  remote.on('error',()=>{if(!res.destroyed){if(res.headersSent)res.destroy();else err(res,502,'Assigned worker unavailable');}finish();});
  remote.setTimeout(30000,abort);
  remote.once('close',()=>res.off('close',abort));
  if(payload!==undefined)remote.end(payload);else void pipeline(req,remote).catch(abort);
 });
}

async function forwardOpenOperation(worker,req,res,{payload,record,journal}){
 const response=await new Promise((resolve,reject)=>{
  const url=new URL(worker.url),headers={...headersOf(req.headers),'content-length':String(payload.length),'x-dombrowser-worker-instance':record.committedVersion===1?worker.instanceId:record.instanceId,...(record.committedVersion===1?{'x-dombrowser-transfer-journal':record.transferJournalId}:{})};
  let done=false;
  const finish=(error,value)=>{if(done)return;done=true;res.off('close',abort);error?reject(error):resolve(value);};
   const remote=(url.protocol==='https:'?https:http).request(url,{...upstreamTLS(url),path:req.url,method:req.method,headers},up=>{
   const chunks=[];let size=0;
   up.on('data',chunk=>{size+=chunk.length;if(size>(record.committedVersion===1?32:8)*1024*1024){up.destroy();remote.destroy();finish(Object.assign(Error('Invalid native handoff receipt'),{status:502}));}else chunks.push(chunk);});
   up.once('error',()=>finish(Object.assign(Error('Assigned worker unavailable'),{status:502})));
   up.once('aborted',()=>finish(Object.assign(Error('Assigned worker unavailable'),{status:502})));
   up.once('end',()=>finish(null,{status:up.statusCode,headers:headersOf(up.headers),raw:Buffer.concat(chunks)}));
  });
  const abort=()=>remote.destroy();
  res.once('close',abort);
  remote.once('error',()=>finish(Object.assign(Error('Assigned worker unavailable'),{status:502})));
  remote.setTimeout(30000,abort);remote.end(payload);
 });
 let value;
 try{value=JSON.parse(response.raw.toString('utf8'));}catch{throw Object.assign(Error('Invalid native handoff receipt'),{status:502});}
 // Buffer before exposing a session capability. An adapter may only use a
 // published ID after its process binding has reached durable storage.
 if(record.committedVersion===1&&value?.committedStorageTransferVersion===1)await journal.bindTransferReceipt(record.id,value,worker);
 else if(value?.session_id||record.kind==='server'&&response.status<400)await journal.bindSession(record.id,value);
 if(!res.destroyed)res.writeHead(response.status,{...response.headers,'content-length':String(response.raw.length)}).end(response.raw);
}

function rejectSocket(socket,status){if(!socket.destroyed)socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');}
function proxyUpgrade(worker,req,socket,head){
 const url=new URL(worker.url);
 const remote=(url.protocol==='https:'?https:http).request(url,{...upstreamTLS(url),path:req.url,method:'GET',headers:{...headersOf(req.headers),Connection:'Upgrade',Upgrade:'websocket'}});
 const timer=setTimeout(()=>remote.destroy(),5000);timer.unref?.();
 socket.once('close',()=>remote.destroy());
 remote.on('error',()=>{clearTimeout(timer);rejectSocket(socket,'502 Bad Gateway');});
 remote.on('response',up=>{clearTimeout(timer);up.resume();rejectSocket(socket,up.statusCode+' '+(up.statusMessage||'Rejected'));});
 remote.on('upgrade',(up,other,upHead)=>{
  clearTimeout(timer);
  socket.write('HTTP/1.1 101 Switching Protocols\r\n'+up.rawHeaders.reduce((s,v,i,a)=>i%2?s:s+v+': '+a[i+1]+'\r\n','')+'\r\n');
  if(head.length)other.write(head);if(upHead.length)socket.write(upHead);
  socket.on('error',()=>other.destroy());other.on('error',()=>socket.destroy());
  socket.on('close',()=>other.destroy());other.on('close',()=>socket.destroy());
  socket.pipe(other).pipe(socket);socket.resume();
 });
 remote.end();
}
export function createGateway(config,{registry=createRegistry(config)}={}){
 const {hosts,secret,mcpSecret,engineSecret,profileRoute}=config;
 const allowedModes=checkedModes(config.allowedModes??configuredModes({})),serverPrimary=!allowedModes.includes('scramjet');
 const serverOpenOperations=new Set(['open-server','open-server-status','abort-server-open']);
 if(engineSecret!==undefined&&(!/^[\x21-\x7e]{32,4096}$/.test(engineSecret)||engineSecret===secret||engineSecret===mcpSecret))throw Error('Use a separate private Go adapter credential');
 const upstream=worker=>{if(engineSecret!==undefined)privateWorkerOrigin(worker.url);return worker;};
 const clientViewKey=engineSecret===undefined?undefined:createHash('sha256').update('dombrowser:view-key:v1\n'+engineSecret).digest();
 const launchFront=token=>{
  if(typeof token!=='string'||token.length>16384)throw Error('Invalid private server launch preparation');
  const claims=JSON.parse(Buffer.from(token.split('.')[0],'base64url').toString('utf8'));
  if(!validRoute(claims?.f)||typeof claims?.b!=='string')throw Error('Invalid private server launch preparation');
  // Decode only to select the verification context; its MAC authenticates the
  // front. The signed backend origin is never used as a routing destination.
  createServerLaunchTokens({key:clientViewKey,backendOrigin:claims.b,frontRoute:claims.f,now:()=>Math.floor((config.now?config.now():Date.now())/1000)}).verify(token);
  return claims.f;
 };
 const openOperations=engineSecret!==undefined&&config.openOperationsDir?createOpenOperations({directory:config.openOperationsDir,now:config.now}):null;
 const originalProcess=async(record,res,{durable=false}={})=>{
  const worker=await registry.choose({kind:'mcp',route:record.route});
  const matched=durable&&record.committedVersion===1?worker?.committedStorageTransferVersion===1&&validWorkerInstance(worker.instanceId)&&validTransferJournal(worker.transferJournalId)&&worker.transferJournalId===record.transferJournalId:worker?.instanceId===record.instanceId;
  if(!worker||!matched||worker.url!==record.url){err(res,503,'The original browser process or durable journal is unavailable; retain the recovery record','handoff_open_pending');return null;}
  return worker;
 };
 const choose=async(target,res)=>{
  const w=await registry.choose(target);if(!w)err(res,503,target.route?'Assigned worker unavailable; reopen the session':'No worker has capacity');return w;
 };
 const server=http.createServer({maxHeaderSize:32768},async(req,res)=>{
  try{
   const pathname=new URL(req.url,'http://gateway.invalid').pathname,host=req.headers.host;
   if(req.method==='GET'&&pathname==='/health'){
    const workers=await registry.refresh();res.writeHead(workers.size?200:503,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify({ready:workers.size>0,workers:workers.size}));return;
   }
   // Optional adapter API: select a browser worker only when the local
   // client actually hands ownership to Chromium. All subsequent requests
   // keep the worker encoded in the capability, including return retries.
   if(pathname.startsWith('/internal/client/')){
    if(engineSecret===undefined)return err(res,404,'Unknown pool route');
    if(!equal(req.headers.authorization,'Engine '+engineSecret))return err(res,401,'Unauthorized');
    if(req.method!=='POST')return err(res,405,'POST required');
    const operation=pathname.slice('/internal/client/'.length);
    if(!['capacity','open-server','open-server-status','abort-server-open','open','open-status','abort-open','activate','activation-status','abort-prepared','status','prepare-return','commit-return','cancel-return','renew-return','expire','commit-transfer','finalize-transfer','transfer-status','activate-transfer','ack-transfer','abort-transfer','retire-return','final-return','ack-final-return'].includes(operation))return err(res,404,'Unknown adapter route');
    const payload=await body(req,8*1024*1024),message=JSON.parse(payload);
    if(!message||typeof message!=='object'||Array.isArray(message))return err(res,400,'Expected one adapter request');
    if(operation==='capacity'){
     const workers=await registry.capacityRecords();
     const capacity={sessions:0,pending:0,availableSlots:0,sessionLimit:0,ownerLimit:0,workers:0};
     for(const worker of workers.values()){
      if(worker.kind!=='mcp'||worker.clientHandoff!==true&&worker.serverOpenVersion!==1)continue;
      capacity.workers++;
      if(allowedModes.includes('scramjet')&&worker.committedStorageTransferVersion===1&&validTransferJournal(worker.transferJournalId))capacity.committedStorageTransferVersion=1;
      if(worker.serverOpenVersion===1)capacity.serverOpenVersion=1;
      for(const field of ['sessions','pending','availableSlots','sessionLimit','ownerLimit']){
       const n=worker[field];if(Number.isSafeInteger(n)&&n>=0)capacity[field]+=n;
      }
     }
     capacity.allowedModes=allowedModes.filter(mode=>[...workers.values()].some(worker=>worker.kind==='mcp'&&(worker.allowedModes===undefined||Array.isArray(worker.allowedModes)&&worker.allowedModes.includes(mode))));
     res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(capacity));return;
    }
    if(serverOpenOperations.has(operation)){
     if(!openOperations)return err(res,503,'A durable private operation journal is required; retain the launch identity');
     const displayMode=operation==='open-server'?nativeMode(allowedModes,message.mode):undefined;
     const allocation=await openOperations.resolveOpen(operation,message,payload,async()=>{
      if(operation==='abort-server-open'){
       const worker=await registry.choose({kind:'mcp',serverOpen:true,openRecovery:true});
       return worker?{worker,release(){}}:null;
      }
      return registry.acquire({kind:'mcp',newSession:true,clientHandoff:true,serverOpen:true,openRecovery:true,displayMode},'browser');
     });
     try{
      const worker=await originalProcess(allocation.record,res);
      if(worker){
       const expected=req.headers['x-dombrowser-worker-instance'];
       if(expected!==undefined&&expected!==allocation.record.instanceId)return err(res,503,'The expected native browser process is unavailable','server_open_pending');
       await forwardOpenOperation(upstream(worker),req,res,{payload,record:allocation.record,journal:openOperations});
      }
     }finally{allocation.admission?.release();}
     return;
    }
    if(['open','prepare-return'].includes(operation))requireMode(allowedModes,'scramjet');
    if(message.committedStorageTransferVersion===1&&['commit-transfer','finalize-transfer','transfer-status','activate-transfer','ack-transfer','abort-transfer','prepare-return','renew-return','cancel-return','commit-return','retire-return','final-return','ack-final-return'].includes(operation)){
     if(!openOperations)return err(res,503,'A durable private handoff journal is required; retain recovery data');
     const allocation=await openOperations.resolveTransfer(operation,message,payload,source=>registry.choose({kind:'mcp',route:source.route}));
     const worker=await originalProcess(allocation.record,res,{durable:true});
     if(worker)await forwardOpenOperation(upstream(worker),req,res,{payload,record:allocation.record,journal:openOperations});
     return;
    }
    if(operation==='open'&&message.deferredActivationVersion===1||operation==='open-status'||operation==='abort-open'){
     if(!openOperations)return err(res,503,'A durable private handoff journal is required; retain the source');
     const allocation=await openOperations.resolveOpen(operation,message,payload,async()=>{
      if(operation==='abort-open'){
       requireMode(allowedModes,'scramjet');
       const worker=await registry.choose({kind:'mcp',clientHandoff:true,openRecovery:true});
       return worker?{worker,release(){}}:null;
      }
      return registry.acquire({kind:'mcp',newSession:true,clientHandoff:true,openRecovery:true,committedRecovery:message.committedStorageTransferVersion===1},'browser');
     });
     try{
      const worker=await originalProcess(allocation.record,res,{durable:allocation.record.committedVersion===1});
      if(worker)await forwardOpenOperation(upstream(worker),req,res,{payload,record:allocation.record,journal:openOperations});
     }finally{allocation.admission?.release();}
     return;
    }
    if(operation==='open'){
     if(openOperations)return err(res,400,'This pool requires deferred activation and a timed operation identity','open_operation_identity');
     const admission=await registry.acquire({kind:'mcp',newSession:true,clientHandoff:true},'browser');
     if(!admission)return err(res,503,'No worker has capacity');
     try{await forward(upstream(admission.worker),req,res,{payload});}finally{admission.release();}
     return;
    }
    const route=capabilityRoute(message.session_id,32);
    if(!route)return err(res,400,'Browser session is not assigned to a pool worker');
    const original=openOperations?await openOperations.session(message.session_id):null;
    if(openOperations&&!original)return err(res,503,'The original browser session binding is unavailable; retain the recovery record','handoff_open_pending');
    const worker=original?await originalProcess(original,res):await choose({kind:'mcp',route},res);
    if(worker)await forward(upstream(worker),req,res,{payload,...(original?{headers:{...req.headers,'x-dombrowser-worker-instance':original.instanceId}}:{})});return;
   }
   let target,payload,reservation;
   if(host===hosts.mcp&&(/^\/(?:sites\/[a-z0-9-]+\/)?mcp$/.test(pathname))){
    if(req.method!=='POST')return err(res,405,'POST required');
    if(!equal(req.headers.authorization,'Bearer '+mcpSecret))return err(res,401,'Unauthorized');
    payload=await body(req,65536);const message=JSON.parse(payload);
    try{target=mcpTarget(message,profileRoute);}catch(e){return err(res,400,e.message);}
    if(target.newSession)reservation='browser';
   }else if((host===hosts.mcp||host===hosts.mirror||serverPrimary&&host===hosts.client)&&pathname==='/view'&&req.method==='GET'){
    target={kind:host===hosts.mcp?'mcp':'client'};
   }else if((host===hosts.mcp||host===hosts.mirror||serverPrimary&&host===hosts.client)&&['/view-api/hello','/view-api/rpc','/view-api/events','/view-api/return-client'].includes(pathname)&&req.method==='POST'){
     if(pathname==='/view-api/return-client')requireMode(allowedModes,'scramjet');
    const route=viewerRoute(req.headers.authorization);
    if(!route)return err(res,401,'Invalid viewer routing capability');
    // Local state and return conversion belong to the original front.
    // Its authenticated token hint is never used for proxied RPC/WS, which
    // would otherwise loop when that front's backend points at this gateway.
    const front=(host===hosts.mirror||serverPrimary&&host===hosts.client)&&clientViewKey&&['/view-api/hello','/view-api/return-client'].includes(pathname)?viewerFrontRoute(req.headers.authorization):null;
    if(front&&!verifyViewToken(clientViewKey,req.headers.authorization.slice(5),Math.floor(Date.now()/1000)))return err(res,401,'Invalid viewer routing capability');
    target=front?{kind:'client',route:front}:{kind:host===hosts.mcp?'mcp':engineSecret!==undefined?undefined:'client',route};
   }else if(host===hosts.client&&req.method==='GET'&&['/','/viewer.js','/storage-transfer.js','/storage-bridge.js','/cookie-bridge.mjs','/committed-transfer.mjs','/committed-network.mjs','/committed-return.mjs','/sw.js','/scramjet/scramjet.js','/scramjet/scramjet.wasm','/controller/controller.api.js','/controller/controller.sw.js','/controller/controller.inject.js'].includes(pathname)){
    target={kind:'client'};
   }else if(host===hosts.client&&req.method==='POST'&&['/hello','/operation-id','/transport','/handoff','/recover-handoff','/complete-handoff','/abort-handoff','/activate-handoff','/complete-return','/cancel-return','/renew-return','/commit-handoff','/finalize-handoff','/transfer-status','/abort-transfer','/ack-transfer','/retire-return','/final-return','/ack-final-return'].includes(pathname)){
    requireMode(allowedModes,'scramjet');
    const route=clientRoute(req.headers.authorization);
    if(!route)return err(res,401,'Invalid client routing capability');target={kind:'client',route};
   }else if(host===hosts.resource&&['GET','HEAD'].includes(req.method)){
    const route=resourceRoute(pathname);if(!route)return err(res,404,'Unknown resource');target={route};
   }else return err(res,404,'Unknown pool route');
   const admission=reservation?await registry.acquire(target,reservation):null;
   if(reservation&&!admission)return err(res,503,'No worker has capacity');
   const worker=admission?.worker||await choose(target,res);if(!worker)return;
   try{await forward(upstream(worker),req,res,{payload});}finally{admission?.release();}
  }catch(e){if(!res.destroyed){if(res.headersSent)res.destroy();else err(res,e.status||400,e.status?e.message:'Invalid pool request',e.code);}}
 });
 server.on('upgrade',(req,socket,head)=>{
  socket.pause();socket.on('error',()=>socket.destroy());
  void (async()=>{
   try{
    const kind=req.headers.host===hosts.mcp?'mcp':req.headers.host===hosts.mirror||serverPrimary&&req.headers.host===hosts.client?'client':null;
    if(!kind||req.url!=='/view-api/ws')return rejectSocket(socket,'404 Not Found');
    const route=wsRoute(req.headers['sec-websocket-protocol']);if(!route)return rejectSocket(socket,'401 Unauthorized');
    const worker=await registry.choose({kind:kind==='client'&&engineSecret!==undefined?undefined:kind,route});if(!worker)return rejectSocket(socket,'503 Service Unavailable');
    if(!socket.destroyed)proxyUpgrade(upstream(worker),req,socket,head);
   }catch{return rejectSocket(socket,'502 Bad Gateway');}
  })();
 });
 const control=http.createServer(async(req,res)=>{
  if(req.method!=='POST'||req.url!=='/new')return err(res,404,'Unknown control route');
  try{
    const payload=await body(req,engineSecret===undefined?8192:20*1024),target={kind:'client',clientMint:true};
    if(engineSecret!==undefined){
     const input=JSON.parse(payload);
     if(input?.launchToken!==undefined)target.route=launchFront(input.launchToken);
    }
    const admission=await registry.acquire(target,'client');
   if(!admission)return err(res,503,'No client worker has capacity');
   try{await forward(upstream(admission.worker),req,res,{payload,path:'/internal/pool/new',headers:{Authorization:'Pool '+secret,'Content-Type':'application/json'}});}finally{admission.release();}
   }catch(error){if(!res.destroyed)err(res,error.status||400,error.status?error.message:'Invalid mint request',error.code);}
 });
 server.once('close',()=>{void openOperations?.close();});
 return {server,control,registry,openOperations};
}
export async function startGateway(config){
 const {server,control,openOperations}=createGateway(config);
 await openOperations?.ready();
 await mkdir(dirname(config.controlPath),{recursive:true,mode:0o700});
 try{const s=await lstat(config.controlPath);if(!s.isSocket())throw Error('Control path is not a socket');await unlink(config.controlPath);}catch(e){if(e.code!=='ENOENT')throw e;}
 await new Promise((resolve,reject)=>control.once('error',reject).listen(config.controlPath,resolve));
 await chmod(config.controlPath,0o600);
 await new Promise((resolve,reject)=>server.once('error',reject).listen(config.port,config.bind,resolve));
 return {server,control,openOperations};
}
if(process.argv[1]&&new URL(import.meta.url).pathname===process.argv[1]){
 const config=configFromEnv();const {server,control,openOperations}=await startGateway(config);
 console.log('DOMBrowser pool gateway ready');
 for(const sig of ['SIGINT','SIGTERM'])process.once(sig,async()=>{server.close();control.close();await openOperations?.close();await unlink(config.controlPath).catch(()=>{});process.exit(0);});
}
