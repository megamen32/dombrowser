// Optional Go backend for the existing client-first viewer. The JavaScript
// shell, Scramjet executor and public network policy remain the same.
import http from 'node:http';
import https from 'node:https';
import {isIP} from 'node:net';
import {readFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {buildLiveViewer} from '../../engine/viewer-bundle.mjs';
import {signViewToken,verifyViewToken,viewerMayCall,viewerURL} from '../../engine/view-token.mjs';
import {sessionStorageTransferOf} from './handoff.mjs';
import {createCommittedBackend} from './committed-backend.mjs';
import {createCommittedReturnBackend} from './committed-return-backend.mjs';
import {createServerLaunchTokens} from './server-launch-token.mjs';
import {createServerLauncher,configuredStartURL} from './server-launcher.mjs';
import {configuredModes,checkedModes,intersectModes,requireMode,nativeMode} from '../../engine/mode-policy.mjs';

const MAX_STATE=8*1024*1024,MAX_COMMITTED_RESPONSE=32*1024*1024;
const committedActions=new Set(['commit-transfer','finalize-transfer','transfer-status','activate-transfer','abort-transfer','ack-transfer','retire-return','final-return','ack-final-return']);
const hopHeaders=new Set(['connection','proxy-connection','proxy-authenticate','proxy-authorization','transfer-encoding','upgrade','te','trailer','keep-alive']);
function proxyHeaders(headers){
 const omit=new Set([...hopHeaders,...String(headers.connection||'').split(',').map(x=>x.trim().toLowerCase())]);
 return Object.fromEntries(Object.entries(headers).filter(([key])=>!omit.has(key.toLowerCase())));
}
const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}).end(JSON.stringify(value));};
async function readBody(req,limit=65536){
 const chunks=[];let size=0;
 for await(const part of req){size+=part.length;if(size>limit)throw Error('Request too large');chunks.push(part);}
 const raw=Buffer.concat(chunks),value=JSON.parse(raw.toString('utf8')||'{}');
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid request');
 return {raw,value};
}
const returnConflicts=new Map([
 ['IndexedDB cannot be returned to the local browser','Не удалось перенести базу данных сайта в локальный браузер. Серверная сессия сохранена.'],
 ['partitioned cookies cannot be returned to the local browser','Перенос изолированных cookies этого сайта пока не поддерживается. Серверная сессия сохранена.'],
 ['the page still has active writes; retry when they complete','Страница ещё отправляет данные. Дождитесь завершения и попробуйте переключиться снова.'],
 ['leave one tab open before returning to the client','Оставьте одну вкладку открытой, затем переключитесь в локальный режим.'],
 ['storage exceeds the handoff budget','Данные сайта превышают допустимый размер переноса. Серверная сессия сохранена.'],
 ...['page changed during transfer; retry','browser changed during transfer; retry','storage changed during transfer; retry','browser tabs changed during transfer; retry','return preparation expired or changed']
  .map(reason=>[reason,'Страница изменилась во время переноса. Повторите переключение; серверная сессия сохранена.'])
]);
function engineError(status,action='',body=''){
 let message=status?'Go browser request failed (HTTP '+status+')':'Go browser is unavailable';
 let code;
 // Only exact, static handoff conflicts can reach the public viewer. Backend
 // messages outside this allowlist may contain URLs or browser storage data.
 if(status===409&&(action==='prepare-return'||action==='commit-return'))try{
  const value=JSON.parse(body);
  message=returnConflicts.get(value?.error)||message;
  if(value?.error==='IndexedDB cannot be returned to the local browser'||value?.error==='partitioned cookies cannot be returned to the local browser')code='unsupported_client_storage';
 }catch{}
 if(status===503&&action==='commit-return')try{
  if(JSON.parse(body)?.error==='browser return disposal is pending; retry the same ticket'){
   message='Серверный браузер ещё завершает закрытие. Данные для переноса сохранены. Повторите переключение.';
  }
 }catch{}
 const error=Error(message);
  if(['open','open-status','abort-open','open-server','open-server-status','abort-server-open','transfer-status','prepare-return','retire-return','final-return','ack-final-return','ack-transfer'].includes(action))try{const value=JSON.parse(body);error.operationReceipt=value;if(status===409&&value?.code==='open_operation_conflict')code=value.code;}catch{}
 if(code)error.code=code;
 if(status)error.status=status;
 return error;
}
function checkedOrigin(raw){
 if(!raw)return '';
 const u=new URL(raw);
 if(u.origin!==raw.replace(/\/$/,'')||u.username||u.password||!(u.protocol==='https:'||(u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname))))throw Error('Invalid resource origin');
 return u.origin;
}

