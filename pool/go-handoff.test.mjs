import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createGateway} from './gateway.mjs';

const hosts={mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'resource.test'};
const secret='p'.repeat(32),mcpSecret='m'.repeat(32),engineSecret='e'.repeat(32);
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;}
async function close(server){server.closeAllConnections();if(server.listening)await new Promise(r=>server.close(r));}
function post(base,path,payload={},auth='Engine '+engineSecret,host='adapter.internal'){
 return new Promise((resolve,reject)=>{
  const raw=JSON.stringify(payload);
  const r=http.request(base+path,{method:'POST',headers:{Host:host,Authorization:auth,'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw)}},response=>{
   const chunks=[];response.on('data',x=>chunks.push(x));response.on('end',()=>{const text=Buffer.concat(chunks).toString();resolve({status:response.statusCode,text,value:JSON.parse(text||'{}')});});
  });
  r.setTimeout(5000,()=>r.destroy(Error('timeout')));r.on('error',reject);r.end(raw);
 });
}
async function fakeWorker(route,limit,clientHandoff=true,mcpAvailableSlots){
 const sessions=new Set(),calls=[];let serial=0;
 const server=http.createServer(async(req,res)=>{
  const reply=(status,value)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  if(req.url==='/internal/pool/status'){
   if(req.headers.authorization!=='Pool '+secret)return reply(401,{});
   return reply(200,{version:1,routeId:route,kind:'mcp',clientHandoff,...(mcpAvailableSlots===undefined?{}:{mcpAvailableSlots}),sessions:sessions.size,pending:0,availableSlots:limit-sessions.size,sessionLimit:limit,ownerLimit:limit});
  }
  const chunks=[];for await(const part of req)chunks.push(part);const value=JSON.parse(Buffer.concat(chunks).toString()||'{}');
  calls.push({path:req.url,value,auth:req.headers.authorization,host:req.headers.host});
  if(req.url==='/view-api/hello')return reply(200,{route});
  if(req.url==='/mcp')return reply(req.headers.authorization==='Bearer '+mcpSecret?200:401,{route});
  if(req.headers.authorization!=='Engine '+engineSecret)return reply(401,{});
  switch(req.url){
   case '/internal/client/open':{
    if(sessions.size>=limit)return reply(503,{error:'full'});
    const id=route+'~'+String(++serial).padStart(32,'a');sessions.add(id);
    return reply(200,{session_id:id,url:value.url});
   }
   case '/internal/client/status':return reply(200,{closed:!sessions.has(value.session_id),route});
   case '/internal/client/prepare-return':return reply(200,{session_id:value.session_id,return_token:'test-return',url:'https://example.com/',storageState:{cookies:[],origins:[]}});
   case '/internal/client/commit-return':
   case '/internal/client/expire':sessions.delete(value.session_id);return reply(200,{closed:true,route});
   case '/internal/client/cancel-return':return reply(200,{cancelled:true,route});
   default:return reply(404,{});
  }
 });
 return {route,limit,sessions,calls,server,url:await listen(server)};
}
test('Go handoff gateway chooses at open, pins all later operations and returns capacity without a cluster',async()=>{
 const a=await fakeWorker('a-m',1),b=await fakeWorker('b-m',2),legacy=await fakeWorker('legacy-m',99,false),workers=[a,b,legacy];
 const gateway=createGateway({hosts,secret,mcpSecret,engineSecret,discover:async()=>workers.map(w=>({kind:'mcp',url:w.url}))});
 const base=await listen(gateway.server);
 try{
  const capacity=await post(base,'/internal/client/capacity');
  assert.equal(capacity.status,200,capacity.text);assert.equal(capacity.value.availableSlots,3);
  assert.equal((await post(base,'/internal/client/open',{},'Engine wrong')).status,401);
  assert.equal(workers.reduce((n,w)=>n+w.calls.length,0),0,'unauthorized request reached a worker');
  const first=await post(base,'/internal/client/open',{url:'https://example.com/'});
  assert.equal(first.status,200,first.text);assert.ok(first.value.session_id.startsWith('b-m~'));
  const second=await post(base,'/internal/client/open',{url:'https://example.com/'});
  assert.equal(second.status,200,second.text);assert.ok(second.value.session_id.startsWith('a-m~'));
  for(const [operation,extra] of [['status',{}],['prepare-return',{}],['cancel-return',{return_token:'test-return'}]]){
   const response=await post(base,'/internal/client/'+operation,{session_id:first.value.session_id,...extra});
   assert.equal(response.status,200,response.text);
   assert.equal(b.calls.at(-1).path,'/internal/client/'+operation);
  }
  const token=Buffer.from(JSON.stringify({s:first.value.session_id,m:'control',e:9999999999})).toString('base64url')+'.'+'a'.repeat(43);
  const view=await post(base,'/view-api/hello',{},'View '+token,hosts.mirror);
  assert.equal(view.status,200,view.text);assert.equal(view.value.route,'b-m');
  assert.equal(b.calls.at(-1).auth,'View '+token,'internal credential leaked to viewer route');
  assert.equal((await post(base,'/internal/client/status',{session_id:'not-routed'})).status,400);
  const committed=await post(base,'/internal/client/commit-return',{session_id:first.value.session_id,return_token:'test-return'});
  assert.equal(committed.status,200,committed.text);
  await gateway.registry.refresh(true);
  const again=await post(base,'/internal/client/open',{url:'https://example.com/'});
  assert.equal(again.status,200,again.text);assert.ok(again.value.session_id.startsWith('b-m~'),'new handoff did not use freed capacity');
  await close(b.server);await gateway.registry.refresh(true);
  const survivorCalls=a.calls.length;
  assert.equal((await post(base,'/internal/client/status',{session_id:again.value.session_id})).status,503);
  assert.equal(a.calls.length,survivorCalls,'failed affinity was replayed on another worker');
  assert.equal((await post(base,'/internal/client/open',{url:'https://example.com/'})).status,503);
  assert.equal((await post(base,'/internal/client/status',{session_id:second.value.session_id})).value.closed,false);
  await post(base,'/internal/client/expire',{session_id:second.value.session_id});
  const fresh=await post(base,'/internal/client/open',{url:'https://example.com/'});
  assert.equal(fresh.status,200,fresh.text);assert.ok(fresh.value.session_id.startsWith('a-m~'),'new allocation used stale full capacity');
 }finally{await close(gateway.server);await Promise.all(workers.map(w=>close(w.server)));}
});
test('Go gateway forwarding is opt in and credentials stay separate',async()=>{
 assert.throws(()=>createGateway({hosts,secret,mcpSecret,engineSecret:secret,discover:async()=>[]}),/separate/i);
 assert.throws(()=>createGateway({hosts,secret,mcpSecret,engineSecret:mcpSecret,discover:async()=>[]}),/separate/i);
 const gateway=createGateway({hosts,secret,mcpSecret,discover:async()=>[]});
 const base=await listen(gateway.server);
 try{assert.equal((await post(base,'/internal/client/open',{url:'https://example.com/'})).status,404);}
 finally{await close(gateway.server);}
});

test('front-worker capacity lookup does not join its own gateway status refresh',async()=>{
 const worker=await fakeWorker('go-m',2);let base;
 const front=http.createServer(async(req,res)=>{
  assert.equal(req.headers.authorization,'Pool '+secret);
  const remote=await post(base,'/internal/client/capacity');
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
   version:1,routeId:'front-c',kind:'client',sessions:0,availableClients:4,availableSlots:remote.value.availableSlots,
  }));
 });
 const frontURL=await listen(front);
 const gateway=createGateway({hosts,secret,mcpSecret,engineSecret,discover:async()=>[{kind:'mcp',url:worker.url},{kind:'client',url:frontURL}]});
 base=await listen(gateway.server);
 try{
  const result=await post(base,'/internal/client/capacity');
  assert.equal(result.status,200,result.text);assert.equal(result.value.availableSlots,2);
  assert.ok((await gateway.registry.refresh()).has('front-c'),'front status probe deadlocked through gateway capacity');
 }finally{await close(gateway.server);await close(front);await close(worker.server);}
});

