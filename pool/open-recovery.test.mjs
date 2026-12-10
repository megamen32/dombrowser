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
import {initializeOpenOperations} from './open-operations.mjs';

const hosts={mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'resource.test'};
const secret='p'.repeat(32),mcpSecret='m'.repeat(32),engineSecret='e'.repeat(32);
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;}
async function close(server){server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));}
async function stop(gateway){await close(gateway.server);await gateway.openOperations?.close();}
function post(base,operation,message){
 return new Promise((resolve,reject)=>{
  const raw=Buffer.from(JSON.stringify(message));
  const req=http.request(base+'/internal/client/'+operation,{method:'POST',headers:{Host:'adapter.internal',Authorization:'Engine '+engineSecret,'Content-Type':'application/json','Content-Length':raw.length}},response=>{
   const chunks=[];response.on('data',part=>chunks.push(part));response.once('end',()=>{const text=Buffer.concat(chunks).toString();resolve({status:response.statusCode,text,value:JSON.parse(text||'{}')});});response.once('error',reject);
  });
  req.setTimeout(8000,()=>req.destroy(Error('test timeout')));req.once('error',reject);req.end(raw);
 });
}
const request=()=>({deferredActivationVersion:1,open_operation_id:'op-'+Date.now()+'-'+randomUUID(),source_instance:'test-source',storage_scope:'test-scope',owner_capability_digest:'a'.repeat(64),url:'https://example.com/'});
async function worker(route,limit,{dropOpen=false}={}){
 let instanceId=randomUUID(),serial=0;
 const operations=new Map(),calls=[],attempts=[];
 const server=http.createServer(async(req,res)=>{
  const reply=(status,value)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  if(req.url==='/internal/pool/status'){
   assert.equal(req.headers.authorization,'Pool '+secret);
   return reply(200,{version:1,routeId:route,instanceId,kind:'mcp',clientHandoff:true,sessions:operations.size,pending:0,availableSlots:limit-operations.size,sessionLimit:limit,ownerLimit:limit});
  }
  const chunks=[];for await(const part of req)chunks.push(part);
  const raw=Buffer.concat(chunks),message=JSON.parse(raw.toString()||'{}'),operation=req.url.split('/').at(-1);
  attempts.push({operation,message,instance:req.headers['x-dombrowser-worker-instance']});
  assert.equal(req.headers.authorization,'Engine '+engineSecret);
  if(req.headers['x-dombrowser-worker-instance']!==undefined&&req.headers['x-dombrowser-worker-instance']!==instanceId)return reply(503,{error:'process changed'});
  calls.push({operation,message});
  const id=message.open_operation_id;
  if(operation==='open'){
   let value=operations.get(id);
   if(!value){
    value={...message,deferredActivationVersion:1,open_expires_at:Date.now()+43200000,open_payload_digest:createHash('sha256').update(raw).digest('hex'),
     session_id:route+'~'+String(++serial).padStart(32,'s'),activation_token:'private-ticket',activation_state:'prepared',storage_verified:true};
    operations.set(id,value);
   }
   if(dropOpen){dropOpen=false;req.socket.destroy();return;}
   return reply(200,value);
  }
  if(operation==='open-status')return operations.has(id)?reply(200,operations.get(id)):reply(404,{error:'unknown'});
  if(operation==='abort-open'){
   let value=operations.get(id);
   if(!value){value={...message,deferredActivationVersion:1,open_expires_at:Date.now()+43200000};operations.set(id,value);}
   value.activation_state='aborted';value.closed=true;return reply(200,value);
  }
  const value=[...operations.values()].find(value=>value.session_id===message.session_id);
  if(!value)return ['status','expire'].includes(operation)?reply(200,{session_id:message.session_id,closed:true}):reply(404,{error:'unknown session'});
  if(operation==='activate'){value.activation_state='activated';return reply(200,{session_id:message.session_id,activation_state:'activated'});}
  if(operation==='activation-status')return reply(200,{session_id:message.session_id,activation_state:value.activation_state});
  if(operation==='abort-prepared'){value.activation_state='aborted';value.closed=true;return reply(200,{session_id:message.session_id,activation_state:'aborted',closed:true});}
  return reply(200,{session_id:message.session_id,route});
 });
 return {route,url:await listen(server),server,operations,calls,attempts,get created(){return serial;},get instanceId(){return instanceId;},
  restart(){instanceId=randomUUID();operations.clear();},setDrop(){dropOpen=true;}};
}
async function setup(options={}){
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-gateway-recovery-'));
 await initializeOpenOperations(directory);await delay(2);
 const a=await worker('a-m',1),b=await worker('b-m',3,options),workers=[a,b];
 const config={hosts,secret,mcpSecret,engineSecret,openOperationsDir:directory,now:options.now,discover:async()=>workers.map(value=>({kind:'mcp',url:value.url}))};
 const gateway=createGateway(config),base=await listen(gateway.server);
 return {directory,workers,a,b,config,gateway,base};
}
test('lost open ACK recovers from the same worker across gateway restart and capacity change',async()=>{
 const f=await setup({dropOpen:true});let gateway=f.gateway,base=f.base;
 try{
  const message=request(),first=await post(base,'open',message);
  assert.equal(first.status,502,first.text);assert.equal(f.b.created,1);assert.equal(f.a.created,0);
  await stop(gateway);gateway=createGateway(f.config);base=await listen(gateway.server);
  const recovered=await post(base,'open-status',{open_operation_id:message.open_operation_id});
  assert.equal(recovered.status,200,recovered.text);assert.ok(recovered.value.session_id.startsWith('b-m~'));
  const retries=await Promise.all([1,2,3].map(()=>post(base,'open',message)));
  assert.ok(retries.every(value=>value.value.session_id===recovered.value.session_id));assert.equal(f.b.created,1);assert.equal(f.a.created,0);
  const altered=await post(base,'open',{...message,url:'https://example.org/'});
  assert.equal(altered.status,409,altered.text);
  const active=await post(base,'activate',{session_id:recovered.value.session_id,activation_token:'private-ticket'});
  assert.equal(active.status,200,active.text);
  assert.equal(f.b.attempts.at(-1).instance,f.b.instanceId);
 }finally{await stop(gateway);await Promise.all(f.workers.map(value=>close(value.server)));await rm(f.directory,{recursive:true,force:true});}
});
test('unknown abort is durable before dispatch; late open cannot select the other worker',async()=>{
 const f=await setup();
 try{
  const message=request(),aborted=await post(f.base,'abort-open',message);
  assert.equal(aborted.status,200,aborted.text);assert.equal(aborted.value.closed,true);
  const late=await post(f.base,'open',message);
  assert.equal(late.status,200,late.text);assert.equal(late.value.activation_state,'aborted');
  assert.equal(f.a.created+f.b.created,0,'late request created a native copy after abort');
  assert.equal(f.b.operations.size,1);assert.equal(f.a.operations.size,0);
 }finally{await stop(f.gateway);await Promise.all(f.workers.map(value=>close(value.server)));await rm(f.directory,{recursive:true,force:true});}
});
test('original worker loss and same-URL replacement fail closed for operation and session routes',async()=>{
 const f=await setup();
 try{
  const message=request(),opened=await post(f.base,'open',message);
  assert.equal(opened.status,200,opened.text);
  const originalCalls=f.b.calls.length,otherCalls=f.a.calls.length;
  f.b.restart();await f.gateway.registry.refresh(true);
  for(const [operation,payload] of [['open',message],['open-status',{open_operation_id:message.open_operation_id}],['abort-open',message],
   ['activate',{session_id:opened.value.session_id,activation_token:'private-ticket'}],['activation-status',{session_id:opened.value.session_id,activation_token:'private-ticket'}],['abort-prepared',{session_id:opened.value.session_id,activation_token:'private-ticket'}]]){
   const response=await post(f.base,operation,payload);assert.equal(response.status,503,operation+': '+response.text);
  }
  assert.equal(f.b.calls.length,originalCalls,'replacement worker received an original operation');assert.equal(f.b.operations.size,0,'replacement manufactured an abort receipt');
  assert.equal(f.a.calls.length,otherCalls,'operation moved to other worker');
  await close(f.b.server);await f.gateway.registry.refresh(true);
  assert.equal((await post(f.base,'abort-open',message)).status,503);
  assert.equal(f.a.calls.length,otherCalls);
 }finally{await stop(f.gateway);await Promise.all(f.workers.map(value=>close(value.server)));await rm(f.directory,{recursive:true,force:true});}
});
test('native expected-instance header closes the gap between cached discovery and dispatch',async()=>{
 const f=await setup();
 try{
  const message=request(),opened=await post(f.base,'open',message);
  assert.equal(opened.status,200,opened.text);
  // Cache the old authenticated status, then replace only the native process.
  await f.gateway.registry.refresh(true);const previous=f.b.instanceId;f.b.restart();
  const response=await post(f.base,'abort-open',message);
  assert.equal(response.status,503,response.text);
  assert.equal(f.b.attempts.at(-1).instance,previous);
  assert.equal(f.b.operations.size,0,'replacement accepted an old process abort');
 }finally{await stop(f.gateway);await Promise.all(f.workers.map(value=>close(value.server)));await rm(f.directory,{recursive:true,force:true});}
});
test('lost durable journal after gateway restart never selects a new worker or confirms cancellation',async()=>{
 const f=await setup();let gateway=f.gateway,base=f.base;
 try{
  const message=request(),opened=await post(base,'open',message);assert.equal(opened.status,200,opened.text);
  const counts=f.workers.map(value=>value.calls.length);
  await stop(gateway);await rm(join(f.directory,'journal.json'));
  gateway=createGateway(f.config);base=await listen(gateway.server);
  for(const operation of ['open','open-status','abort-open']){
   const response=await post(base,operation,message);assert.equal(response.status,503,response.text);
  }
  assert.deepEqual(f.workers.map(value=>value.calls.length),counts);
 }finally{await stop(gateway);await Promise.all(f.workers.map(value=>close(value.server)));await rm(f.directory,{recursive:true,force:true});}
});

