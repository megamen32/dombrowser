import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('viewer.js',import.meta.url),'utf8');
test('server modes wait for Local activation acknowledgment',()=>{
 const button=()=>({dataset:{mode:'dom'},setAttribute(){}});
 const ctx={domButton:button(),display:button(),localButton:button(),select:{},address:{},document:{querySelector:button},phase:'',say(){},modeAllowed:()=>true,canHandoff:true,committedReturnCoordinator:{}};
 vm.runInNewContext(source.slice(source.indexOf('const setPhase='),source.indexOf('function updateTabs('))+';globalThis.phaseChange=setPhase',ctx);
 for(const pending of [true,false]){
  ctx.committedReturnCoordinator=pending?{}:null;ctx.phaseChange('client','');
  assert.equal(ctx.domButton.disabled,pending);assert.equal(ctx.display.disabled,pending);
 }
});
const start=source.indexOf('async function prepareCommittedReturn(data){');
const end=source.indexOf('async function restoreCommittedReturn(){',start);
assert.ok(start>=0&&end>start,'exercise the actual viewer return recovery function');
const scope='11111111-1111-4111-8111-111111111111',owner='22222222-2222-4222-8222-222222222222';
const operation='op-1796900000000-33333333-3333-4333-8333-333333333333';
const key='dombrowser:committed-return-tab:'+operation;
function fixture(phase,witness){
 const calls=[],storage=new Map(witness===undefined?[]:[[key,witness]]),record={phase,scope,owner};
 const data={openOperationId:operation,transferPhase:phase==='acknowledged'?'acknowledged':'final-ready',destinationScope:scope,transferDirection:'to-local'};
 const context=vm.createContext({
  committedReturnRuntime:{createCommittedReturn(args){calls.push('coordinator');assert.equal(args.owner,owner);assert.equal(args.scope,scope);return {async prepare(){return record;}};}},
  committedJournal:{async read(){return record;}},committedReturnCoordinator:null,
  returnAPI(){},returnSourceSessionId:'source-native',instance:'44444444-4444-4444-8444-444444444444',headers:{},
  api:async()=>{calls.push('hello');},validScope:value=>typeof value==='string'&&/^[0-9a-f-]{36}$/.test(value),
  crypto:{randomUUID(){throw Error('Recovery must retain the exact existing destination scope');}},
  returnTabKey:id=>'dombrowser:committed-return-tab:'+id,
  sessionStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>{calls.push('witness-write');storage.set(k,String(v));}}
 });
 vm.runInContext(source.slice(start,end)+'\nglobalThis.run=prepareCommittedReturn;',context);
 return {run:()=>context.run(data),calls,storage,record};
}
for(const phase of ['finalized','activated','acknowledged'])test('reverse '+phase+' recovery rejects a different native sessionStorage namespace before any ownership change',async()=>{
 const f=fixture(phase);await assert.rejects(f.run(),/вкладке/);assert.deepEqual(f.calls,[]);assert.equal(f.storage.has(key),false);assert.equal(f.record.phase,phase);
});
test('reverse recovery rejects a mismatched existing tab witness',async()=>{
 const f=fixture('finalized','55555555-5555-4555-8555-555555555555');await assert.rejects(f.run(),/вкладке/);assert.deepEqual(f.calls,[]);
});
test('same-tab verified destination recovery retains the exact scope and owner',async()=>{
 const f=fixture('activated',scope),result=await f.run();assert.equal(result.storageScope,scope);assert.deepEqual(f.calls,['hello','coordinator','witness-write']);
});
test('incomplete restore may establish a new tab witness before final native readback',async()=>{
 const f=fixture('finalizing'),result=await f.run();assert.equal(result.storageScope,scope);assert.equal(f.storage.get(key),scope);assert.deepEqual(f.calls,['hello','coordinator','witness-write']);
});