test('MCP owner saturation leaves client handoff capacity usable and legacy worker status compatible',async()=>{
 const a=await fakeWorker('owner-full',10,true,0),b=await fakeWorker('owner-free',3,true,2),legacy=await fakeWorker('legacy',1,false),invalid=await fakeWorker('invalid',100,true,-1),workers=[a,b,legacy,invalid];
 const gateway=createGateway({hosts,secret,mcpSecret,engineSecret,discover:async()=>workers.map(w=>({kind:'mcp',url:w.url}))});
 const base=await listen(gateway.server);
 const open=()=>post(base,'/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'browser_open',arguments:{url:'https://example.com/'}}},'Bearer '+mcpSecret,hosts.mcp);
 try{
  const mcp=await open();assert.equal(mcp.status,200,mcp.text);assert.equal(mcp.value.route,'owner-free','MCP chose saturated owner capacity');
  const capacity=await post(base,'/internal/client/capacity');assert.equal(capacity.value.availableSlots,13,'handoff capacity must remain generic and malformed status excluded');
  const client=await post(base,'/internal/client/open',{url:'https://example.com/'});assert.equal(client.status,200,client.text);assert.ok(client.value.session_id.startsWith('owner-full~'),'MCP owner cap consumed unrelated handoff slots');
  await close(b.server);await gateway.registry.refresh(true);
  const fallback=await open();assert.equal(fallback.status,200,fallback.text);assert.equal(fallback.value.route,'legacy','legacy worker without new field stopped receiving MCP opens');
 }finally{await close(gateway.server);await Promise.all(workers.map(w=>close(w.server)));}
});


test('DAV1 session-bound commands retain the original Go route',async()=>{
 const a=await fakeWorker('a-m',1),b=await fakeWorker('b-m',2),workers=[a,b];
 const gateway=createGateway({hosts,secret,mcpSecret,engineSecret,discover:async()=>workers.map(w=>({kind:'mcp',url:w.url}))});
 const base=await listen(gateway.server),id='a-m~'+'s'.repeat(32);
 try{
  for(const operation of ['activate','activation-status','abort-prepared','renew-return']){
   const count=a.calls.length;
   await post(base,'/internal/client/'+operation,{session_id:id,activation_token:'private-ticket',return_token:'return-ticket'});
   assert.equal(a.calls.length,count+1,operation+' never reached its original worker');
   assert.equal(a.calls.at(-1).path,'/internal/client/'+operation);
   assert.equal(a.calls.at(-1).value.session_id,id);
   assert.equal(b.calls.length,0,'session operation moved to the other worker');
  }
 }finally{await close(gateway.server);await Promise.all(workers.map(w=>close(w.server)));}
});

test('public DAV1 and CST1 recovery and lifecycle routes retain the original front',async()=>{
 const calls=[],front=http.createServer(async(req,res)=>{
  if(req.url==='/internal/pool/status'){
   res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({version:1,routeId:'front-c',kind:'client',sessions:0,availableClients:4,availableSlots:0}));return;
  }
  for await(const part of req){}
  calls.push({path:req.url,authorization:req.headers.authorization});
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({path:req.url}));
 });
 const url=await listen(front),gateway=createGateway({hosts,secret,mcpSecret,engineSecret,discover:async()=>[{kind:'client',url}]});
 const base=await listen(gateway.server),auth='Client front-c~'+'c'.repeat(43);
 try{
  for(const path of ['/recover-handoff','/activate-handoff','/renew-return','/commit-handoff','/finalize-handoff','/transfer-status','/abort-transfer','/ack-transfer','/retire-return','/final-return','/ack-final-return']){
   const response=await post(base,path,{revision:'same-operation'},auth,hosts.client);
   assert.equal(response.status,200,response.text);
   assert.equal(calls.at(-1).path,path);assert.equal(calls.at(-1).authorization,auth);
  }
  for(const path of ['/committed-transfer.mjs','/committed-network.mjs','/committed-return.mjs']){
   const response=await new Promise((resolve,reject)=>{const req=http.request(base+path,{headers:{Host:hosts.client}},res=>{const chunks=[];res.on('data',part=>chunks.push(part));res.once('end',()=>resolve({status:res.statusCode,value:JSON.parse(Buffer.concat(chunks).toString())}));});req.once('error',reject);req.end();});
   assert.equal(response.status,200,path);assert.equal(response.value.path,path);
  }
  assert.equal((await post(base,'/activate-handoff',{},'Client malformed',hosts.client)).status,401);
 }finally{await close(gateway.server);await close(front);}
});
