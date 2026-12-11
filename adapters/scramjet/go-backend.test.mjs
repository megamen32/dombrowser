import test from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {createGoBackend} from './go-backend.mjs';
const {WebSocketServer,WebSocket}=createRequire(new URL('../../engine/package.json',import.meta.url))('ws');
const secret='test-engine-secret-'.repeat(4);
const storage={cookies:[],origins:[]};
const openIdentity=()=>({open_operation_id:randomUUID(),source_instance:randomUUID(),storage_scope:randomUUID(),owner_capability_digest:'a'.repeat(64)});
async function fixture(t,{transfer,prepared=false}={}){
 const dir=await mkdtemp(join(tmpdir(),'dombrowser-go-adapter-'));
 const tokenFile=join(dir,'engine.token');await writeFile(tokenFile,secret,{mode:0o600});
 const calls=[],upgrades=[],control={alive:true,loseCommit:false,committed:false,transfer,activationState:'prepared',navigations:0};
 const wss=new WebSocketServer({noServer:true,handleProtocols:ps=>ps.has('dombrowser-v1')?'dombrowser-v1':false});
 const engine=http.createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);
  const raw=Buffer.concat(chunks).toString();calls.push({path:req.url,headers:req.headers,raw});
  if(req.url.startsWith('/internal/client/')){
   if(req.headers.authorization!=='Engine '+secret){res.writeHead(401).end();return;}
   const b=JSON.parse(raw||'{}'),path=req.url.slice('/internal/client/'.length);
   const answer=x=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(x));
   if(control.reject?.path===path)return res.writeHead(control.reject.status,{'content-type':'application/json'}).end(control.reject.body);
   if(path==='open'){
     control.alive=true;control.activationState=control.unexpectedActivated?'activated':'prepared';
     return answer({session_id:'fixture-session',url:b.url,open_operation_id:b.open_operation_id,source_instance:b.source_instance,storage_scope:b.storage_scope,owner_capability_digest:b.owner_capability_digest,open_payload_digest:createHash('sha256').update(raw).digest('hex'),open_expires_at:Date.now()+43200000,...(b.deferredActivationVersion===1?{deferredActivationVersion:1,activation_token:'private-activation-ticket',activation_state:control.activationState,storage_verified:!control.unverifiedStorage}:{}),...(b.sessionStorageTransferVersion===1&&!control.omitTransferEcho?{sessionStorageTransferVersion:1,sessionStorage:b.sessionStorage}:{})});
    }
    if(path==='activate'){
     assert.equal(b.activation_token,'private-activation-ticket');
     if(control.activationState==='prepared'){control.activationState='activated';control.navigations++;}
     if(control.loseActivation){control.loseActivation=false;req.socket.destroy();return;}
     return answer({session_id:b.session_id,activation_state:control.activationState});
    }
    if(path==='activation-status')return answer({session_id:b.session_id,activation_state:control.activationState});
    if(path==='abort-prepared'){
     assert.equal(b.activation_token,'private-activation-ticket');
     if(!['prepared','aborted'].includes(control.activationState))return res.writeHead(409,{'content-type':'application/json'}).end(JSON.stringify({error:'Activation dispatch already started'}));
     control.alive=false;control.activationState='aborted';return answer({session_id:b.session_id,activation_state:'aborted',closed:true});
    }
    if(path==='renew-return')return answer({renewed:true});
   if(path==='capacity')return answer({availableContexts:3});
   if(path==='status')return answer({idle:true,closed:!control.alive});
   if(path==='prepare-return')return answer({session_id:b.session_id,return_token:'test-return-ticket',url:'https://example.com/',storageState:storage,...(control.unsolicitedTransfer||(b.sessionStorageTransferVersion===1&&!control.omitTransferEcho?control.transfer:{}))});
   if(path==='cancel-return')return answer({cancelled:true});
   if(path==='commit-return'){
    control.alive=false;control.committed=true;
    if(control.loseCommit){control.loseCommit=false;req.socket.destroy();return;}
    return answer({closed:true});
   }
   if(path==='expire'){control.alive=false;return answer({closed:true});}
   res.writeHead(404).end();return;
  }
  if(req.url==='/view-api/rpc'){res.writeHead(200,{'content-type':'application/json'}).end('{"ok":true}');return;}
  if(req.url==='/view-api/events'){res.writeHead(200,{'content-type':'text/event-stream'}).end('event: mirror\ndata: {"ok":true}\n\n');return;}
  if(req.url.startsWith('/p/')){res.writeHead(200,{'content-type':'image/png'}).end(Buffer.from([0,255,1,128]));return;}
  res.writeHead(404).end();
 });
 engine.on('upgrade',(req,socket,head)=>{
  upgrades.push(req.headers);
  wss.handleUpgrade(req,socket,head,ws=>{ws.send(Buffer.from([0,255,1,128,42]),{binary:true});});
 });
 engine.listen(0,'127.0.0.1');await once(engine,'listening');
 let api;
 const front=http.createServer(async(req,res)=>{
  try{
   const path=new URL(req.url,'http://localhost').pathname;
   if(await api.live.handle(req,res,path))return;
   if(await api.serveResource(req,res,path))return;
   res.writeHead(404).end();
  }catch{res.writeHead(500).end();}
 });
 front.listen(0,'127.0.0.1');await once(front,'listening');
 const origin='http://127.0.0.1:'+front.address().port;
 api=await createGoBackend({url:'http://127.0.0.1:'+engine.address().port,tokenFile,publicBase:origin,
   onHello:()=>({recent:['https://example.com/']}),
   onReturnClient:id=>api.returnHandoff('owner',id,(url,state)=>({url,state}))});
 api.live.attach(front,new URL(origin).host);
 t.after(async()=>{
  await api.shutdown();for(const ws of wss.clients)ws.terminate();wss.close();
  front.closeAllConnections();engine.closeAllConnections();
  await Promise.all([new Promise(r=>front.close(r)),new Promise(r=>engine.close(r))]);
  await rm(dir,{recursive:true,force:true});
 });
 const admission=openIdentity();
 await api.openHandoff('owner',{url:'https://example.com/',...admission},storage,'dom',{language:'en-US'},transfer);
 if(!prepared)await api.activateForward('owner','fixture-session');
 const link=api.live.link('fixture-session'),token=decodeURIComponent(new URL(link).hash.slice(1));
 return {api,origin,token,calls,upgrades,control,admission};
}
test('Go adapter keeps the engine secret private and proxies exact viewer bytes',async t=>{
 const f=await fixture(t),auth={Authorization:'View '+f.token,'Content-Type':'application/json'};
 const first=f.calls.find(c=>c.path.endsWith('/open'));
 assert.equal(first.headers.authorization,'Engine '+secret);
 assert.deepEqual(JSON.parse(first.raw),{url:'https://example.com/',storageState:storage,mode:'dom',environment:{language:'en-US'},storageTransferVersion:2,deferredActivationVersion:1,...f.admission});
 const page=await (await fetch(f.origin+'/view')).text();
 assert.ok(page.includes('data-server-viewer'));assert.ok(!page.includes(secret));
 const hello=await (await fetch(f.origin+'/view-api/hello',{method:'POST',headers:auth,body:'{}'})).json();
 assert.equal(hello.structuredContent.session_id,'fixture-session');
 const raw='{"name":"browser_snapshot","arguments":{"session_id":"fixture-session","view":"dom"}}';
 const rpc=await fetch(f.origin+'/view-api/rpc',{method:'POST',headers:{...auth,Origin:f.origin},body:raw});
 assert.equal(await rpc.text(),'{"ok":true}');
 const forwarded=f.calls.find(c=>c.path==='/view-api/rpc');
 assert.equal(forwarded.raw,raw);assert.equal(forwarded.headers.authorization,auth.Authorization);
 assert.equal(forwarded.headers.host,new URL(f.origin).host);assert.equal(forwarded.headers.origin,f.origin);
 const sse=await fetch(f.origin+'/view-api/events',{method:'POST',headers:auth,body:'{}'});
 assert.equal(await sse.text(),'event: mirror\ndata: {"ok":true}\n\n');
 const asset=await fetch(f.origin+'/p/test-token/dGVzdA');
 assert.deepEqual(Buffer.from(await asset.arrayBuffer()),Buffer.from([0,255,1,128]));
 assert.equal(f.calls.find(c=>c.path.startsWith('/p/')).headers.authorization,undefined);
 const count=f.calls.length;
 assert.equal((await fetch(f.origin+'/view-api/../internal/client/capacity',{method:'POST',headers:auth,body:'{}'})).status,404);
 assert.equal(f.calls.length,count);
 assert.equal((await fetch(f.origin+'/view-api/rpc',{method:'POST',body:'{}'})).status,401);
 assert.equal((await f.api.capacity('owner')).availableContexts,3);
 assert.equal(await f.api.idleHandoff('owner','fixture-session',1000),true);
});
test('Go adapter forwards binary WebSocket frames without changing authentication',async t=>{
 const f=await fixture(t);
 const ws=new WebSocket(f.origin.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+f.token],{origin:f.origin});
 t.after(()=>ws.terminate());
 const [data,binary]=await once(ws,'message');
 assert.equal(binary,true);assert.deepEqual(data,Buffer.from([0,255,1,128,42]));
 assert.equal(f.upgrades[0].host,new URL(f.origin).host);assert.equal(f.upgrades[0].origin,f.origin);
 assert.ok(f.upgrades[0]['sec-websocket-protocol'].includes('view.'+f.token));
 assert.equal(f.upgrades[0].authorization,undefined);
 const bad=new WebSocket(f.origin.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+f.token],{origin:'https://other.invalid'});
 const [error]=await once(bad,'error');assert.match(error.message,/403/);
 assert.equal(f.upgrades.length,1);
 ws.close();
});
test('Go adapter cancels failed conversion and retries an uncertain commit with the same ticket',async t=>{
 const f=await fixture(t);
 await assert.rejects(f.api.returnHandoff('owner','fixture-session',()=>{throw Error('conversion failed');}),/conversion failed/);
 assert.equal(f.control.alive,true);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/cancel-return')).length,1);
 assert.ok(f.api.live.link('fixture-session'));
 f.control.loseCommit=true;
 let conversions=0;
 const convert=(url,state)=>{conversions++;return {url,state};};
 await assert.rejects(f.api.returnHandoff('owner','fixture-session',convert));
 assert.equal(await f.api.idleHandoff('owner','fixture-session',1000),false,'a pending commit must keep its recovery ticket');
 assert.ok(f.api.live.link('fixture-session'));
 const prepared=f.calls.filter(c=>c.path.endsWith('/prepare-return')).length;
 const result=await f.api.returnHandoff('owner','fixture-session',convert);
 assert.equal(result.url,'https://example.com/');assert.equal(conversions,1);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/prepare-return')).length,prepared);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/commit-return')).length,2);
 assert.throws(()=>f.api.live.link('fixture-session'),/expired/i);
});

