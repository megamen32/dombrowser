import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {canonicalSessionStorageTransfer} from '../../engine/storage-transfer.js';
const viewer=await readFile(new URL('viewer.js',import.meta.url),'utf8');
const transferSource=viewer.slice(viewer.indexOf('async function transfer(mode)'),viewer.indexOf('localButton.onclick'));
const snapshotSource=viewer.slice(viewer.indexOf('function storageSnapshot(state)'),viewer.indexOf('let capabilityHashPromise'));
function harness(options={}){
 let version=1,tabValue=1,epoch=0,phase='client',serverPhase='client',removed=false,cleared=false,navigated=false,sourceAtRemoval,stageVersion;
 let asyncComplete=0,syncComplete=0,syncHello=0,asyncHello=0,now=0;
 const scope='11111111-1111-4111-8111-111111111111';
 const write=()=>{if(!removed){version++;epoch++;}};
 const receipt=()=>({phase:serverPhase,handoffStatus:serverPhase==='transferred'?'completed':serverPhase==='client'?'aborted':'prepared',handoffRevision:'revision-1',handoffOwner:options.foreignOwner?'different-instance':'instance',storageScope:scope,viewer_url:'https://viewer.test/accepted'});
 const state=()=>({storageVersion:2,origins:[{origin:'https://site.test',localStorage:[{name:'value',value:String(version)}],indexedDB:[]}],...(options.session&&!options.missingSession?{sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[{origin:'https://site.test',entries:[{name:'tab',value:String(tabValue)}]}]}}:{})});
 const tab={element:{isConnected:true,remove(){sourceAtRemoval=version;removed=true;this.isConnected=false}}};
 const response=data=>({json:async()=>data});
 const api=async(path,payload)=>{
  if(path==='/handoff'){stageVersion=Number(payload.origins[0].localStorage[0].value);serverPhase='handoff-prepared';if(options.mutateThenRevert){write();version--;}if(options.mutateSession)tabValue++;return response(receipt());}
  if(path==='/complete-handoff'){asyncComplete++;serverPhase='transferred';await new Promise(resolve=>setTimeout(()=>{if(options.writeDuringAck)write();resolve();},5));return response(receipt());}
  if(path==='/hello'){asyncHello++;if(options.asyncHelloMutation)write();return response(receipt());}
  if(path==='/abort-handoff'){serverPhase='client';return response(receipt());}
  throw Error('Unexpected API '+path);
 };
 class XMLHttpRequest{
  open(method,path,async){assert.equal(method,'POST');assert.equal(async,false);this.path=path;}
  setRequestHeader(){}
  send(){
   if(this.path==='/complete-handoff'){syncComplete++;serverPhase='transferred';if(options.writeDuringAck)setTimeout(write,0);if(options.loseAck)throw Error('ACK connection lost');}
   else if(this.path==='/hello'){syncHello++;if(options.loseSyncHello)throw Error('Receipt temporarily unavailable');}
   else throw Error('Unexpected synchronous endpoint '+this.path);
   this.status=200;this.responseText=JSON.stringify(receipt());
  }
 }
 const cookieBridge={flush:async()=>{},readPersistedCookies:async()=>'[]'};
 const context={phase,canHandoff:true,tabs:[tab],active:tab,transferMode:null,root:{inert:false,style:{}},
  storageScope:scope,sessionStorageTransferVersion:options.session?1:0,canonicalTabStorage:canonicalSessionStorageTransfer,instance:'instance',controller:{frames:[{element:tab.element}],persistCookies:async()=>{},cookieJar:{dump:()=>'[]'}},
  storageBridge:{activity:()=>Object.freeze({epoch,pending:0,untracked:0}),assertTransferable:async()=>true,assertTransferableNow:()=>true,collect:async()=>state()},
  DOMBrowserCookieBridge:cookieBridge,api,XMLHttpRequest,headers:{Authorization:'Client test','X-Client-Instance':'instance'},
  currentURL:()=>new URL('https://site.test/'),bounded:p=>p,canonicalJSON:JSON.stringify,
  cookieSnapshot:v=>v,storageSnapshot:v=>({storageVersion:v.storageVersion,origins:v.origins}),startPage:null,
  navigator:{userAgent:'test',language:'en',languages:['en']},Intl,URL,JSON,Symbol,Object,Error,Array,Promise,
  Date:{now:()=>{now+=60000;return now;}},setTimeout,clearTimeout,inFlight:0,
  setPhase(p){context.phase=p;},selectTab(){},say(message){context.message=message;},
  releaseLocalScope:async()=>{cleared=true;},location:{replace(){navigated=true;}}
 };
 vm.runInNewContext(snapshotSource+transferSource+';globalThis.runTransfer=transfer;',context);
 return {run:()=>context.runTransfer('dom'),result:()=>({version,epoch,removed,cleared,navigated,sourceAtRemoval,stageVersion,serverPhase,asyncComplete,syncComplete,syncHello,asyncHello,message:context.message})};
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
