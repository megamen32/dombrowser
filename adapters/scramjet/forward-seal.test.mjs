import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {canonicalSessionStorageTransfer} from '../../engine/storage-transfer.js';
const viewer=await readFile(new URL('viewer.js',import.meta.url),'utf8');
const modePolicySource=await readFile(new URL('../../engine/mode-policy-client.js',import.meta.url),'utf8');
const modeBindings=viewer.match(/^const modePolicy=.*modeAllowed=.*$/m)?.[0];
assert.ok(modeBindings,'The production viewer mode-policy binding must be present');
const helperStart=viewer.indexOf('function rememberForward');
const transferSource=(helperStart<0?'':viewer.slice(helperStart,viewer.indexOf('async function transfer(mode)')))+viewer.slice(viewer.indexOf('async function transfer(mode)'),viewer.indexOf('localButton.onclick'));
const snapshotSource=viewer.slice(viewer.indexOf('function storageSnapshot(state)'),viewer.indexOf('let capabilityHashPromise'));
function harness(options={}){
 let version=1,tabValue=1,epoch=0,phase='client',serverPhase='client',removed=false,cleared=false,navigated=false,sourceAtRemoval,stageVersion;
 let asyncComplete=0,syncComplete=0,syncHello=0,asyncHello=0,now=1796890000000,activationAttempts=0,nativeNavigations=0,aborts=0,activationState='prepared';
 const forwardLedger=new Map(),ledgerEvents=[];const clientInstance='33333333-3333-4333-8333-333333333333';
 const scope='11111111-1111-4111-8111-111111111111',operationUUID='55555555-5555-4555-8555-555555555555';let operationId=operationUUID;
 const write=()=>{if(!removed){version++;epoch++;}};
 const receipt=()=>({phase:serverPhase,handoffStatus:serverPhase==='transferred'?'completed':serverPhase==='client'?'aborted':'prepared',handoffRevision:operationId,openOperationId:operationId,openPayloadDigest:'a'.repeat(64),openExpiresAt:2000000000000,handoffOwner:options.foreignOwner?'different-instance':clientInstance,storageScope:scope,deferredActivationVersion:1,handoffActivationState:activationState,viewer_url:'https://viewer.test/accepted'});
 const state=()=>({storageVersion:2,origins:[{origin:'https://site.test',localStorage:[{name:'value',value:String(version)}],indexedDB:[]}],...(options.session&&!options.missingSession?{sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[{origin:'https://site.test',entries:[{name:'tab',value:String(tabValue)}]}]}}:{})});
 const tab={element:{isConnected:true,remove(){sourceAtRemoval=version;removed=true;this.isConnected=false}}};
 const response=data=>({json:async()=>data});
 const api=async(path,payload)=>{
  if(path==='/operation-id')return {json:async()=>({operationId:'op-1696890000000-55555555-5555-4555-8555-555555555555'})};
  if(path==='/handoff'){if(options.assertTimestampedOperation){assert.match(payload.openOperationId,/^op-[0-9]{13}-[a-f0-9-]{36}$/);assert.ok(Number(payload.openOperationId.split('-')[1])<=now);}operationId=payload.openOperationId;if(options.assertOperationAdmission){const saved=JSON.parse(forwardLedger.get('fixture-forward-record'));assert.equal(saved.version,2);assert.equal(saved.operationId,payload.openOperationId);assert.equal(saved.operationId,operationId);assert.equal(saved.stage,'source');}stageVersion=Number(payload.origins[0].localStorage[0].value);serverPhase='handoff-prepared';if(options.mutateThenRevert){write();version--;}if(options.mutateSession)tabValue++;if(options.loseOpenAck)throw Error('Open ACK lost');return response(receipt());}
  if(path==='/complete-handoff'){asyncComplete++;serverPhase='transferred';await new Promise(resolve=>setTimeout(()=>{if(options.writeDuringAck)write();resolve();},5));return response(receipt());}
  if(path==='/hello'||path==='/recover-handoff'){asyncHello++;if(options.asyncHelloMutation)write();return response(receipt());}
  if(path==='/activate-handoff'){
    activationAttempts++;assert.equal(removed,true,'no native application navigation may precede actual Local realm retirement');
    assert.equal(payload.sourceRetired,true);
    if(options.navigationFailed){serverPhase='client';activationState='aborted';return response({...receipt(),viewer_url:undefined});}
    if(activationState!=='activated'){activationState='activated';nativeNavigations++;}
    if(options.activationUnavailable||options.loseActivationOnce&&activationAttempts===1)throw Object.assign(Error('Activation receipt unavailable'),{status:503,code:'handoff_activation_pending'});
    return response(receipt());
   }
   if(path==='/abort-handoff'){
    aborts++;assert.equal(nativeNavigations,0,'a changed or running destination must never be discarded');
    serverPhase='client';activationState='aborted';return response(receipt());
   }
  throw Error('Unexpected API '+path);
 };
 class XMLHttpRequest{
  open(method,path,async){assert.equal(method,'POST');assert.equal(async,false);this.path=path;}
  setRequestHeader(){}
  send(){
   if(this.path==='/complete-handoff'){syncComplete++;serverPhase='transferred';if(options.writeDuringAck)setTimeout(write,0);if(options.loseAck||options.loseAckOnce&&syncComplete===1)throw Error('ACK connection lost');}
   else if(this.path==='/hello'){syncHello++;if(options.loseSyncHello)throw Error('Receipt temporarily unavailable');}
   else throw Error('Unexpected synchronous endpoint '+this.path);
   this.status=200;this.responseText=JSON.stringify(receipt());
  }
 }
 const cookieBridge={flush:async()=>{},readPersistedCookies:async()=>'[]'};
 const context={document:{body:{dataset:{allowedModes:(options.allowedModes||['scramjet','dom','pixels']).join(' ')}},querySelectorAll:()=>[]},phase,committedStorageTransferVersion:0,canHandoff:true,validScope:value=>/^[a-f0-9-]{36}$/.test(value),tabs:[tab],active:tab,transferMode:null,root:{inert:false,style:{}},
  storageScope:scope,deferredActivationVersion:1,forwardRecoveryKey:'fixture-forward-record',sessionStorageTransferVersion:options.session?1:0,canonicalTabStorage:canonicalSessionStorageTransfer,instance:clientInstance,controller:{frames:[{element:tab.element}],persistCookies:async()=>{},cookieJar:{dump:()=>'[]'}},
  storageBridge:{activity:()=>Object.freeze({epoch,pending:0,untracked:0}),assertTransferable:async()=>true,assertTransferableNow:()=>true,collect:async()=>state()},
  DOMBrowserCookieBridge:cookieBridge,api,XMLHttpRequest,headers:{Authorization:'Client test','X-Client-Instance':clientInstance},
  currentURL:()=>new URL('https://site.test/'),bounded:p=>p,canonicalJSON:JSON.stringify,
  cookieSnapshot:v=>v,storageSnapshot:v=>({storageVersion:v.storageVersion,origins:v.origins}),startPage:null,
  crypto:{randomUUID:()=>operationUUID},navigator:{userAgent:'test',language:'en',languages:['en']},Intl,URL,JSON,Symbol,Object,Error,Array,Promise,
  Date:{now:()=>{now+=options.clockStep??60000;return now;}},setTimeout:(fn,ms)=>setTimeout(fn,Math.min(ms,5)),clearTimeout,inFlight:0,
   sessionStorage:{getItem:key=>forwardLedger.get(key)??null,setItem(key,value){const parsed=JSON.parse(value);ledgerEvents.push({stage:parsed.stage,removed});if(options.ledgerQuota===parsed.stage)throw Object.assign(Error('Forward ledger quota exceeded'),{name:'QuotaExceededError'});forwardLedger.set(key,value);},removeItem:key=>forwardLedger.delete(key)},
  setPhase(p){context.phase=p;},selectTab(){},say(message){context.message=message;},
  releaseLocalScope:async()=>{assert.equal(activationState,'activated','persistent Local backup survives uncertain activation');cleared=true;},location:{replace(){navigated=true;},reload(){context.phase='reloading';}}
 };
 context.localSockets=new Set();
 context.committedReturnCoordinator=null;
 context.showNative=url=>context.location.replace(url);
 vm.runInNewContext(modePolicySource+'\n'+modeBindings+'\n'+snapshotSource+transferSource+';globalThis.runTransfer=transfer;',context);
 return {run:()=>context.runTransfer('dom'),result:()=>({operationId,version,epoch,removed,cleared,navigated,sourceAtRemoval,stageVersion,serverPhase,asyncComplete,syncComplete,syncHello,asyncHello,activationAttempts,nativeNavigations,aborts,ledgerEvents,forwardRecord:forwardLedger.get('fixture-forward-record'),message:context.message,phase:context.phase,inert:context.root.inert})};
}
test('a write reverted before the second snapshot still cancels the prepared transfer',async()=>{
 const h=harness({mutateThenRevert:true});await h.run();const r=h.result();
 assert.equal(r.removed,false,'observed source activity must retain the actual original realm');assert.equal(r.cleared,false);assert.equal(r.serverPhase,'client');
});
test('a delayed final ACK cannot discard an accepted website write',async()=>{
 const h=harness({writeDuringAck:true});await h.run();await new Promise(resolve=>setTimeout(resolve,10));const r=h.result();
 assert.ok(!r.removed||r.sourceAtRemoval===r.stageVersion,'the source was discarded with a newer value than the accepted destination');assert.equal(r.navigated,true);
});
test('unchanged prepared state completes and retires only after the receipt',async()=>{
 const h=harness();await h.run();const r=h.result();assert.equal(r.removed,true);assert.equal(r.navigated,true);assert.equal(r.cleared,true);assert.equal(r.sourceAtRemoval,r.stageVersion);
});
test('a lost successful ACK is reconciled before the source can execute another task',async()=>{
 const h=harness({loseAck:true,writeDuringAck:true});await h.run();await new Promise(resolve=>setTimeout(resolve,10));const r=h.result();
 assert.equal(r.navigated,true);assert.equal(r.syncHello,1);assert.equal(r.asyncHello,0);assert.equal(r.sourceAtRemoval,r.stageVersion);
});
test('later reconciliation cannot destroy source data changed after an ambiguous ACK',async()=>{
 const h=harness({loseAck:true,loseSyncHello:true,asyncHelloMutation:true});await h.run();const r=h.result();
 assert.equal(r.removed,false);assert.equal(r.cleared,false);assert.equal(r.navigated,false);assert.equal(r.version,2);
});

