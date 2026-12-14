import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createGoBackend} from './go-backend.mjs';

const identity=()=>({open_operation_id:randomUUID(),source_instance:randomUUID(),storage_scope:randomUUID(),owner_capability_digest:'a'.repeat(64)});
const state={storageVersion:2,cookies:[],origins:[]};
const tabState={sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[]}};
const url='https://www.iana.org/domains/reserved';
async function fixture(t){
 const dir=await mkdtemp(join(tmpdir(),'dombrowser-open-operation-')),tokenFile=join(dir,'engine.token');
 await writeFile(tokenFile,'fixture-open-operation-secret-'.repeat(3),{mode:0o600});
 const records=new Map(),calls=[],control={created:0,navigations:0},apis=[];
 const binding=b=>({open_operation_id:b.open_operation_id,source_instance:b.source_instance,storage_scope:b.storage_scope,owner_capability_digest:b.owner_capability_digest});
 const same=(a,b)=>Object.keys(binding(a)).every(k=>a[k]===b[k]);
 const receipt=r=>({...r.binding,open_expires_at:r.expires,deferredActivationVersion:1,...(r.digest?{open_payload_digest:r.digest,url,sessionStorageTransferVersion:1}:{}),
  ...(r.id?{session_id:r.id,activation_token:r.ticket}:{}),
  ...(r.opening?{opening:true,abort_pending:!!r.abortPending}:{activation_state:r.state,...(r.state==='prepared'?{storage_verified:true,...tabState}:{}),...(r.state==='aborted'?{closed:true}:{})})});
 const engine=http.createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  const b=JSON.parse(raw),op=req.url.split('/').pop();calls.push({op,b,raw});
  const answer=(status,value)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));
  let r=records.get(b.open_operation_id);
  if(op==='open'){
   const digest=createHash('sha256').update(raw).digest('hex');
   if(r&&(!same(r.binding,b)||r.digest&&r.digest!==digest))return answer(409,{code:'open_operation_conflict',error:'operation payload changed'});
   if(!r){r={binding:binding(b),digest,expires:Date.now()+43200000,id:'session-'+(++control.created),ticket:'private-ticket-'+control.created,state:'prepared',opening:!!control.opening};records.set(b.open_operation_id,r);}
   if(control.loseOpen){control.loseOpen=false;return req.socket.destroy();}
   return answer(r.opening?202:200,receipt(r));
  }
  if(op==='open-status'){
   if(!r)return answer(404,{error:'unknown operation'});
   const value=receipt(r);control.mutateStatus?.(value);
   return answer(r.opening?202:200,value);
  }
  if(op==='abort-open'){
   if(r&&!same(r.binding,b))return answer(409,{code:'open_operation_conflict',error:'operation owner changed'});
   if(!r){r={binding:binding(b),expires:Date.now()+43200000,state:'aborted'};records.set(b.open_operation_id,r);}
   if(r.opening){r.abortPending=true;return answer(202,receipt(r));}
   if(!['prepared','aborted'].includes(r.state))return answer(409,{error:'activation dispatched'});
   r.state='aborted';return answer(200,receipt(r));
  }
  r=[...records.values()].find(x=>x.id===b.session_id);
  if(op==='activate'){
   assert.equal(b.activation_token,r.ticket);
   if(r.state==='prepared'){r.state='activated';control.navigations++;}
   return answer(200,{session_id:r.id,activation_state:r.state});
  }
  if(op==='activation-status')return answer(200,{session_id:r.id,activation_state:r.state,...(control.dead?{closed:true,usable:false}:{})});
  if(op==='abort-prepared'){
   if(!['prepared','aborted'].includes(r.state))return answer(409,{error:'activation dispatched'});
   r.state='aborted';return answer(200,{session_id:r.id,activation_state:'aborted',closed:true});
  }
  if(op==='expire')return answer(200,{closed:true});
  return answer(404,{error:'unknown'});
 });
 engine.listen(0,'127.0.0.1');await once(engine,'listening');
 const create=async()=>{const api=await createGoBackend({url:'http://127.0.0.1:'+engine.address().port,tokenFile});apis.push(api);return api;};
 const api=await create();
 t.after(async()=>{await Promise.all(apis.map(a=>a.shutdown()));engine.closeAllConnections();await new Promise(r=>engine.close(r));await rm(dir,{recursive:true,force:true});});
 const open=(id,storage=state)=>api.openHandoff('owner',{url,...id},storage,'dom',undefined,tabState);
 return {api,create,open,records,calls,control};
}
test('lost open ACK resolves exact byte digest and never creates a second native context',async t=>{
 const f=await fixture(t),id=identity();f.control.loseOpen=true;
 const opened=await f.open(id);
 assert.equal(opened.open_operation_id,id.open_operation_id);
 assert.equal(opened.activation_state,'prepared');assert.equal(f.control.created,1);
 assert.equal(f.calls.filter(c=>c.op==='open').length,1);assert.equal(f.calls.filter(c=>c.op==='open-status').length,1);
 assert.equal(opened.open_payload_digest,createHash('sha256').update(f.calls.find(c=>c.op==='open').raw).digest('hex'));
});
test('same nonce with changed persistent data rejects collision without accepting or aborting the original',async t=>{
 const f=await fixture(t),id=identity();await f.open(id);
 await assert.rejects(f.open(id,{...state,cookies:[{name:'changed',value:'new',domain:'www.iana.org',path:'/'}]}),e=>e.status===409&&e.code==='open_operation_conflict');
 assert.equal(f.control.created,1);assert.equal(f.calls.filter(c=>/abort/.test(c.op)).length,0);
 assert.equal((await f.api.recoverOpen(id)).activation_state,'prepared');
});
for(const changed of ['open_payload_digest','source_instance']){
 test('lost open ACK never accepts a status with changed '+changed,async t=>{
  const f=await fixture(t),id=identity();f.control.loseOpen=true;f.control.mutateStatus=value=>value[changed]=changed==='open_payload_digest'?'b'.repeat(64):randomUUID();
  await assert.rejects(f.open(id));assert.equal(f.control.created,1);assert.equal(f.control.navigations,0);
  assert.equal(f.calls.filter(c=>/abort/.test(c.op)).length,0);
 });
}
test('new adapter instance recovers native nonce, private ticket, byte digest and original expiry',async t=>{
 const f=await fixture(t),id=identity(),opened=await f.open(id),fresh=await f.create();
 const recovered=await fresh.recoverOpen(id);
 assert.equal(recovered.session_id,opened.session_id);assert.equal(recovered.open_payload_digest,opened.open_payload_digest);
 assert.equal(recovered.open_expires_at,opened.open_expires_at);
 await fresh.activateForward('owner',recovered.session_id);assert.equal(f.control.navigations,1);assert.equal(f.control.created,1);
});
test('unknown abort tombstone prevents a late original open and retains its exact expiry',async t=>{
 const f=await fixture(t),id=identity(),aborted=await f.api.abortOpen(id);
 assert.equal(aborted.closed,true);assert.equal(aborted.activation_state,'aborted');assert.equal(f.control.created,0);
 const late=await f.open(id);assert.equal(late.activation_state,'aborted');assert.equal(late.closed,true);assert.equal(f.control.created,0);
 assert.equal((await f.api.abortOpen(id)).open_expires_at,aborted.open_expires_at);
});
test('opening and abort-pending receipts never claim disposal before the original creation settles',async t=>{
 const f=await fixture(t),id=identity();f.control.opening=true;
 const pending=await f.open(id);assert.equal(pending.opening,true);assert.equal(pending.closed,undefined);
 const aborting=await f.api.abortOpen(id);assert.equal(aborting.abort_pending,true);assert.equal(aborting.closed,undefined);
 const r=f.records.get(id.open_operation_id);r.opening=false;r.state='aborted';
 assert.equal((await f.api.abortOpen(id)).closed,true);assert.equal(f.control.created,1);
});
test('activated operation recovery keeps the only running copy and rejects abort',async t=>{
 const f=await fixture(t),id=identity(),opened=await f.open(id);
 await f.api.activateForward('owner',opened.session_id);const fresh=await f.create(),recovered=await fresh.recoverOpen(id);
 assert.equal(recovered.activation_state,'activated');await assert.rejects(fresh.abortOpen(id));
 assert.equal(f.control.navigations,1);assert.equal(f.records.get(id.open_operation_id).state,'activated');
});