test('Go adapter explains known return conflicts without exposing backend response data',async t=>{
 const cases=[
  ['IndexedDB cannot be returned to the local browser',/базу данных сайта/],
  ['partitioned cookies cannot be returned to the local browser',/изолированных cookies/],
  ['the page still has active writes; retry when they complete',/ещё отправляет данные/],
  ['leave one tab open before returning to the client',/одну вкладку/],
  ['storage changed during transfer; retry',/Повторите переключение/],
 ];
 for(const [reason,expected] of cases)await t.test(reason,async t=>{
  const f=await fixture(t);f.control.reject={path:'prepare-return',status:409,body:JSON.stringify({error:reason})};
  const response=await fetch(f.origin+'/view-api/return-client',{method:'POST',
   headers:{Authorization:'View '+f.token,'Content-Type':'application/json'},body:'{}'});
  assert.equal(response.status,409);
  const result=await response.json();assert.match(result.error,expected);
  assert.equal(result.code,/^(IndexedDB|partitioned cookies)/.test(reason)?'unsupported_client_storage':undefined);
  assert.equal(f.control.alive,true);
  assert.equal(f.calls.filter(c=>c.path.endsWith('/commit-return')).length,0);
 });
});
test('Go adapter keeps unrecognized or non-conflict backend failures generic',async t=>{
 const secretMarker='private-cookie-query-fragment-marker';
 const cases=[
  {status:409,body:JSON.stringify({error:'IndexedDB cannot be returned to the local browser '+secretMarker})},
  {status:409,body:secretMarker},
  {status:409,body:JSON.stringify({error:{message:secretMarker}})},
  {status:503,body:JSON.stringify({error:'IndexedDB cannot be returned to the local browser',secretMarker})},
 ];
 for(const [index,item] of cases.entries())await t.test('untrusted backend response '+(index+1),async t=>{
  const f=await fixture(t);f.control.reject={path:'prepare-return',...item};
  await assert.rejects(f.api.returnHandoff('owner','fixture-session',()=>({})),error=>{
   assert.equal(error.status,item.status);
   assert.equal(error.message,'Go browser request failed (HTTP '+item.status+')');
   assert.equal(error.code,undefined);assert.ok(!error.message.includes(secretMarker));return true;
  });
  assert.equal(f.control.alive,true);
 });
});