test('a completed receipt issued to a different client never retires this source',async()=>{
 const h=harness({foreignOwner:true});await h.run();const r=h.result();assert.equal(r.removed,false);assert.equal(r.cleared,false);assert.equal(r.navigated,false);
});

test('tab session value drift cannot be dropped from the final source comparison',async()=>{
 const h=harness({session:true,mutateSession:true});await h.run();const r=h.result();
 assert.equal(r.removed,false);assert.equal(r.cleared,false);assert.equal(r.navigated,false);assert.equal(r.serverPhase,'client');
});
test('a negotiated tab storage capture cannot silently omit its envelope',async()=>{
 const h=harness({session:true,missingSession:true});await h.run();const r=h.result();
 assert.equal(r.removed,false);assert.equal(r.cleared,false);assert.equal(r.navigated,false);assert.equal(r.serverPhase,'client');
});

test('ambiguous forward ownership cannot advertise a usable Local session with rejected transport',async()=>{
 const h=harness({loseAck:true,loseSyncHello:true,asyncHelloMutation:true});await h.run();const r=h.result();
 assert.equal(r.removed,false);assert.equal(r.cleared,false);assert.equal(r.navigated,false);assert.equal(r.version,2);
 assert.ok(r.serverPhase==='client'||r.phase!=='client'&&r.inert,
  'the original source must remain inactive until its Local transport ownership is confirmed');
});


