import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {waitForDrain} from './stream-drain.mjs';
import {compactEvent,readEvent,appendHistory,resetHistory} from './mirror-history.mjs';
import {mirrorIdentity,sameMirror} from './mirror-dedup.mjs';

test('drain never accumulates losing close/error listeners',async()=>{
  const stream=new EventEmitter();stream.writableNeedDrain=true;
  const signal=new AbortController().signal;
  for(let i=0;i<10000;i++){
    const p=waitForDrain(stream,signal);stream.emit('drain');await p;
  }
  for(const event of ['drain','close','error'])assert.equal(stream.listenerCount(event),0);
});
test('drain handles abort, close, error, and already drained',async()=>{
  const s=new EventEmitter();s.writableNeedDrain=true;
  const ctl=new AbortController(),p=waitForDrain(s,ctl.signal);ctl.abort();await p;
  assert.equal(s.listenerCount('close'),0);
  const q=waitForDrain(s);s.emit('close');await q;
  const r=waitForDrain(s);s.emit('error',Error('broken'));await assert.rejects(r,/broken/);
  s.writableNeedDrain=false;await waitForDrain(s);assert.equal(s.listenerCount('drain'),0);
});
test('compact history round-trips small, unicode and large events; buffer backing is exact',()=>{
  for(const event of [{type:4,data:{href:'https://example.test/'}},{type:3,data:{text:'Привет 🌎'.repeat(1000)}}]){
    const entry=compactEvent(event);assert.deepEqual(readEvent(entry),event);
    assert.equal(entry.data.buffer.byteLength,entry.data.length);
    assert.equal(entry.bytes,Buffer.byteLength(JSON.stringify(event)));
    if(entry.bytes>4096){assert.equal(entry.gzip,true);assert.ok(entry.data.length<entry.bytes);}
  }
  assert.equal(compactEvent({x:'abc'},2),null);
});
test('history is capped while waiting for a replacement snapshot and recovers after reset',()=>{
  const session={events:[],bytes:0,sequence:0};
  const e={text:'x'.repeat(50)};
  const limits={eventLimit:100,historyLimit:120};
  assert.ok(appendHistory(session,e,limits));assert.ok(appendHistory(session,e,limits));assert.ok(appendHistory(session,e,limits));
  assert.equal(appendHistory(session,e,limits),false);
  assert.equal(session.oversize,true);assert.equal(session.events.length,0);assert.equal(session.historyOverflow,true);
  resetHistory(session);session.oversize=false;assert.ok(appendHistory(session,e,limits));
  assert.equal(session.sequence,4);assert.deepEqual(readEvent(session.events[0]),e);
});
test('mirror dedup detects metadata, rrweb cursor, reset and JPEG changes',()=>{
  const frame={session_id:'a',generation:1,cursor:4,events:[{type:3}],reset:false,pixels:{regions:[{x:1,jpeg:'abc'}]}};
  const key=mirrorIdentity(frame);
  assert.ok(sameMirror(key,mirrorIdentity(structuredClone(frame))));
  for(const update of [{cursor:5},{generation:2},{reset:true},{events:[]},{pixels:{regions:[{x:1,jpeg:'def'}]}},{pixels:{regions:[{x:2,jpeg:'abc'}]}}]){
    assert.equal(sameMirror(key,mirrorIdentity({...frame,...update})),false);
  }
});
