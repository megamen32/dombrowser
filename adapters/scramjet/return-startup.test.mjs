import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source=await readFile(new URL('viewer.js',import.meta.url),'utf8');
const modePolicySource=await readFile(new URL('../../engine/mode-policy-client.js',import.meta.url),'utf8');
const modeBindings=source.match(/^const modePolicy=.*modeAllowed=.*$/m)?.[0];
assert.ok(modeBindings,'The production viewer mode-policy binding must be present');
const startSource=source.slice(source.indexOf('async function start(){'),source.indexOf("\nsetPhase('starting'"));
const abandonSource=source.slice(source.indexOf('async function abandonRestore(data){'),source.indexOf('async function restoreClientState('));
const helperStart=source.indexOf('function rememberForward');
const forwardHelpers=helperStart<0?'':source.slice(helperStart,source.indexOf('async function transfer(mode)'));
const scope='11111111-1111-4111-8111-111111111111',previous='22222222-2222-4222-8222-222222222222';

function startup({failLedger='destination',cancelFails=false,allowedModes=['scramjet','dom','pixels']}={}){
 const events=[];
 const data={phase:'returning',storageTransferVersion:2,sessionStorageTransferVersion:1,deferredActivationVersion:1,
  storageScope:scope,returnRevision:'exact-return-revision',retiredStorageScopes:[previous],
  url:'https://site.test/',handoff:true,bootstrap:{storageVersion:2,origins:[],cookies:{}}};
 const context={document:{body:{dataset:{allowedModes:allowedModes.join(' ')}},querySelectorAll:()=>[]},returnSourceSessionId:'',committedStorageTransferVersion:0,restoreWork:new WeakMap(),
  token:'fixture-client-token',sessionStorageTransferVersion:0,deferredActivationVersion:0,forwardRecoveryKey:'',storageScope:null,canHandoff:false,home:null,
   instance:'33333333-3333-4333-8333-333333333333',headers:{},sessionStorage:{getItem:()=>null,removeItem(){},setItem(){}},
  navigator:{},startPage:{merge(){},show(){}},URL,JSON,Object,Array,Promise,Error,
  capabilityHash:async()=>'fixture-capability-hash',retainRuntimeLock:async()=>{},
  validScope:value=>value===scope||value===previous,
  setPhase(value){events.push({kind:'phase',value});},
  async rememberRetirements(scopes){
   const boundary=scopes.includes(scope)?'destination':'historical';
   events.push({kind:'ledger',boundary});
   if(boundary===failLedger)throw Object.assign(Error('No room for the return ledger'),{name:'QuotaExceededError'});
  },
  async api(path,body){
   events.push({kind:'request',path,body});
   if(path==='/hello')return {json:async()=>data};
   if(path==='/cancel-return'){
    assert.deepEqual(JSON.parse(JSON.stringify(body)),{revision:data.returnRevision,storageScope:scope});
    if(cancelFails)throw Object.assign(Error('Original Go cancellation is still pending'),{status:503,code:'return_pending'});
    return {json:async()=>({viewer_url:'https://mirror.test/view#existing-go'})};
   }
   throw Error('Unexpected startup request '+path);
  },
  async retireProvenRestore(){events.push({kind:'unproven-cancel'});},
  async confirmRetirements(includeCurrent){events.push({kind:'cleanup',includeCurrent});},
  showNative:url=>events.push({kind:'navigate',url}),
  location:{replace(url){events.push({kind:'navigate',url});}},
  newTab(){events.push({kind:'website-start'});}
 };
 vm.runInNewContext(modePolicySource+'\n'+modeBindings+'\n'+forwardHelpers+'\n'+abandonSource+'\n'+startSource+'\nglobalThis.runStart=start;',context);
 return {run:()=>context.runStart(),events,context};
}
for(const boundary of ['historical','destination']){
 test('return startup cancels the exact Go lease when the '+boundary+' recovery ledger hits quota',async()=>{
  const h=startup({failLedger:boundary});await h.run();
  assert.equal(h.context.controller,undefined,'cancellation must work before controller initialization');
  assert.equal(h.events.filter(e=>e.kind==='request'&&e.path==='/cancel-return').length,1);
  assert.equal(h.events.some(e=>e.kind==='request'&&e.path==='/complete-return'),false);
  const cancel=h.events.findIndex(e=>e.kind==='request'&&e.path==='/cancel-return');
  const cleanup=h.events.findIndex(e=>e.kind==='cleanup');
  const navigation=h.events.findIndex(e=>e.kind==='navigate');
  assert.ok(cancel>=0&&cleanup>cancel&&navigation>cleanup,'confirmed cancellation must precede cleanup and Go navigation');
  assert.equal(h.events.some(e=>e.kind==='website-start'),false);
 });
}
test('return startup preserves the staged destination when quota cancellation is still uncertain',async()=>{
 const h=startup({cancelFails:true});
 await assert.rejects(h.run(),/Original Go cancellation is still pending/);
 assert.equal(h.events.filter(e=>e.kind==='request'&&e.path==='/cancel-return').length,1);
 assert.equal(h.events.some(e=>e.kind==='cleanup'||e.kind==='navigate'||e.kind==='website-start'),false);
});