test('deferred native activation follows physical retirement and preserves the backup until its ACK',async()=>{
 const h=harness();await h.run();const r=h.result();
 assert.equal(r.nativeNavigations,1);assert.equal(r.activationAttempts,1);
 assert.equal(r.removed,true);assert.equal(r.navigated,true);assert.equal(r.cleared,true);
 assert.ok(r.ledgerEvents.some(e=>e.stage==='retired'&&e.removed),'the recoverable retirement receipt must be written after removal');
 assert.equal(r.forwardRecord,undefined,'confirmed activation clears the exact recovery record');
});

test('lost pre-retirement ACK with source drift aborts only the verified inert copy and restores Local ownership',async()=>{
 const h=harness({loseAck:true,loseSyncHello:true,asyncHelloMutation:true});await h.run();const r=h.result();
 assert.equal(r.version,2);assert.equal(r.removed,false);assert.equal(r.cleared,false);
 assert.equal(r.nativeNavigations,0);assert.equal(r.aborts,1);
 assert.equal(r.serverPhase,'client');assert.equal(r.phase,'client');assert.equal(r.inert,false);
});

test('unchanged source after asynchronous receipt recovery repeats the final seal before native activation',async()=>{
 const h=harness({loseAckOnce:true,loseSyncHello:true});await h.run();const r=h.result();
 assert.equal(r.syncComplete,2);assert.equal(r.asyncHello,1);
 assert.equal(r.nativeNavigations,1);assert.equal(r.removed,true);assert.equal(r.navigated,true);
 assert.equal(r.sourceAtRemoval,r.stageVersion);
});

