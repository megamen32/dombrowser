import test from 'node:test';
import assert from 'node:assert/strict';
import {createCommittedNetworkOwner, assertRecoverableCommittedTail, COMMITTED_ADMISSION_PARAMETER} from './committed-network.mjs';

function fixture(applyCookies = async () => {}) {
  let counter = 0;
  return createCommittedNetworkOwner({scope: 'scope', prefix: 'https://proxy.test/~/sj/controller/', applyCookies, randomUUID: () => 'id-' + ++counter});
}
const raw = 'https://proxy.test/~/sj/controller/frame/https%3A%2F%2Fsite.test%2Fwrite%3Fx%3D1?$cp=ancestry';

test('manual disconnect interrupts held traffic once and fences late dispatch, but still awaits cookie persistence', async () => {
  const saved = Promise.withResolvers();
  const owner = fixture(() => saved.promise);
  const held = owner.annotate(raw, 'fetch'), late = owner.annotate(raw, 'beacon');
  let dispatches = 0;
  const request = owner.receive({rawUrl:new URL(held.url)}, () => {
    dispatches++;
    return new Promise((_, reject) => owner.signal.addEventListener('abort', () => reject(owner.signal.reason)));
  });
  owner.beginTerminal(); owner.cookie({name:'last'});
  owner.untracked('terminal native resource/style insertion: img');
  owner.retire(true, {disconnect:true});
  assert.equal(owner.permitsTransport, false);
  await assert.rejects(request, {name:'AbortError'});
  await assert.rejects(async () => owner.receive({rawUrl:new URL(late.url)}, () => dispatches++));
  let done=false;
  const draining = owner.drain().then(()=>{done=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(done,false);
  saved.resolve(); await draining;
  assert.equal(dispatches, 1);
  assertRecoverableCommittedTail(owner.snapshot(), 'scope');
});

test('disconnect cannot mask a failed durable journal', async () => {
  const owner=fixture();
  owner.beginTerminal(()=>{throw Error('quota');});
  owner.retire(true,{disconnect:true});
  await assert.rejects(owner.drain(), /journal write failed/);
});

test('synchronous admission stays pending across retirement until the parent response and cookies complete', async () => {
  const owner = fixture(); owner.beginTerminal();
  const admission = owner.annotate(raw, 'fetch');
  owner.retire(true);
  let done = false;
  const draining = owner.drain().then(() => {done = true;});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false, 'a zero parent transport counter cannot erase an admitted request which has not arrived');
  let finish;
  const received = owner.receive({rawUrl: new URL(admission.url)}, () => new Promise(resolve => {finish = resolve;}));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false, 'the parent must retain response-cookie work after source removal');
  finish({cookiesPersisted: true}); await received; await draining;
  assert.equal(done, true);
});

test('private admission identity is stripped before upstream URL parsing and retains original URL bytes', async () => {
  const owner = fixture(), admission = owner.annotate(raw, 'fetch');
  const request = {rawUrl: new URL(admission.url), rawClientUrl: new URL(admission.url)};
  await owner.receive(request, () => {
    assert.equal(request.rawUrl.href, new URL(raw).href);
    assert.equal(request.rawClientUrl.searchParams.has(COMMITTED_ADMISSION_PARAMETER), false);
  });
});

test('unknown terminal native resource completion remains pending and is never replayed', async () => {
  const owner = fixture(); owner.beginTerminal();
  let dispatched = 0;
  await owner.receive({rawUrl: new URL(raw), rawDestination: 'image'}, async () => {dispatched++;});
  owner.retire(true);
  await assert.rejects(owner.drain(), {code: 'committed_transfer_pending', reason: 'uncovered native image'});
  assert.equal(dispatched, 1);
});

test('cookie payload is synchronously copied into parent ownership and waits durable persistence', async () => {
  const applied = []; let finish;
  const owner = fixture(payload => {applied.push(payload); return new Promise(resolve => {finish = resolve;});});
  owner.beginTerminal();
  const payload = {cookies: [{url: 'https://site.test/', cookie: 'tail=value'}], options: {cookieScope: 'scope'}};
  const writing = owner.cookie(payload); payload.cookies[0].cookie = 'changed';
  assert.equal(applied[0].cookies[0].cookie, 'tail=value');
  owner.retire(true); let done = false;
  const draining = owner.drain().then(() => {done = true;});
  await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false);
  finish(); await writing; await draining;
  assert.equal(owner.snapshot().cookies[0].state, 'settled');
});

test('a failed parent request remains unknown; empty counters never imply an abort outcome', async () => {
  const owner = fixture(); owner.beginTerminal();
  const admission = owner.annotate(raw, 'beacon');
  await assert.rejects(owner.receive({rawUrl: new URL(admission.url)}, async () => {throw new Error('response lost');}), /response lost/);
  owner.retire(true);
  await assert.rejects(owner.drain(), {code: 'committed_transfer_pending'});
});