function forwardStartup({stage='retired',record=true,activationFails=false,lockFails=false,serverRestart=false,timestamped=false,allowedModes=['scramjet','dom','pixels']}={}){
 const events=[],owner='33333333-3333-4333-8333-333333333333',nextOwner='44444444-4444-4444-8444-444444444444';
 const key='dombrowser:forward-handoff:fixture-capability-hash';
 const ledger=new Map();
 const operationId=(timestamped?'op-1796890000000-':'')+'55555555-5555-4555-8555-555555555555';
  if(record)ledger.set(key,JSON.stringify({version:2,owner,scope,operationId,revision:operationId,url:'https://site.test/',digest:'a'.repeat(64),expires:2000000000000,stage}));
 let cancelled=false,recovered=false,clock=0;
 const receipt={phase:'transferred',handoffStatus:'completed',handoffOwner:owner,handoffRevision:operationId,openOperationId:operationId,openPayloadDigest:'a'.repeat(64),openExpiresAt:2000000000000,storageScope:scope,deferredActivationVersion:1,handoffActivationState:'prepared',viewer_url:'https://mirror.test/view#same-go',retiredStorageScopes:[]};
 const local={phase:'client',storageTransferVersion:2,sessionStorageTransferVersion:1,deferredActivationVersion:1,storageScope:scope,retiredStorageScopes:[],handoff:true,url:'https://site.test/'};
 const context={document:{body:{dataset:{allowedModes:allowedModes.join(' ')}},querySelectorAll:()=>[]},returnSourceSessionId:'',committedStorageTransferVersion:0,restoreWork:new WeakMap(),
  token:'fixture-client-token',sessionStorageTransferVersion:0,deferredActivationVersion:0,forwardRecoveryKey:'',instance:nextOwner,headers:{'X-Client-Instance':nextOwner},
  storageScope:null,canHandoff:false,home:null,root:{inert:false,style:{}},navigator:{},startPage:{merge(){},show(){}},domButton:{},display:{},
  URL,JSON,Object,Array,Promise,Error,Date:{now:()=>clock+=60000},setTimeout,clearTimeout,
  capabilityHash:async()=>'fixture-capability-hash',
  async retainRuntimeLock(kind,identity){events.push({kind:'lock',type:kind,identity});if(lockFails)throw Error('Original source still holds its capability lock');},
  validScope:value=>/^[a-f0-9-]{36}$/.test(value),
  sessionStorage:{getItem:key=>ledger.get(key)??null,setItem:(key,value)=>ledger.set(key,value),removeItem:key=>ledger.delete(key)},
  setPhase(value){events.push({kind:'phase',value});},
  async rememberRetirements(){},
  async confirmRetirements(includeCurrent){events.push({kind:'cleanup',includeCurrent});},
  async api(path,body){
   events.push({kind:'request',path,body,instance:context.headers['X-Client-Instance']});
   if(path==='/recover-handoff'){assert.equal(body.openOperationId,operationId);recovered=true;return {json:async()=>receipt};}
    if(path==='/hello'){if(serverRestart&&!recovered)throw Object.assign(Error('Old adapter process is gone'),{status:401});return {json:async()=>cancelled?local:receipt};}
   if(path==='/activate-handoff'){
    assert.equal(context.headers['X-Client-Instance'],owner);
    assert.deepEqual(JSON.parse(JSON.stringify(body)),{revision:operationId,storageScope:scope,sourceRetired:true});
    if(activationFails)throw Object.assign(Error('Activation is still pending'),{status:503,code:'handoff_activation_pending'});
    return {json:async()=>({...receipt,handoffActivationState:'activated'})};
   }
   if(path==='/abort-handoff'){
    assert.equal(stage==='source'||stage==='retiring',true);
    assert.equal(context.headers['X-Client-Instance'],owner);
    cancelled=true;return {json:async()=>({...receipt,phase:'client',handoffStatus:'aborted',handoffActivationState:'aborted'})};
   }
   throw Error('Unexpected recovery request '+path);
  },
  showNative:url=>events.push({kind:'navigate',url}),
  location:{replace(url){events.push({kind:'navigate',url});}},
  newTab(){events.push({kind:'website-start'});}
 };
 vm.runInNewContext(modePolicySource+'\n'+modeBindings+'\n'+forwardHelpers+'\n'+startSource+'\nglobalThis.runStart=start;',context);
 return {run:()=>context.runStart(),events,ledger,key};
}
test('reload after physical Local retirement resumes only the stored exact activation receipt',async()=>{
 const h=forwardStartup();await h.run();
 const activate=h.events.findIndex(e=>e.kind==='request'&&e.path==='/activate-handoff');
 const cleanup=h.events.findIndex(e=>e.kind==='cleanup'),navigate=h.events.findIndex(e=>e.kind==='navigate');
 assert.ok(activate>=0&&cleanup>activate&&navigate>cleanup);
 assert.equal(h.events.some(e=>e.kind==='request'&&e.path==='/abort-handoff'||e.kind==='website-start'),false);
 assert.equal(h.ledger.has(h.key),false);
 assert.deepEqual(h.events.filter(e=>e.kind==='lock').map(e=>e.type),['capability','storage']);
});
for(const stage of ['source','retiring']){
 test('reload with '+stage+' recovery marker cancels only the native undispatched copy before reopening Local',async()=>{
  const h=forwardStartup({stage});await assert.rejects(h.run(),/Service Worker/);
  assert.equal(h.events.filter(e=>e.kind==='request'&&e.path==='/abort-handoff').length,1);
  assert.equal(h.events.some(e=>e.kind==='request'&&e.path==='/activate-handoff'||e.kind==='navigate'),false);
  assert.equal(h.ledger.has(h.key),false);
 });
}
test('reload retains its exact retirement record when activation remains uncertain',async()=>{
 const h=forwardStartup({activationFails:true});await assert.rejects(h.run(),/Activation is still pending/);
 assert.equal(h.events.some(e=>e.kind==='cleanup'||e.kind==='navigate'||e.kind==='website-start'||e.path==='/abort-handoff'),false);
 assert.equal(JSON.parse(h.ledger.get(h.key)).stage,'retired');
});
test('a fresh hello without a retirement record cannot activate or discard a provisional target',async()=>{
 const h=forwardStartup({record:false});await assert.rejects(h.run());
 assert.equal(h.events.some(e=>e.kind==='cleanup'||e.kind==='navigate'||e.kind==='website-start'||['/activate-handoff','/abort-handoff'].includes(e.path)),false);
});
test('recovery never contacts or changes ownership while the original capability lock is held',async()=>{
 const h=forwardStartup({lockFails:true});await assert.rejects(h.run(),/capability lock/);
 assert.equal(h.events.some(e=>e.kind==='request'||e.kind==='cleanup'||e.kind==='navigate'),false);
 assert.equal(h.ledger.has(h.key),true);
});

