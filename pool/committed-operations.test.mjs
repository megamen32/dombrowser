import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createOpenOperations,initializeOpenOperations,OPEN_RECOVERY_MS} from './open-operations.mjs';

const journalID='cst1-'+'j'.repeat(43),instance='native-original-00000001';
const worker={routeId:'go-a',url:'http://127.0.0.1:18001',instanceId:instance,committedStorageTransferVersion:1,transferJournalId:journalID};
const operation=(now,n)=>`op-${now}-00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const owner={source_instance:'source-a',storage_scope:'scope-a',owner_capability_digest:'a'.repeat(64)};
const digest=raw=>createHash('sha256').update(raw).digest('hex');
async function fixture(t){
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-cst-affinity-'));let now=1800000000000;
 await initializeOpenOperations(directory,{now:()=>now});now++;
 let store=createOpenOperations({directory,now:()=>now});await store.ready();
 t.after(async()=>{await store.close();await rm(directory,{recursive:true,force:true});});
 return {get store(){return store;},get now(){return now;},advance(ms){now+=ms;},async reopen(){await store.close();store=createOpenOperations({directory,now:()=>now});await store.ready();}};
}
async function prepared(f,n=1){
 const id=operation(f.now,n),message={...owner,open_operation_id:id,committedStorageTransferVersion:1,deferredActivationVersion:1};
 const raw=Buffer.from(JSON.stringify(message));const allocation=await f.store.resolveOpen('open',message,raw,async()=>({worker,release(){}}));
 const receipt={...owner,committedStorageTransferVersion:1,deferredActivationVersion:1,transfer_id:id,transfer_journal_id:journalID,commit_token:'commit-token-a',baseline_digest:digest(raw),transfer_phase:'prepared',transfer_revision:2,open_operation_id:id,open_payload_digest:digest(raw),session_id:'go-a~'+'s'.repeat(32),activation_token:'baseline-ticket',activation_state:'prepared',storage_verified:true};
 await f.store.bindSession(id,receipt);
 return {id,message,raw,allocation,receipt,request:{...owner,committedStorageTransferVersion:1,transfer_id:id,transfer_journal_id:journalID,commit_token:'commit-token-a',baseline_digest:digest(raw)}};
}
test('CST admission records the exact native durable journal',async t=>{
 const f=await fixture(t),p=await prepared(f);
 assert.equal(p.allocation.record.transferJournalId,journalID);
 assert.equal(p.allocation.record.committedVersion,1);
});
test('commit intent pins original journal across gateway restart and admission expiry',async t=>{
 const f=await fixture(t),p=await prepared(f);
 const committed=await f.store.resolveTransfer('commit-transfer',p.request,Buffer.from(JSON.stringify(p.request)));
 assert.equal(committed.record.commitIntent,true);
 f.advance(2*OPEN_RECOVERY_MS);await f.reopen();
 const recovered=await f.store.resolveTransfer('transfer-status',p.request,Buffer.from(JSON.stringify(p.request)));
 assert.equal(recovered.record.route,worker.routeId);assert.equal(recovered.record.url,worker.url);assert.equal(recovered.record.transferJournalId,journalID);
 assert.equal(recovered.record.instanceId,instance,'durable recovery must not rewrite old session incarnation');
 await assert.rejects(f.store.resolveTransfer('transfer-status',{...p.request,owner_capability_digest:'b'.repeat(64)},Buffer.from('{}')),{status:409});
 await assert.rejects(f.store.resolveTransfer('transfer-status',{...p.request,transfer_journal_id:'cst1-'+'x'.repeat(43)},Buffer.from('{}')),{status:409});
});
test('missing native journal rejects CST allocation before dispatch',async t=>{
 const f=await fixture(t);let released=false;
 const message={...owner,open_operation_id:operation(f.now,1),committedStorageTransferVersion:1,deferredActivationVersion:1};
 await assert.rejects(f.store.resolveOpen('open',message,Buffer.from(JSON.stringify(message)),async()=>({worker:{...worker,transferJournalId:undefined},release(){released=true;}})),{status:503});
 assert.equal(released,true);
});
test('final receipt binds final session without replacing baseline incarnation',async t=>{
 const f=await fixture(t),p=await prepared(f);await f.store.resolveTransfer('commit-transfer',p.request,Buffer.from('{}'));
 const finalID='go-a~'+'f'.repeat(32),newInstance='native-final-00000000002';
 await f.store.bindTransferReceipt(p.id,{...p.receipt,transfer_phase:'final-prepared',session_id:finalID,final_operation_id:operation(f.now,2),final_payload_digest:'f'.repeat(64),final_generation:1},{instanceId:newInstance});
 assert.equal((await f.store.session(finalID)).instanceId,newInstance);
 assert.equal((await f.store.session(p.receipt.session_id)).instanceId,instance);
 await f.reopen();assert.equal((await f.store.session(finalID)).instanceId,newInstance);
});
test('reverse preparation stays on source session worker and has its own owner',async t=>{
 const f=await fixture(t),p=await prepared(f),returnID=operation(f.now,2);
 const message={...p.request,transfer_id:returnID,session_id:p.receipt.session_id,source_instance:'native-document-b',transfer_journal_id:'',commit_token:'',baseline_digest:''};
 const result=await f.store.resolveTransfer('prepare-return',message,Buffer.from(JSON.stringify(message)),async source=>{assert.equal(source.route,worker.routeId);return worker;});
 assert.equal(result.record.route,worker.routeId);assert.equal(result.record.transferJournalId,journalID);assert.equal(result.record.id,returnID);
 assert.equal((await f.store.session(p.receipt.session_id)).instanceId,instance);
});
test('exact terminal receipt unpins only after native acknowledgment and remains recoverable',async t=>{
 const f=await fixture(t),p=await prepared(f);await f.store.resolveTransfer('commit-transfer',p.request,Buffer.from('{}'));f.advance(2*OPEN_RECOVERY_MS);
 await f.store.bindTransferReceipt(p.id,{...p.receipt,transfer_phase:'acknowledged',source_retired:true,source_closed:true,final_operation_id:operation(f.now,2),final_payload_digest:'f'.repeat(64),final_generation:1},{instanceId:instance});
 await f.reopen();const replay=await f.store.resolveTransfer('ack-transfer',p.request,Buffer.from('{}'));assert.equal(replay.record.terminalPhase,'acknowledged');
 f.advance(OPEN_RECOVERY_MS+1);await assert.rejects(f.store.resolveTransfer('transfer-status',p.request,Buffer.from('{}')));
 let allocated=false;await assert.rejects(f.store.resolveOpen('open',p.message,p.raw,async()=>{allocated=true;return {worker,release(){}};}));assert.equal(allocated,false);
});

test('initial reverse ACK loss resolves existing return by source and exact owner without allocation',async t=>{
 const f=await fixture(t),p=await prepared(f),returnID=operation(f.now,2);
 const sourceOwner={...owner,source_instance:'native-document-b'};
 const lookup={...sourceOwner,session_id:p.receipt.session_id,committedStorageTransferVersion:1};
 const absent=await f.store.resolveTransfer('transfer-status',lookup,Buffer.from(JSON.stringify(lookup)),async()=>worker);
 assert.equal(absent.record.lookupSource,true);assert.equal(absent.record.route,worker.routeId);assert.equal(absent.record.id,undefined);
 const prepare={...lookup,transfer_id:returnID};await f.store.resolveTransfer('prepare-return',prepare,Buffer.from(JSON.stringify(prepare)),async()=>worker);
 await f.reopen();const recovered=await f.store.resolveTransfer('transfer-status',lookup,Buffer.from(JSON.stringify(lookup)),async()=>worker);
 assert.equal(recovered.record.id,returnID);assert.equal(recovered.record.transferJournalId,journalID);
 const other=await f.store.resolveTransfer('transfer-status',{...lookup,owner_capability_digest:'b'.repeat(64)},Buffer.from('{}'),async()=>worker);
 assert.equal(other.record.lookupSource,true);assert.equal(other.record.id,undefined);
});
