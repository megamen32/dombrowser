import {capability,capabilityPattern,poolStatus,authorizedPool,bindAddress,workerEnabled} from '../../engine/pool-worker.mjs';
import {clientLimit} from '../../engine/admission.mjs';
// Private client-first viewer. Upstream traffic uses the engine's existing
// public network policy, and the active Scramjet site has its own origin.
import http from 'node:http';
import {readFile,mkdir,chmod,unlink} from 'node:fs/promises';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {socketBridge} from './socket.mjs';
import {publicProxy,closePublicProxy,parseWebURL,resolvePublic} from '../../engine/public-proxy.mjs';
import {buildClientViewer} from '../../engine/viewer-bundle.mjs';
import {recentSites} from '../../engine/home.mjs';
import {duration} from '../../engine/session-lifecycle.mjs';
import {toStorageState,fromStorageState,sessionStorageTransferOf} from './handoff.mjs';
import {createGoBackend} from './go-backend.mjs';
import {configuredStartURL} from './server-launcher.mjs';
import {configuredPublicLaunch,createPublicLauncher} from './public-launcher.mjs';
import {createOwnerSession,pageURL} from './owner-session.mjs';
import {transformCookieAsset,COOKIE_ASSET_SHA256} from './cookie-compat.mjs';
import {patchScramjetStorageSource} from './storage-bridge.js';
import {configuredModes,requireMode,nativeMode} from '../../engine/mode-policy.mjs';
const {fetch:upstreamFetch,ProxyAgent}=createRequire(new URL('../../engine/package.json',import.meta.url))('undici');