test('reload after Node restart explicitly recovers the persistent operation before activation',async()=>{
 const h=forwardStartup({serverRestart:true});await h.run();
 const recover=h.events.findIndex(e=>e.path==='/recover-handoff'),activate=h.events.findIndex(e=>e.path==='/activate-handoff');
 assert.ok(recover>=0&&activate>recover);
 assert.equal(h.events.some(e=>e.path==='/abort-handoff'),false);
});
for(const pending of [true,false]){
 test('HTTP 401 '+(pending?'preserves a pending forward recovery capability':'retires an ordinary expired capability'),async()=>{
  const key='fixture-session',ledger=new Map([[key,JSON.stringify({token:'exact-capability'})]]);
  const context={returnSourceSessionId:'',readCommittedPointer:()=>null,fetch:async()=>({ok:false,status:401,json:async()=>({error:'not admitted'})}),headers:{},token:'exact-capability',sessionKey:key,
   sessionStorage:{getItem:k=>ledger.get(k),removeItem:k=>ledger.delete(k)},readForwardRecord:()=>pending?{}:null,validScope:()=>false,JSON,Object,Error};
  const apiSource=source.slice(source.indexOf('async function api('),source.indexOf('const transport='));
  vm.runInNewContext(apiSource+';globalThis.run=api;',context);
  await assert.rejects(context.run('/hello'));
  assert.equal(ledger.has(key),pending);
 });
}

test('timestamped retired-source identity survives frontend and adapter restart recovery',async()=>{
 const h=forwardStartup({timestamped:true,serverRestart:true});await h.run();
 const recover=h.events.findIndex(e=>e.path==='/recover-handoff'),activate=h.events.findIndex(e=>e.path==='/activate-handoff');
 assert.ok(recover>=0&&activate>recover);assert.equal(h.ledger.has(h.key),false);
 assert.equal(h.events.some(e=>e.path==='/abort-handoff'||e.kind==='website-start'),false);
});

for(const create of [startup,forwardStartup]){
 test(create.name+' VM refuses disabled Local before recovery or disposal',async()=>{
  const h=create({allowedModes:['dom','pixels']});
  await assert.rejects(h.run(),/Локальный режим отключён/);
  assert.deepEqual(h.events,[],'no request, cleanup or website start may precede the mode guard');
 });
}