test('terminal activated operation with closed native ownership cannot release the Local backup',async t=>{
 const f=await fixture(t),id=identity(),opened=await f.open(id);await f.api.activateForward('owner',opened.session_id);
 f.control.mutateStatus=value=>{value.closed=true;};
 await assert.rejects((await f.create()).recoverOpen(id));
 assert.equal(f.control.navigations,1);assert.equal(f.calls.filter(c=>/abort/.test(c.op)).length,0);
});
test('a previously confirmed activation must recheck native usability after a lost public ACK',async t=>{
 const f=await fixture(t),id=identity(),opened=await f.open(id);await f.api.activateForward('owner',opened.session_id);
 f.control.dead=true;
 await assert.rejects(f.api.activateForward('owner',opened.session_id));
 assert.equal(f.calls.filter(c=>c.op==='activate').length,1);assert.equal(f.control.navigations,1);
});
test('fresh adapter recovery compares the persisted accepted digest and expiry from the retired-source ledger',async t=>{
 const f=await fixture(t),id=identity(),opened=await f.open(id),fresh=await f.create();
 await assert.rejects(fresh.recoverOpen(id,{expectedDigest:'c'.repeat(64),expectedExpires:opened.open_expires_at}));
 await assert.rejects(fresh.recoverOpen(id,{expectedDigest:opened.open_payload_digest,expectedExpires:opened.open_expires_at+1}));
 assert.equal((await fresh.recoverOpen(id,{expectedDigest:opened.open_payload_digest,expectedExpires:opened.open_expires_at})).session_id,opened.session_id);
 assert.equal(f.control.navigations,0);
});
