import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createGateway} from './gateway.mjs';
import {initializeOpenOperations,createOpenOperations} from './open-operations.mjs';
import {signViewToken} from '../engine/view-token.mjs';

const hosts={mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'resource.test'};
const secret='p'.repeat(32),mcpSecret='m'.repeat(32),engineSecret='e'.repeat(32);
const key=createHash('sha256').update('dombrowser:view-key:v1\n'+engineSecret).digest();
const raw=value=>Buffer.from(JSON.stringify(value));
const hash=value=>createHash('sha256').update(value).digest('hex');
const identity=()=>({open_operation_id:'op-'+Date.now()+'-'+randomUUID(),url:'https://example.com/',mode:'dom'});
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;}
async function close(server){server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));}
async function stop(gateway){await close(gateway.server);await gateway.openOperations?.close();}
function request(base,path,message,{host='adapter.internal',token,method=message===undefined?'GET':'POST'}={}){
 return new Promise((resolve,reject)=>{
  const body=message===undefined?undefined:raw(message);
  const req=http.request(base+path,{method,headers:{Host:host,...(token?{Authorization:'View '+token}:{Authorization:'Engine '+engineSecret}),...(body?{'Content-Type':'application/json','Content-Length':body.length}:{})}},response=>{
   const chunks=[];response.on('data',part=>chunks.push(part));response.once('end',()=>{const text=Buffer.concat(chunks).toString();let value;try{value=JSON.parse(text);}catch{}resolve({status:response.statusCode,text,value});});response.once('error',reject);
  });
  req.setTimeout(8000,()=>req.destroy(Error('test request deadline')));req.once('error',reject);req.end(body);
 });
}
const post=(base,operation,value)=>request(base,'/internal/client/'+operation,value);
async function worker(route,limit,{dropOpen=false,serverOpenVersion=1,allowedModes=['dom','pixels']}={}){
 let instanceId=randomUUID(),serial=0;
 const records=new Map(),calls=[],attempts=[];
 const server=http.createServer(async(req,res)=>{
  const send=(status,value)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  if(req.url==='/internal/pool/status')return send(200,{version:1,routeId:route,instanceId,kind:'mcp',clientHandoff:true,serverOpenVersion,allowedModes,sessions:serial,pending:0,availableSlots:limit-serial,mcpAvailableSlots:limit-serial,sessionLimit:limit,ownerLimit:limit});
  const chunks=[];for await(const part of req)chunks.push(part);
  const bytes=Buffer.concat(chunks),message=bytes.length?JSON.parse(bytes):{},operation=req.url.split('/').at(-1);
  attempts.push({operation,instance:req.headers['x-dombrowser-worker-instance']});
  if(req.url.startsWith('/internal/client/')){
   assert.equal(req.headers.authorization,'Engine '+engineSecret);
   if(req.headers['x-dombrowser-worker-instance']!==instanceId)return send(503,{error:'process changed'});
   calls.push({operation,message});
   const id=message.open_operation_id;
   if(operation==='open-server'){
    let value=records.get(id);
    if(!value){value={server_only:true,open_operation_id:id,open_payload_digest:hash(bytes),open_expires_at:Number(id.split('-')[1])+43200000,nativeInstanceId:instanceId,open_state:'active',session_id:route+'~'+String(++serial).padStart(32,'s'),alive:true,display_mode:message.mode||'dom',allowedModes};records.set(id,value);}
    if(dropOpen){dropOpen=false;req.socket.destroy();return;}
    return send(200,value);
   }
   if(operation==='open-server-status')return records.has(id)?send(200,records.get(id)):send(404,{error:'unknown'});
   if(operation==='abort-server-open'){
    let value=records.get(id);
    if(!value){value={server_only:true,open_operation_id:id,open_payload_digest:'',open_expires_at:Number(id.split('-')[1])+43200000,nativeInstanceId:instanceId};records.set(id,value);}
    value.open_state='aborted';value.closed=true;value.alive=false;return send(200,value);
   }
   return send(200,{session_id:message.session_id,closed:true});
  }
  return send(200,{route,path:req.url});
 });
 return {route,url:await listen(server),server,records,calls,attempts,get created(){return serial;},get instanceId(){return instanceId;},restart(){instanceId=randomUUID();records.clear();},setDrop(){dropOpen=true;}};
}
async function setup(options={}){
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-server-open-'));
 await initializeOpenOperations(directory);await delay(2);
 const a=await worker('a-m',1),b=await worker('b-m',3,options),workers=[a,b];
 const config={hosts,secret,mcpSecret,engineSecret,allowedModes:options.gatewayModes??['dom','pixels'],openOperationsDir:directory,discover:async()=>workers.map(value=>({kind:'mcp',url:value.url}))};
 const gateway=createGateway(config),base=await listen(gateway.server);
 return {directory,workers,a,b,config,gateway,base};
}
async function cleanup(f,gateway=f.gateway){await stop(gateway);await Promise.all(f.workers.map(value=>close(value.server)));await rm(f.directory,{recursive:true,force:true});}

