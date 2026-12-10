// Optional Go backend for the existing client-first viewer. The JavaScript
// shell, Scramjet executor and public network policy remain the same.
import http from 'node:http';
import https from 'node:https';
import {readFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {buildLiveViewer} from '../../engine/viewer-bundle.mjs';
import {signViewToken,verifyViewToken,viewerMayCall,viewerURL} from '../../engine/view-token.mjs';
import {sessionStorageTransferOf} from './handoff.mjs';

const MAX_STATE=8*1024*1024;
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
 now=()=>Math.floor(Date.now()/1000),onHello=null,onReturnClient=null
}={}){
 if(typeof frontRoute!=='string'||(frontRoute&&!/^[a-z0-9][a-z0-9-]{0,62}$/.test(frontRoute)))throw Error('Invalid Go adapter front route');
 const backend=new URL(url);
 if(!['http:','https:'].includes(backend.protocol)||backend.username||backend.password||backend.pathname!=='/'||backend.search||backend.hash)throw Error('DOM_GO_ENGINE_URL must be an HTTP(S) origin');
 if(!tokenFile)throw Error('DOM_GO_ENGINE_TOKEN_FILE is required for the Go backend');
 const secret=(await readFile(tokenFile,'utf8')).trim();
 if(!/^[\x21-\x7e]{32,4096}$/.test(secret))throw Error('Invalid Go engine token file');
 const key=createHash('sha256').update('dombrowser:view-key:v1\n'+secret).digest();
 const client=backend.protocol==='https:'?https:http;
 const agent=new client.Agent({keepAlive:true,maxSockets:64});
 const known=new Map(),sockets=new Set();
 const resourceOrigin=checkedOrigin(origin);
 const page=buildLiveViewer(true);
 let stopped=false;
 function validate(id){
  const item=known.get(id);
  if(!item||item.expires<=now())throw Error('Browser session expired');
  return item;
 }
 function request(action,payload={},timeout=30000){
  if(stopped)return Promise.reject(engineError());
  const raw=Buffer.from(JSON.stringify(payload));
  if(raw.length>MAX_STATE)return Promise.reject(Error('Browser state exceeds the handoff budget'));
  return new Promise((resolve,reject)=>{
   let done=false,q;
   const finish=(error,value)=>{if(done)return;done=true;clearTimeout(deadline);if(error)reject(error);else resolve(value);};
   const deadline=setTimeout(()=>{q?.destroy();finish(engineError());},timeout);deadline.unref?.();
   q=client.request(backend,{path:'/internal/client/'+action,method:'POST',agent,
    headers:{Authorization:'Engine '+secret,'Content-Type':'application/json','Content-Length':raw.length}},res=>{
    const chunks=[];let size=0;
    res.on('data',part=>{size+=part.length;if(size>MAX_STATE){res.destroy();q.destroy();finish(engineError());}else chunks.push(part);});
    res.once('error',()=>finish(engineError()));res.once('aborted',()=>finish(engineError()));
    res.once('end',()=>{
     if(res.statusCode<200||res.statusCode>=300)return finish(engineError(res.statusCode,action,Buffer.concat(chunks).toString('utf8')));
     try{finish(null,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{finish(engineError());}
    });
   });
   q.once('error',()=>finish(engineError()));
   q.end(raw);
  });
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
   const q=client.request(backend,{method:req.method,path,headers,agent},upstream=>{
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
  link(id,mode='control'){validate(id);return viewerURL(publicBase,signViewToken(key,{session_id:id,mode,exp:now()+ttlSeconds,...(frontRoute?{front_route:frontRoute}:{})}));},
  async handle(req,res,pathname){
   if(pathname==='/view'){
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
     const extra=onHello&&claims.mode==='control'?await onHello(claims.session_id):{};
     if(!extra?.return_url)validate(claims.session_id);
     json(res,200,{structuredContent:{session_id:claims.session_id,mode:claims.mode,url:'',...extra},content:[]});return true;
    }
    if(pathname==='/view-api/return-client'){
     if(claims.mode!=='control'){json(res,403,{error:'Control viewer required'});return true;}
     if(!onReturnClient){json(res,404,{error:'Unknown viewer route'});return true;}
     json(res,200,await onReturnClient(claims.session_id,value));return true;
    }
    validate(claims.session_id);
    if(pathname==='/view-api/rpc'&&!viewerMayCall(claims,value.name,value.arguments||{})){
     json(res,403,{isError:true,content:[{type:'text',text:'Not allowed by this viewer link'}]});return true;
    }
    const query=new URL(req.url,'http://localhost').search;
    return proxy(req,res,pathname+query,raw);
   }catch(e){if(!res.headersSent)json(res,409,{error:String(e.message).slice(0,300),...(e.code==='unsupported_client_storage'?{code:e.code}:{})});else res.end();return true;}
  },
  attach(server,host){
   const expected=publicBase?new URL(publicBase).origin:null;
   const reject=(socket,status)=>socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
   server.on('upgrade',(req,socket,head)=>{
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
    try{validate(claims.session_id);}catch{return reject(socket,'404 Not Found');}
    const headers={...proxyHeaders(req.headers),Connection:'Upgrade',Upgrade:'websocket'};
    if(!/^View \S+$/.test(headers.authorization||''))delete headers.authorization;
    const q=client.request(backend,{path:'/view-api/ws',method:'GET',headers,agent:false});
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
  const item=validate(id);
  // A client may finish an already prepared automatic return. The engine
  // retains the original idle checks and the exact validated state.
  if(item.pending&&item.pending.idleMs!==idleMs&&idleMs!==0)throw Error('Return idle mode changed');
  if(!item.pending){
   const prepared=await request('prepare-return',{session_id:id,idleMs,storageTransferVersion:2,...(item.sessionStorageTransferVersion===1?{sessionStorageTransferVersion:1}:{})});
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
 async function commitHandoff(_owner,id,revision){
  const {item,pending}=pendingHandoff(id,revision);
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
 return {
  live,resourceOrigin,
  async serveResource(req,res,pathname){
   if(!/^\/p\/[A-Za-z0-9_~-]+\/[A-Za-z0-9_-]+$/.test(pathname))return false;
   if(!['GET','HEAD'].includes(req.method)){res.writeHead(405,{Allow:'GET, HEAD'}).end();return true;}
   return proxy(req,res,pathname+new URL(req.url,'http://localhost').search,undefined,true);
  },
  async openHandoff(_owner,args,storageState,mode='dom',environment,tabState){
   const transfer=sessionStorageTransferOf(tabState||{});
   const result=await request('open',{url:args.url,storageState,mode,environment,storageTransferVersion:2,...transfer});
   if(typeof result.session_id!=='string'||!result.session_id||typeof result.url!=='string')throw engineError();
   known.set(result.session_id,{expires:now()+ttlSeconds,pending:null,sessionStorageTransferVersion:transfer?.sessionStorageTransferVersion});
   if(transfer&&result.sessionStorageTransferVersion!==1||!transfer&&result.sessionStorageTransferVersion!==undefined&&result.sessionStorageTransferVersion!==0){
    const error=engineError();
    try{await expireHandoff(_owner,result.session_id);}
    catch{error.opened=result;} // Let the owner retain and retry uncertain disposal.
    throw error;
   }
   return result;
  },
  prepareHandoff,commitHandoff,cancelHandoff,
  async returnHandoff(owner,id,convert,options={}){
   const prepared=await prepareHandoff(owner,id,convert,options);
   return commitHandoff(owner,id,prepared.revision);
  },
  async idleHandoff(_owner,id,idleMs){
   const item=known.get(id);
   if(!item||item.pending)return false;
   const result=await request('status',{session_id:id,idleMs});
   if(result.closed){known.delete(id);return false;}
   return result.idle===true;
  },
  expireHandoff,
  async act(owner,args){
   if(args.action!=='close')throw Error('Go actions use the authenticated viewer route');
   await expireHandoff(owner,args.session_id);return {closed:true};
  },
  async capacity(){return request('capacity');},
  async shutdown(){
   if(stopped)return;
   await Promise.allSettled([...known.keys()].map(id=>expireHandoff('',id)));
   known.clear();stopped=true;for(const socket of sockets)socket.destroy();agent.destroy();
  }
 };
}