test('Go adapter refuses every legacy discard option before contacting the engine',async t=>{
 for(const value of [false,true,'true',1,null])await t.test(String(value),async t=>{
  const f=await fixture(t),before=f.calls.length;
  await assert.rejects(f.api.returnHandoff('owner','fixture-session',()=>({}),{discardUnsupportedStorage:value}),/discard/i);
  assert.equal(f.calls.length,before);assert.equal(f.control.alive,true);
 });
});

test('Go adapter manually recovers an uncertain automatic return using the original idle ticket',async t=>{
 const f=await fixture(t);f.control.loseCommit=true;
 let conversions=0;
 const convert=(url,state)=>{conversions++;return {url,state}};
 await assert.rejects(f.api.returnHandoff('owner','fixture-session',convert,{idleMs:1000}));
 assert.equal(f.control.committed,true);
 assert.equal(f.control.alive,false);
 assert.equal(await f.api.idleHandoff('owner','fixture-session',1000),false);
 const before=f.calls.length;
 const result=await f.api.returnHandoff('owner','fixture-session',convert);
 assert.equal(result.url,'https://example.com/');
 assert.equal(conversions,1);
 assert.equal(f.calls.length,before+1);
 const prepares=f.calls.filter(c=>c.path.endsWith('/prepare-return'));
 assert.equal(prepares.length,1);
 assert.equal(JSON.parse(prepares[0].raw).idleMs,1000);
 assert.equal(Object.hasOwn(JSON.parse(prepares[0].raw),'discardUnsupportedStorage'),false);
 const commits=f.calls.filter(c=>c.path.endsWith('/commit-return')).map(c=>JSON.parse(c.raw).return_token);
 assert.equal(commits.length,2);
 assert.equal(new Set(commits).size,1);
});