test('a confirmed failed navigation reloads Local without retiring the backup',async()=>{
 const h=harness({navigationFailed:true});await h.run();const r=h.result();
 assert.equal(r.phase,'reloading');assert.equal(r.cleared,false);assert.equal(r.forwardRecord,undefined);assert.equal(r.activationAttempts,1);
});

test('uncertain activation keeps the retired source backup and never attempts destination cancellation',async()=>{
 const h=harness({activationUnavailable:true});await h.run();const r=h.result();
 assert.equal(r.removed,true);assert.equal(r.nativeNavigations,1);
 assert.equal(r.cleared,false);assert.equal(r.navigated,false);assert.equal(r.aborts,0);
 assert.equal(JSON.parse(r.forwardRecord).stage,'retired');
 assert.notEqual(r.phase,'client');assert.equal(r.inert,true);
});

test('a lost activation receipt retries the same activated native target',async()=>{
 const h=harness({loseActivationOnce:true,clockStep:1});await h.run();const r=h.result();
 assert.equal(r.activationAttempts,2);assert.equal(r.nativeNavigations,1);
 assert.equal(r.aborts,0);assert.equal(r.navigated,true);assert.equal(r.cleared,true);
});

test('a forward recovery ledger quota failure preserves the original source before preparation',async()=>{
 const h=harness({ledgerQuota:'source'});await h.run();const r=h.result();
 assert.equal(r.removed,false);assert.equal(r.nativeNavigations,0);assert.equal(r.stageVersion,undefined);
 assert.equal(r.phase,'client');assert.equal(r.cleared,false);
});

test('persistent open identity is admitted before the first native preparation request',async()=>{
 const h=harness({assertOperationAdmission:true});await h.run();const r=h.result();
 assert.equal(r.nativeNavigations,1);assert.equal(r.removed,true);assert.equal(r.navigated,true);
});
test('a lost first open response recovers the same persistent operation before exact source retirement',async()=>{
 const h=harness({loseOpenAck:true,assertOperationAdmission:true});await h.run();const r=h.result();
 assert.equal(r.asyncHello,1);assert.equal(r.nativeNavigations,1);assert.equal(r.removed,true);assert.equal(r.navigated,true);
 assert.equal(r.sourceAtRemoval,r.stageVersion);
});

test('timestamped open identity is saved before admission and survives the sealed activation',async()=>{
 const h=harness({assertOperationAdmission:true,assertTimestampedOperation:true});await h.run();const r=h.result();
 assert.equal(r.operationId,'op-1696890000000-55555555-5555-4555-8555-555555555555');assert.equal(r.nativeNavigations,1);assert.equal(r.removed,true);assert.equal(r.navigated,true);
});

for(const [disabled,allowedModes] of [['scramjet',['dom','pixels']],['dom',['scramjet','pixels']]]){
 test('forward VM uses the real policy when '+disabled+' is disabled',async()=>{
  const h=harness({allowedModes});await h.run();const r=h.result();
  assert.match(r.message,/отключён/);
  assert.equal(r.stageVersion,undefined);assert.equal(r.removed,false);assert.equal(r.cleared,false);
  assert.equal(r.nativeNavigations,0);assert.equal(r.aborts,0);assert.equal(r.navigated,false);
 });
}