test('opening an unsent XHR creates no admitted request; a sent XHR must reach the parent', async () => {
  const owner = fixture(); owner.beginTerminal();
  owner.annotate(raw, 'xhr', {reserved: true});
  owner.retire(true); await owner.drain();
  const other = fixture(); other.beginTerminal();
  const request = other.annotate(raw, 'xhr', {reserved: true});
  assert.equal(other.admit(request.id), true);
  assert.equal(other.admit(request.id), false);
  other.cancel(request.id); other.retire(true); await other.drain();
});

test('a missing parent arrival reaches a bounded pending result without erasing its identity', async () => {
  const owner = fixture(); owner.beginTerminal();
  const admission = owner.annotate(raw, 'fetch'); owner.retire(true);
  await assert.rejects(owner.drain({timeoutMs: 20}), {code: 'committed_transfer_pending'});
  assert.equal(owner.snapshot().admissions[0].state, 'admitted');
  await owner.receive({rawUrl: new URL(admission.url)}, async () => ({status: 200}));
  await owner.drain({timeoutMs: 20});
});

test('a redirect keeps one native admission pending through the final held response and cookie work', async () => {
  const owner = fixture(); owner.beginTerminal();
  const admission = owner.annotate(raw, 'fetch');
  const target = 'https://proxy.test/~/sj/controller/frame/https%3A%2F%2Fother.test%2Ffinal?$cp=redirect';
  const redirected = await owner.receive({rawUrl: new URL(admission.url)}, async () => ({status: 302, headers: new Headers({location: target})}));
  assert.equal(owner.snapshot().admissions[0].state, 'admitted');
  owner.retire(true);
  let done = false;
  const draining = owner.drain().then(() => {done = true;});
  await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false);
  const next = new URL(redirected.headers.get('location'));
  assert.equal(next.searchParams.get(COMMITTED_ADMISSION_PARAMETER), admission.id);
  let finish;
  const received = owner.receive({rawUrl: next}, () => new Promise(resolve => {finish = resolve;}));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false);
  finish({status: 200, cookiesPersisted: true}); await received; await draining;
  assert.equal(owner.snapshot().admissions.length, 1);
});

test('manual redirect does not fabricate a follow-up native request', async () => {
  const owner = fixture(); owner.beginTerminal();
  const admission = owner.annotate(raw, 'fetch', {redirect: 'manual'});
  const headers = new Headers({location: raw});
  await owner.receive({rawUrl: new URL(admission.url)}, async () => ({status: 302, headers}));
  owner.retire(true); await owner.drain();
  assert.equal(headers.get('location'), raw);
});


test('terminal admission and final cookie outcome are journaled before dispatch and after native completion', async () => {
  const snapshots=[];let finish;
  const owner=createCommittedNetworkOwner({scope:'scope',prefix:'https://proxy.test/~/sj/controller/',randomUUID:()=> 'admitted-id',
    applyCookies:()=>new Promise(resolve=>{finish=resolve;})});
  owner.beginTerminal(value=>snapshots.push(structuredClone(value)));
  const admission=owner.annotate(raw,'fetch');
  assert.equal(snapshots.at(-1).admissions[0].state,'admitted');
  const write=owner.cookie({cookies:[{cookie:'tail=kept'}]});
  assert.equal(snapshots.at(-1).cookies[0].payload.cookies[0].cookie,'tail=kept');
  owner.retire(true);
  assert.throws(()=>assertRecoverableCommittedTail(snapshots.at(-1),'scope'),{code:'committed_transfer_pending'});
  await owner.receive({rawUrl:new URL(admission.url)},async()=>({status:200}));finish();await write;await owner.drain();
  assert.equal(assertRecoverableCommittedTail(snapshots.at(-1),'scope'),true);
});

test('journal failure preserves native side-effect execution but cannot authorize final capture', async () => {
  const owner=fixture();owner.beginTerminal(()=>{throw Error('quota');});
  const admission=owner.annotate(raw,'fetch');let dispatched=0;
  await owner.receive({rawUrl:new URL(admission.url)},async()=>{dispatched++;return {status:200};});owner.retire(true);
  assert.equal(dispatched,1);
  await assert.rejects(owner.drain(),{code:'committed_transfer_pending',reason:'terminal journal write failed'});
});


test('parent takeRecords fences a terminal cached native resource before any later worker arrival',async()=>{
 const {createCommittedDOMFence}=await import('./committed-network.mjs');
 const records=[],owner=fixture();owner.beginTerminal();
 class Observer{constructor(callback){this.callback=callback;}observe(){}takeRecords(){return records.splice(0)}disconnect(){}}
 const document={fonts:{size:0}},element={isConnected:true,contentWindow:{document,frames:[]}};
 const fence=createCommittedDOMFence({frames:[element],owner,MutationObserver:Observer,documentPrototype:{},styleSheetPrototype:{}});
 records.push({type:'childList',addedNodes:[{nodeType:1,localName:'iframe',querySelectorAll:()=>[]}]});
 element.isConnected=false;fence.settle();owner.retire(true);
 await assert.rejects(owner.drain(),{code:'committed_transfer_pending'});
 assert.match(owner.snapshot().uncovered.join(),/resource\/style insertion/);
});