test('Go adapter retains converted data while confirmed disposal is pending',async t=>{
 for(const idleMs of [0,1000])await t.test(String(idleMs),async t=>{
  const f=await fixture(t);
  f.control.reject={path:'commit-return',status:503,body:JSON.stringify({error:'browser return disposal is pending; retry the same ticket'})};
  let conversions=0;
  const expected={url:'https://example.com/',supportedData:'synthetic-cookie-and-local-storage'};
  const convert=()=>{conversions++;return expected};
  await assert.rejects(f.api.returnHandoff('owner','fixture-session',convert,{idleMs}),error=>{
   assert.equal(error.status,503);
   assert.equal(error.code,undefined);
   assert.match(error.message,/Данные для переноса сохранены/);
   assert.match(error.message,/Повторите переключение/);
   return true;
  });
  assert.equal(f.control.alive,true);
  const firstCommit=f.calls.find(c=>c.path.endsWith('/commit-return'));
  assert.ok(firstCommit);
  assert.equal(f.calls.filter(c=>c.path.endsWith('/cancel-return')).length,0);
  f.control.reject=null;
  const result=await f.api.returnHandoff('owner','fixture-session',convert,{idleMs});
  assert.equal(result,expected,'retry must deliver the retained converted object');
  assert.equal(conversions,1);
  assert.equal(f.calls.filter(c=>c.path.endsWith('/prepare-return')).length,1);
  assert.deepEqual(f.calls.filter(c=>c.path.endsWith('/commit-return')).map(c=>JSON.parse(c.raw).return_token),['test-return-ticket','test-return-ticket']);
 });
});
test('Go adapter maps only the exact pending-disposal commit error',async t=>{
 const known=JSON.stringify({error:'browser return disposal is pending; retry the same ticket'});
 const sensitive='private-storage-sentinel';
 for(const [name,path,body] of [
  ['prepare is not a closing transaction','prepare-return',known],
  ['unrecognized commit failure','commit-return',JSON.stringify({error:sensitive})],
 ])await t.test(name,async t=>{
  const f=await fixture(t);f.control.reject={path,status:503,body};
  await assert.rejects(f.api.returnHandoff('owner','fixture-session',()=>({})),error=>{
   assert.equal(error.status,503);
   assert.equal(error.code,undefined);
   assert.equal(error.message,'Go browser request failed (HTTP 503)');
   assert.ok(!error.message.includes(sensitive));
   return true;
  });
 });
});