export async function createGoBackend({
 url=process.env.DOM_GO_ENGINE_URL,tokenFile=process.env.DOM_GO_ENGINE_TOKEN_FILE,
 publicBase='',resourceOrigin:origin=process.env.DOM_MIRROR_RESOURCE_ORIGIN||'',
 frontRoute=process.env.DOM_MIRROR_ROUTE_ID||'',
 ttlSeconds=Number(process.env.DOM_MIRROR_VIEW_TTL_S||43200),
 frameAncestors=process.env.DOM_MIRROR_FRAME_ANCESTORS||"'self'",
 now=()=>Math.floor(Date.now()/1000),onHello=null,onReturnClient=null,
 allowedModes=configuredModes(),canonicalRoot=false,startURL=configuredStartURL(),publicLaunch=false,
 launcherStateDir=process.env.DOMBROWSER_LAUNCHER_STATE_DIR,launcherCheckURL=null
}={}){
 const configured=checkedModes(allowedModes);
 let effectiveModes=configured;
 if(typeof frontRoute!=='string'||(frontRoute&&!/^[a-z0-9][a-z0-9-]{0,62}$/.test(frontRoute)))throw Error('Invalid Go adapter front route');
 const backend=new URL(url);
 if(!['http:','https:'].includes(backend.protocol)||backend.username||backend.password||backend.pathname!=='/'||backend.search||backend.hash)throw Error('DOM_GO_ENGINE_URL must be an HTTP(S) origin');
 if(backend.protocol==='http:'&&!['127.0.0.1','localhost','[::1]'].includes(backend.hostname))throw Error('Remote DOM_GO_ENGINE_URL requires HTTPS; HTTP is limited to loopback');
 if(!tokenFile)throw Error('DOM_GO_ENGINE_TOKEN_FILE is required for the Go backend');
 const secret=(await readFile(tokenFile,'utf8')).trim();
 if(!/^[\x21-\x7e]{32,4096}$/.test(secret))throw Error('Invalid Go engine token file');
 const key=createHash('sha256').update('dombrowser:view-key:v1\n'+secret).digest();
 const serverLaunchTokens=createServerLaunchTokens({key,backendOrigin:backend.origin,frontRoute,now});
 const client=backend.protocol==='https:'?https:http;
 const upstreamTLS=backend.protocol==='https:'?{servername:isIP(backend.hostname.replace(/^\[|\]$/g,''))?'':backend.hostname}:{};
 const agent=new client.Agent({keepAlive:true,maxSockets:64});
 const known=new Map(),sockets=new Set();
 const committed=createCommittedBackend({request,adoptFinal(value){
  const previous=known.get(value.session_id);
  if(previous?.committedTransfer&&previous.committedTransfer!==value.transfer_id)throw Error('Committed native session identity changed');
  known.set(value.session_id,{...previous,expires:now()+ttlSeconds,pending:previous?.pending||null,
   committedTransfer:value.transfer_id,committedReceipt:Object.fromEntries(['transfer_id','transfer_journal_id','commit_token','baseline_digest','source_instance','storage_scope','owner_capability_digest','final_operation_id','final_payload_digest','final_generation','transfer_revision','transfer_phase'].map(key=>[key,value[key]])),sessionStorageTransferVersion:1,
   activation:{token:value.activation_token,state:value.activation_state||'prepared',dispatchRequested:value.transfer_phase!=='final-prepared'}});
 }});
 const committedReturn=createCommittedReturnBackend({key,request});
 const resourceOrigin=checkedOrigin(origin);
 const page=buildLiveViewer(true,{allowedModes:configured,canonicalRoot,startURL,publicLaunch});
 let stopped=false;
 function validate(id){
  const item=known.get(id);
  if(!item||item.expires<=now())throw Error('Browser session expired');
  return item;
 }
  function activeSession(id){
   const item=validate(id);
   if(item.activation?.state!=='activated')throw Object.assign(Error('Browser activation is not confirmed'),{status:409,code:'handoff_activation_pending'});
   return item;
  }
  const activationPending=()=>Object.assign(Error('Browser activation is still pending; retain the prepared state'),{status:503,code:'handoff_activation_pending'});
  function activationReceipt(id,item,value){
   if(value?.session_id!==id||value.closed===true||value.usable===false||!['prepared','activating','activated'].includes(value.activation_state))throw activationPending();
   item.activation.state=value.activation_state;
   return {session_id:id,activation_state:value.activation_state};
  }
  async function activateForward(_owner,id){
   const item=validate(id),activation=item.activation;
   if(item.committedTransfer)throw activationPending();
   if(!activation||typeof activation.token!=='string'||!activation.token||activation.state==='aborted')throw activationPending();
   if(activation.state==='activated'){
     let current;try{current=await request('activation-status',{session_id:id,activation_token:activation.token});}catch{throw activationPending();}
     const receipt=activationReceipt(id,item,current);
     if(receipt.activation_state!=='activated')throw activationPending();
     return receipt;
    }
   // This sticky intent also protects a retired Local source when the native
   // request never reached the engine. Only activation may now be retried.
   activation.dispatchRequested=true;activation.state='activating';
   let result;
   try{result=await request('activate',{session_id:id,activation_token:activation.token});}
   catch{
    try{result=await request('activation-status',{session_id:id,activation_token:activation.token});}
    catch{throw activationPending();}
   }
   if(result?.session_id===id&&result.activation_state==='aborted'&&result.closed===true){
    activation.state='aborted';return {session_id:id,activation_state:'aborted',closed:true};
   }
   const receipt=activationReceipt(id,item,result);
   if(receipt.activation_state!=='activated')throw activationPending();
   return receipt;
  }
  async function abortForward(_owner,id){
   const item=validate(id),activation=item.activation;
   if(item.committedTransfer)throw activationPending();
   if(!activation||!activation.token||activation.dispatchRequested||!['prepared','aborted'].includes(activation.state))throw activationPending();
   if(activation.state==='aborted')return {session_id:id,activation_state:'aborted',closed:true};
   const result=await request('abort-prepared',{session_id:id,activation_token:activation.token});
   if(result?.session_id!==id||result.activation_state!=='aborted'||result.closed!==true)throw activationPending();
   activation.state='aborted';
   // Retain the exact disposal receipt so a lost public ACK is idempotent.
   return {session_id:id,activation_state:'aborted',closed:true};
  }
 function request(action,payload={},timeout=30000,preparedRaw,nativeInstanceId='',signal){
  if(stopped)return Promise.reject(engineError());
  if(['open','finalize-transfer','prepare-return','retire-return','final-return','ack-final-return','commit-return','renew-return','cancel-return'].includes(action))requireMode(effectiveModes,'scramjet');
  if(['open','finalize-transfer','open-server'].includes(action))nativeMode(effectiveModes,payload.mode);
  const lease=known.get(payload.session_id)?.localProfile;
  if(lease&&['prepare-return','renew-return','commit-return','cancel-return','status','retire-return','final-return','ack-final-return','transfer-status'].includes(action))payload={...payload,local_profile:lease};
  const raw=preparedRaw??Buffer.from(JSON.stringify(payload));
  const responseLimit=committedActions.has(action)||payload.committedStorageTransferVersion===1?MAX_COMMITTED_RESPONSE:MAX_STATE;
  if(raw.length>MAX_STATE)return Promise.reject(Error('Browser state exceeds the handoff budget'));
  return new Promise((resolve,reject)=>{
   let done=false,q;
   const finish=(error,value)=>{if(done)return;done=true;clearTimeout(deadline);if(error)reject(error);else resolve(value);};
   const deadline=setTimeout(()=>{q?.destroy();finish(engineError());},timeout);deadline.unref?.();
   q=client.request(backend,{path:'/internal/client/'+action,method:'POST',agent,signal,
    headers:{Authorization:'Engine '+secret,'Content-Type':'application/json','Content-Length':raw.length,...(nativeInstanceId?{'X-DOMBrowser-Worker-Instance':nativeInstanceId}:{})}},res=>{
    const chunks=[];let size=0;
    res.on('data',part=>{size+=part.length;if(size>responseLimit){res.destroy();q.destroy();finish(engineError());}else chunks.push(part);});
    res.once('error',()=>finish(engineError()));res.once('aborted',()=>finish(engineError()));
    res.once('end',()=>{
     const responseBody=Buffer.concat(chunks).toString('utf8');
     if(action==='prepare-return'&&res.statusCode===409&&(responseBody.includes('browser execution changed during storage transfer')||payload.committedStorageTransferVersion===1&&/page requests are still active|the page still has active writes/.test(responseBody)))return finish(Object.assign(engineError(409),{code:'startup_busy'}));
     if(process.env.DOM_CST_DEBUG==='1'&&(committedActions.has(action)||payload.committedStorageTransferVersion===1))try{
      const value=JSON.parse(responseBody),diagnostic={component:'committed-private',action,status:res.statusCode};
      for(const field of ['code','transfer_phase','transfer_revision','final_generation','pending','native_copy_available','storage_verified','activation_state','alive','source_retired','source_closed','closed'])if(value[field]!==undefined)diagnostic[field]=value[field];
      diagnostic.hasPayload=Boolean(value.payload_json||value.final_payload_json||value.baseline_payload_json);
      if(['committed storage transfer version is required','invalid client adapter request','complete supported storage versions and snapshot are required','final activation lineage changed'].includes(value.error))diagnostic.reason=value.error;
      if(typeof value.error==='string'){
       const reasons=[['historical_realm','historical native application realm has no covered terminal admission receipt'],
        ['prefix_unmatched','native request prefix has unmatched producer admissions for frame '],
        ['prefix_identity','native source producer identity is not current'],['prefix_changed','native source changed while its admission prefix was flushed'],
        ['prefix_redirect','native prefix redirect chain has no exact source root'],
        ['native_pending','native terminal request completion is pending'],['native_pending','native terminal request continuation is pending'],
        ['response_identity','committed response lost its native request identity'],['repeated_id','committed request identity repeated'],
        ['page_requests','page requests are still active; retry storage transfer after they complete']];
       const codes=[...new Set(reasons.filter(([,text])=>value.error.includes(text)).map(([code])=>code))];
       if(codes.length)diagnostic.reasonCodes=codes;
      }
      console.warn(JSON.stringify(diagnostic));
     }catch{}
     if(res.statusCode<200||res.statusCode>=300)return finish(engineError(res.statusCode,action,responseBody));
     try{finish(null,JSON.parse(responseBody));}catch{finish(engineError());}
    });
   });
   q.once('error',()=>finish(engineError()));
   q.end(raw);
  });
 }
 async function backendCapacity(){
  const value=await request('capacity');
  effectiveModes=intersectModes(configured,value.allowedModes);
  return {...value,allowedModes:[...effectiveModes]};
 }
 const serverRequests=new Map();
 const serverPending=()=>Object.assign(Error('Server browser startup is pending; retry the same launch operation'),{status:503,code:'server_open_pending'});
 function serverReceipt(value,record){
  const aborted=value?.open_state==='aborted'&&value.closed===true;
  if(value?.server_only!==true||value.open_operation_id!==record.id||
   typeof value.nativeInstanceId!=='string'||!value.nativeInstanceId||record.nativeInstance&&record.nativeInstance!==value.nativeInstanceId||
   !Number.isSafeInteger(value.open_expires_at)||value.open_expires_at<=now()*1000||
   record.expires!==value.open_expires_at)throw serverPending();
  if(!aborted||value.open_payload_digest){
   if(!/^[a-f0-9]{64}$/.test(value.open_payload_digest||'')||record.digest&&record.digest!==value.open_payload_digest)throw serverPending();
  }
  record.nativeInstance=value.nativeInstanceId;
  if(value.open_payload_digest)record.digest=value.open_payload_digest;
  if(aborted){if(value.alive===true)throw serverPending();if(value.session_id)known.delete(value.session_id);return value;}
  if(value.opening===true||value.abort_pending===true)throw serverPending();
  if(value.open_state!=='active'||value.alive!==true||typeof value.session_id!=='string'||!value.session_id)throw serverPending();
  const available=intersectModes(effectiveModes,value.allowedModes);
  nativeMode(available,value.display_mode);
  known.set(value.session_id,{expires:Math.min(Math.floor(value.open_expires_at/1000),now()+ttlSeconds),serverOnly:true,nativeInstanceId:value.nativeInstanceId,
   allowedModes:available.filter(mode=>mode!=='scramjet'),pending:null,activation:{state:'activated'}});
  return value;
 }
 async function prepareServerLaunch({url='',mode}={}){
  const capacity=await backendCapacity();
  if(capacity.serverOpenVersion!==1)throw Object.assign(Error('Native server launcher is unavailable'),{status:503,code:'server_launcher_unavailable'});
  return serverLaunchTokens.prepare({url,mode:nativeMode(effectiveModes,mode),nativeInstanceId:capacity.nativeInstanceId??''});
 }
 function serverRecord(launchToken){
  const prepared=serverLaunchTokens.verify(launchToken),id=prepared.id;
  for(const [key,value] of serverRequests)if(value.expires<=now()*1000)serverRequests.delete(key);
  let record=serverRequests.get(id);
  if(!record){
   if(serverRequests.size>=1024)throw serverPending();
   const payload={open_operation_id:id,url:prepared.url,mode:prepared.mode},raw=Buffer.from(JSON.stringify(payload));
   record={...prepared,nativeInstance:prepared.instance,payload,raw,digest:createHash('sha256').update(raw).digest('hex')};
   serverRequests.set(id,record);
  }
  return record;
 }
 async function openServer({launchToken,url,mode}={}){
  const record=serverRecord(launchToken);
  if(url!==undefined&&url!==record.url||mode!==undefined&&mode!==record.mode)throw Object.assign(Error('Server launch identity was reused with different data'),{status:409,code:'open_operation_conflict'});
  nativeMode(effectiveModes,record.mode);
  let value;
  try{value=await request('open-server',record.payload,30000,record.raw,record.instance);}
  catch(error){
   if(error.code==='open_operation_conflict'||error.status===400||error.status===401||error.status===403)throw error;
   try{value=await request('open-server-status',{open_operation_id:record.id},30000,undefined,record.instance);}
   catch{throw serverPending();}
  }
  return serverReceipt(value,record);
 }
 async function recoverServerOpen({launchToken}={}){
  const record=serverRecord(launchToken);
  return serverReceipt(await request('open-server-status',{open_operation_id:record.id},30000,undefined,record.instance),record);
 }
 async function abortServerOpen({launchToken}={}){
  const record=serverRecord(launchToken);
  return serverReceipt(await request('abort-server-open',{open_operation_id:record.id},30000,undefined,record.instance),record);
 }
 async function launcherSessionStatus(session){
  if(!session||typeof session.id!=='string'||!session.id||typeof session.nativeInstanceId!=='string'||!session.nativeInstanceId||!Number.isSafeInteger(session.expires))throw serverPending();
  const expired=session.expires<=now()*1000;
  const value=await request(expired?'expire':'status',{session_id:session.id},30000,undefined,session.nativeInstanceId);
  if(value.closed===true){known.delete(session.id);return {closed:true};}
  if(expired||value.server_only!==true||value.alive!==true||value.session_id!==session.id||value.nativeInstanceId!==session.nativeInstanceId)throw serverPending();
  const available=intersectModes(effectiveModes,value.allowedModes).filter(mode=>mode!=='scramjet');
  nativeMode(available,value.display_mode);
  known.set(session.id,{expires:Math.min(Math.floor(session.expires/1000),now()+ttlSeconds),serverOnly:true,nativeInstanceId:session.nativeInstanceId,
   allowedModes:available,pending:null,activation:{state:'activated'}});
  return value;
 }
 async function ensureActive(id){
  const previous=known.get(id);
  if(previous&&!previous.serverOnly)return activeSession(id);
  const value=await request('status',{session_id:id});
  if(value.server_only!==true||value.alive!==true||value.closed===true||value.session_id!==id||
   typeof value.nativeInstanceId!=='string'||!value.nativeInstanceId||previous?.nativeInstanceId&&previous.nativeInstanceId!==value.nativeInstanceId)throw Object.assign(Error('Server browser is unavailable'),{status:409});
  const available=intersectModes(effectiveModes,value.allowedModes).filter(mode=>mode!=='scramjet');
  nativeMode(available,value.display_mode);
  const item={expires:previous?.expires??now()+ttlSeconds,serverOnly:true,nativeInstanceId:value.nativeInstanceId,url:typeof value.url==='string'?value.url:'',allowedModes:available,pending:null,activation:{state:'activated'}};
  known.set(id,item);return activeSession(id);
 }
  const openRequests=new Map();
  const openPending=()=>Object.assign(Error('Browser preparation ownership is still pending; retain the source and its recovery record'),{status:503,code:'handoff_open_pending'});
  const openConflict=()=>Object.assign(Error('The persistent browser preparation identity was reused with different data'),{status:409,code:'open_operation_conflict'});
  function openIdentity(args){
   const {open_operation_id,source_instance,storage_scope,owner_capability_digest}=args||{};
   if(typeof open_operation_id!=='string'||!/^[A-Za-z0-9_-]{16,128}$/.test(open_operation_id)||
    [source_instance,storage_scope].some(v=>typeof v!=='string'||!v||v.length>256||/[\0\r\n]/.test(v))||
    typeof owner_capability_digest!=='string'||!/^[a-f0-9]{64}$/.test(owner_capability_digest))throw openPending();
   return {open_operation_id,source_instance,storage_scope,owner_capability_digest};
  }
  function expectedOpen(identity){
   for(const [id,item] of openRequests)if(item.expires<=now()*1000)openRequests.delete(id);
   const expected=openRequests.get(identity.open_operation_id);
   if(expected&&Object.keys(identity).some(k=>expected.identity[k]!==identity[k]))throw openConflict();
   return expected;
  }
  function checkedOpen(value,identity,expected){
   if(!value||value.deferredActivationVersion!==1||Object.keys(identity).some(k=>value[k]!==identity[k])||
    !Number.isSafeInteger(value.open_expires_at)||value.open_expires_at<=now()*1000)throw openPending();
   const tombstone=value.activation_state==='aborted'&&value.closed===true&&!value.open_payload_digest;
   if(!tombstone&&(!/^[a-f0-9]{64}$/.test(value.open_payload_digest||'')||expected?.digest&&value.open_payload_digest!==expected.digest))throw openPending();
   if(expected?.nativeExpires!==undefined&&expected.nativeExpires!==value.open_expires_at)throw openPending();
   if(!tombstone&&(typeof value.url!=='string'||!value.url))throw openPending();
   if(!value.opening&&!value.abort_pending&&!['prepared','activating','activated','aborted'].includes(value.activation_state))throw openPending();
   if(value.usable===false||value.closed===true&&value.activation_state!=='aborted')throw openPending();
   if(expected){expected.nativeExpires=value.open_expires_at;expected.expires=value.open_expires_at;}
   return value;
  }
  function adoptOpen(value,identity,expected){
   checkedOpen(value,identity,expected);
   if(expected)expected.expires=Math.min(expected.expires,value.open_expires_at);
   if(value.opening||value.abort_pending||value.activation_state==='aborted'){
    if(value.activation_state==='aborted'&&value.closed!==true)throw openPending();
    return value;
   }
   if(typeof value.session_id!=='string'||!value.session_id||typeof value.activation_token!=='string'||!value.activation_token)throw openPending();
   if(value.activation_state==='prepared'){
    if(value.storage_verified!==true)throw openPending();
    const actual=sessionStorageTransferOf(value);
    if(expected?.tabDigest&&(expected.version!==actual?.sessionStorageTransferVersion||
      expected.tabDigest!==createHash('sha256').update(JSON.stringify(actual||null)).digest('hex')))throw openPending();
   }
   const previous=known.get(value.session_id);
   known.set(value.session_id,{...previous,expires:Math.min(previous?.expires??Infinity,Math.floor(value.open_expires_at/1000)),
    pending:previous?.pending||null,sessionStorageTransferVersion:value.sessionStorageTransferVersion,
    activation:{token:value.activation_token,state:value.activation_state,dispatchRequested:previous?.activation?.dispatchRequested===true||value.activation_state!=='prepared'}});
   return value;
  }
  async function operationRequest(action,payload,raw){
   try{return await request(action,payload,30000,raw);}
   catch(error){
    // A failure before publication may still carry a confirmed native cleanup
    // receipt. All binding/digest checks apply before it can resume Local.
    if(error.operationReceipt?.activation_state==='aborted'&&error.operationReceipt.closed===true)return error.operationReceipt;
    throw error;
   }
  }
  async function recoverOpen(args,{expectedDigest,expectedExpires}={}){
   const identity=openIdentity(args),cached=expectedOpen(identity);
   if(expectedDigest!==undefined&&!/^[a-f0-9]{64}$/.test(expectedDigest)||expectedExpires!==undefined&&!Number.isSafeInteger(expectedExpires))throw openPending();
   if(cached&&(expectedDigest&&cached.digest!==expectedDigest||expectedExpires!==undefined&&cached.nativeExpires!==undefined&&cached.nativeExpires!==expectedExpires))throw openPending();
   const expected=expectedDigest||expectedExpires!==undefined?{...cached,...(expectedDigest?{digest:expectedDigest}:{}),...(expectedExpires!==undefined?{nativeExpires:expectedExpires}:{})}:cached;
   const result=await operationRequest('open-status',{open_operation_id:identity.open_operation_id});
   return adoptOpen(result,identity,expected);
  }
  async function abortOpen(args){
   const identity=openIdentity(args),expected=expectedOpen(identity);
   // Query first so a colliding payload or foreign binding is never disposed.
   // A 404 is only absence now; the following atomic native tombstone protects
   // against the original request arriving after this query.
   try{checkedOpen(await operationRequest('open-status',{open_operation_id:identity.open_operation_id}),identity,expected);}
   catch(error){if(error.status!==404)throw error;}
   const result=await operationRequest('abort-open',identity);
   checkedOpen(result,identity,expected);
   if(result.activation_state==='aborted'&&result.closed===true){
    const item=known.get(result.session_id);if(item)item.activation.state='aborted';
    return result;
   }
   if(result.opening||result.abort_pending)return result;
   throw openPending();
  }
  async function openHandoff(_owner,args,storageState,mode,environment,tabState){
   requireMode(effectiveModes,'scramjet');mode=nativeMode(effectiveModes,mode);
   const identity=openIdentity(args),transfer=sessionStorageTransferOf(tabState||{});
   const payload={url:args.url,storageState,mode,environment,storageTransferVersion:2,deferredActivationVersion:1,...identity,...transfer,...(args.localProfile?{local_profile:args.localProfile}:{})};
   const raw=Buffer.from(JSON.stringify(payload)),digest=createHash('sha256').update(raw).digest('hex');
   const previous=expectedOpen(identity);
   if(previous&&previous.digest!==digest)throw openConflict();
   if(!previous&&openRequests.size>=1024)throw openPending();
   const expected=previous||{identity,digest,expires:now()*1000+43200000,version:transfer?.sessionStorageTransferVersion,tabDigest:createHash('sha256').update(JSON.stringify(transfer||null)).digest('hex')};
   openRequests.set(identity.open_operation_id,expected);
   let result;
   try{result=await operationRequest('open',payload,raw);}
   catch(error){
    if(error.code==='open_operation_conflict')throw error;
    // Resolve a lost response using the exact persistent request identity.
    // Never retry open with a fresh nonce or accept an unrelated state digest.
    result=await operationRequest('open-status',{open_operation_id:identity.open_operation_id});
   }
   checkedOpen(result,identity,expected);
   try{
    if(['activating','activated'].includes(result.activation_state))throw openPending();
    return adoptOpen(result,identity,expected);
   }catch(error){
    if(typeof result.session_id==='string'&&result.session_id&&typeof result.activation_token==='string'&&result.activation_token){
     known.set(result.session_id,{expires:Math.floor(result.open_expires_at/1000),pending:null,sessionStorageTransferVersion:transfer?.sessionStorageTransferVersion,
      activation:{token:result.activation_token,state:result.activation_state,dispatchRequested:result.activation_state!=='prepared'}});
     try{await abortForward(_owner,result.session_id);}
     catch{error.opened={session_id:result.session_id,url:result.url};}
    }
    throw error;
   }
  }
 // Only callers that already matched an exact public route can reach this.
 // Internal authentication is deliberately never attached to a public proxy.
 function proxy(req,res,path,raw,resource=false){
  return new Promise(resolve=>{
   let done=false,upstreamDone=false;
   const finish=()=>{if(!done){done=true;req.off('aborted',abort);res.off('close',abort);resolve(true);}};
   const headers=proxyHeaders(req.headers);
   if(resource||!/^View \S+$/.test(headers.authorization||''))delete headers.authorization;
   if(raw!==undefined)headers['content-length']=raw.length;
   const q=client.request(backend,{method:req.method,path,headers,agent,...upstreamTLS},upstream=>{
    q.setTimeout(0);upstream.once('end',()=>{upstreamDone=true;});
    res.writeHead(upstream.statusCode,proxyHeaders(upstream.headers));
    void pipeline(upstream,res).catch(()=>{upstream.destroy();if(!res.destroyed)res.destroy();}).finally(finish);
   });
   q.setTimeout(30000,()=>q.destroy());
   const abort=()=>{if(!upstreamDone)q.destroy();};
   req.once('aborted',abort);res.once('close',abort);
   q.once('error',()=>{
    if(!res.headersSent&&!res.destroyed)json(res,502,{error:'Go browser is unavailable'});
    else if(!res.destroyed)res.destroy();
    finish();
   });
   if(raw!==undefined)q.end(raw);else req.pipe(q);
  });
 }
 const claimsOf=req=>{
  const token=/^View (\S+)$/.exec(req.headers.authorization||'')?.[1];
  const claims=token?verifyViewToken(key,token,now()):null;
  return claims&&(claims.front_route===undefined||claims.front_route===frontRoute)?claims:null;
 };
 const live={
  link(id,mode='control'){validate(id);return viewerURL(publicBase,signViewToken(key,{session_id:id,mode,exp:now()+ttlSeconds,...(frontRoute?{front_route:frontRoute}:{})}),{root:canonicalRoot});},
  async handle(req,res,pathname){
   if(pathname==='/view'||canonicalRoot&&pathname==='/'){
    if(req.method!=='GET'){res.writeHead(405,{Allow:'GET'}).end();return true;}
    const source=resourceOrigin||'https:';
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
     'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' "+source+" data:; img-src "+source+" data: blob:; font-src "+source+" data:; media-src "+source+" data: blob:; connect-src 'self'; frame-src 'self' blob: data:; child-src 'self' blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors "+frameAncestors});
    res.end(page);return true;
   }
   if(!pathname.startsWith('/view-api/'))return false;
   if(req.method!=='POST'){res.writeHead(405,{Allow:'POST'}).end();return true;}
   const claims=claimsOf(req);
   if(!claims){json(res,401,{error:'Invalid or expired viewer link'});return true;}
   if(!['/view-api/hello','/view-api/return-client','/view-api/rpc','/view-api/events'].includes(pathname)){json(res,404,{error:'Unknown viewer route'});return true;}
   try{
    const {raw,value}=await readBody(req);
    if(pathname==='/view-api/hello'){
     await backendCapacity();
     const extra=onHello&&claims.mode==='control'?await onHello(claims.session_id):{};
     if(extra?.return_url)requireMode(effectiveModes,'scramjet');
     const item=!extra?.return_url?await ensureActive(claims.session_id):null;
     json(res,200,{structuredContent:{session_id:claims.session_id,mode:claims.mode,url:'',...extra,...(item?.serverOnly?{url:item.url}:{}),allowedModes:item?.serverOnly?item.allowedModes:[...effectiveModes]},content:[]});return true;
    }
    if(pathname==='/view-api/return-client'){
     requireMode(effectiveModes,'scramjet');
     if(claims.mode!=='control'){json(res,403,{error:'Control viewer required'});return true;}
     if(!onReturnClient){json(res,404,{error:'Unknown viewer route'});return true;}
     if(known.has(claims.session_id))activeSession(claims.session_id);
     json(res,200,await onReturnClient(claims.session_id,value));return true;
    }
    await ensureActive(claims.session_id);
    if(pathname==='/view-api/rpc'&&!viewerMayCall(claims,value.name,value.arguments||{})){
     json(res,403,{isError:true,content:[{type:'text',text:'Not allowed by this viewer link'}]});return true;
    }
    if(pathname==='/view-api/rpc'&&value.name==='browser_action'&&value.arguments?.action==='display')nativeMode(effectiveModes,value.arguments.value);
    const query=new URL(req.url,'http://localhost').search;
    return proxy(req,res,pathname+query,raw);
   }catch(e){if(!res.headersSent)json(res,[400,403,503].includes(e.status)?e.status:409,{error:String(e.message).slice(0,300),...(['unsupported_client_storage','mode_disabled','invalid_mode'].includes(e.code)?{code:e.code}:{})});else res.end();return true;}
  },
  attach(server,host,localSocket){
   const expected=publicBase?new URL(publicBase).origin:null;
   const reject=(socket,status)=>socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
   server.on('upgrade',async(req,socket,head)=>{
    if(localSocket&&req.headers['sec-websocket-protocol']?.startsWith('local-v1,'))return localSocket(req,socket,head);
    socket.on('error',()=>socket.destroy());
    if(req.url!=='/view-api/ws'||(host&&req.headers.host!==host))return reject(socket,'404 Not Found');
    try{
     const origin=new URL(req.headers.origin);
     if(!['http:','https:'].includes(origin.protocol)||origin.host!==req.headers.host||(expected&&origin.origin!==expected))return reject(socket,'403 Forbidden');
    }catch{return reject(socket,'403 Forbidden');}
    const protocols=String(req.headers['sec-websocket-protocol']||'').split(',').map(x=>x.trim());
    const tokens=protocols.filter(x=>x.startsWith('view.'));
    if(protocols.length!==2||!protocols.includes('dombrowser-v1')||tokens.length!==1)return reject(socket,'401 Unauthorized');
    const claims=verifyViewToken(key,tokens[0].slice(5),now());
    if(!claims||(claims.front_route!==undefined&&claims.front_route!==frontRoute))return reject(socket,'401 Unauthorized');
    try{await ensureActive(claims.session_id);}catch{return reject(socket,'409 Conflict');}
    if(socket.destroyed)return;
    const headers={...proxyHeaders(req.headers),Connection:'Upgrade',Upgrade:'websocket'};
    if(!/^View \S+$/.test(headers.authorization||''))delete headers.authorization;
    const q=client.request(backend,{path:'/view-api/ws',method:'GET',headers,agent:false,...upstreamTLS});
    let upgraded=false;
    sockets.add(socket);socket.once('close',()=>{sockets.delete(socket);if(!upgraded)q.destroy();});
    q.setTimeout(10000,()=>q.destroy());
    q.once('error',()=>{if(!upgraded&&!socket.destroyed)reject(socket,'502 Bad Gateway');});
    q.once('response',res=>{res.resume();if(!socket.destroyed)reject(socket,String(res.statusCode)+' Backend Rejected');});
    q.once('upgrade',(response,upstream,tail)=>{
     upgraded=true;upstream.setTimeout(0);sockets.add(upstream);
     upstream.on('error',()=>socket.destroy());upstream.once('close',()=>{sockets.delete(upstream);socket.destroy();});
     socket.once('close',()=>upstream.destroy());
     if(socket.destroyed){upstream.destroy();return;}
     const responseHeaders=[];
     for(let i=0;i<response.rawHeaders.length;i+=2)responseHeaders.push(response.rawHeaders[i]+': '+response.rawHeaders[i+1]);
     socket.write('HTTP/1.1 101 Switching Protocols\r\n'+responseHeaders.join('\r\n')+'\r\n\r\n');
     if(tail.length)socket.write(tail);
     if(head.length)upstream.write(head);
     upstream.pipe(socket);socket.pipe(upstream);
    });
    q.end();
   });
   return {close(){for(const socket of sockets)socket.destroy();}};
  }
 };
 async function expireHandoff(_owner,id){
  try{await request('expire',{session_id:id});}catch(e){if(e.status!==404)throw e;}
  known.delete(id);
 }
 async function prepareHandoff(_owner,id,convert,options={}){
  if(Object.hasOwn(options,'discardUnsupportedStorage'))throw Error('Storage discard is not supported');
  const idleMs=options.idleMs??0;
  if(!Number.isSafeInteger(idleMs)||idleMs<0)throw Error('Invalid idle duration');
  const item=activeSession(id);
  // A client may finish an already prepared automatic return. The engine
  // retains the original idle checks and the exact validated state.
  if(item.pending&&item.pending.idleMs!==idleMs&&idleMs!==0)throw Error('Return idle mode changed');
   if(item.pending&&!item.pending.commitRequested){
    try{await renewHandoff(_owner,id,item.pending.revision);}
    catch(error){
     if(error.status!==409)throw error;
     // An expired unsealed lease may only be replaced after cancellation and
     // live-source confirmation; never recycle its cached bootstrap payload.
     const cancelled=await request('cancel-return',{session_id:id,return_token:item.pending.return_token});
     const status=await request('status',{session_id:id});
     if(cancelled.cancelled!==true||status.closed!==false)throw error;
     item.pending=null;
    }
   }
   if(!item.pending){
    let prepared;
    for(let attempt=0;!prepared;attempt++){
     try{prepared=await request('prepare-return',{session_id:id,idleMs,storageTransferVersion:2,...(item.sessionStorageTransferVersion===1?{sessionStorageTransferVersion:1}:{})});}
     catch(e){if(e.code!=='startup_busy'||attempt>=4)throw e;await new Promise(resolve=>setTimeout(resolve,400));}
    }
   if(prepared.session_id!==id||typeof prepared.return_token!=='string'||!prepared.return_token)throw engineError();
   try{
    const transfer=sessionStorageTransferOf(prepared);
    if((item.sessionStorageTransferVersion===1)!==Boolean(transfer))throw engineError();
    const result=await convert(prepared.url,prepared.storageState,transfer);
    if(transfer&&JSON.stringify(sessionStorageTransferOf(result))!==JSON.stringify(transfer))throw Error('Return converter did not preserve sessionStorage');
    item.pending={return_token:prepared.return_token,result,idleMs,revision:randomUUID()};
   }catch(error){await request('cancel-return',{session_id:id,return_token:prepared.return_token}).catch(()=>{});throw error;}
  }
  return {revision:item.pending.revision,result:item.pending.result};
 }
 function pendingHandoff(id,revision){
  const item=validate(id);
  if(!item.pending||typeof revision!=='string'||item.pending.revision!==revision)throw Object.assign(Error('Return revision is stale or invalid'),{status:409});
  return {item,pending:item.pending};
 }
  async function renewHandoff(_owner,id,revision){
   const {pending}=pendingHandoff(id,revision);
   // After dispatch the retained copy is pinned, even if the native receipt was lost.
   // Only completeReturn may release it by confirming the original ticket.
   if(pending.commitRequested)return {renewed:true,revision};
   const renewed=await request('renew-return',{session_id:id,return_token:pending.return_token},5000);
   if(renewed?.renewed!==true)throw engineError();
   return {renewed:true,revision};
  }
 async function commitHandoff(_owner,id,revision){
  const {item,pending}=pendingHandoff(id,revision);
   pending.commitRequested=true;
   try{await request('commit-return',{session_id:id,return_token:pending.return_token},10000);}
  catch(error){
   // A missing/expired receipt or authentication failure does not prove
   // that the source still exists. Keep the client's restored copy pinned.
   // Only a confirmed live, cancelled preparation can request restaging.
   if(error.status===409){
    try{
     const cancelled=await request('cancel-return',{session_id:id,return_token:pending.return_token});
     if(cancelled.cancelled===true){
      const status=await request('status',{session_id:id});
      if(status.closed===false){item.pending=null;error.code='return_restage';}
     }
    }catch{}
   }
   throw error;
  }
  known.delete(id);return pending.result;
 }
 async function cancelHandoff(_owner,id,revision){
  const {item,pending}=pendingHandoff(id,revision);
  // Once disposal is sealed the engine rejects cancellation; retain the
  // original ticket and staged payload in that case.
  await request('cancel-return',{session_id:id,return_token:pending.return_token});
  item.pending=null;
 }
 const launcher=canonicalRoot&&launcherStateDir?createServerLauncher({
  key:createHash('sha256').update('dombrowser:launcher-key:v1\n'+secret).digest(),origin:new URL(publicBase).origin,frontRoute,
  directory:launcherStateDir,startURL,allowedModes:()=>[...effectiveModes],prepare:prepareServerLaunch,open:openServer,
  status:launcherSessionStatus,link:id=>live.link(id),checkURL:launcherCheckURL||(()=>{throw Object.assign(Error('Public launch URL validation is unavailable'),{status:503,code:'launcher_unavailable'});}),viewTTL:ttlSeconds,now
 }):null;
 return {
  live,resourceOrigin,committed,committedReturn,prepareServerLaunch,openServer,recoverServerOpen,abortServerOpen,launcher,
  localTool(session_id,owner_capability_digest,local_reply,signal){return request('local-tool',{session_id,owner_capability_digest,local_reply},30000,undefined,'',signal);},
  resumeProfile(session_id,owner_capability_digest){return request('resume-profile',{session_id,owner_capability_digest});},
  liveView(session_id,owner_capability_digest,{mode,width,height,nodes}){return request('live-view',{session_id,owner_capability_digest,mode,live_frame:{width,height,nodes}});},
  async adoptControl(control_view){
   const value=await request('adopt-control',{control_view});
   const {session_id:id,local_profile:localProfile,expires}=value;
   if(!id||!localProfile||!Number.isSafeInteger(expires)||expires<=now())throw engineError();
   if(!known.has(id))known.set(id,{expires,localProfile,sessionStorageTransferVersion:1,activation:{state:'activated'}});
   return {id,localProfile,expires};
  },
  allowedModes:()=>[...effectiveModes],
  async serveResource(req,res,pathname){
   if(!/^\/p\/[A-Za-z0-9_~-]+\/[A-Za-z0-9_-]+$/.test(pathname))return false;
   if(!['GET','HEAD'].includes(req.method)){res.writeHead(405,{Allow:'GET, HEAD'}).end();return true;}
   return proxy(req,res,pathname+new URL(req.url,'http://localhost').search,undefined,true);
  },
   openHandoff,recoverOpen,abortOpen,
  prepareHandoff,commitHandoff,cancelHandoff,renewHandoff,activateForward,abortForward,
  async returnHandoff(owner,id,convert,options={}){
   const prepared=await prepareHandoff(owner,id,convert,options);
   return commitHandoff(owner,id,prepared.revision);
  },
  async idleHandoff(_owner,id,idleMs){
   const item=known.get(id);
   if(!item||item.pending||item.activation?.state!=='activated')return false;
   const result=await request('status',{session_id:id,idleMs});
   if(result.closed){known.delete(id);return false;}
   return result.idle===true;
  },
  expireHandoff,
  async act(owner,args){
   if(args.action!=='close')throw Error('Go actions use the authenticated viewer route');
   await expireHandoff(owner,args.session_id);return {closed:true};
  },
  async capacity(){return backendCapacity();},
  async shutdown(){
   if(stopped)return;
   await launcher?.close();
   await Promise.allSettled([...known].filter(([,item])=>!item.serverOnly).map(([id])=>expireHandoff('',id)));
   known.clear();stopped=true;for(const socket of sockets)socket.destroy();agent.destroy();
  }
 };
}
