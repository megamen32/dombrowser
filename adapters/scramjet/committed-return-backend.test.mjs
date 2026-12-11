import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCommittedReturnBackend} from './committed-return-backend.mjs';
const id='native-source', transfer='op-1796900000000-11111111-1111-4111-8111-111111111111', final='op-1796900000001-22222222-2222-4222-8222-222222222222';
const payload=JSON.stringify({url:'https://example.com/',return_token:'native-lease',storageTransferVersion:2,storageState:{storageVersion:2,cookies:[],origins:[]},sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[]}});
const digest=createHash('sha256').update(payload).digest('hex');
function fixture(){
 const calls=[];let current,failStatus=false,dropPrepare=false;
 const backend=createCommittedReturnBackend({key:Buffer.alloc(32,7),newOperationId:()=>transfer,request:async(action,args)=>{
  calls.push({action,args});
  assert.equal(args.committedStorageTransferVersion,1,'source-only recovery must also negotiate CST');
  if(action==='transfer-status'){
   if(failStatus)throw Object.assign(Error('unknown'),{status:503});
   if(!current)throw Object.assign(Error('absent'),{status:404,operationReceipt:{code:'transfer_operation_unknown',source_alive:true,source_document_id:'document-1'}});
   return {...current};
  }
  if(action==='prepare-return'){
   current={...args,committedStorageTransferVersion:1,transfer_journal_id:'journal',commit_token:'commit',baseline_digest:digest,transfer_phase:'prepared',transfer_revision:1,payload_json:payload};
   if(dropPrepare){dropPrepare=false;throw Error('response lost');}return current;
  }
  if(action==='retire-return'){current={...current,transfer_phase:'committed',transfer_revision:2,final_operation_id:args.final_operation_id};return current;}
  if(action==='final-return'){current={...current,transfer_phase:'final-ready',transfer_revision:3,final_payload_digest:digest,final_generation:1,payload_json:payload};return current;}
  if(action==='ack-final-return'){current={...current,source_closed:true,closed:true,destination_scope:args.destination_proof.destination_scope};return current;}
  if(action==='ack-transfer'){current={...current,transfer_phase:'acknowledged',transfer_revision:4,alive:true};return current;}
 }});
 return {backend,calls,setFail(){failStatus=true},setDrop(){dropPrepare=true},setCurrent(v){current=v}};
}
test('reverse owner capability is stable across adapter restart and domain separated',()=>{
 const a=fixture().backend.identity(id),b=fixture().backend.identity(id),c=fixture().backend.identity(id+'2');
 assert.deepEqual(a,b);assert.notDeepEqual(a,c);assert.notEqual(a.source_instance,a.storage_scope);assert.match(a.capability,/^[A-Za-z0-9_-]{43}$/);
 assert.equal(a.owner_capability_digest,createHash('sha256').update(a.capability).digest('hex'));
});
test('unknown initial reverse lookup never creates another preparation',async()=>{
 const f=fixture();f.setFail();await assert.rejects(f.backend.prepare(id),{status:503});assert.deepEqual(f.calls.map(c=>c.action),['transfer-status']);
});
test('lost initial prepare acknowledgment recovers exact existing operation without reprepare',async()=>{
 const f=fixture();f.setDrop();const result=await f.backend.prepare(id);assert.equal(result.transfer_id,transfer);assert.equal(result.snapshot.return_token,'native-lease');
 assert.deepEqual(f.calls.map(c=>c.action),['transfer-status','prepare-return','transfer-status']);
});
test('native exact JSON bytes are required and tampering is rejected',async()=>{
 const f=fixture();const r=await f.backend.prepare(id);f.setCurrent({...r,payload_json:payload+' '});await assert.rejects(f.backend.recover(id),{code:'committed_transfer_binding'});
});
test('reverse retirement preserves final identity and binds final Local scope before disposal',async()=>{
 const f=fixture();const r=await f.backend.prepare(id),args={...r,final_operation_id:final};
 await f.backend.retire(id,args);const done=await f.backend.final(id,args);
 const proof={storage_verified:true,final_payload_digest:done.final_payload_digest,storage_scope:done.storage_scope,destination_scope:'33333333-3333-4333-8333-333333333333'};
 const closed=await f.backend.ackFinal(id,{...done,destination_proof:proof});assert.equal(closed.source_closed,true);assert.equal(closed.destination_scope,proof.destination_scope);
 assert.equal(f.calls.find(c=>c.action==='retire-return').args.final_operation_id,final);
 await assert.rejects(f.backend.acknowledge(id,{...closed,destination_proof:{alive:true,final_payload_digest:done.final_payload_digest,storage_scope:done.storage_scope,destination_scope:'44444444-4444-4444-8444-444444444444',source_instance:'55555555-5555-4555-8555-555555555555',document_id:'document-new'}}),{code:'committed_transfer_binding'});
});


