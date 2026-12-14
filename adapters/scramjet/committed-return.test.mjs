import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCommittedReturn,committedReturnSnapshot} from './committed-return.mjs';
const operationId='op-1796900000000-11111111-1111-4111-8111-111111111111',finalId='op-1796900000001-22222222-2222-4222-8222-222222222222';
const owner='33333333-3333-4333-8333-333333333333',scope='44444444-4444-4444-8444-444444444444',source='55555555-5555-4555-8555-555555555555';
const raw=value=>JSON.stringify({url:'https://example.test/',return_token:'lease',storageTransferVersion:2,storageState:{storageVersion:2,cookies:[],origins:[{origin:'https://example.test',localStorage:[{name:'tail',value}],indexedDB:[]}]},sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[]}});
const hash=s=>createHash('sha256').update(s).digest('hex');
const baseline={transferDirection:'to-local',committedStorageTransferVersion:1,returnSourceSessionId:'native-session',openOperationId:operationId,handoffOwner:source,sourceStorageScope:source,nativeJournalId:'journal',commitToken:'commit',baselineDigest:hash(raw('baseline')),transferPhase:'prepared',transferRevision:1,payloadJSON:raw('baseline')};
function fixture(){
 let saved=null,failAck=false,finalized=false;const calls=[],writes=[];
 const journal={async read(){return structuredClone(saved)},async write(r){saved=structuredClone(r);writes.push(structuredClone(r));return structuredClone(r)},async remove(){saved=null}};
 const final={...baseline,transferPhase:'final-ready',transferRevision:3,finalOperationId:finalId,finalPayloadDigest:hash(raw('native-terminal')),finalGeneration:1,payloadJSON:raw('native-terminal')};
 const api=async(path,args)=>{
  calls.push({path,args:structuredClone(args)});
  if(path==='/operation-id'){assert.equal(args.returnSourceSessionId,baseline.returnSourceSessionId);return {operationId:finalId};}
  if(path==='/retire-return'){assert.ok(saved.baseline.receipt.payloadJSON);assert.equal(saved.finalOperationId,finalId);return {...baseline,transferPhase:'committed',transferRevision:2,finalOperationId:finalId};}
  if(path==='/final-return'){finalized=true;return final;}
  if(path==='/ack-final-return'){assert.ok(finalized);return {...final,sourceClosed:true,destinationScope:scope,payloadJSON:undefined};}
  if(path==='/ack-transfer'){if(failAck)throw Error('ACK unavailable');return {...final,sourceClosed:true,destinationScope:scope,transferPhase:'acknowledged',transferRevision:4,alive:true,payloadJSON:undefined};}
 };
 const make=()=>createCommittedReturn({journal,api,operationId,owner,scope});
 return {make,calls,writes,get saved(){return saved},fail(){failAck=true},recover(){failAck=false}};
}
test('reverse final bytes preserve native escaping and reject an unbound JSON edit',async()=>{
 assert.equal((await committedReturnSnapshot(baseline)).origins[0].localStorage[0].value,'baseline');
 await assert.rejects(committedReturnSnapshot({...baseline,payloadJSON:baseline.payloadJSON+' '}),{code:'committed_transfer_binding'});
});
test('reverse carrier disposal follows durable final restore/readback and never baseline restore',async()=>{
 const f=fixture(),t=f.make();await t.prepare(baseline);await t.retire();await t.final();
 await assert.rejects(t.closeSource(),{code:'committed_transfer_pending'});
 let restored=0;await t.restore(async value=>{assert.equal(value.origins[0].localStorage[0].value,'native-terminal');restored++;});
 await t.closeSource();assert.equal(restored,1);
 assert.deepEqual(f.calls.map(c=>c.path),['/operation-id','/retire-return','/final-return','/ack-final-return']);
 assert.equal(f.calls.at(-1).args.destinationProof.destination_scope,scope);
});
test('failed final readback keeps native storage carrier and both durable payloads',async()=>{
 const f=fixture(),t=f.make();await t.prepare(baseline);await t.retire();await t.final();
 await assert.rejects(t.restore(async()=>{throw Error('readback differs')}),/differs/);
 assert.equal(f.saved.phase,'finalizing');assert.ok(f.saved.baseline);assert.ok(f.saved.finalBody);
 assert.equal(f.calls.some(c=>c.path==='/ack-final-return'),false);
});
test('unknown Local live ACK retains journal and recovery never reimports over a started destination',async()=>{
 const f=fixture(),t=f.make();let restores=0,live=true;
 await t.prepare(baseline);await t.retire();await t.final();await t.restore(async()=>{restores++});await t.closeSource();f.fail();
 const proof={alive:true,source_instance:owner,document_id:'actual-document'};
 await assert.rejects(t.activate(async()=>proof,()=>live),/unavailable/);assert.equal(f.saved.phase,'activated');assert.ok(f.saved.finalBody);
 await f.make().restore(async()=>{restores++});assert.equal(restores,1);
 f.recover();live=false;await assert.rejects(f.make().activate(async()=>proof,()=>live),{code:'committed_transfer_pending'});assert.ok(f.saved);
 live=true;await f.make().activate(async()=>proof,()=>live);assert.equal(f.saved,null);
});
