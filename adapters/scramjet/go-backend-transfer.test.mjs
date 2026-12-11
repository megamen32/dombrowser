import test from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createGoBackend} from './go-backend.mjs';

const openIdentity=()=>({open_operation_id:randomUUID(),source_instance:randomUUID(),storage_scope:randomUUID(),owner_capability_digest:'a'.repeat(64)});
async function fixture(t){
 const dir=await mkdtemp(join(tmpdir(),'dombrowser-staged-return-'));
 const tokenFile=join(dir,'engine.token');await writeFile(tokenFile,'staged-return-test-secret-'.repeat(3),{mode:0o600});
 const calls=[],control={alive:true,loseCommit:false,reject:null,rejects:{}};
 const storage={storageVersion:2,cookies:[{name:'partitioned',value:'fixture',partitionKey:'https://example.com',_crHasCrossSiteAncestor:false}],origins:[{origin:'https://example.com',localStorage:[],indexedDB:[{name:'preserved-db',version:1,stores:[]}]}]};
 const server=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw||'{}'),op=req.url.split('/').pop();calls.push({op,body});
  const reply=(status,value)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));
  if(control.reject?.op===op)return reply(control.reject.status,{error:control.reject.error});
  if(control.rejects[op])return reply(control.rejects[op].status,{error:control.rejects[op].error});
  if(op==='open')return reply(200,{session_id:'owned-session',url:'https://example.com',open_operation_id:body.open_operation_id,source_instance:body.source_instance,storage_scope:body.storage_scope,owner_capability_digest:body.owner_capability_digest,open_payload_digest:createHash('sha256').update(raw).digest('hex'),open_expires_at:Date.now()+43200000,deferredActivationVersion:1,activation_token:'private-activation-ticket',activation_state:'prepared',storage_verified:true});
   if(op==='activate')return reply(200,{session_id:'owned-session',activation_state:'activated'});
   if(op==='renew-return')return reply(200,{renewed:true});
  if(op==='prepare-return')return reply(200,{session_id:'owned-session',return_token:'private-ticket',url:'https://example.com',storageState:storage});
  if(op==='commit-return'){control.alive=false;if(control.loseCommit){control.loseCommit=false;return req.socket.destroy();}return reply(200,{closed:true});}
  if(op==='cancel-return')return reply(200,{cancelled:true});
  if(op==='status')return reply(200,{idle:control.alive,closed:!control.alive});
  if(op==='expire'){control.alive=false;return reply(200,{closed:true});}
  return reply(404,{error:'unknown'});
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const api=await createGoBackend({url:'http://127.0.0.1:'+server.address().port,tokenFile});
 t.after(async()=>{await api.shutdown();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 await api.openHandoff('owner',{url:'https://example.com',...openIdentity()},{cookies:[],origins:[]});
 await api.activateForward('owner','owned-session');
 return {api,calls,control,storage};
}
test('staged return preserves all state and keeps Chromium until matching client acknowledgement',async t=>{
 const f=await fixture(t);let conversions=0;
 const prepared=await f.api.prepareHandoff('owner','owned-session',(url,state)=>{conversions++;assert.deepEqual(state,f.storage);return {url,state}});
 assert.ok(prepared.revision);assert.equal(conversions,1);assert.equal(f.control.alive,true);
 assert.equal(f.calls.filter(c=>c.op==='commit-return').length,0);
 assert.equal(f.calls.find(c=>c.op==='prepare-return').body.storageTransferVersion,2);
 assert.equal(Object.hasOwn(f.calls.find(c=>c.op==='prepare-return').body,'discardUnsupportedStorage'),false);
 const before=f.calls.length;
 await assert.rejects(f.api.commitHandoff('owner','owned-session','wrong-revision'),/revision/i);
 assert.equal(f.calls.length,before);assert.equal(f.control.alive,true);
 const result=await f.api.commitHandoff('owner','owned-session',prepared.revision);
 assert.equal(result,prepared.result);assert.equal(f.control.alive,false);
});
test('staged return retry keeps the original revision, conversion and disposal ticket',async t=>{
 const f=await fixture(t);let conversions=0;
 const convert=(url,state)=>{conversions++;return {url,state}};
 const original=await f.api.prepareHandoff('owner','owned-session',convert);
 f.control.loseCommit=true;
 await assert.rejects(f.api.commitHandoff('owner','owned-session',original.revision));
 const retry=await f.api.prepareHandoff('owner','owned-session',convert);
 assert.equal(retry.revision,original.revision);assert.equal(retry.result,original.result);
 assert.equal(await f.api.commitHandoff('owner','owned-session',retry.revision),original.result);
 assert.equal(conversions,1);
 assert.equal(f.calls.filter(c=>c.op==='prepare-return').length,1);
 assert.deepEqual(f.calls.filter(c=>c.op==='commit-return').map(c=>c.body.return_token),['private-ticket','private-ticket']);
});
test('client restore failure cancels preparation while the original browser remains alive',async t=>{
 const f=await fixture(t);
 const original=await f.api.prepareHandoff('owner','owned-session',(url,state)=>({url,state}));
 await f.api.cancelHandoff('owner','owned-session',original.revision);
 assert.equal(f.control.alive,true);assert.equal(f.calls.filter(c=>c.op==='commit-return').length,0);
 const fresh=await f.api.prepareHandoff('owner','owned-session',(url,state)=>({url,state}));
 assert.notEqual(fresh.revision,original.revision);
});
test('definite drift requires a new staged revision and never closes the original browser',async t=>{
 const f=await fixture(t);const convert=(url,state)=>({url,state});
 const old=await f.api.prepareHandoff('owner','owned-session',convert);
 f.control.reject={op:'commit-return',status:409,error:'storage changed during transfer; retry'};
 await assert.rejects(f.api.commitHandoff('owner','owned-session',old.revision),e=>e.status===409);
 assert.equal(f.control.alive,true);f.control.reject=null;
 const fresh=await f.api.prepareHandoff('owner','owned-session',convert);
 assert.notEqual(fresh.revision,old.revision);
});
test('pending disposal keeps staged data and cannot be cancelled by a failed cancellation',async t=>{
 const f=await fixture(t);const convert=(url,state)=>({url,state});
 const first=await f.api.prepareHandoff('owner','owned-session',convert);
 f.control.reject={op:'commit-return',status:503,error:'browser return disposal is pending; retry the same ticket'};
 await assert.rejects(f.api.commitHandoff('owner','owned-session',first.revision),e=>e.status===503);
 f.control.reject={op:'cancel-return',status:409,error:'browser return is already closing and cannot be cancelled'};
 await assert.rejects(f.api.cancelHandoff('owner','owned-session',first.revision));
 f.control.reject=null;
 const retry=await f.api.prepareHandoff('owner','owned-session',convert);
 assert.equal(retry.revision,first.revision);assert.equal(retry.result,first.result);
});
test('transparent transfer never accepts a data-discard option',async t=>{
 const f=await fixture(t),before=f.calls.length;
 await assert.rejects(f.api.prepareHandoff('owner','owned-session',()=>({}),{discardUnsupportedStorage:true}),/discard/i);
 assert.equal(f.calls.length,before);assert.equal(f.control.alive,true);
});

test('ambiguous commit failures preserve the exact restored revision and payload',async t=>{
 const f=await fixture(t);let conversions=0;
 const convert=(url,state)=>{conversions++;return {url,state}};
 const original=await f.api.prepareHandoff('owner','owned-session',convert);
 f.control.loseCommit=true;
 await assert.rejects(f.api.commitHandoff('owner','owned-session',original.revision));
 assert.equal(f.control.alive,false);
 for(const status of [404,401,403,400,429]){
  f.control.reject={op:'commit-return',status,error:'receipt unavailable'};
  await assert.rejects(f.api.commitHandoff('owner','owned-session',original.revision),e=>e.status===status&&e.code!=='return_restage');
  const retry=await f.api.prepareHandoff('owner','owned-session',convert);
  assert.equal(retry.revision,original.revision,'ambiguous response discarded the restored revision');
  assert.equal(retry.result,original.result);
 }
 assert.equal(conversions,1);
 assert.equal(f.calls.filter(c=>c.op==='cancel-return').length,0);
});
test('unconfirmed cancellation or missing source cannot authorize a restage',async t=>{
 const f=await fixture(t),convert=(url,state)=>({url,state});
 const original=await f.api.prepareHandoff('owner','owned-session',convert);
 f.control.rejects={'commit-return':{status:409,error:'storage changed during transfer; retry'},'cancel-return':{status:503,error:'unavailable'}};
 await assert.rejects(f.api.commitHandoff('owner','owned-session',original.revision),e=>e.code!=='return_restage');
 assert.equal((await f.api.prepareHandoff('owner','owned-session',convert)).revision,original.revision);
 delete f.control.rejects['cancel-return'];f.control.alive=false;
 await assert.rejects(f.api.commitHandoff('owner','owned-session',original.revision),e=>e.code!=='return_restage');
 assert.equal((await f.api.prepareHandoff('owner','owned-session',convert)).revision,original.revision);
});


test('an expired cached return preparation is replaced only after confirmed cancellation and live-source proof',async t=>{
 const f=await fixture(t);let conversions=0;
 const convert=(url,state)=>{conversions++;return {url,state};};
 const old=await f.api.prepareHandoff('owner','owned-session',convert);
 f.storage.origins[0].localStorage.push({name:'fresh-after-expiry',value:'preserved'});
 f.control.reject={op:'renew-return',status:409,error:'return preparation expired or changed'};
 const fresh=await f.api.prepareHandoff('owner','owned-session',convert);
 assert.notEqual(fresh.revision,old.revision);assert.equal(conversions,2);
 assert.equal(old.result.state.origins[0].localStorage.length,0);
 assert.equal(fresh.result.state.origins[0].localStorage[0].name,'fresh-after-expiry');
 assert.equal(f.calls.filter(c=>c.op==='cancel-return').length,1);
 assert.equal(f.calls.filter(c=>c.op==='status').length,1);
 assert.equal(f.control.alive,true);
});
test('an uncertain cached-lease cancellation never returns stale bootstrap as a fresh preparation',async t=>{
 const f=await fixture(t),convert=(url,state)=>({url,state});
 await f.api.prepareHandoff('owner','owned-session',convert);
 f.control.rejects={'renew-return':{status:409,error:'return preparation expired or changed'},'cancel-return':{status:503,error:'unknown disposal state'}};
 await assert.rejects(f.api.prepareHandoff('owner','owned-session',convert));
 assert.equal(f.calls.filter(c=>c.op==='prepare-return').length,1);
 assert.equal(f.calls.filter(c=>c.op==='status').length,0);
 assert.equal(f.calls.filter(c=>c.op==='commit-return'||c.op==='expire').length,0);
 assert.equal(f.control.alive,true);
});