const tabTransfer=()=>({sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[{origin:'https://example.com',entries:[{name:String.fromCharCode(0xd800),value:String.fromCharCode(0xdfff)}]}]}});
test('Go adapter negotiates and retains separate tab session state in both directions',async t=>{
 const transfer=tabTransfer(),f=await fixture(t,{transfer});
 const open=JSON.parse(f.calls.find(c=>c.path.endsWith('/open')).raw);
 assert.deepEqual(open.sessionStorage,transfer.sessionStorage);
 assert.equal(open.sessionStorageTransferVersion,1);
 assert.equal('sessionStorage' in open.storageState,false);
 const prepared=await f.api.prepareHandoff('owner','fixture-session',(url,state,received)=>({url,state,...received}));
 assert.equal(prepared.result.sessionStorageTransferVersion,1);
 assert.deepEqual(prepared.result.sessionStorage,transfer.sessionStorage);
 assert.equal(JSON.parse(f.calls.find(c=>c.path.endsWith('/prepare-return')).raw).sessionStorageTransferVersion,1);
 assert.equal(f.control.alive,true);
});
test('Go adapter cancels return when native session negotiation is missing',async t=>{
 const f=await fixture(t,{transfer:tabTransfer()});f.control.omitTransferEcho=true;
 await assert.rejects(f.api.prepareHandoff('owner','fixture-session',(url,state,received)=>({url,state,...received})));
 assert.ok(f.calls.some(c=>c.path.endsWith('/cancel-return')));
 assert.equal(f.control.alive,true);
 assert.equal(f.calls.some(c=>c.path.endsWith('/commit-return')),false);
});
test('Go adapter refuses a converter that discards or alters native tab state',async t=>{
 const f=await fixture(t,{transfer:tabTransfer()});
 await assert.rejects(f.api.prepareHandoff('owner','fixture-session',(url,state)=>({url,state})));
 assert.equal(f.calls.filter(c=>c.path.endsWith('/cancel-return')).length,1);
 await assert.rejects(f.api.prepareHandoff('owner','fixture-session',(url,state,received)=>({url,state,...received,sessionStorage:{version:1,origins:[]}})));
 assert.equal(f.calls.filter(c=>c.path.endsWith('/cancel-return')).length,2);
 assert.equal(f.control.alive,true);
});
test('Go adapter retires a newly opened context without the requested tab-state acknowledgement',async t=>{
 const f=await fixture(t);f.control.omitTransferEcho=true;
 await assert.rejects(f.api.openHandoff('owner',{url:'https://example.com/',...openIdentity()},storage,'dom',undefined,tabTransfer()));
 assert.ok(f.calls.some(c=>c.path.endsWith('/abort-prepared')));
 assert.equal(f.calls.some(c=>c.path.endsWith('/expire')),false,'negotiation failure must use the native undispatched guard');
 assert.equal(f.control.alive,false);
});
test('Go adapter rejects unsolicited native tab state on an unnegotiated session',async t=>{
 const f=await fixture(t);f.control.unsolicitedTransfer=tabTransfer();
 await assert.rejects(f.api.prepareHandoff('owner','fixture-session',(url,state,received)=>({url,state,...received})));
 assert.ok(f.calls.some(c=>c.path.endsWith('/cancel-return')));
 assert.equal(f.control.alive,true);
});


