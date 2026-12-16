import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source=await readFile(new URL('viewer.js',import.meta.url),'utf8');
const leaseStart=source.indexOf('function returnLease(data)');
const restoreStart=source.indexOf('async function restoreClientState(');
const leaseSource=leaseStart<0?'':source.slice(leaseStart,restoreStart);
const restoreSource=source.slice(restoreStart,source.indexOf('async function start(){'));
const abandonSource=source.slice(source.indexOf('async function abandonRestore('),leaseStart<0?restoreStart:leaseStart);
const scope='11111111-1111-4111-8111-111111111111';
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function harness(){
 let now=0,nextTimer=0,inFlight=0;
 const timers=new Map(),events=[];
 const control={alive:true,expires:20000,renewals:0,maxInFlight:0,blockRestore:false,holdRenewal:false,rejectRenewal:false,cancelFails:false};
 const data={phase:'returning',returnRevision:'exact-revision',storageScope:scope,bootstrap:{storageVersion:2,origins:[],cookies:{}}};
 function setTimer(fn,ms){const id=++nextTimer;timers.set(id,{at:now+ms,fn});return id;}
 async function advance(ms){
  const until=now+ms;
  for(;;){
   const earliest=[...timers].filter(([,v])=>v.at<=until).sort((a,b)=>a[1].at-b[1].at||a[0]-b[0])[0];
   if(!earliest)break;
   now=earliest[1].at;timers.delete(earliest[0]);earliest[1].fn();await tick();
  }
  now=until;await tick();
 }
 const context={restoreWork:new WeakMap(),
  URL,JSON,Object,Array,Promise,Error,AbortController,Date:{now:()=>now},setTimeout:setTimer,clearTimeout:id=>timers.delete(id),
  storageScope:scope,sessionStorageTransferVersion:0,
  storageSnapshot:value=>({storageVersion:value.storageVersion,origins:value.origins}),canonicalJSON:JSON.stringify,cookieSnapshot:value=>value,
  setPhase:value=>events.push({kind:'phase',value}),
  storageBridge:{
   async restore(){events.push({kind:'restore'});if(control.blockRestore)await new Promise(resolve=>control.finishRestore=resolve);},
   async collect(){return {storageVersion:2,origins:[]};}
  },
  controller:{cookieJar:{clear(){},load(){}},async persistCookies(){}},
  DOMBrowserCookieBridge:{readPersistedCookies:async()=>'{}'},
  async api(path,body,signal){
   events.push({kind:'request',path,body,at:now});
   if(path==='/renew-return'){
    control.renewals++;inFlight++;control.maxInFlight=Math.max(control.maxInFlight,inFlight);
    assert.deepEqual(JSON.parse(JSON.stringify(body)),{revision:data.returnRevision,storageScope:scope});
    try{
     if(control.holdRenewal)await new Promise((resolve,reject)=>{
      control.finishRenewal=resolve;signal?.addEventListener('abort',()=>reject(Error('Renew request deadline exceeded')),{once:true});
     });
     if(control.rejectRenewal)throw Object.assign(Error('Renewal unavailable'),{status:503,code:'return_pending'});
     if(now>=control.expires||now>=120000)throw Object.assign(Error('Native lease expired'),{status:409});
     control.expires=Math.min(120000,now+20000);
     return {json:async()=>({renewed:true,revision:control.wrongRevision?'wrong':data.returnRevision,storageScope:scope})};
    }finally{inFlight--;}
   }
   if(path==='/complete-return'){
    assert.equal(inFlight,0,'the heartbeat must settle before disposal starts');
    assert.ok(now<control.expires,'restore may not commit an expired native preparation');
    control.alive=false;return {json:async()=>({phase:'client',storageScope:scope})};
   }
   if(path==='/cancel-return'){
    assert.equal(control.alive,true);
    if(control.cancelFails)throw Object.assign(Error('Cancellation still uncertain'),{status:503,code:'return_pending'});
    return {json:async()=>({viewer_url:'https://mirror.test/view#retained-source'})};
   }
   throw Error('Unexpected return route '+path);
  },
  async retireProvenRestore(){},
  async confirmRetirements(includeCurrent,deferCleanup=false){events.push({kind:'cleanup',includeCurrent,deferCleanup});},
  showNative:url=>events.push({kind:'navigate',url}),
  location:{replace:url=>events.push({kind:'navigate',url})}
 };
 vm.runInNewContext(leaseSource+'\n'+abandonSource+'\n'+restoreSource+'\nglobalThis.makeLease=typeof returnLease==="function"?returnLease:null;globalThis.restore=restoreClientState;',context);
 assert.equal(typeof context.makeLease,'function','the actual viewer must provide a bounded exact-ticket renewal lifecycle');
 const lease=context.makeLease(data);
 function fireDelayedTimer(ms){
  now+=ms;
  const first=[...timers].sort((a,b)=>a[1].at-b[1].at||a[0]-b[0])[0];
  timers.delete(first[0]);first[1].fn();
 }
 return {lease,restore:()=>context.restore(data,lease),events,control,advance,timers,fireDelayedTimer};
}

