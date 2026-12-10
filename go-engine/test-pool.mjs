// Real Go workers behind the unchanged optional JS gateway. No cluster needed.
// STAGE_BINARY=/absolute/path/dombrowser CANONICAL_ASSETS=/absolute/assets node --test go-engine/test-pool.mjs
import test from 'node:test';
import {createStorageReturnConsumer} from './storage-return-consumer.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createRequire} from 'node:module';
import {gunzipSync} from 'node:zlib';
import {createGateway} from '../pool/gateway.mjs';
import {initializeOpenOperations} from '../pool/open-operations.mjs';
import {activateHandoffFixture,createHandoffOperationId} from './handoff-fixture.mjs';
import {capabilityRoute} from '../pool/routing.mjs';
const {WebSocket}=createRequire(new URL('../engine/package.json',import.meta.url))('ws');

async function listen(server,port=0){
 server.listen(port,'127.0.0.1');await once(server,'listening');
 return 'http://127.0.0.1:'+server.address().port;
}
async function freePort(){
 const server=http.createServer(),url=await listen(server);
 await new Promise(resolve=>server.close(resolve));return new URL(url).port;
}
function request(url,{host,method='GET',auth,payload,headers={},timeoutMs=30000}={}){
 return new Promise((resolve,reject)=>{
  const data=payload===undefined?undefined:JSON.stringify(payload);
  const req=http.request(url,{method,headers:{
   ...(host?{Host:host}:{}),...(auth?{Authorization:auth}:{}),
   ...(data?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{}),...headers,
  }},res=>{
   const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(chunks).toString(),headers:res.headers}));
  });
  req.setTimeout(timeoutMs,()=>req.destroy(Error('request timeout')));
  req.on('error',reject);req.end(data);
 });
}
test('Go workers preserve gateway admission, DOM/WS affinity, resource routing and fail-closed ownership',{timeout:180000},async()=>{
 assert.ok(process.env.STAGE_BINARY,'Set STAGE_BINARY to the isolated Go candidate');
 assert.ok(process.env.CANONICAL_ASSETS,'Set CANONICAL_ASSETS to generated canonical viewer assets');
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-go-pool-'));
 const poolSecret=randomBytes(32).toString('hex'),mcpSecret=randomBytes(32).toString('hex'),engineSecret=randomBytes(32).toString('hex');
 const poolPath=join(directory,'pool.key'),mcpPath=join(directory,'mcp.key'),enginePath=join(directory,'engine.key');
 await writeFile(poolPath,poolSecret,{mode:0o600});await writeFile(mcpPath,mcpSecret,{mode:0o600});await writeFile(enginePath,engineSecret,{mode:0o600});
 const gatewayPort=await freePort(),clientOrigin='http://127.0.0.1:'+gatewayPort,mirrorOrigin='http://localhost:'+gatewayPort;
 const hosts={mcp:'mcp.test',client:new URL(clientOrigin).host,mirror:new URL(mirrorOrigin).host,resource:'resource.test'};
 const children=[],logs=[],endpoints=[];let gateway,ws,consumer;
 async function worker(route,limit){
  const port=await freePort();
  const env={...process.env};
  for(const key of Object.keys(env))if(key.startsWith('DOM_')||key.startsWith('CLIENT_FIRST_'))delete env[key];
  Object.assign(env,{
   DOM_MIRROR_ROUTE_ID:route,DOM_POOL_SECRET_FILE:poolPath,DOM_MIRROR_PROFILE_DIR:join(directory,route),
   DOM_MIRROR_FRAME_DOM:'1',DOM_MIRROR_NATIVE_MEDIA:'1',
   DOM_MIRROR_MAX_SESSIONS:String(limit),DOM_MIRROR_MAX_SESSIONS_PER_OWNER:String(limit),
   DOM_MIRROR_HOST_RESERVE_MIB:'512',DOM_MIRROR_CGROUP_RESERVE_MIB:'256',
   DOM_MIRROR_PUBLIC_URL:'https://'+hosts.mcp,
  });
  const args=[
   '--listen=127.0.0.1:'+port,
   '--chrome='+(process.env.CHROME_BIN||'/usr/bin/google-chrome'),
   '--fixture='+fileURLToPath(new URL('../engine/fixture.html',import.meta.url)),
   '--next='+fileURLToPath(new URL('../engine/next.html',import.meta.url)),
   '--rrweb='+(process.env.RRWEB_BUNDLE||fileURLToPath(new URL('../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs',import.meta.url))),
   '--canonical-assets='+resolve(process.env.CANONICAL_ASSETS),
   '--resource-origin=https://'+hosts.resource,
   '--mcp-token-file='+mcpPath,
   '--client-token-file='+enginePath,
   '--public-web',
  ];
  const child=spawn(resolve(process.env.STAGE_BINARY),args,{env,stdio:['ignore','pipe','pipe']});
  children.push(child);
  for(const stream of [child.stdout,child.stderr])stream.on('data',x=>{logs.push(route+': '+String(x).slice(0,1000));if(logs.length>30)logs.shift();});
  const url='http://127.0.0.1:'+port;
  let ready=false;
  for(let i=0;i<200;i++){
   try{
    const reply=await request(url+'/internal/pool/status',{auth:'Pool '+poolSecret});
    if(reply.status===200){
     const status=JSON.parse(reply.text);
     assert.equal(status.routeId,route);assert.equal(status.kind,'mcp');
     assert.equal(status.sessions,0);assert.equal(status.availableSlots,limit);assert.equal(status.clientHandoff,true);
     ready=true;break;
    }
   }catch{}
   if(child.exitCode!==null)break;
   await delay(100);
  }
  assert.ok(ready,logs.join('\n'));
  assert.equal((await request(url+'/internal/pool/status')).status,401);
  endpoints.push({kind:'mcp',url});return child;
 }
 try{
  await worker('a-m',1);const b=await worker('b-m',2);
  const openOperationsDir=join(directory,'gateway-open-operations');await initializeOpenOperations(openOperationsDir);
  gateway=createGateway({hosts,secret:poolSecret,mcpSecret,engineSecret,openOperationsDir,discover:async()=>endpoints});
  const base=await listen(gateway.server,gatewayPort);
  let id=0;
  async function rpc(name,args){
   return request(base+'/mcp',{host:hosts.mcp,method:'POST',auth:'Bearer '+mcpSecret,
    headers:{Accept:'application/json, text/event-stream'},
    payload:{jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}},
   });
  }
  async function tool(name,args){
   const response=await rpc(name,args);assert.equal(response.status,200,response.text);
   const body=JSON.parse(response.text);assert.ok(body.result&&!body.result.isError,JSON.stringify(body));
   return body.result;
  }
  async function client(operation,args={}){
   if(operation==='open'){
    // This fixture owns a JSON source and has no live Local iframe. Retain the
    // exact request as its backup until the inert destination is activated.
    const input={...args,deferredActivationVersion:1,open_operation_id:createHandoffOperationId(),
     source_instance:randomUUID(),storage_scope:randomUUID(),owner_capability_digest:randomBytes(32).toString('hex'),
     sessionStorageTransferVersion:1,sessionStorage:args.sessionStorage||{version:1,origins:[]}},source={value:input};
    const response=await request(base+'/internal/client/open',{method:'POST',auth:'Engine '+engineSecret,payload:source.value});
    assert.equal(response.status,200,response.text);const prepared=JSON.parse(response.text);
    for(const key of ['open_operation_id','source_instance','storage_scope','owner_capability_digest'])assert.equal(prepared[key],input[key]);
    assert.equal(prepared.open_payload_digest,createHash('sha256').update(JSON.stringify(input)).digest('hex'));
    assert.equal(prepared.deferredActivationVersion,1);assert.equal(prepared.activation_state,'prepared');assert.equal(prepared.storage_verified,true);
    assert.ok(Number.isSafeInteger(prepared.open_expires_at)&&prepared.open_expires_at>Date.now());assert.ok(prepared.activation_token);
    source.value=null;assert.equal(source.value,null);
    const activated=await client('activate',{session_id:prepared.session_id,activation_token:prepared.activation_token});
    assert.equal(activated.session_id,prepared.session_id);assert.equal(activated.activation_state,'activated');assert.notEqual(activated.closed,true);assert.notEqual(activated.usable,false);
    return {...prepared,...activated};
   }
   const response=await request(base+'/internal/client/'+operation,{method:'POST',auth:'Engine '+engineSecret,payload:args});
   assert.equal(response.status,200,response.text);return JSON.parse(response.text);
  }
  assert.equal((await client('capacity')).availableSlots,3);
  const localState={storageVersion:2,cookies:[],origins:[]};
  const handoff1=await client('open',{url:'https://demo.invalid/fixture',storageTransferVersion:2,storageState:localState});
  assert.equal(capabilityRoute(handoff1.session_id,32),'b-m');
  const handoff2=await client('open',{url:'https://demo.invalid/fixture',storageTransferVersion:2,storageState:localState});
  assert.equal(capabilityRoute(handoff2.session_id,32),'a-m');
  const occupied=await client('open',{url:'https://demo.invalid/fixture',storageTransferVersion:2,storageState:localState});
  assert.equal(capabilityRoute(occupied.session_id,32),'b-m');
  await client('expire',{session_id:handoff2.session_id});
  const prepared=await client('prepare-return',{session_id:handoff1.session_id,storageTransferVersion:2});
  assert.equal(prepared.session_id,handoff1.session_id);
  await client('commit-return',{session_id:handoff1.session_id,return_token:prepared.return_token});
  await client('commit-return',{session_id:handoff1.session_id,return_token:prepared.return_token});
  const reassigned=await client('open',{url:prepared.url,storageTransferVersion:2,storageState:prepared.storageState});
  assert.equal(capabilityRoute(reassigned.session_id,32),'a-m','next server handoff must choose current free capacity');
  assert.equal((await client('status',{session_id:occupied.session_id})).closed,false);
  const clientViewToken=decodeURIComponent(new URL(reassigned.viewer_url).hash.slice(1));
  const mirrorHello=await request(base+'/view-api/hello',{host:hosts.mirror,method:'POST',auth:'View '+clientViewToken,payload:{}});
  assert.equal(mirrorHello.status,200,mirrorHello.text);
  assert.equal(JSON.parse(mirrorHello.text).structuredContent.session_id,reassigned.session_id);
  await client('expire',{session_id:occupied.session_id});await client('expire',{session_id:reassigned.session_id});
  console.log('Go pool: deferred handoff placement, idempotent return and next-worker rebalance passed');

  if(process.env.PUBLIC_WEB_TEST==='1'){
   // Keep the original local executor on its Node front, while every mirror
   // request uses the public gateway origin and the actual Go worker pool.
   const frontPort=await freePort(),frontURL='http://127.0.0.1:'+frontPort;
   const env={...process.env};
   for(const key of Object.keys(env))if(key.startsWith('DOM_')||key.startsWith('CLIENT_FIRST_'))delete env[key];
   Object.assign(env,{
    PORT:frontPort,CLIENT_FIRST_ORIGIN:clientOrigin,CLIENT_FIRST_MIRROR_ORIGIN:mirrorOrigin,
    CLIENT_FIRST_SOCKET:join(directory,'client.sock'),CLIENT_FIRST_HANDOFF:'1',CLIENT_FIRST_IDLE_RETURN_MS:'3600000',
    DOM_MIRROR_ROUTE_ID:'pool-front',DOM_POOL_SECRET_FILE:poolPath,
    DOM_GO_ENGINE_URL:base,DOM_GO_ENGINE_TOKEN_FILE:enginePath,DOM_MIRROR_RESOURCE_ORIGIN:'https://'+hosts.resource,
   });
   const front=spawn(process.execPath,[fileURLToPath(new URL('../adapters/scramjet/viewer-server.mjs',import.meta.url))],{env,stdio:['ignore','pipe','pipe']});
   children.push(front);
   for(const stream of [front.stdout,front.stderr])stream.on('data',x=>{logs.push('front: '+String(x).slice(0,1000));if(logs.length>30)logs.shift();});
   let ready=false;
   for(let i=0;i<100;i++){
    try{const r=await request(frontURL+'/',{host:hosts.client,timeoutMs:1000});if(r.status===200){ready=true;break}}catch{}
    if(front.exitCode!==null)break;await delay(100);
   }
   assert.ok(ready,logs.join('\n'));endpoints.push({kind:'client',url:frontURL});
   await gateway.registry.refresh(true);
   const frontStatus=await request(frontURL+'/internal/pool/status',{auth:'Pool '+poolSecret});
   assert.equal(frontStatus.status,200,frontStatus.text);assert.equal(JSON.parse(frontStatus.text).routeId,'pool-front');
   const target='https://www.iana.org/domains/reserved';
   const minted=await request(frontURL+'/internal/pool/new',{method:'POST',auth:'Pool '+poolSecret,payload:{url:target}});
   assert.equal(minted.status,200,minted.text);
   const localURL=JSON.parse(minted.text).url;
   const tokenOf=url=>decodeURIComponent(new URL(url).hash.slice(1));
   const localToken=tokenOf(localURL),instance=randomUUID();
   const localPost=async(path,token,payload={},who=instance)=>{
    const response=await request(base+path,{host:hosts.client,method:'POST',auth:'Client '+token,payload,headers:{'X-Client-Instance':who}});
    return {status:response.status,body:JSON.parse(response.text)};
   };
   const local=async(path,token,payload={},who=instance)=>{const response=await localPost(path,token,payload,who);assert.equal(response.status,200,JSON.stringify(response.body));return response.body;};
   const original=await local('/hello',localToken);assert.equal(original.phase,'client');
   assert.equal((await client('capacity')).sessions,0,'minting local client allocated Go Chromium');
   // These public API fixtures own JSON source data, never a running Local iframe.
   const sourceState={openOperationId:createHandoffOperationId(),sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[]},url:target,cookies:{},storageVersion:2,storageScope:original.storageScope,origins:[],mode:'pixels',recent:[{url:'https://example.org/',at:Date.now()}],chrome:{tabs:false,fade:false,x:0.25,y:0.75}},source={value:sourceState};
   const opened=await local('/handoff',localToken,source.value);
   assert.equal(opened.phase,'handoff-prepared');
   const activated=await activateHandoffFixture({prepared:opened,operationId:sourceState.openOperationId,owner:instance,scope:original.storageScope,
    post:(path,body)=>localPost(path,localToken,body),retireSource(){source.value=null;return source.value===null;}});
   const viewerToken=tokenOf(activated.viewer_url);
   const claims=JSON.parse(Buffer.from(viewerToken.split('.')[0],'base64url').toString());
   assert.equal(claims.f,'pool-front');assert.equal(capabilityRoute(claims.s,32),'b-m');
   const view=async(path,token,payload={})=>{
    const response=await request(base+path,{host:hosts.mirror,method:'POST',auth:'View '+token,payload,headers:{Origin:mirrorOrigin}});
    assert.equal(response.status,200,response.text);return JSON.parse(response.text);
   };
   const hello=await view('/view-api/hello',viewerToken);
   assert.equal(hello.structuredContent.session_id,claims.s);
   assert.equal(hello.structuredContent.chrome.tabs,false,'public hello bypassed the original Node front');
   assert.ok(hello.structuredContent.recent.some(site=>site.url==='https://example.org/'));
   ws=new WebSocket(base.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+viewerToken],{origin:mirrorOrigin,headers:{Host:hosts.mirror}});
   await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Public mirror received no binary Go frame')),15000);
    const fail=error=>{clearTimeout(timer);reject(error)};
    ws.once('error',fail);ws.once('unexpected-response',(_,r)=>{r.resume();fail(Error('Public mirror upgrade '+r.statusCode))});
    ws.on('message',(data,binary)=>{
     if(!binary)return;
     try{const header=JSON.parse(data.subarray(4,4+data.readUInt32BE(0)));if(header.value?.session_id===claims.s){clearTimeout(timer);resolve()}}catch(error){fail(error)}
    });
   });
   ws.terminate();ws=null;
   const display=await view('/view-api/rpc',viewerToken,{name:'browser_action',arguments:{session_id:claims.s,action:'display',value:'dom'}});
   assert.ok(!display.isError,JSON.stringify(display));
   const snapshot=await view('/view-api/rpc',viewerToken,{name:'browser_snapshot',arguments:{session_id:claims.s,view:'dom'}});
   assert.equal(snapshot.structuredContent.session_id,claims.s);
   const mirror=snapshot._meta.mirror;
   const events=mirror.events_gz?JSON.parse(gunzipSync(Buffer.from(mirror.events_gz,'base64')).toString()):mirror.events;
   const assets=[...new Set(JSON.stringify(events).match(/https:\/\/resource\.test\/p\/[A-Za-z0-9_~\/-]+/g)||[])];
   assert.ok(assets.length,'client Go DOM did not contain routed passive assets');
   let accepted;
   for(const asset of assets.slice(0,12)){
    const path=new URL(asset).pathname;assert.equal(capabilityRoute(path.split('/')[2],32),'b-m');
    const response=await request(base+path,{host:hosts.resource});if(response.status===200){accepted=path;break}
   }
   assert.ok(accepted,'public client asset did not reach its Go worker');
   const [encoded,signature]=viewerToken.split('.'),forgedClaims=JSON.parse(Buffer.from(encoded,'base64url').toString());forgedClaims.f='forged-front';
   const forged=Buffer.from(JSON.stringify(forgedClaims)).toString('base64url')+'.'+signature;
   assert.equal((await request(base+'/view-api/return-client',{host:hosts.mirror,method:'POST',auth:'View '+forged,payload:{}})).status,401);
   assert.equal((await client('status',{session_id:claims.s})).closed,false);
   const returned=await view('/view-api/return-client',viewerToken);
   assert.equal(new URL(returned.viewer_url).origin,clientOrigin);
   assert.equal((await view('/view-api/return-client',viewerToken)).viewer_url,returned.viewer_url,'return response retry must preserve the new client capability');
   assert.equal((await request(base+'/hello',{host:hosts.client,method:'POST',auth:'Client '+localToken,payload:{},headers:{'X-Client-Instance':instance}})).status,401,'the old local executor resumed');
   const nextToken=tokenOf(returned.viewer_url);
   assert.equal((await client('status',{session_id:claims.s})).closed,false,'prepare closed before native restore ACK');
   consumer=await createStorageReturnConsumer();
   const resumed=await consumer.complete(returned.viewer_url);assert.equal(resumed.bootstrap.url,target);
   assert.equal((await client('status',{session_id:claims.s})).closed,true);
   assert.equal((await request(base+accepted,{host:hosts.resource})).status,404,'returned session kept its asset capability');
   await gateway.registry.refresh(true); // Placement assertions use fresh capacity, not the normal two-second cache.
   const filler=await client('open',{url:'https://demo.invalid/fixture',storageTransferVersion:2,storageState:localState});
   assert.equal(capabilityRoute(filler.session_id,32),'b-m');
   assert.equal(resumed.bootstrap.sessionStorageTransferVersion,1);
   const nextState={...resumed.bootstrap,openOperationId:createHandoffOperationId(),storageScope:resumed.storageScope,mode:'pixels'},nextSource={value:nextState};
   const reopened=await local('/handoff',nextToken,nextSource.value,resumed.instance);
   assert.equal(reopened.phase,'handoff-prepared');
   const activatedNext=await activateHandoffFixture({prepared:reopened,operationId:nextState.openOperationId,owner:resumed.instance,scope:resumed.storageScope,
    post:(path,body)=>localPost(path,nextToken,body,resumed.instance),retireSource(){nextSource.value=null;return nextSource.value===null;}});
   const nextViewer=tokenOf(activatedNext.viewer_url),nextClaims=JSON.parse(Buffer.from(nextViewer.split('.')[0],'base64url').toString());
   assert.equal(nextClaims.f,'pool-front');assert.equal(capabilityRoute(nextClaims.s,32),'a-m','next placement ignored current browser capacity');
   assert.equal((await view('/view-api/hello',nextViewer)).structuredContent.chrome.tabs,false);
   const nextReturn=await view('/view-api/return-client',nextViewer);await consumer.complete(nextReturn.viewer_url);await client('expire',{session_id:filler.session_id});
   await gateway.registry.refresh(true);
   assert.equal((await client('capacity')).sessions,0);
   console.log('Go pool: original Node front + public gateway hello/return, signed front affinity, Go RPC/binary/assets and next-worker rebalance passed');
  }
  assert.equal((await request(base+'/internal/pool/status',{host:hosts.mcp,auth:'Pool '+poolSecret})).status,404);
  assert.equal((await request(base+'/mcp',{host:hosts.mcp,method:'POST',auth:'Bearer wrong',payload:{}})).status,401);
  assert.equal((await rpc('browser_open',{profile:'persistent'})).status,400);
  const first=(await tool('browser_open',{service:'demo'})).structuredContent;
  assert.equal(capabilityRoute(first.session_id,32),'b-m');
  const second=(await tool('browser_open',{service:'demo'})).structuredContent;
  assert.equal(capabilityRoute(second.session_id,32),'a-m');
  for(const session of [first,second]){
   const snapshot=await tool('browser_snapshot',{session_id:session.session_id,view:'dom'});
   assert.equal(snapshot.structuredContent.session_id,session.session_id);
   assert.ok(snapshot._meta?.mirror,'canonical DOM payload missing');
   const token=decodeURIComponent(new URL(session.viewer_url).hash.slice(1));
   const hello=await request(base+'/view-api/hello',{host:hosts.mcp,method:'POST',auth:'View '+token,payload:{}});
   assert.equal(hello.status,200,hello.text);
   assert.equal(JSON.parse(hello.text).structuredContent.session_id,session.session_id);
  }
  const token=decodeURIComponent(new URL(first.viewer_url).hash.slice(1));
  ws=new WebSocket(base.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+token],{origin:'https://'+hosts.mcp,headers:{Host:hosts.mcp}});
  const frame=new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('No routed binary DOM/pixel frame')),15000);
   ws.on('message',(data,binary)=>{
    try{
     const header=JSON.parse(binary?data.subarray(4,4+data.readUInt32BE(0)):data);
     if(binary&&header.value?.session_id===first.session_id){
      clearTimeout(timer);resolve(header);
     }
    }catch{}
   });
   ws.on('error',e=>{clearTimeout(timer);reject(e);});
  });
  await once(ws,'open');assert.ok(await frame);ws.terminate();ws=null;
  console.log('Go pool: routed MCP, original DOM payload and binary WebSocket passed');

  if(process.env.PUBLIC_WEB_TEST==='1'){
   const publicSession=(await tool('browser_open',{url:'https://www.iana.org/domains/reserved'})).structuredContent;
   assert.equal(capabilityRoute(publicSession.session_id,32),'b-m');
   const snapshot=await tool('browser_snapshot',{session_id:publicSession.session_id,view:'dom'});
   const mirror=snapshot._meta.mirror;
   const events=mirror.events_gz?JSON.parse(gunzipSync(Buffer.from(mirror.events_gz,'base64')).toString()):mirror.events;
   const resources=[...new Set(JSON.stringify(events).match(/https:\/\/resource\.test\/p\/[A-Za-z0-9_~\/-]+/g)||[])];
   assert.ok(resources.length,'public DOM did not contain rewritten resources');
   let accepted;
   for(const resource of resources.slice(0,12)){
    const u=new URL(resource);
    assert.equal(capabilityRoute(u.pathname.split('/')[2],32),'b-m');
    const reply=await request(base+u.pathname,{host:hosts.resource});
    if(reply.status===200){accepted=u.pathname;break;}
   }
   assert.ok(accepted,'no supported passive resource reached its owning worker');
   await tool('browser_tabs',{session_id:publicSession.session_id,action:'close_session'});
   assert.equal((await request(base+accepted,{host:hosts.resource})).status,404);
   console.log('Go pool: public DOM asset ownership and revocation passed');
  }
  b.kill('SIGTERM');await once(b,'exit');await gateway.registry.refresh(true);
  const dead=await rpc('browser_snapshot',{session_id:first.session_id});
  assert.equal(dead.status,503,dead.text);
  assert.equal((await tool('browser_snapshot',{session_id:second.session_id})).structuredContent.session_id,second.session_id);
  assert.equal((await rpc('browser_open',{service:'demo'})).status,503,'full surviving worker must refuse admission');
  const pinned=await request(base+'/internal/client/status',{method:'POST',auth:'Engine '+engineSecret,payload:{session_id:handoff1.session_id}});
  assert.equal(pinned.status,503,'client affinity must not be replayed after its worker dies');
  await tool('browser_tabs',{session_id:second.session_id,action:'close_session'});
  const survivor=await client('open',{url:'https://demo.invalid/fixture',storageTransferVersion:2,storageState:localState});
  assert.equal(capabilityRoute(survivor.session_id,32),'a-m');
  await client('expire',{session_id:survivor.session_id});
  console.log('Go pool: failed-worker affinity, bounded admission and new handoff on the survivor passed');
 }catch(error){console.error(logs.slice(-15).join('\n'));throw error;}
 finally{
  await consumer?.close();
  ws?.terminate();
  for(const child of [...children].reverse()){
   if(child.exitCode===null&&child.signalCode===null){
    const exited=once(child,'exit');
    child.kill('SIGTERM');await Promise.race([exited,delay(3000)]);
    if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}
   }
  }
  for(const server of [gateway?.server,gateway?.control]){
   if(server?.listening){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  }
  await gateway?.openOperations?.close();
  await rm(directory,{recursive:true,force:true});
 }
});