test('deferred native preparation blocks every Go viewer transport before explicit activation',async t=>{
 const f=await fixture(t,{prepared:true}),auth={Authorization:'View '+f.token,'Content-Type':'application/json'};
 assert.equal(JSON.parse(f.calls.find(c=>c.path.endsWith('/open')).raw).deferredActivationVersion,1);
 for(const route of ['hello','return-client','rpc','events']){
  const result=await fetch(f.origin+'/view-api/'+route,{method:'POST',headers:auth,body:JSON.stringify({name:'browser_snapshot',arguments:{session_id:'fixture-session'}})});
  assert.equal(result.status,409,route+' must not expose or mutate a provisional target');
  assert.ok(!(await result.text()).includes('private-activation-ticket'));
 }
 const failed=await new Promise(resolve=>{
  const socket=new WebSocket(f.origin.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+f.token],{origin:f.origin});
  socket.once('open',()=>{socket.close();resolve(false);});
  socket.once('error',()=>resolve(true));
 });
 assert.equal(failed,true,'WebSocket must not bypass provisional ownership');
 assert.equal(f.control.navigations,0);assert.equal(f.upgrades.length,0);
 assert.equal(f.calls.some(c=>c.path.startsWith('/view-api/')),false);
 assert.equal(f.calls.some(c=>c.path.endsWith('/prepare-return')),false);
});

test('lost activation ACK recovers the same native dispatch without a second navigation',async t=>{
 const f=await fixture(t,{prepared:true});f.control.loseActivation=true;
 const first=await f.api.activateForward('owner','fixture-session');
 assert.equal(first.activation_state,'activated');
 assert.equal((await f.api.activateForward('owner','fixture-session')).activation_state,'activated');
 assert.equal(f.control.navigations,1);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/activate')).length,1);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/activation-status')).length,2,'a repeated confirmation checks native usability without another dispatch');
 assert.ok(f.control.alive);
 const hello=await fetch(f.origin+'/view-api/hello',{method:'POST',headers:{Authorization:'View '+f.token},body:'{}'});
 assert.equal(hello.status,200);
});

test('only confirmed undispatched native preparation can be aborted',async t=>{
 const f=await fixture(t,{prepared:true});
 assert.deepEqual(await f.api.abortForward('owner','fixture-session'),{session_id:'fixture-session',activation_state:'aborted',closed:true});
 assert.equal(f.control.alive,false);assert.equal(f.control.navigations,0);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/expire')).length,0);
 const active=await fixture(t,{prepared:true});await active.api.activateForward('owner','fixture-session');
 await assert.rejects(active.api.abortForward('owner','fixture-session'));
 assert.equal(active.control.alive,true);assert.equal(active.control.navigations,1);
 assert.equal(active.calls.filter(c=>c.path.endsWith('/abort-prepared')).length,0);
});

test('a provisional receipt must carry native storage verification before Local may retire',async t=>{
 const f=await fixture(t,{prepared:true});await f.api.abortForward('owner','fixture-session');
 f.control.unverifiedStorage=true;
 await assert.rejects(f.api.openHandoff('owner',{url:'https://example.com/',...openIdentity()},storage));
 assert.equal(f.control.alive,false);
 assert.equal(f.control.navigations,0);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/abort-prepared')).length,2);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/expire')).length,0);
});

test('an incompatible already-activated receipt is retained rather than treated as a disposable copy',async t=>{
 const f=await fixture(t,{prepared:true});await f.api.abortForward('owner','fixture-session');
 f.control.unexpectedActivated=true;
 await assert.rejects(f.api.openHandoff('owner',{url:'https://example.com/',...openIdentity()},storage),error=>Boolean(error.opened));
 assert.equal(f.control.alive,true);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/abort-prepared')).length,1);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/expire')).length,0);
});
