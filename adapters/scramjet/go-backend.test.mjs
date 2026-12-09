import test from 'node:test';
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
async function fixture(t){
 const dir=await mkdtemp(join(tmpdir(),'dombrowser-go-adapter-'));
 const tokenFile=join(dir,'engine.token');await writeFile(tokenFile,secret,{mode:0o600});
 const calls=[],upgrades=[],control={alive:true,loseCommit:false,committed:false};
 const wss=new WebSocketServer({noServer:true,handleProtocols:ps=>ps.has('dombrowser-v1')?'dombrowser-v1':false});
 const engine=http.createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);
  const raw=Buffer.concat(chunks).toString();calls.push({path:req.url,headers:req.headers,raw});
  if(req.url.startsWith('/internal/client/')){
   if(req.headers.authorization!=='Engine '+secret){res.writeHead(401).end();return;}
   const b=JSON.parse(raw||'{}'),path=req.url.slice('/internal/client/'.length);
   const answer=x=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(x));
   if(control.reject?.path===path)return res.writeHead(control.reject.status,{'content-type':'application/json'}).end(control.reject.body);
   if(path==='open'){control.alive=true;return answer({session_id:'fixture-session',url:b.url});}
   if(path==='capacity')return answer({availableContexts:3});
   if(path==='status')return answer({idle:true,closed:!control.alive});
   if(path==='prepare-return')return answer({session_id:b.session_id,return_token:'test-return-ticket',url:'https://example.com/',storageState:storage});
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
 await api.openHandoff('owner',{url:'https://example.com/'},storage,'dom',{language:'en-US'});
 const link=api.live.link('fixture-session'),token=decodeURIComponent(new URL(link).hash.slice(1));
 return {api,origin,token,calls,upgrades,control};
}
test('Go adapter keeps the engine secret private and proxies exact viewer bytes',async t=>{
 const f=await fixture(t),auth={Authorization:'View '+f.token,'Content-Type':'application/json'};
 const first=f.calls.find(c=>c.path.endsWith('/open'));
 assert.equal(first.headers.authorization,'Engine '+secret);
 assert.deepEqual(JSON.parse(first.raw),{url:'https://example.com/',storageState:storage,mode:'dom',environment:{language:'en-US'}});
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

test('Go adapter forwards discard consent only when explicitly true',async t=>{
 for(const [name,options,expected] of [
  ['default',{},undefined],['false',{discardUnsupportedStorage:false},undefined],
  ['explicit',{discardUnsupportedStorage:true},true],
 ])await t.test(name,async t=>{
  const f=await fixture(t);
  await f.api.returnHandoff('owner','fixture-session',(url,state)=>({url,state}),options);
  const prepared=JSON.parse(f.calls.find(c=>c.path.endsWith('/prepare-return')).raw);
  assert.equal(prepared.discardUnsupportedStorage,expected);
  assert.equal(Object.hasOwn(prepared,'discardUnsupportedStorage'),expected===true);
 });
});
test('Go adapter rejects invalid or automatic discard consent before contacting the engine',async t=>{
 for(const [name,options] of [
  ['string',{discardUnsupportedStorage:'true'}],['number',{discardUnsupportedStorage:1}],
  ['null',{discardUnsupportedStorage:null}],['automatic',{idleMs:1000,discardUnsupportedStorage:true}],
 ])await t.test(name,async t=>{
  const f=await fixture(t),before=f.calls.length;
  await assert.rejects(f.api.returnHandoff('owner','fixture-session',()=>({}),options),/confirmation|manual|consent/i);
  assert.equal(f.calls.length,before);
  assert.equal(f.control.alive,true);
 });
});
test('Go adapter pins discard consent to a pending return ticket',async t=>{
 for(const original of [false,true])await t.test(String(original),async t=>{
  const f=await fixture(t);
  f.control.reject={path:'commit-return',status:503,body:'{}'};
  let conversions=0;
  const convert=(url,state)=>{conversions++;return {url,state}};
  await assert.rejects(f.api.returnHandoff('owner','fixture-session',convert,{discardUnsupportedStorage:original}));
  assert.equal(f.control.alive,true);
  const before=f.calls.length;
  await assert.rejects(f.api.returnHandoff('owner','fixture-session',convert,{discardUnsupportedStorage:!original}),original?error=>error.status===409&&error.code==='unsupported_client_storage':/confirmation|mode|consent/i);
  assert.equal(f.calls.length,before,'changing consent must not retry an uncertain commit');
  f.control.reject=null;
  const result=await f.api.returnHandoff('owner','fixture-session',convert,{discardUnsupportedStorage:original});
  assert.equal(result.url,'https://example.com/');
  assert.equal(conversions,1);
  assert.equal(f.calls.filter(c=>c.path.endsWith('/prepare-return')).length,1);
 });
});

test('Go adapter reconfirms an uncertain explicit return without committing on the default request',async t=>{
 const f=await fixture(t);f.control.loseCommit=true;
 let conversions=0;
 const convert=(url,state)=>{conversions++;return {url,state}};
 await assert.rejects(f.api.returnHandoff('owner','fixture-session',convert,{discardUnsupportedStorage:true}));
 assert.equal(f.control.committed,true);
 assert.equal(f.control.alive,false);
 const before=f.calls.length;
 const response=await fetch(f.origin+'/view-api/return-client',{method:'POST',
  headers:{Authorization:'View '+f.token,'Content-Type':'application/json'},body:'{}'});
 assert.equal(response.status,409);
 const rejected=await response.json();
 assert.equal(rejected.code,'unsupported_client_storage');
 assert.ok(!/сохранена|осталась|работает/i.test(rejected.error),'uncertain commit cannot claim the context is still alive');
 assert.equal(f.calls.length,before,'default request must not retry the commit');
 await assert.rejects(f.api.returnHandoff('owner','fixture-session',convert,{idleMs:1000}),error=>error.code!=='unsupported_client_storage');
 assert.equal(f.calls.length,before,'idle return must not inherit manual consent');
 const result=await f.api.returnHandoff('owner','fixture-session',convert,{discardUnsupportedStorage:true});
 assert.equal(result.url,'https://example.com/');
 assert.equal(conversions,1);
 assert.equal(f.calls.filter(c=>c.path.endsWith('/prepare-return')).length,1);
 const commits=f.calls.filter(c=>c.path.endsWith('/commit-return')).map(c=>JSON.parse(c.raw).return_token);
 assert.equal(commits.length,2);
 assert.equal(new Set(commits).size,1);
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
 for(const discardUnsupportedStorage of [false,true])await t.test(String(discardUnsupportedStorage),async t=>{
  const f=await fixture(t);
  f.control.reject={path:'commit-return',status:503,body:JSON.stringify({error:'browser return disposal is pending; retry the same ticket'})};
  let conversions=0;
  const expected={url:'https://example.com/',supportedData:'synthetic-cookie-and-local-storage'};
  const convert=()=>{conversions++;return expected};
  await assert.rejects(f.api.returnHandoff('owner','fixture-session',convert,{discardUnsupportedStorage}),error=>{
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
  const result=await f.api.returnHandoff('owner','fixture-session',convert,{discardUnsupportedStorage});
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
