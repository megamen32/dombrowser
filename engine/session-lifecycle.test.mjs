import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createIdleBrowser,idleReturnEligible,storageCanReturn,duration,withDeadline,rememberOrigin} from './session-lifecycle.mjs';

test('shared Chrome closes only when empty and launches again without invalidating new sessions',async()=>{
  let active=0,launches=0,closed=0,crashes=0;
  const controller=createIdleBrowser({idleMs:15,hasSessions:()=>active>0,onDisconnect:()=>crashes++,
    launch:async()=>{const b=new EventEmitter();b.id=++launches;b.close=async()=>{await delay(5);closed++;b.emit('disconnected');};return b;}});
  active=1;const first=await controller.get();
  assert.equal(await controller.get(),first);
  controller.schedule();await delay(40);assert.equal(closed,0);
  active=0;controller.schedule();await delay(40);assert.equal(closed,1);assert.equal(crashes,0);
  active=1;const next=await controller.get();assert.notEqual(next,first);
  next.emit('disconnected');assert.equal(crashes,1);
  const third=await controller.get();assert.equal(third.id,3);
  active=0;await controller.shutdown();assert.equal(closed,2);
  await assert.rejects(controller.get(),/stopping/);
});
test('a new request waits for an idle browser shutdown before launching',async()=>{
  let active=0,closed=0,launches=0;
  let started;const closing=new Promise(r=>started=r);
  let finish;const barrier=new Promise(r=>finish=r);
  const ctl=createIdleBrowser({idleMs:5,hasSessions:()=>active>0,onDisconnect:()=>assert.fail('intentional disconnect'),
    launch:async()=>{const b=new EventEmitter();b.id=++launches;b.close=async()=>{started();await barrier;closed++;b.emit('disconnected');};return b;}});
  active=1;await ctl.get();active=0;ctl.schedule();
  await Promise.race([closing,delay(200).then(()=>assert.fail('idle close never started'))]);
  active=1;const next=ctl.get();await delay(5);assert.equal(launches,1);
  finish();assert.equal((await next).id,2);assert.equal(closed,1);
  await ctl.shutdown();
});
test('idle policy refuses active, busy, write, multi-tab and websocket sessions',()=>{
  const s={clientHandoff:true,context:{},tabs:new Map([[1,1]]),used:0};
  assert.ok(idleReturnEligible(s,100,100));assert.equal(idleReturnEligible(s,100,99),false);
  assert.equal(idleReturnEligible(s,0,100),false);
  for(const patch of [{viewerCount:1},{multipleOrigins:true},{busy:1},{returning:true},{closing:true},{profile:'p'},{pendingWrites:new Set([1])},{openSockets:new Set([1])},{tabs:new Map([[1,1],[2,2]])},{clientHandoff:false}]){
    assert.equal(Boolean(idleReturnEligible({...s,...patch},100,100)),false);
  }
  assert.equal(duration('0',100),0);assert.throws(()=>duration('-1',100));assert.throws(()=>duration('abc',100));
});
test('automatic handoff only permits storage supported by inverse transfer',()=>{
  const url='https://app.example.test/a';
  const state={cookies:[{domain:'.example.test',name:'a',value:'1'}],origins:[{origin:'https://app.example.test',localStorage:[{name:'a',value:'1'}]}]};
  assert.equal(storageCanReturn(url,state),true);
  assert.equal(storageCanReturn(url,{...state,cookies:[{domain:'other.test'}]}),false);
  assert.equal(storageCanReturn(url,{...state,cookies:[{domain:'.example.test',partitionKey:'https://other.test'}]}),false);
  assert.equal(storageCanReturn(url,{...state,origins:[{origin:'https://other.test',localStorage:[{name:'a',value:'1'}]}]}),false);
});

test('idle inspection cannot hold the session queue forever',async()=>{
  assert.equal(await withDeadline(Promise.resolve(42),100),42);
  await assert.rejects(withDeadline(new Promise(()=>{}),10),/timed out/);
});

test('a previous cross-origin navigation prevents automatic reload',()=>{
 const s={};rememberOrigin(s,'about:blank');rememberOrigin(s,'https://a.example/');rememberOrigin(s,'https://a.example/next');assert.equal(s.multipleOrigins,undefined);
 rememberOrigin(s,'https://b.example/');rememberOrigin(s,'https://a.example/');assert.equal(s.multipleOrigins,true);
});