test('a Local restore longer than the native initial lease renews the exact frozen source until readback',async()=>{
 const h=harness();await h.lease.start();h.control.blockRestore=true;
 const restoring=h.restore();await tick();await h.advance(25000);
 assert.equal(h.control.alive,true);assert.ok(h.control.renewals>=6);
 assert.equal(h.events.some(e=>e.path==='/complete-return'),false);
 h.control.finishRestore();assert.equal(await restoring,true);
 assert.equal(h.control.alive,false);assert.equal(h.control.maxInFlight,1);
 assert.equal(h.timers.size,0);
});

test('renewal failure during native Local writes defers destination cleanup until after that document retires',async()=>{
 const h=harness();await h.lease.start();h.control.blockRestore=true;
 const restoring=h.restore();await tick();h.control.rejectRenewal=true;await h.advance(5000);
 assert.equal(await restoring,false);assert.equal(h.control.alive,true);
 assert.equal(h.events.some(e=>e.path==='/complete-return'),false);
 assert.equal(h.events.filter(e=>e.path==='/cancel-return').length,1);
 assert.deepEqual(h.events.find(e=>e.kind==='cleanup'),{kind:'cleanup',includeCurrent:true,deferCleanup:true});
 assert.ok(h.events.some(e=>e.kind==='navigate'));
 h.control.finishRestore();await tick();
 assert.equal(h.events.some(e=>e.path==='/complete-return'),false,'late isolated write completion cannot activate the website');
});

test('uncertain cancellation after a renewal failure preserves the staged destination and never opens the website',async()=>{
 const h=harness();await h.lease.start();h.control.blockRestore=true;h.control.cancelFails=true;
 const failure=assert.rejects(h.restore(),/Cancellation still uncertain/);await tick();
 h.control.rejectRenewal=true;await h.advance(5000);await failure;
 assert.equal(h.control.alive,true);assert.equal(h.events.some(e=>e.kind==='cleanup'||e.kind==='navigate'||e.path==='/complete-return'),false);
 h.control.finishRestore();await tick();
});

test('stopping renewal waits for the single in-flight request before a commit can begin',async()=>{
 const h=harness();await h.lease.start();h.control.holdRenewal=true;await h.advance(5000);
 let stopped=false;const done=h.lease.stop().then(()=>stopped=true);await tick();assert.equal(stopped,false);
 h.control.finishRenewal();await done;assert.equal(stopped,true);
 const count=h.control.renewals;await h.advance(50000);
 assert.equal(h.control.renewals,count);assert.equal(h.control.maxInFlight,1);
});

test('renewal has a 120 second absolute budget and cannot freeze an abandoned source forever',async()=>{
 const h=harness();await h.lease.start();
 const expired=assert.rejects(h.lease.wait(new Promise(()=>{})),/восстанов|restor|lease/i);
 await h.advance(120000);await expired;await h.lease.stop(false);
 const count=h.control.renewals;await h.advance(30000);
 assert.equal(h.control.renewals,count);assert.ok(count<=24);
 assert.equal(h.control.expires,120000);assert.equal(h.control.alive,true);
});

test('a mismatched renewal response cannot authorize Local restoration',async()=>{
 const h=harness();h.control.wrongRevision=true;
 await assert.rejects(h.lease.start());await h.lease.stop(false);
 assert.equal(h.events.some(e=>e.kind==='restore'||e.path==='/complete-return'),false);assert.equal(h.control.alive,true);
});

test('each renewal request has its own bounded deadline without overlapping requests',async()=>{
 const h=harness();h.control.holdRenewal=true;
 const failed=assert.rejects(h.lease.start(),/deadline/);await tick();await h.advance(5000);await failed;
 await h.lease.stop(false);assert.equal(h.control.maxInFlight,1);assert.equal(h.timers.size,0);
});

test('a delayed heartbeat task crossing the absolute deadline rejects restoration without an uncaught callback',async()=>{
 const h=harness();await h.lease.start();
 const expired=assert.rejects(h.lease.wait(new Promise(()=>{})),/восстанов|restor|lease/i);
 assert.doesNotThrow(()=>h.fireDelayedTimer(121000));
 await expired;await h.lease.stop(false);
 assert.equal(h.control.renewals,1);assert.equal(h.control.alive,true);assert.equal(h.timers.size,0);
});