const allowedModes=configuredModes(),localEnabled=allowedModes.includes('scramjet'),serverOnly=!localEnabled;
const startURL=configuredStartURL(),publicLaunch=configuredPublicLaunch();
const base=process.env.CLIENT_FIRST_ORIGIN;
const mirror=process.env.CLIENT_FIRST_MIRROR_ORIGIN;
if(!base||!mirror||base===mirror)throw Error('Separate client and mirror origins are required');
const clientHost=new URL(base).host,mirrorHost=new URL(mirror).host;
const port=Number(process.env.PORT||37865),controlPath=process.env.CLIENT_FIRST_SOCKET||'/run/dombrowser-client-first/control.sock';
const owner=randomBytes(32).toString('hex');
const handoffEnabled=process.env.CLIENT_FIRST_HANDOFF==='1'&&localEnabled&&Boolean(process.env.DOM_GO_ENGINE_URL)&&allowedModes.some(mode=>mode!=='scramjet');
const sessions=new Map(),serverSessions=new Map(),lifetime=12*60*60*1000,maxSessions=clientLimit;
const liveOptions={owner,startURL,publicLaunch,launcherCheckURL:checkedLauncherURL,publicBase:serverOnly?base:mirror,threeModes:true,allowedModes,canonicalRoot:serverOnly,onReturnClient:localEnabled?returnClient:null,onHello:id=>{const s=serverSessions.get(id);return s&&s.expires>Date.now()?{recent:s.recent||[],chrome:s.chrome,...(s.returnURL?{return_url:s.returnURL}:{}),...(s.returnFailure?{return_error:s.returnFailure}:{})}:{};}};
// Go is opt-in. Avoid loading Playwright's browser module in that mode.
const goBackend=process.env.DOM_GO_ENGINE_URL?await createGoBackend(liveOptions):null;
const ownerSession=goBackend&&localEnabled?await createOwnerSession():null;
const publicLauncher=createPublicLauncher({origin:base,enabled:publicLaunch,launcher:serverOnly?goBackend?.launcher:null,local:localEnabled?address=>createLocalSession(pageURL(address)):null,owner:ownerSession?ownerWindow:null});
// A Local-only adapter owns no native engine. Ordinary legacy Node MCP/profile
// entry points remain available through their existing all-modes application.
const legacyNative=!goBackend&&allowedModes.some(mode=>mode!=='scramjet')?await import('../../engine/browser.mjs'):null;
const {openHandoff,returnHandoff,idleHandoff,expireHandoff,act,shutdown}=goBackend||legacyNative||{};
const capacity=goBackend?.capacity||legacyNative?.capacity||(async()=>({sessions:0,pending:0,availableContexts:0,allowedModes:[...allowedModes]}));
const {serveResource,resourceOrigin}=goBackend||await import('../../engine/resources/runtime.mjs');
const live=goBackend?.live||(legacyNative?(await import('../../engine/live-view.mjs')).createLiveView({...liveOptions,secret:randomBytes(32).toString('hex')}):null);
const root=new URL('.',import.meta.url);
const assets=new Map([
 ['/viewer.js',['viewer.js','text/javascript; charset=utf-8']],
 ['/live-presentation.mjs',['live-presentation.mjs','text/javascript; charset=utf-8']],
 ['/storage-transfer.js',['../../engine/storage-transfer.js','text/javascript; charset=utf-8']],
 ['/page-state.js',['../../engine/page-state.js','text/javascript; charset=utf-8']],
 ['/storage-bridge.js',['storage-bridge.js','text/javascript; charset=utf-8']],
 ['/committed-transfer.mjs',['committed-transfer.mjs','text/javascript; charset=utf-8']],
 ['/committed-network.mjs',['committed-network.mjs','text/javascript; charset=utf-8']],
 ['/committed-return.mjs',['committed-return.mjs','text/javascript; charset=utf-8']],
 ['/cookie-bridge.mjs',['cookie-bridge.mjs','text/javascript; charset=utf-8']],
 ['/sw.js',['sw.js','text/javascript; charset=utf-8']],
 ['/scramjet/scramjet.js',['node_modules/@mercuryworkshop/scramjet/dist/scramjet.js','text/javascript']],
 ['/scramjet/scramjet.wasm',['node_modules/@mercuryworkshop/scramjet/dist/scramjet.wasm','application/wasm']],
 ...['api','sw','inject'].map(k=>['/controller/controller.'+k+'.js',['node_modules/@mercuryworkshop/scramjet-controller/dist/controller.'+k+'.js','text/javascript']])
]);
const transformedAssets=new Map();
async function clientAsset(path,file){
 if(path!=='/scramjet/scramjet.js'&&!path.startsWith('/controller/'))return readFile(new URL(file,root));
 if(!transformedAssets.has(path)){
  const raw=await readFile(new URL(file,root));
  if(!COOKIE_ASSET_SHA256[path]||createHash('sha256').update(raw).digest('hex')!==COOKIE_ASSET_SHA256[path])throw Error('Pinned Scramjet asset changed');
  let source=raw.toString('utf8');
  source=transformCookieAsset(path,source);
  if(path==='/scramjet/scramjet.js')source=patchScramjetStorageSource(source);
  transformedAssets.set(path,source);
 }
 return transformedAssets.get(path);
}
// Reject npm asset drift before accepting any browser session.
if(localEnabled)for(const [path,[file]] of assets)if(path==='/scramjet/scramjet.js'||path.startsWith('/controller/'))await clientAsset(path,file);
const clientAssetVersion=localEnabled?createHash('sha256').update(await readFile(new URL('sw.js',root))).update(JSON.stringify([...transformedAssets].sort(([a],[b])=>a<b?-1:a>b?1:0))).digest('hex'):'';
const frameAncestors=process.env.DOM_MIRROR_FRAME_ANCESTORS||"'self'";
const staticHeaders={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'};
const json=(res,status,value)=>{res.writeHead(status,{...staticHeaders,'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value))};
function webURL(raw){
 const url=parseWebURL(raw);
 if(!['http:','https:'].includes(url.protocol))throw Error('HTTP(S) URL required');
 return url;
}
async function checkedLauncherURL(raw){
 if(raw==='')return ''; // Explicit blank startup has no external DNS dependency.
 try{
  const url=webURL(raw);
  if(url.username||url.password)throw Error('Credentials are not allowed');
  if(url.href!=='https://demo.invalid/fixture')await resolvePublic(url.hostname);
  return url.href;
 }catch{throw Object.assign(Error('Cannot open this URL'),{status:400,code:'invalid_launch_url'});}
}
async function body(req,limit=8*1024*1024){
 const chunks=[];let size=0;
 for await(const c of req){size+=c.length;if(size>limit)throw Error('Request too large');chunks.push(c)}
 const data=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');
 if(!data||typeof data!=='object'||Array.isArray(data))throw Error('Invalid request');
 return data;
}
let dispatcher;
async function egress(){return dispatcher??=new ProxyAgent({uri:(await publicProxy()).url,connections:8})}
function clientToken(req){return new RegExp('^Client ('+capabilityPattern(43)+')$').exec(req.headers.authorization||'')?.[1];}
function auth(req){
 const token=clientToken(req);
 const s=token&&sessions.get(token);
 if(!s||s.expires<=Date.now())return null;
 return s;
}
const idleReturnMs=duration(process.env.CLIENT_FIRST_IDLE_RETURN_MS,300_000);
const sweepMs=duration(process.env.CLIENT_FIRST_SWEEP_MS,15_000,{min:100,max:60_000});
function sweep(){
 const now=Date.now();
 for(const [key,s] of sessions){
  if(s.inFlight||s.handoff)continue;
  if(s.expires<=now){
   sessions.delete(key);
   if(s.serverId){serverSessions.delete(s.serverId);void expireHandoff(owner,s.serverId).catch(()=>{});}
   continue;
  }
  if(!localEnabled||s.phase!=='transferred'||!s.serverId||s.idleChecking||now<(s.nextIdleCheck||0))continue;
  s.idleChecking=true;
  void (async()=>{
   if(!await idleHandoff(owner,s.serverId,idleReturnMs))return;
   s.nextIdleCheck=now+Math.max(60_000,idleReturnMs);
   await returnClient(s.serverId,{},idleReturnMs);
  })().catch(()=>{}).finally(()=>{s.idleChecking=false;});
 }
}
const timer=setInterval(sweep,sweepMs);timer.unref();
const excluded=new Set(['host','connection','proxy-connection','proxy-authorization','transfer-encoding','content-length','content-encoding','accept-encoding','upgrade','te','trailer','keep-alive']);
function clientTransportAllowed(s){
 return s.phase==='client'||s.forward?.committedStorageTransferVersion===1&&!s.forward.finalSealed&&!['aborted','activated','acknowledged'].includes(s.forward.nativeReceipt?.transfer_phase);
}
async function transport(req,res,s){
 if(!clientTransportAllowed(s))return json(res,409,{error:'Browser ownership was transferred'});
 if(s.inFlight>=48)return json(res,429,{error:'Too many requests'});
 s.inFlight++;
 const ctl=new AbortController(),timeout=setTimeout(()=>ctl.abort(),60_000);
 let write=false;
 res.once('close',()=>ctl.abort());
 try{
  const a=await body(req);
  if(!['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'].includes(a.method))return json(res,405,{error:'Method not supported'});
  if(!clientTransportAllowed(s))return json(res,409,{error:'Browser ownership was transferred'});
  write=!['GET','HEAD','OPTIONS'].includes(a.method);
  if(write)s.writes++;else s.reads.add(ctl);
  const url=webURL(a.url);
  // PublicProxy performs the authoritative resolution and address validation.
  const headers=new Headers();
  for(const [k,v] of a.headers||[])if(!excluded.has(String(k).toLowerCase()))headers.append(k,v);
  headers.set('accept-encoding','identity');
  const data=a.body==null||['GET','HEAD'].includes(a.method)?undefined:Buffer.from(a.body,'base64');
  const response=await upstreamFetch(url,{method:a.method,headers,body:data,redirect:'manual',dispatcher:await egress(),signal:ctl.signal});
  if(process.env.CLIENT_FIRST_DEBUG==='1')console.log(JSON.stringify({upstream:url.hostname,status:response.status,mime:response.headers.get('content-type')}));
  const outgoing=[...response.headers].filter(([k])=>!['set-cookie','content-encoding','content-length','transfer-encoding','connection','keep-alive'].includes(k));
  for(const value of response.headers.getSetCookie())outgoing.push(['set-cookie',value]);
  const meta=Buffer.from(JSON.stringify({status:response.status,statusText:response.statusText,headers:outgoing})).toString('base64');
  if(meta.length>24000){await response.body?.cancel();return json(res,502,{error:'Upstream headers too large'})}
  res.writeHead(200,{...staticHeaders,'Content-Type':'application/octet-stream','X-DB-Response':meta,'X-Accel-Buffering':'no'});
  if(!response.body){res.end();return}
  await pipeline(Readable.fromWeb(response.body),res,{signal:ctl.signal});
 }catch(e){if(!res.headersSent&&!res.destroyed)json(res,502,{error:'Upstream request failed'});else if(!res.destroyed)res.destroy()}
 finally{clearTimeout(timeout);s.inFlight--;if(write)s.writes--;else s.reads.delete(ctl)}
}
function chromePreferences(p){
 if(!p||typeof p!=='object')return undefined;
 const coord=n=>typeof n==='number'&&Number.isFinite(n)?Math.max(0,Math.min(1,n)):1;
 return {position:['bottom','top'].includes(p.position)?p.position:'below',tabs:p.tabs!==false,fade:p.fade!==false,collapsed:false,x:coord(p.x),y:coord(p.y)};
}
function convertedReturn(url,storage,transfer){
 const result=fromStorageState(url,storage,transfer);
 if(Buffer.byteLength(JSON.stringify(result))>6*1024*1024)throw Error('Storage exceeds the handoff budget');
 return result;
}
function rememberRetiredScope(s,scope){
 if(!scope)return;
 const scopes=new Set(s.retiredStorageScopes||[]);scopes.add(scope);
 if(scopes.size>64)throw Error('Too many pending storage retirements');
 s.retiredStorageScopes=[...scopes];
}
function releaseRestoreOwner(s){
 if(s.returnScope)rememberRetiredScope(s,s.returnScope);
 s.returnScope=undefined;s.returnOwner=undefined;
}
const restoreLeaseKey=(instance,revision,scope)=>JSON.stringify([instance,revision,scope]);
function ownRestoreScope(s,instance){
 if(s.returnOwner===instance&&s.returnScope)return;
 s.restoreLeases??=new Set();
 if(s.restoreLeases.size>=64)throw Error('Too many restore owners');
 releaseRestoreOwner(s);s.returnScope=randomUUID();s.returnOwner=instance;
 s.restoreLeases.add(restoreLeaseKey(instance,s.returnRevision,s.returnScope));
}
function currentClient(req,res,s,ack){
 const instance=req.headers['x-client-instance'];
 if(s.instance===instance)return true;
 // An ownership rejection alone cannot retire a scope: a successful ACK
 // may have been lost and a new client may now use that same active copy.
 // Prove retirement only after another complete destination was ACKed.
 const retired=ack&&s.phase==='client'&&s.completedReturnRevision&&
  ack.storageScope!==s.storageScope&&
  s.restoreLeases?.has(restoreLeaseKey(instance,ack.revision,ack.storageScope));
 json(res,409,{error:'A newer client opened this link',code:'client_owner',...(retired?{retiredStorageScope:ack.storageScope}:{})});return false;
}
async function stageClientReturn(s,id,idleMs=0){
 const prepared=await goBackend.prepareHandoff(owner,id,convertedReturn,{idleMs});
 if(s.returnRevision!==prepared.revision){
  releaseRestoreOwner(s);s.returnRevision=prepared.revision;s.bootstrap=prepared.result;s.url=prepared.result.url;s.failedReturnRevision=undefined;
 }
 return prepared.result;
}
function committedReturnReceipt(s){
 const value=s.committedReturn.nativeReceipt;
 return {phase:s.phase,transferDirection:'to-local',committedStorageTransferVersion:1,storageTransferVersion:2,sessionStorageTransferVersion:1,deferredActivationVersion:1,
  clientAssetVersion,handoff:handoffEnabled,returnSourceSessionId:s.serverId,openOperationId:value.transfer_id,handoffOwner:value.source_instance,
  sourceStorageScope:value.storage_scope,storageScope:value.storage_scope,nativeJournalId:value.transfer_journal_id,commitToken:value.commit_token,
  baselineDigest:value.baseline_digest,transferPhase:value.transfer_phase,transferRevision:value.transfer_revision,
  finalOperationId:value.final_operation_id,finalPayloadDigest:value.final_payload_digest,finalGeneration:value.final_generation,
  sourceClosed:value.source_closed===true,destinationScope:value.destination_scope,alive:value.alive===true,
  ...(value.payload_json?{payloadJSON:value.payload_json}:{}),url:value.snapshot?.url||s.url,recent:s.recent||[],chrome:s.chrome};
}
function adoptCommittedReturn(id,value,previous){
 const derived=goBackend.committedReturn.identity(id),token=derived.capability;
 const s=previous||{inFlight:0,writes:0,reads:new Set()};
 if(s.token&&s.token!==token)sessions.delete(s.token);
 s.token=token;s.serverId=id;s.forward=undefined;s.committedNegotiated=true;s.expires=Date.now()+lifetime;
 s.committedReturn={nativeReceipt:value};s.url=value.snapshot?.url||s.url||'';
 s.storageScope=value.destination_scope||value.storage_scope;
 s.phase=value.source_closed?'client':'returning-committed';
 s.returnURL=base+'/?return='+encodeURIComponent(id)+'#'+token;
 sessions.set(token,s);serverSessions.set(id,s);return s;
}
async function returnCommittedClient(id,data,idleMs){
 const previous=serverSessions.get(id);
 if(previous?.handoff)throw Object.assign(Error('Browser return is already in progress'),{code:'return_busy'});
 if(previous)previous.handoff=true;
 try{
  let value;
  for(let attempt=0;;attempt++){
   try{value=await goBackend.committedReturn.prepare(id,{idleMs});break;}
   catch(error){
    if(idleMs||error.code!=='startup_busy'||attempt>=5)throw error;
    await new Promise(resolve=>setTimeout(resolve,250*(attempt+1)));
   }
  }
  const s=adoptCommittedReturn(id,value,previous);
  s.recent=recentSites([...(s.recent||[]),...recentSites(data.recent)]);s.chrome=chromePreferences(data.chrome)||s.chrome;
  return {viewer_url:s.returnURL};
 }finally{if(previous)previous.handoff=false;}
}
async function recoverCommittedReturnClient(req,res,s,data){
 const id=data.returnSourceSessionId||s?.serverId,token=clientToken(req),instance=req.headers['x-client-instance'];
 if(!goBackend||typeof id!=='string'||!id||id.length>256||!token||!committedScope(instance))return json(res,401,{error:'Committed return recovery is not authorized'});
 const expected=goBackend.committedReturn.identity(id);
 if(createHash('sha256').update(token).digest('hex')!==expected.owner_capability_digest)return json(res,401,{error:'Committed return recovery is not authorized'});
 if(s&&s.instance!==instance&&s.inFlight)return json(res,409,{error:'Previous return client is still busy',code:'return_busy'});
 try{
  const value=await goBackend.committedReturn.recover(id);
  if(data.resumeProfile===true&&value.transfer_phase==='acknowledged'){
   const live=sessions.get(token);
   if(live&&(live.toolPoll||live.handoff||live.inFlight||live.forward||live.phase!=='client'||live.sockets?.size))return json(res,409,{error:'Страница открыта в другой вкладке. Продолжите там.'});
   if(live){live.handoff=true;live.phase='recovering'}
   let result;
   try{result=await goBackend.resumeProfile(id,expected.owner_capability_digest)}
   catch(error){if(live&&error.status===409){live.handoff=false;live.phase='client'}throw error}
   sessions.delete(token);serverSessions.delete(id);
   return json(res,200,{viewer_url:result.viewer_url});
  }
  if(value.transfer_phase==='acknowledged'&&data.destinationScope!==value.destination_scope){
   return json(res,200,committedReturnReceipt({serverId:id,committedReturn:{nativeReceipt:value},phase:'client'}));
  }
  if(s?.phase==='recovering')return json(res,409,{error:'Возобновление профиля уже начато'});
  s?.toolPoll?.abort();
  s=adoptCommittedReturn(id,value,s);s.instance=instance;
  return json(res,200,committedReturnReceipt(s));
 }catch(error){return json(res,503,{error:'Committed return recovery is pending; retained data is unchanged',code:error.code||'committed_transfer_pending'});}
}
async function committedReturnRoute(req,res,s,action,provided){
 const data=provided??await body(req,16384);
 if(!s){if(action==='status')return recoverCommittedReturnClient(req,res,s,data);return json(res,401,{error:'Committed return recovery is required'});}
 if(!s.committedReturn||!currentClient(req,res,s))return;
 if(s.handoff)return json(res,409,{error:'Browser return is already in progress',code:'return_busy'});
 const current=s.committedReturn.nativeReceipt,id=s.serverId;
 if(data.committedStorageTransferVersion!==1||data.returnSourceSessionId!==id||data.openOperationId!==current.transfer_id||
  data.nativeJournalId!==current.transfer_journal_id||data.commitToken!==current.commit_token||data.baselineDigest!==current.baseline_digest||data.sourceStorageScope!==current.storage_scope)
  return json(res,409,{error:'Committed return identity changed',code:'committed_transfer_binding'});
 const args={session_id:id,transfer_id:current.transfer_id,source_instance:current.source_instance,storage_scope:current.storage_scope,owner_capability_digest:current.owner_capability_digest,
  transfer_journal_id:current.transfer_journal_id,commit_token:current.commit_token,baseline_digest:current.baseline_digest,
  final_operation_id:data.finalOperationId,final_payload_digest:data.finalPayloadDigest,final_generation:data.finalGeneration,destination_proof:data.destinationProof};
 s.handoff=true;
 try{
  let value;
  if(action==='status')value=await goBackend.committedReturn.recover(id,args);
  else if(action==='retire')value=await goBackend.committedReturn.retire(id,args);
  else if(action==='final')value=await goBackend.committedReturn.final(id,args);
  else if(action==='ackFinal')value=await goBackend.committedReturn.ackFinal(id,args);
  else if(action==='acknowledge')value=await goBackend.committedReturn.acknowledge(id,args);
  else throw Error('Unknown committed return action');
  s.committedReturn.nativeReceipt=value;
  if(value.source_closed){s.phase='client';s.storageScope=value.destination_scope;s.bootstrap=undefined;}
  return json(res,200,committedReturnReceipt(s));
 }catch(error){return json(res,error.status===409?409:503,{error:'Committed browser return is pending; retained data is unchanged',code:error.code||'committed_transfer_pending'});}
 finally{s.handoff=false;}
}
async function returnClient(id,data={},idleMs=0){
 requireMode(allowedModes,'scramjet');
 if(Object.hasOwn(data,'discardUnsupportedStorage'))throw Error('Storage discard is not supported');
 if(goBackend){const available=await goBackend.capacity();if(available.committedStorageTransferVersion===1&&available.transferJournalId)return returnCommittedClient(id,data,idleMs);}
 const s=serverSessions.get(id);
 if(!s||s.expires<=Date.now()||s.serverId!==id)throw Error('Browser session expired');
 if(s.returnURL)return {viewer_url:s.returnURL};
 if(s.phase!=='transferred'||s.handoff||goBackend&&s.forward?.activationState!=='activated')throw Error('Browser transfer is already in progress');
 s.handoff=true;
 try{
  s.recent=recentSites([...(s.recent||[]),...recentSites(data.recent)]);
  s.chrome=chromePreferences(data.chrome)||s.chrome;
  const staged=typeof goBackend?.prepareHandoff==='function';
  const state=staged?await stageClientReturn(s,id,idleMs):await returnHandoff(owner,id,convertedReturn,{idleMs});
  // Rotate the old local capability. In Go mode this only prepares the
  // transfer: the original browser survives until the client restore ACK.
  sessions.delete(s.token);s.token=capability(32);
  s.phase=staged?'returning':'new';s.instance=undefined;s.url=state.url;s.bootstrap=state;
  if(!staged)s.storageScope=randomUUID();
  s.returnURL=base+'/#'+s.token;s.autoReturned=Boolean(idleMs);
  sessions.set(s.token,s);
  return {viewer_url:s.returnURL};
 }finally{s.handoff=false}
}
// A control view of a server session moves that session to this Local viewer.
async function adoptControl(control,data){
 const {id,localProfile,expires}=await goBackend.adoptControl(control);
 if(!serverSessions.has(id)){
  if(sessions.size>=maxSessions)throw Object.assign(Error('Local capacity reached'),{status:409,code:'local_capacity'});
  serverSessions.set(id,{serverId:id,localProfile,expires:Math.min(expires*1000,Date.now()+lifetime),viewerURL:base+'/view#'+control,phase:'transferred',forward:{activationState:'activated'},storageScope:randomUUID(),reads:new Set(),writes:0,inFlight:0});
 }
 return returnClient(id,data);
}
// The signed-in owner's window is their own MCP session, adopted by this viewer.
// A window that cannot become that session still opens, without agent access.
async function ownerWindow(req,address){
 let verified=false;
 try{
  const opened=await ownerSession.open(req.headers.cookie,address);
  if(!opened)return null;
  verified=true;
  return (await adoptControl(opened.control,{})).viewer_url;
 }catch(error){
  console.warn('Owner window session unavailable:',String(error.message).slice(0,200));
  return verified?{owner_unavailable:true}:null;
 }
}
async function completeReturn(req,res,s){
 const {revision,storageScope}=await body(req,8192);
 if(!currentClient(req,res,s,{revision,storageScope}))return;
 if(typeof revision!=='string'||revision.length>128)return json(res,409,{error:'Invalid return revision',code:'return_revision'});
 if(s.phase==='client'&&s.completedReturnRevision===revision&&s.completedReturnOwner===s.instance&&storageScope===s.storageScope)return json(res,200,{phase:'client',storageScope:s.storageScope});
 if(s.handoff)return json(res,409,{error:'Browser transfer is already in progress',code:'return_busy'});
 if(s.phase!=='returning'||s.returnRevision!==revision)return json(res,409,{error:'Return revision changed',code:'return_restage'});
 if(s.returnOwner!==s.instance||storageScope!==s.returnScope)return json(res,409,{error:'Return destination changed',code:'return_scope'});
 s.handoff=true;
 try{
  await goBackend.commitHandoff(owner,s.serverId,revision);
  s.storageScope=s.returnScope;s.bootstrap=undefined;s.phase='client';s.completedReturnRevision=revision;s.completedReturnOwner=s.instance;
  return json(res,200,{phase:'client',storageScope:s.storageScope});
 }catch(e){
  if(e.code==='return_restage'){
   // The adapter confirmed cancellation and a live source. Keep the old
   // local scope until the replacement has been restored and acknowledged.
   s.failedReturnRevision=revision;s.returnRevision=undefined;
   return json(res,409,{error:'Site state changed; restoring the current state',code:'return_restage'});
  }
  return json(res,503,{error:'Browser return is still completing; staged data is retained',code:'return_pending'});
 }finally{s.handoff=false}
}
async function renewReturn(req,res,s){
 const {revision,storageScope}=await body(req,8192);
 if(!currentClient(req,res,s,{revision,storageScope}))return;
 if(typeof revision!=='string'||!revision||revision.length>128||s.phase!=='returning'||s.returnRevision!==revision)return json(res,409,{error:'Return revision changed',code:'return_revision'});
 if(s.returnOwner!==s.instance||storageScope!==s.returnScope)return json(res,409,{error:'Return destination changed',code:'return_scope'});
 if(s.handoff)return json(res,409,{error:'Browser transfer is already in progress',code:'return_busy'});
 s.handoff=true;
 try{
  await goBackend.renewHandoff(owner,s.serverId,revision);
  return json(res,200,{renewed:true,revision,storageScope});
 }catch{return json(res,503,{error:'Return preparation could not be renewed; staged data is retained',code:'return_pending'});}
 finally{s.handoff=false}
}
async function cancelReturn(req,res,s){
 const {revision,storageScope}=await body(req,8192);
 if(!currentClient(req,res,s,{revision,storageScope}))return;
 if(typeof revision!=='string'||!revision||revision.length>128)return json(res,409,{error:'Invalid return revision',code:'return_revision'});
 if(s.handoff)return json(res,409,{error:'Browser transfer is already in progress',code:'return_busy'});
 if(s.phase!=='returning'||(s.returnRevision!==revision&&s.failedReturnRevision!==revision))return json(res,409,{error:'Return revision changed',code:'return_revision'});
 if(s.returnOwner!==s.instance||storageScope!==s.returnScope)return json(res,409,{error:'Return destination changed',code:'return_scope'});
 s.handoff=true;
 try{
  if(s.failedReturnRevision!==revision)await goBackend.cancelHandoff(owner,s.serverId,revision);
  releaseRestoreOwner(s);s.phase='transferred';s.bootstrap=undefined;s.returnURL=undefined;s.returnRevision=undefined;s.autoReturned=false;s.failedReturnRevision=undefined;s.returnFailure='Не удалось восстановить данные в локальном браузере. Серверная сессия сохранена.';
  return json(res,200,{viewer_url:s.viewerURL});
 }catch{return json(res,503,{error:'Browser return must finish with its staged data',code:'return_pending'});}
 finally{s.handoff=false}
}
function forwardReceipt(s){
 const pending=s.forward;
 if(pending.committedStorageTransferVersion===1)return committedForwardReceipt(s);
 return {phase:s.phase,handoffStatus:pending.status,handoffRevision:pending.revision,handoffOwner:pending.owner,storageScope:pending.scope,retiredStorageScopes:s.retiredStorageScopes||[],...(pending.deferredActivationVersion===1?{deferredActivationVersion:1,handoffActivationState:pending.activationState,openOperationId:pending.operationId,openExpiresAt:pending.expires,openPayloadDigest:pending.payloadDigest,handoffRecoveryOnly:pending.recoveryOnly===true,url:pending.url}:{}),...(pending.status!=='aborted'&&pending.viewerURL?{viewer_url:pending.viewerURL}:{})};
}
function currentForward(req,res,s,revision,storageScope){
 if(!currentClient(req,res,s))return false;
 const pending=s.forward;
 if(!pending||typeof revision!=='string'||revision!==pending.revision||pending.owner!==s.instance)return json(res,409,{error:'Handoff revision changed',code:'handoff_revision'}),false;
 if(storageScope!==pending.scope||storageScope!==s.storageScope)return json(res,409,{error:'Handoff source scope changed',code:'handoff_scope'}),false;
 return true;
}
async function completeHandoff(req,res,s){
 if(s.forward?.committedStorageTransferVersion===1)return json(res,409,{error:'Committed storage transfer requires its journal commit',code:'committed_transfer_pending'});
 const {revision,storageScope}=await body(req,8192);
 if(!currentForward(req,res,s,revision,storageScope))return;
 const pending=s.forward;
 if(pending.recoveryOnly)return json(res,409,{error:'Recovered source preparation requires cancellation before a new snapshot',code:'handoff_recovery_only'});
 if(s.phase==='transferred'&&pending.status==='completed'&&s.serverId===pending.serverId)return json(res,200,forwardReceipt(s));
 if(pending.status==='aborted')return json(res,409,{error:'Handoff was cancelled; the original page is retained',code:'handoff_aborted'});
 // An uncertain cancellation may already have closed the prepared copy.
 // It must finish cancelling; it can never be reclassified as a commit.
 if(pending.status==='aborting')return json(res,503,{error:'Staged browser cancellation is still pending',code:'handoff_pending'});
 if(s.handoff)return json(res,409,{error:'Browser transfer is already in progress',code:'handoff_busy'});
 if(s.phase!=='handoff-prepared'||pending.status!=='prepared'||s.serverId!==pending.serverId)return json(res,409,{error:'Handoff revision changed',code:'handoff_revision'});
 if(pending.deferredActivationVersion===1){
  if(!(s.retiredStorageScopes||[]).includes(pending.scope)&&(s.retiredStorageScopes||[]).length>=64)return json(res,409,{error:'Too many pending storage retirements',code:'handoff_pending'});
 }else rememberRetiredScope(s,pending.scope);
 // This receipt seals a verified, inert destination. It does not authorize
 // application execution or retirement of the persistent Local backup.
 pending.status='completed';s.phase='transferred';
 return json(res,200,forwardReceipt(s));
}
async function activateHandoff(req,res,s){
 const {revision,storageScope,sourceRetired}=await body(req,8192);
 if(!currentForward(req,res,s,revision,storageScope))return;
 const pending=s.forward;
 if(!goBackend||pending.deferredActivationVersion!==1||sourceRetired!==true||s.phase!=='transferred'||pending.status!=='completed')return json(res,409,{error:'Exact Local retirement is required before activation',code:'handoff_retirement'});
 // Every repeated activation ACK rechecks the exact native target; the prior
 // receipt may have been lost before the browser itself stopped responding.
 if(s.handoff)return json(res,409,{error:'Browser transfer is already in progress',code:'handoff_busy'});
 // Sticky before the first await: even a request that never reached Go may
 // follow physical Local retirement. Only Go can prove a failed navigation.
 pending.retired=true;pending.activationState='activating';s.handoff=true;
 try{
  const activated=await goBackend.activateForward(owner,pending.serverId);
  if(activated.activation_state==='aborted'&&activated.closed===true){
   bindOpenReceipt(s,{...activated,open_expires_at:pending.expires});
   return json(res,200,forwardReceipt(s));
  }
  if(activated.activation_state!=='activated')throw Error('Native activation is not confirmed');
  pending.activationState='activated';rememberRetiredScope(s,pending.scope);
  return json(res,200,forwardReceipt(s));
 }catch{return json(res,503,{error:'Browser activation is still pending; recovery data is retained',code:'handoff_activation_pending'});}
 finally{s.handoff=false}
}
async function abortHandoff(req,res,s){
 if(s.forward?.committedStorageTransferVersion===1)return json(res,409,{error:'Committed storage transfer requires journal cancellation',code:'committed_transfer_pending'});
 const {revision,storageScope}=await body(req,8192);
 if(!currentForward(req,res,s,revision,storageScope))return;
 const pending=s.forward;
 if(s.phase==='client'&&pending.status==='aborted')return json(res,200,forwardReceipt(s));
 if(pending.retired||pending.activationState==='activated'||pending.status==='completed'&&pending.deferredActivationVersion!==1)return json(res,409,{error:'Server browser activation may already have started',code:'handoff_committed'});
 if(s.handoff)return json(res,409,{error:'Browser transfer is already in progress',code:'handoff_busy'});
 if(!['handoff-prepared','transferred'].includes(s.phase)||!['opening','prepared','aborting','completed'].includes(pending.status)||s.serverId!==pending.serverId)return json(res,409,{error:'Handoff revision changed',code:'handoff_revision'});
 s.handoff=true;pending.status='aborting';s.phase='handoff-prepared';
 try{
  const closed=goBackend?(pending.serverId?await goBackend.abortForward(owner,pending.serverId):await goBackend.abortOpen(forwardIdentity(s,pending.operationId))):await act(owner,{session_id:pending.serverId,action:'close'});
  if(closed?.closed!==true)throw Error('Staged browser disposal was not confirmed');
  serverSessions.delete(pending.serverId);s.serverId=undefined;s.viewerURL=undefined;s.returnURL=undefined;s.bootstrap=undefined;
  s.phase='client';s.url=pending.url;pending.status='aborted';pending.activationState='aborted';
  return json(res,200,forwardReceipt(s));
 }catch{return json(res,503,{error:'Staged browser cancellation is still pending; original local state is retained',code:'handoff_pending'});}
 finally{s.handoff=false}
}
function validOpenOperationId(value){
 // Legacy UUIDs remain recoverable on a direct Go backend; new pool operations
 // carry their creation time so an expired bounded journal cannot place them again.
 return typeof value==='string'&&/^(?:op-[1-9][0-9]{12}-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}
function forwardIdentity(s,operationId){
 return {open_operation_id:operationId,source_instance:s.instance,storage_scope:s.storageScope,owner_capability_digest:createHash('sha256').update(s.token).digest('hex')};
}
function newForward(s,operationId,url,recoveryOnly=false){
 return {revision:operationId,operationId,owner:s.instance,scope:s.storageScope,url,status:'opening',deferredActivationVersion:1,activationState:'opening',retired:false,recoveryOnly};
}
function bindOpenReceipt(s,result){
 const pending=s.forward;
 pending.expires=result.open_expires_at;s.expires=Math.min(s.expires,result.open_expires_at);
 if(result.open_payload_digest)pending.payloadDigest=result.open_payload_digest;
 if(result.url)pending.url=result.url;
 if(result.opening||result.abort_pending){
  pending.status=pending.status==='aborting'||result.abort_pending?'aborting':'opening';pending.activationState='opening';s.phase='handoff-prepared';return;
 }
 pending.activationState=result.activation_state;
 if(result.activation_state==='aborted'){
  if(result.closed!==true)throw Error('Native disposal is not confirmed');
  if(s.serverId)serverSessions.delete(s.serverId);
  s.serverId=undefined;s.viewerURL=undefined;s.returnURL=undefined;s.bootstrap=undefined;s.phase='client';s.url=pending.url;pending.status='aborted';return;
 }
 if(s.serverId&&s.serverId!==result.session_id)serverSessions.delete(s.serverId);
 s.serverId=result.session_id;serverSessions.set(s.serverId,s);
 pending.serverId=result.session_id;pending.viewerURL=live.link(result.session_id);s.viewerURL=pending.viewerURL;
 s.returnURL=undefined;s.bootstrap=undefined;s.autoReturned=false;s.nextIdleCheck=0;s.returnRevision=undefined;s.returnScope=undefined;s.returnOwner=undefined;s.restoreLeases=undefined;s.completedReturnRevision=undefined;s.completedReturnOwner=undefined;s.failedReturnRevision=undefined;s.returnFailure=undefined;
 if(pending.retired||['activating','activated'].includes(result.activation_state)||pending.status==='completed'){
  pending.status='completed';s.phase='transferred';
 }else{
  if(pending.status!=='aborting')pending.status='prepared';
  s.phase='handoff-prepared';
 }
}
const recoveringOpens=new Set();
async function recoverHandoff(req,res){
 const token=clientToken(req),instance=req.headers['x-client-instance'];
 if(!goBackend||!token)return json(res,401,{error:'Client recovery is not authorized'});
 const data=await body(req,8192),{openOperationId,revision,storageScope,stage}=data;
 const s=auth(req);
 if(!validOpenOperationId(openOperationId)||revision!==openOperationId||
   typeof storageScope!=='string'||!/^[a-f0-9-]{36}$/.test(storageScope)||!['source','retiring','retired'].includes(stage)||
   data.openPayloadDigest!==undefined&&!/^[a-f0-9]{64}$/.test(data.openPayloadDigest)||data.openExpiresAt!==undefined&&!Number.isSafeInteger(data.openExpiresAt)||
   stage==='retired'&&(!data.openPayloadDigest||!data.openExpiresAt))
  return json(res,s?409:401,{error:'Invalid persistent handoff identity'});
 let url;try{url=webURL(data.url).href;}catch{return json(res,s?409:401,{error:'Invalid persistent handoff URL'});}
 if(s){
  if(!currentClient(req,res,s))return;
  if(s.storageScope!==storageScope||s.forward&&s.forward.scope===storageScope&&s.forward.status!=='aborted'&&s.forward.operationId!==openOperationId)return json(res,409,{error:'Handoff source changed',code:'handoff_scope'});
  if(s.handoff)return json(res,409,{error:'Browser transfer is already in progress',code:'handoff_busy'});
 }else if(sessions.size>=maxSessions)return json(res,409,{error:'Client viewer session capacity reached'});
 // A restarted adapter has no session object to lock until native lookup returns.
 if(recoveringOpens.has(token)||recoveringOpens.size>=maxSessions)return json(res,409,{error:'Browser recovery is busy',code:'handoff_busy'});
 recoveringOpens.add(token);
 if(s)s.handoff=true;
 try{return await bindRecoveredOpen(res,s,token,instance,data,url);}
 finally{if(s)s.handoff=false;recoveringOpens.delete(token);}
}
async function bindRecoveredOpen(res,s,token,instance,data,url){
 const {openOperationId,storageScope,stage}=data;
 const identity={open_operation_id:openOperationId,source_instance:instance,storage_scope:storageScope,owner_capability_digest:createHash('sha256').update(token).digest('hex')};
 let result;
 try{result=await goBackend.recoverOpen(identity,{expectedDigest:data.openPayloadDigest,expectedExpires:data.openExpiresAt});}
 catch(error){
  if(!s)return json(res,error.status===404||error.code==='handoff_open_pending'?401:503,{error:'No matching admitted browser preparation is available'});
  // An existing admitted Local capability may seal an absent operation against
  // a delayed original request. An unknown capability may never mint this proof.
  if(error.status!==404||stage==='retired')return json(res,503,{error:'Browser preparation recovery is still pending',code:'handoff_open_pending'});
  if(!s.forward||s.forward.operationId!==openOperationId)s.forward=newForward(s,openOperationId,url);s.phase='handoff-prepared';
  try{result=await goBackend.abortOpen(identity);}
  catch{return json(res,503,{error:'Browser preparation cancellation is still pending',code:'handoff_open_pending'});}
 }
 if(result.url&&result.url!==url)return json(res,s?409:401,{error:'Persistent handoff URL changed',code:'handoff_revision'});
 if(!s){
  // Native operation admission is the only authority for recreating an adapter
  // session after a Node restart. The raw capability never leaves this process.
  if(sessions.size>=maxSessions)return json(res,409,{error:'Client viewer session capacity reached'});
  s={token,instance,url:result.url||url,phase:'handoff-prepared',storageScope,expires:result.open_expires_at,inFlight:0,writes:0,reads:new Set()};
  s.forward=newForward(s,openOperationId,url,true);sessions.set(token,s);
 }else if(!s.forward||s.forward.operationId!==openOperationId)s.forward=newForward(s,openOperationId,url,true);
 try{
  bindOpenReceipt(s,result);
  if(stage==='retired'&&result.activation_state!=='aborted'){
   if(!['prepared','activating','activated'].includes(s.forward.activationState)||!s.serverId)throw Error('Retired source has no confirmed native destination');
   s.forward.retired=true;s.forward.status='completed';s.phase='transferred';
  }
  return json(res,200,forwardReceipt(s));
 }catch{return json(res,503,{error:'Browser preparation recovery is still pending',code:'handoff_open_pending'});}
}
const effectiveModeError=error=>error?.code==='mode_disabled';
const committedScope=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
function committedForwardReceipt(s){
 const pending=s.forward,value=pending.nativeReceipt||{};
 return {phase:s.phase,handoffStatus:pending.status,handoffRevision:pending.operationId,handoffOwner:pending.owner,storageScope:pending.scope,
  committedStorageTransferVersion:1,deferredActivationVersion:1,storageTransferVersion:2,sessionStorageTransferVersion:1,clientAssetVersion,allowedModes:goBackend?.allowedModes()||allowedModes,handoff:handoffEnabled,openOperationId:pending.operationId,
  nativeJournalId:value.transfer_journal_id,commitToken:value.commit_token,baselineDigest:value.baseline_digest,
  transferPhase:value.transfer_phase,transferRevision:value.transfer_revision,handoffActivationState:value.activation_state||'prepared',
  finalOperationId:value.final_operation_id,finalPayloadDigest:value.final_payload_digest,finalGeneration:value.final_generation,
  alive:value.alive===true,destinationDocumentId:value.destination_document_id,url:pending.url,
  ...(value.final_operation_id&&pending.viewerURL?{viewer_url:pending.viewerURL}:{}),retiredStorageScopes:s.retiredStorageScopes||[]};
}
function bindCommittedReceipt(s,value){
 const pending=s.forward;
 if(!pending||pending.operationId!==value.transfer_id||pending.owner!==value.source_instance||pending.scope!==value.storage_scope)throw Error('Committed browser binding changed');
 pending.committedStorageTransferVersion=1;pending.nativeReceipt=value;if(value.final_operation_id)pending.finalSealed=true;
 if(value.transfer_phase==='aborted'){
  if(value.closed!==true)throw Error('Committed preparation disposal is unresolved');
  pending.status='aborted';pending.activationState='aborted';s.phase='client';return;
 }
 if(['final-prepared','activation-pending','activated','acknowledged'].includes(value.transfer_phase)){
  if(s.serverId&&s.serverId!==value.session_id)serverSessions.delete(s.serverId);
  s.serverId=pending.serverId=value.session_id;serverSessions.set(s.serverId,s);
  s.returnURL=undefined;s.autoReturned=false;
  // Adopted profiles return to the same embedding origin and grant.
  pending.viewerURL=s.viewerURL=value.profile_viewer===true?value.viewer_url:live.link(value.session_id);
  pending.status='completed';s.phase='transferred';pending.finalSealed=true;
 }else if(value.transfer_phase==='prepared'){pending.status='prepared';s.phase='handoff-prepared';}
 else{pending.status='committed';s.phase='handoff-committed';}
 pending.activationState=value.activation_state||'prepared';
}
function committedIdentity(s,data){
 if(data.committedStorageTransferVersion!==1||!validOpenOperationId(data.openOperationId)||!data.openOperationId.startsWith('op-')||
  !committedScope(s.instance)||!committedScope(data.storageScope)||data.storageScope!==s.storageScope||
  typeof data.nativeJournalId!=='string'||!data.nativeJournalId||typeof data.commitToken!=='string'||!data.commitToken||
  !/^[a-f0-9]{64}$/.test(data.baselineDigest||''))throw Error('Invalid committed transfer identity');
 if(s.forward&&(s.forward.operationId!==data.openOperationId||s.forward.committedStorageTransferVersion!==1))throw Error('A different source operation is retained');
 return {transfer_id:data.openOperationId,source_instance:s.instance,storage_scope:s.storageScope,
  owner_capability_digest:createHash('sha256').update(s.token).digest('hex'),transfer_journal_id:data.nativeJournalId,
  commit_token:data.commitToken,baseline_digest:data.baselineDigest};
}
async function committedRoute(req,res,s,action,provided){
 if(!goBackend)return json(res,503,{error:'Committed storage backend is unavailable',code:'committed_transfer_pending'});
 const data=provided??await body(req,action==='finalize'?8*1024*1024:16384),token=clientToken(req),instance=req.headers['x-client-instance'];
 if(!s){
  if(action!=='status'||!token||!committedScope(instance)||sessions.size>=maxSessions)return json(res,401,{error:'Committed recovery is not authorized'});
  s={token,instance,storageScope:data.storageScope,url:'',phase:'handoff-committed',expires:Date.now()+lifetime,inFlight:0,writes:0,reads:new Set()};
 }else if(!currentClient(req,res,s))return;
 if(s.handoff)return json(res,409,{error:'Browser transfer is already in progress',code:'handoff_busy'});
 let identity;try{identity=committedIdentity(s,data);}catch{return json(res,409,{error:'Committed transfer identity changed',code:'committed_transfer_binding'});}
 s.handoff=true;
 try{
  let value;
  if(action==='status')value=await goBackend.committed.status(identity);
  else if(action==='commit')value=await goBackend.committed.commit(identity);
  else if(action==='abort')value=await goBackend.committed.abort(identity);
  else if(action==='finalize'){
   if(data.sourceRetired!==true||s.inFlight)return json(res,503,{error:'Terminal request outcomes are still pending',code:'committed_transfer_pending'});
   if(data.storageVersion!==2||!Array.isArray(data.origins)||data.sessionStorageTransferVersion!==1||!Object.hasOwn(data,'sessionStorage'))throw Error('Full supported final storage is required');
   const url=webURL(data.url);await resolvePublic(url.hostname);
   const mode=nativeMode(allowedModes,data.mode);
   s.forward.finalSealed=true;
   value=await goBackend.committed.finalize({...identity,final_operation_id:data.finalOperationId,source_retired:true,url:url.href,pageState:data.pageState},
    toStorageState(data,url.origin),mode,data.environment,sessionStorageTransferOf(data));
  }else if(action==='activate'){
   if(data.sourceRetired!==true)throw Error('Source retirement is required');
   value=await goBackend.committed.activate({...identity,final_operation_id:data.finalOperationId,final_payload_digest:data.finalPayloadDigest,final_generation:data.finalGeneration});
  }else if(action==='acknowledge'){
   value=await goBackend.committed.acknowledge({...identity,final_operation_id:data.finalOperationId,final_payload_digest:data.finalPayloadDigest,
    final_generation:data.finalGeneration,destination_proof:data.destinationProof});
  }else throw Error('Unknown committed transfer operation');
  if(!s.forward){s.forward=newForward(s,data.openOperationId,value.url||value.final_payload?.url||'');s.forward.committedStorageTransferVersion=1;}
  bindCommittedReceipt(s,value);sessions.set(token,s);
  return json(res,200,committedForwardReceipt(s));
 }catch(error){return json(res,error.status===409?409:503,{error:'Committed storage transfer is pending; retained data is unchanged',code:error.code||'committed_transfer_pending'});}
 finally{s.handoff=false}
}
async function recoverCommittedOpen(req,res){
 if(!goBackend)return json(res,401,{error:'No admitted committed preparation is available'});
 const token=clientToken(req),instance=req.headers['x-client-instance'],state=await body(req);
 if(!token||!committedScope(instance)||state.committedStorageTransferVersion!==1||!committedScope(state.storageScope)||
  !validOpenOperationId(state.openOperationId)||!state.openOperationId.startsWith('op-')||state.storageVersion!==2||
  !Array.isArray(state.origins)||state.sessionStorageTransferVersion!==1||!Object.hasOwn(state,'sessionStorage')||sessions.size>=maxSessions)
  return json(res,401,{error:'No admitted committed preparation is available'});
 try{
  const url=webURL(state.url),mode=nativeMode(allowedModes,state.mode);
  const s={token,instance,url:url.href,storageScope:state.storageScope,phase:'handoff-prepared',committedNegotiated:true,
   expires:Date.now()+lifetime,inFlight:0,writes:0,reads:new Set()};
  const value=await goBackend.committed.open({...forwardIdentity(s,state.openOperationId),url:url.href,recover_only:true},
   toStorageState(state,url.origin),mode,state.environment,sessionStorageTransferOf(state));
  s.forward=newForward(s,state.openOperationId,url.href);s.forward.committedStorageTransferVersion=1;
  bindCommittedReceipt(s,value);sessions.set(token,s);return json(res,200,committedForwardReceipt(s));
 }catch{return json(res,503,{error:'Previously admitted committed preparation is unresolved',code:'committed_transfer_pending'});}
}
async function handoffGo(req,res,s){
 if(s.handoff)return json(res,409,{error:'Browser transfer is already in progress',code:'handoff_busy'});
 if(!['client','handoff-prepared','handoff-committed','transferred'].includes(s.phase))return json(res,409,{error:'Client ownership changed',code:'handoff_requests'});
 const priorPhase=s.phase;s.handoff=true;
 let admitted=false;
 try{
  const state=await body(req),operationId=state.openOperationId,isCommitted=state.committedStorageTransferVersion===1;
  if(isCommitted&&!s.committedNegotiated)throw Error('Committed storage transfer was not negotiated');
  if(!isCommitted&&s.inFlight)return json(res,409,{error:'Client still has active requests',code:'handoff_requests'});
  if(!isCommitted&&s.phase==='client')s.phase='transferring';
  if(state.storageVersion!==2||state.storageScope!==s.storageScope||!Array.isArray(state.origins)||state.sessionStorageTransferVersion!==1||!Object.hasOwn(state,'sessionStorage')||
   !validOpenOperationId(operationId))throw Error('Versioned storage and persistent open identity are required');
  if(s.forward&&s.forward.scope===s.storageScope&&s.forward.status!=='aborted'&&s.forward.operationId!==operationId)return json(res,409,{error:'A different preparation already owns this source',code:'handoff_revision'});
  const url=webURL(state.url);await resolvePublic(url.hostname);
  const mode=nativeMode(allowedModes,state.mode);
  const storageState=toStorageState(state,url.origin),transfer=sessionStorageTransferOf(state);
  s.recent=recentSites([...(s.recent||[]),...recentSites(state.recent)]);s.chrome=chromePreferences(state.chrome)||s.chrome;
  if(!s.forward||s.forward.operationId!==operationId)s.forward=newForward(s,operationId,url.href);
  if(isCommitted){s.forward.committedStorageTransferVersion=1;s.committedReturn=undefined;}
  else if(s.forward.committedStorageTransferVersion===1)throw Error('Committed operation cannot change protocols');
  admitted=true;s.phase='handoff-prepared';
  const opened=isCommitted?await goBackend.committed.open({url:url.href,pageState:state.pageState,...forwardIdentity(s,operationId)},storageState,mode,state.environment,transfer):
   await openHandoff(owner,{url:url.href,localProfile:s.localProfile,...forwardIdentity(s,operationId)},storageState,mode,state.environment,transfer);
  // Even a replay reads and hashes its body. A prepared receipt cannot bypass
  // the native same-nonce/different-payload collision check.
  if(isCommitted)bindCommittedReceipt(s,opened);else bindOpenReceipt(s,opened);
  return json(res,200,forwardReceipt(s));
 }catch(error){
  if(!admitted){s.phase=priorPhase;return json(res,effectiveModeError(error)?403:502,{error:effectiveModeError(error)?'Requested browser mode is disabled':'Server browser handoff failed',...(effectiveModeError(error)?{code:'mode_disabled'}:{})});}
  return json(res,error.code==='open_operation_conflict'?409:503,{...forwardReceipt(s),error:'Browser preparation is not confirmed; source and recovery data are retained',code:error.code==='open_operation_conflict'?error.code:'handoff_open_pending'});
 }finally{s.handoff=false}
}
async function handoff(req,res,s){
 if(s.sockets?.size)return json(res,409,{error:'Close active WebSockets before handoff',code:'handoff_requests'});
 if(!goBackend)return json(res,403,{error:'Local handoff requires a deferred Go backend',code:'handoff_backend_unavailable'});
 if(!handoffEnabled)return json(res,503,{error:'Server handoff is not enabled yet'});
 if(goBackend)return handoffGo(req,res,s);
 if(s.phase==='transferred')return json(res,200,s.forward?forwardReceipt(s):{phase:s.phase,viewer_url:s.viewerURL});
 if(s.phase==='handoff-prepared')return json(res,200,forwardReceipt(s));
 if(s.phase!=='client'||s.inFlight)return json(res,409,{error:'Client still has active requests',code:'handoff_requests'});
 s.phase='transferring';s.handoff=true;
 let opened;
 try{
  const state=await body(req);
  if(goBackend&&(state.storageVersion!==2||state.storageScope!==s.storageScope||!Array.isArray(state.origins)||state.sessionStorageTransferVersion!==1||!Object.hasOwn(state,'sessionStorage')))throw Error('Versioned persistent and tab storage with their session scope are required');
  s.recent=recentSites([...(s.recent||[]),...recentSites(state.recent)]);
  s.chrome=chromePreferences(state.chrome)||s.chrome;
  const url=webURL(state.url);await resolvePublic(url.hostname);
  const mode=nativeMode(allowedModes,state.mode);
  const storageState=toStorageState(state,url.origin,{legacy:!goBackend});
  opened=await openHandoff(owner,{url:url.href},storageState,mode,state.environment,sessionStorageTransferOf(state,{legacy:!goBackend}));
  if(process.env.CLIENT_FIRST_DEBUG==='1')console.log('handoff prepared',new URL(opened.url).hostname);
  if(s.serverId)serverSessions.delete(s.serverId);
  s.serverId=opened.session_id;s.returnURL=undefined;s.bootstrap=undefined;s.autoReturned=false;s.nextIdleCheck=0;s.returnRevision=undefined;s.returnScope=undefined;s.returnOwner=undefined;s.restoreLeases=undefined;s.completedReturnRevision=undefined;s.completedReturnOwner=undefined;s.failedReturnRevision=undefined;s.returnFailure=undefined;
  serverSessions.set(s.serverId,s);
  s.viewerURL=live.link(opened.session_id);
  s.forward={revision:randomUUID(),owner:s.instance,scope:s.storageScope,serverId:s.serverId,viewerURL:s.viewerURL,url:url.href,status:'prepared',...(goBackend?{deferredActivationVersion:1,activationState:'prepared',retired:false}:{})};
  s.phase='handoff-prepared';
  return json(res,200,forwardReceipt(s));
 }catch(e){
  if(!opened&&e.opened)opened=e.opened;
  if(opened){
   try{if(goBackend)await goBackend.abortForward(owner,opened.session_id);else await act(owner,{session_id:opened.session_id,action:'close'});}
   catch{
    s.serverId=opened.session_id;serverSessions.set(s.serverId,s);
    s.forward={revision:randomUUID(),owner:s.instance,scope:s.storageScope,serverId:s.serverId,url:s.url,status:'aborting',...(goBackend?{deferredActivationVersion:1,activationState:'unverified',retired:false}:{})};
    s.phase='handoff-prepared';
    return json(res,503,{...forwardReceipt(s),error:'Staged browser cancellation is still pending; original local state is retained',code:'handoff_pending'});
   }
  }
  s.phase='client';
  if(process.env.CLIENT_FIRST_DEBUG==='1')console.log('handoff failed:',String(e.message).slice(0,200));
  return json(res,502,{error:'Server browser handoff failed'});
 }finally{s.handoff=false}
}
const server=http.createServer({maxHeaderSize:32768},async(req,res)=>{
 try{
  const path=new URL(req.url,'http://127.0.0.1').pathname,host=req.headers.host;
  // The Go capacity call is async; the pool helper's callback remains pure.
  const poolCapacity=workerEnabled&&path==='/internal/pool/status'&&req.method==='GET'&&authorizedPool(req)?await capacity(owner):null;
  if(poolStatus(req,res,path,()=>({kind:'client',...poolCapacity,availableClients:Math.max(0,maxSessions-sessions.size)})))return;
  if(workerEnabled&&path==='/internal/pool/new'){if(!authorizedPool(req))return json(res,401,{error:'Unauthorized'});return mint(req,res);}
  if(workerEnabled&&resourceOrigin&&host===new URL(resourceOrigin).host&&(path.startsWith('/p/')||path.startsWith('/r/'))){if(await serveResource(req,res,path))return;}
  if(host===mirrorHost){
   if(await serveResource(req,res,path))return;
   if(!serverOnly&&live&&await live.handle(req,res,path))return;
   return json(res,404,{error:'Unknown mirror route'});
  }
  if(host!==clientHost)return json(res,404,{error:'Unknown host'});
  if(localEnabled&&goBackend&&path==='/live-view'&&req.method==='POST'){
   const s=auth(req),data=await body(req,1024*1024);
   // A live WebRTC stream can outlive its signalling socket. The acknowledged owner lease authorizes rendering.
   if(!s||s.phase!=='client'||s.handoff||s.painting||s.instance!==req.headers['x-client-instance']||s.committedReturn?.nativeReceipt?.transfer_phase!=='acknowledged')return json(res,409,{error:'Live source unavailable'});
   s.painting=true;
   try{return json(res,200,await goBackend.liveView(s.serverId,createHash('sha256').update(s.token).digest('hex'),data))}
   finally{s.painting=false}
  }
  if(!serverOnly&&goBackend&&localEnabled&&path==='/view-api/return-client'&&req.method==='POST'){
   const control=/^View ([\w.-]+)$/.exec(req.headers.authorization||'')?.[1];
   if(!control||req.headers.origin!==new URL(base).origin)return json(res,403,{error:'Control viewer required'});
   const data=await body(req,16384);
   try{return json(res,200,await adoptControl(control,data));}
   catch(e){return json(res,409,{error:e.code==='local_capacity'?'Local capacity reached':e.code==='startup_busy'?'Страница ещё запускается. Повторите переход.':'Состояние страницы пока нельзя перенести. Серверная вкладка сохранена.'});}
  }
  if(serverOnly&&path==='/view-api/bootstrap'){
   if(req.method!=='GET')return json(res,405,{error:'GET required'});
   return json(res,200,{...(goBackend?.launcher?.bootstrap()||{startURL,allowedModes:(goBackend?.allowedModes()||allowedModes).filter(mode=>mode!=='scramjet')}),publicLaunch});
  }
  if(path==='/view-api/launcher')return publicLauncher.handle(req,res);
  if(serverOnly&&path==='/view-api/start'){
   if(req.method!=='POST')return json(res,405,{error:'POST required'});
   try{
    if(!goBackend?.launcher)throw Object.assign(Error('Private launcher is unavailable'),{status:503,code:'launcher_unavailable'});
    const opened=await goBackend.launcher.start({authorization:req.headers.authorization,requestOrigin:req.headers.origin,input:await body(req,16384)});
    const previous=serverSessions.get(opened.session_id);
    serverSessions.set(opened.session_id,{...previous,serverOnly:true,expires:Date.now()+opened.expires_in*1000,recent:previous?.recent||[],viewerURL:opened.url});
    return json(res,200,opened);
   }catch(error){return json(res,[400,401,403,409,503].includes(error.status)?error.status:400,{error:error.code?error.message:'Invalid server launch request',code:error.code||'invalid_launch_request'});}
  }
  if(serverOnly&&await live.handle(req,res,path))return;
  if(req.method==='GET'&&path==='/'){
   res.writeHead(200,{...staticHeaders,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':'frame-ancestors '+frameAncestors});
   return res.end(buildClientViewer({allowedModes}));
  }
  if(req.method==='GET'&&assets.has(path)){
   const [file,mime]=assets.get(path);
   res.writeHead(200,{...staticHeaders,'Content-Type':mime});
   return res.end(await clientAsset(path,file));
  }
  if(req.method!=='POST'||!['/local-tool','/hello','/operation-id','/transport','/handoff','/recover-handoff','/complete-handoff','/abort-handoff','/activate-handoff','/complete-return','/cancel-return','/renew-return','/commit-handoff','/finalize-handoff','/transfer-status','/abort-transfer','/ack-transfer','/retire-return','/final-return','/ack-final-return'].includes(path))return json(res,404,{error:'Unknown client route'});
  if(!localEnabled)return json(res,403,{error:'Local browser mode is disabled',code:'mode_disabled'});
  const s=auth(req);
  if(path==='/hello')res.setHeader('X-DB-Socket-Origin',new URL(mirror).origin);
  const instance=req.headers['x-client-instance'];
  if(typeof instance!=='string'||!/^[a-f0-9-]{36}$/.test(instance))return json(res,400,{error:'Invalid client instance'});
   if(path==='/recover-handoff')return await recoverHandoff(req,res);
   if(path==='/transfer-status'){const data=await body(req,16384);return data.returnSourceSessionId?await committedReturnRoute(req,res,s,'status',data):await committedRoute(req,res,s,'status',data);}
   if(path==='/hello'&&(!s||s.committedReturn)){const data=await body(req,16384);if(s?.committedReturn||data.returnSourceSessionId)return await recoverCommittedReturnClient(req,res,s,data);}
   if(!s){if(path==='/handoff')return await recoverCommittedOpen(req,res);return json(res,401,{error:'Client link expired or invalid'});}
  if(path==='/hello'){
   if(s.forward?.committedStorageTransferVersion===1&&s.forward.status!=='aborted'){if(!currentClient(req,res,s))return;return json(res,200,committedForwardReceipt(s));}
   if(s.phase==='handoff-prepared'){
    if(!currentClient(req,res,s))return;
    return json(res,200,forwardReceipt(s));
   }
   if(s.phase==='transferred'){
     if(s.forward?.deferredActivationVersion===1&&s.forward.activationState!=='activated'&&!currentClient(req,res,s))return;
     return json(res,200,s.forward?forwardReceipt(s):{phase:s.phase,viewer_url:s.viewerURL});
    }
   if(s.handoff||(s.instance!==instance&&s.inFlight))return json(res,409,{error:'Previous client is still busy'});
   if(s.phase==='returning'){
    s.handoff=true;
    try{await stageClientReturn(s,s.serverId);ownRestoreScope(s,instance);}
    catch{return json(res,503,{error:'Could not prepare browser state; the staged copy is retained'});}
    finally{s.handoff=false}
   }else s.phase='client';
   s.instance=instance;
   let committedCapability;
   if(goBackend&&!s.localProfile)try{const current=await goBackend.capacity();if(current.committedStorageTransferVersion===1&&typeof current.transferJournalId==='string'&&current.transferJournalId){committedCapability={committedStorageTransferVersion:1,transferJournalId:current.transferJournalId};s.committedNegotiated=true;}}catch{}
   return json(res,200,{...committedCapability,allowedModes:goBackend?.allowedModes()||allowedModes,url:s.url,phase:s.phase,handoff:handoffEnabled,storageTransferVersion:2,...(goBackend?{sessionStorageTransferVersion:1,deferredActivationVersion:1}:{}),clientAssetVersion,storageScope:s.phase==='returning'?s.returnScope:s.storageScope,retiredStorageScopes:s.retiredStorageScopes||[],recent:s.recent||[],chrome:s.chrome,...(s.bootstrap?{bootstrap:s.bootstrap}:{}),...(s.phase==='returning'?{returnRevision:s.returnRevision}:{}),...(s.forward?.status==='aborted'&&s.forward.owner===instance&&s.forward.scope===s.storageScope?{handoffRevision:s.forward.revision,handoffOwner:s.forward.owner,handoffStatus:'aborted'}:{})});
  }
  if(path==='/commit-handoff')return await committedRoute(req,res,s,'commit');
  if(path==='/finalize-handoff')return await committedRoute(req,res,s,'finalize');
  if(path==='/abort-transfer')return await committedRoute(req,res,s,'abort');
  if(path==='/ack-transfer')return s.committedReturn?await committedReturnRoute(req,res,s,'acknowledge'):await committedRoute(req,res,s,'acknowledge');
  if(path==='/retire-return')return await committedReturnRoute(req,res,s,'retire');
  if(path==='/final-return')return await committedReturnRoute(req,res,s,'final');
  if(path==='/ack-final-return')return await committedReturnRoute(req,res,s,'ackFinal');
  if(path==='/complete-handoff')return await completeHandoff(req,res,s);
  if(path==='/abort-handoff')return await abortHandoff(req,res,s);
   if(path==='/activate-handoff')return s.forward?.committedStorageTransferVersion===1?await committedRoute(req,res,s,'activate'):await activateHandoff(req,res,s);
  if(path==='/complete-return')return await completeReturn(req,res,s);
  if(path==='/cancel-return')return await cancelReturn(req,res,s);
   if(path==='/renew-return')return await renewReturn(req,res,s);
  if(!currentClient(req,res,s))return;
  if(path==='/local-tool'){
   const {reply}=await body(req,512*1024);
   const current=()=>auth(req)===s&&s.instance===instance&&s.phase==='client'&&!s.handoff&&s.committedReturn?.nativeReceipt?.transfer_phase==='acknowledged';
   if(!current()||!goBackend)return json(res,409,{error:'Local owner unavailable'});
   const poll=new AbortController();
   if(!reply){s.toolPoll?.abort();s.toolPoll=poll;res.once('close',()=>poll.abort())}
   let command;
   try{command=await goBackend.localTool(s.serverId,createHash('sha256').update(s.token).digest('hex'),reply,poll.signal)}
   catch{return json(res,409,{error:'Local tool unavailable'})}
   finally{if(s.toolPoll===poll)delete s.toolPoll}
   if(!current())return json(res,409,{error:'Local owner changed'});
   return json(res,200,command);
  }
  if(path==='/operation-id')return json(res,200,{operationId:`op-${Date.now()}-${randomUUID()}`});
  if(path==='/transport'){if(s.phase==='client'){s.bootstrap=undefined;s.retiredStorageScopes=[];}return transport(req,res,s);}
  return await handoff(req,res,s);
 }catch(e){if(res.destroyed||res.writableEnded)return;if(!res.headersSent)json(res,500,{error:'Client viewer failed'});else res.end()}
});
function createLocalSession(url){
 sweep();
 if(sessions.size>=maxSessions)throw Object.assign(Error('Client viewer session capacity reached'),{status:409,code:'capacity'});
 const token=capability(32);
 sessions.set(token,{token,url,phase:'new',storageScope:randomUUID(),expires:Date.now()+lifetime,inFlight:0,writes:0,reads:new Set()});
 return {url:base+'/#'+token,expires_in:lifetime/1000};
}
async function mint(req,res){
 let openOperationId;
 try{
  if(req.method!=='POST')return json(res,404,{error:'Unknown control route'});
  sweep();
  const input=await body(req,16384);
  if(input.launcher===true){
   if(Object.keys(input).some(key=>key!=='launcher'))throw Object.assign(Error('Invalid launcher mint request'),{status:400,code:'invalid_launch_request'});
   if(!serverOnly||!goBackend?.launcher)throw Object.assign(Error('Private launcher is unavailable'),{status:503,code:'launcher_unavailable'});
   return json(res,200,await goBackend.launcher.mint());
  }
  const raw=input.url,url=raw?webURL(raw):null;
  const nativeLaunch=input.prepare===true||input.launchToken!==undefined;
  const mode=input.mode??(nativeLaunch||!localEnabled?nativeMode(allowedModes):'scramjet');requireMode(allowedModes,mode);
  // Only the private native launcher admits the engine's exact built-in demo.
  // Local transport and arbitrary reserved domains retain their DNS policy.
  if(url&&!(nativeLaunch&&mode!=='scramjet'&&url.href==='https://demo.invalid/fixture'))await resolvePublic(url.hostname);
  if(mode!=='scramjet'||nativeLaunch){
   if(!goBackend)throw Object.assign(Error('Configured server launch requires the Go backend'),{status:503});
   if(input.prepare===true){
    if(input.launchToken!==undefined||input.openOperationId!==undefined)throw Object.assign(Error('Preparation requires a fresh operation'),{status:400,code:'invalid_server_launch'});
    return json(res,200,await goBackend.prepareServerLaunch({url:url?.href||'',mode}));
   }
   const opened=await goBackend.openServer({launchToken:input.launchToken,...(raw!==undefined?{url:url?.href||''}:{}),...(input.mode!==undefined?{mode:input.mode}:{})});
   openOperationId=opened.open_operation_id;
   if(opened.open_state!=='active'||opened.alive!==true)throw Object.assign(Error('Server browser startup is pending'),{status:503,code:'server_open_pending'});
   let session=serverSessions.get(opened.session_id);
   if(!session){session={serverOnly:true,expires:opened.open_expires_at,recent:[],viewerURL:live.link(opened.session_id)};serverSessions.set(opened.session_id,session);}
   return json(res,200,{url:session.viewerURL,expires_in:Math.max(0,Math.floor((session.expires-Date.now())/1000)),server_only:true,session_id:opened.session_id,openOperationId,mode:opened.display_mode});
  }
  json(res,200,createLocalSession(url?.href||''));
 }catch(e){json(res,[400,403,409,410,503].includes(e.status)?e.status:400,{error:e.code==='mode_disabled'?'Requested browser mode is disabled':openOperationId?'Server browser startup is not confirmed':'Cannot open this URL',...(e.code?{code:e.code}:{}),...(openOperationId?{openOperationId}:{})})}
}
const control=http.createServer((req,res)=>{if(req.url!=='/new')return json(res,404,{error:'Unknown control route'});return mint(req,res);});
await mkdir(new URL('.', 'file://'+controlPath).pathname,{recursive:true,mode:0o700});
await unlink(controlPath).catch(e=>{if(e.code!=='ENOENT')throw e});
await new Promise((resolve,reject)=>control.once('error',reject).listen(controlPath,resolve));
await chmod(controlPath,0o600);
const localSocket=localEnabled&&socketBridge({origin:new URL(base).origin,host:mirrorHost,sessions});
if(live)live.attach(server,serverOnly?clientHost:mirrorHost,localSocket);
else if(localSocket)server.on('upgrade',localSocket);
await new Promise((resolve,reject)=>server.once('error',reject).listen(port,bindAddress,resolve));
console.log(serverOnly?'Server browser viewer listening on loopback; separate resource origin configured':'Client-first viewer listening on loopback; separate mirror origin configured');
let stopping=false;
async function stop(){
 if(stopping)return;stopping=true;clearInterval(timer);control.close();server.close();server.closeAllConnections();
 await dispatcher?.destroy();await shutdown?.();await closePublicProxy();await unlink(controlPath).catch(()=>{});
}
for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>void stop().finally(()=>process.exit(0)));