test('ordinary server launch recovers a lost ACK on exactly the original worker after gateway restart',async()=>{
 const f=await setup({dropOpen:true});let gateway=f.gateway,base=f.base;
 try{
  const message=identity(),first=await post(base,'open-server',message);
  assert.equal(first.status,502,first.text);assert.equal(f.b.created,1);assert.equal(f.a.created,0);
  await stop(gateway);gateway=createGateway(f.config);base=await listen(gateway.server);
  const recovered=await post(base,'open-server-status',{open_operation_id:message.open_operation_id});
  assert.equal(recovered.status,200,recovered.text);assert.equal(recovered.value.server_only,true);
  const retry=await post(base,'open-server',message);assert.equal(retry.value.session_id,recovered.value.session_id);
  assert.equal(f.b.created,1);assert.equal(f.a.created,0);
  assert.equal((await post(base,'open-server',{...message,url:'https://example.org/'})).status,409);
  assert.equal((await post(base,'status',{session_id:recovered.value.session_id})).status,200);
  assert.equal(f.b.attempts.at(-1).instance,f.b.instanceId);
 }finally{await cleanup(f,gateway);}
});
test('ordinary abort-before-open pins one tombstone and a late launch never creates a browser',async()=>{
 const f=await setup();
 try{
  const message=identity(),aborted=await post(f.base,'abort-server-open',{open_operation_id:message.open_operation_id});
  assert.equal(aborted.status,200,aborted.text);assert.equal(aborted.value.closed,true);
  const late=await post(f.base,'open-server',message);assert.equal(late.status,200,late.text);assert.equal(late.value.open_state,'aborted');
  assert.equal(f.a.created+f.b.created,0);assert.equal(f.b.records.size,1);assert.equal(f.a.records.size,0);
 }finally{await cleanup(f);}
});
test('ordinary unknown or replacement worker never manufactures cleanup or moves a request',async()=>{
 const f=await setup();
 try{
  const absent=identity();assert.equal((await post(f.base,'open-server-status',{open_operation_id:absent.open_operation_id})).status,404);
  assert.equal(f.a.calls.length+f.b.calls.length,0);
  const message=identity(),opened=await post(f.base,'open-server',message);assert.equal(opened.status,200,opened.text);
  const counts=f.workers.map(value=>value.calls.length),previous=f.b.instanceId;
  await f.gateway.registry.refresh(true);f.b.restart();
  const raced=await post(f.base,'abort-server-open',{open_operation_id:message.open_operation_id});
  assert.equal(raced.status,503,raced.text);assert.equal(f.b.attempts.at(-1).instance,previous);
  await f.gateway.registry.refresh(true);
  for(const [operation,payload] of [['open-server',message],['open-server-status',{open_operation_id:message.open_operation_id}],['abort-server-open',{open_operation_id:message.open_operation_id}],['expire',{session_id:opened.value.session_id}]]){
   const result=await post(f.base,operation,payload);assert.equal(result.status,503,operation+': '+result.text);assert.notEqual(result.value.closed,true);
  }
  assert.deepEqual(f.workers.map(value=>value.calls.length),counts);assert.equal(f.b.records.size,0);
 }finally{await cleanup(f);}
});
test('server kind cannot collide with DAV1 and rejects storage-transfer fields before allocation',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-server-kind-'));await initializeOpenOperations(directory);await delay(2);
 const store=createOpenOperations({directory}),message=identity(),native={routeId:'a-m',instanceId:'a'.repeat(32),url:'http://127.0.0.1:1234'};let allocations=0;
 const allocate=async()=>{allocations++;return {worker:native,release(){}}};
 try{
  await assert.rejects(()=>store.resolveOpen('open-server',{...message,storageState:{}},raw({...message,storageState:{}}),allocate),error=>error.status===400);
  assert.equal(allocations,0);
  const first=await store.resolveOpen('open-server',message,raw(message),allocate);assert.equal(first.record.kind,'server');
  const legacy={...message,deferredActivationVersion:1,source_instance:'source',storage_scope:'scope',owner_capability_digest:'a'.repeat(64)};
  await assert.rejects(()=>store.resolveOpen('open',legacy,raw(legacy),allocate),error=>error.status===409);
  await assert.rejects(()=>store.resolveOpen('open-status',{open_operation_id:message.open_operation_id},null,allocate),error=>error.status===409);
  assert.equal(allocations,1);
 }finally{await store.close();await rm(directory,{recursive:true,force:true});}
});
test('ordinary launcher selects only capable workers supporting the requested enabled display mode',async()=>{
 const f=await setup({serverOpenVersion:0,gatewayModes:['dom']});
 try{
  const message=identity(),opened=await post(f.base,'open-server',message);assert.equal(opened.status,200,opened.text);
  assert.ok(opened.value.session_id.startsWith('a-m~'));assert.equal(f.b.created,0);
  assert.equal((await post(f.base,'open-server',{...identity(),mode:'scramjet'})).status,400);
  assert.equal((await post(f.base,'open-server',{...identity(),mode:'pixels'})).status,403);
  assert.equal((await post(f.base,'open',{...identity(),deferredActivationVersion:1})).status,403);
  const capacity=await post(f.base,'capacity',{});assert.equal(capacity.status,200);assert.deepEqual(capacity.value.allowedModes,['dom']);assert.equal(capacity.value.serverOpenVersion,1);assert.equal(capacity.value.nativeInstanceId,undefined);
 }finally{await cleanup(f);}
});
test('server-only primary host routes its authenticated live shell, hello and WebSocket without exposing Local routes',async()=>{
 const calls=[];
 const browser=await worker('browser-m',3);
 const front=http.createServer(async(req,res)=>{
  if(req.url==='/internal/pool/status'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({version:1,routeId:'front-a',kind:'client',sessions:0,pending:0,availableSlots:3,availableClients:3}));}
  calls.push(req.url);res.setHeader('Content-Type','application/json');res.end(JSON.stringify({front:'front-a',path:req.url}));
 });
 const frontURL=await listen(front),gateway=createGateway({hosts,secret,mcpSecret,engineSecret,allowedModes:['dom','pixels'],discover:async()=>[{kind:'mcp',url:browser.url},{kind:'client',url:frontURL}]});
 const base=await listen(gateway.server),token=signViewToken(key,{session_id:'browser-m~'+'s'.repeat(32),front_route:'front-a',exp:Math.floor(Date.now()/1000)+60});
 try{
  assert.equal((await request(base,'/view',undefined,{host:hosts.client})).value.front,'front-a');
  assert.equal((await request(base,'/view-api/hello',{}, {host:hosts.client,token})).value.front,'front-a');
  assert.equal((await request(base,'/view-api/rpc',{}, {host:hosts.client,token})).value.route,'browser-m');
  assert.equal((await request(base,'/view-api/return-client',{}, {host:hosts.client,token})).status,403);
  assert.equal((await request(base,'/handoff',{}, {host:hosts.client})).status,403);
  const status=await new Promise((resolve,reject)=>{
   const req=http.request(base+'/view-api/ws',{headers:{Host:hosts.client,Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':'aaaaaaaaaaaaaaaaaaaaaa==','Sec-WebSocket-Protocol':'dombrowser-v1, view.invalid'}},res=>{res.resume();resolve(res.statusCode);});req.once('error',reject);req.end();
  });
  assert.equal(status,401,'primary WebSocket route was not recognized before capability validation');
  assert.deepEqual(calls,['/view','/view-api/hello']);
 }finally{await stop(gateway);await close(front);await close(browser.server);}
});