test('expired or reinitialized DAV1 session bindings cannot use legacy closed:true fallback',async()=>{
 let clock;
 const f=await setup({now:()=>clock??Date.now()});let gateway=f.gateway,base=f.base;
 try{
  clock=Date.now();const message={...request(),open_operation_id:'op-'+clock+'-'+randomUUID()};
  const opened=await post(base,'open',message);assert.equal(opened.status,200,opened.text);
  f.b.restart();await gateway.registry.refresh(true);clock+=43200001;
  for(const operation of ['status','expire','abort-prepared']){
   const response=await post(base,operation,{session_id:opened.value.session_id,activation_token:'private-ticket'});
   assert.equal(response.status,503,operation+' accepted a missing original owner: '+response.text);
   assert.notEqual(response.value.closed,true);
  }
  await stop(gateway);await rm(join(f.directory,'journal.json'));
  await initializeOpenOperations(f.directory,{now:()=>clock});gateway=createGateway(f.config);base=await listen(gateway.server);
  const response=await post(base,'status',{session_id:opened.value.session_id});
  assert.equal(response.status,503,response.text);assert.notEqual(response.value.closed,true);
 }finally{await stop(gateway);await Promise.all(f.workers.map(value=>close(value.server)));await rm(f.directory,{recursive:true,force:true});}
});

test('disabling new Local allocation preserves exact bound operation recovery and cleanup',async()=>{
 const f=await setup();let gateway=f.gateway,base=f.base;
 try{
  const message=request(),opened=await post(base,'open',message);assert.equal(opened.status,200,opened.text);
  await stop(gateway);gateway=createGateway({...f.config,allowedModes:['dom','pixels']});base=await listen(gateway.server);
  const recovered=await post(base,'open-status',{open_operation_id:message.open_operation_id});
  assert.equal(recovered.status,200,recovered.text);assert.equal(recovered.value.session_id,opened.value.session_id);
  const aborted=await post(base,'abort-open',message);
  assert.equal(aborted.status,200,aborted.text);assert.equal(aborted.value.closed,true);
  assert.equal((await post(base,'open',request())).status,403);
  const calls=f.workers.map(value=>value.calls.length);
  assert.equal((await post(base,'abort-open',request())).status,403,'unknown disabled Local abort must not choose a worker');
  assert.deepEqual(f.workers.map(value=>value.calls.length),calls);
  assert.equal(f.a.created,0);assert.equal(f.b.created,1);
 }finally{await stop(gateway);await Promise.all(f.workers.map(value=>close(value.server)));await rm(f.directory,{recursive:true,force:true});}
});