test('real adapter owner args remain independent of private protocol negotiation',async()=>{
 const f=fixture(),r=await f.backend.prepare(id);
 const args=Object.fromEntries(['session_id','transfer_id','source_instance','storage_scope','owner_capability_digest','transfer_journal_id','commit_token','baseline_digest'].map(key=>[key,r[key]]));
 args.final_operation_id=final;
 const result=await f.backend.retire(id,args);assert.equal(result.transfer_phase,'committed');
 assert.equal(f.calls.find(call=>call.action==='retire-return').args.committedStorageTransferVersion,1);
});

test('lost live ACK recovery accepts exact durable source disposal metadata after native payload cleanup',async()=>{
 const f=fixture(),prepared=await f.backend.prepare(id);await f.backend.retire(id,{...prepared,final_operation_id:final});
 const done=await f.backend.final(id,{...prepared,final_operation_id:final}),destination='33333333-3333-4333-8333-333333333333';
 f.setCurrent({...done,transfer_phase:'acknowledged',transfer_revision:4,source_closed:true,closed:true,destination_scope:destination,payload_retained:false,payload_json:undefined,snapshot:undefined,alive:true});
 const proof={storage_verified:true,final_payload_digest:done.final_payload_digest,storage_scope:done.storage_scope,destination_scope:destination};
 const recovered=await f.backend.ackFinal(id,{...done,destination_proof:proof});
 assert.equal(recovered.source_closed,true);assert.equal(recovered.destination_scope,destination);assert.equal(recovered.transfer_phase,'acknowledged');
 assert.equal(f.calls.filter(call=>call.action==='ack-final-return').length,0,'confirmed native carrier disposal must never be repeated');
 const live=await f.backend.acknowledge(id,{...recovered,destination_proof:{...proof,alive:true,source_instance:'55555555-5555-4555-8555-555555555555',document_id:'fresh-local-document'}});
 assert.equal(live.transfer_phase,'acknowledged');assert.equal(f.calls.filter(call=>call.action==='ack-transfer').length,1,'live Local proof is still submitted');
});

test('payload-free source disposal recovery still rejects a different final operation',async()=>{
 const f=fixture(),prepared=await f.backend.prepare(id);await f.backend.retire(id,{...prepared,final_operation_id:final});
 const done=await f.backend.final(id,{...prepared,final_operation_id:final}),destination='33333333-3333-4333-8333-333333333333';
 f.setCurrent({...done,transfer_phase:'acknowledged',transfer_revision:4,source_closed:true,destination_scope:destination,payload_retained:false,payload_json:undefined,snapshot:undefined});
 await assert.rejects(f.backend.ackFinal(id,{...done,final_operation_id:transfer,destination_proof:{storage_verified:true,final_payload_digest:done.final_payload_digest,storage_scope:done.storage_scope,destination_scope:destination}}),{code:'committed_transfer_binding'});
 assert.equal(f.calls.filter(call=>call.action==='ack-final-return').length,0);
});
