import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('./widget.js',import.meta.url),'utf8');
const start=source.indexOf('  const mediaEventNames='),end=source.indexOf('  function rootPoint(',start);
assert.ok(start>0&&end>start,'original widget media section is present');

function fixture(){
  let now=1000,nextTimer=0,readonly=false;
  const calls=[],errors=[],timers=new Map();
  const v={tagName:'VIDEO',isConnected:true,currentSrc:'https://assets.test/p/cap/movie.mp4',
    readyState:4,error:null,paused:true,currentTime:.224016,playbackRate:1,volume:1,muted:false};
  const mediaStates=new WeakMap();
  const context={nativeMedia:true,mediaOrigin:'https://assets.test',mediaStates,
    player:{getMirror:()=>({getId:el=>el===v?7:-1,getNode:id=>id===7?v:null,getMeta:()=>({attributes:{}})})},
    generation:1,session:'s',activeTab:'t',disposed:false,pixelMode:false,
    document:{body:{hasAttribute:()=>readonly}},performance:{now:()=>now},URL,
    setTimeout(fn,ms){const id=++nextTimer;timers.set(id,{fn,at:now+ms});return id},
    clearTimeout(id){timers.delete(id)},schedulePixelRefresh(){},fail(e){errors.push(e.message)},
    call(name,args){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});calls.push({name,args,resolve,reject});return promise}
  };
  const api=runInNewContext('(()=>{'+source.slice(start,end)+';return {mediaEventNames,mediaReport,onNativeMedia,remoteMediaEvent}})()',context);
  const event=type=>api.onNativeMedia({type,target:v});
  const cast=(time,type=2)=>{v.currentTime=time;api.remoteMediaEvent({type:3,data:{source:7,id:7,type,currentTime:time,playbackRate:1,volume:1,muted:false}});event('seeking');event('seeked')};
  const seek=time=>{v.currentTime=time;v.readyState=1;event('seeking')};
  const ack=(c,time=c.args.media_time)=>c.resolve({structuredContent:{native:true,paused:true,currentTime:time,playbackRate:1,volume:1,muted:false}});
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  async function ready(){api.mediaReport(v);ack(calls[0],v.currentTime);await flush();assert.equal(mediaStates.get(v).ready,true);calls.length=0}
  function advance(ms){now+=ms;for(const [id,t] of [...timers])if(t.at<=now){timers.delete(id);t.fn()}}
  return {api,v,calls,errors,timers,mediaStates,event,cast,seek,ack,flush,ready,advance,readOnly:value=>{readonly=value}};
}

test('local seek survives old replay before and after ACK without duplicate RPCs',async()=>{
  const f=fixture();await f.ready();
  // A real user may seek immediately after the source pause arrives.
  f.cast(.224016,1);
  f.seek(2.2);
  assert.equal(f.calls.length,1,'seeking must send intent before decoding reaches seeked');
  assert.equal(f.calls[0].args.media_time,2.2);
  f.cast(.224016,1);
  assert.equal(f.v.currentTime,2.2,'old cast must not overwrite the pending local position');
  f.ack(f.calls[0]);await f.flush();
  f.cast(.224016,1);
  assert.equal(f.v.currentTime,2.2,'ACK alone cannot release older queued casts');
  f.cast(2.2);
  assert.equal(f.calls.length,1,'restoration seeking/seeked must not feed back');
  assert.equal(f.timers.size,0,'matching receipt and seek cast retire the intent');
  f.cast(5);
  assert.equal(f.v.currentTime,5,'later authoritative seeking remains functional');
  assert.equal(f.calls.length,1);
});

test('readiness scan records a local seek before its queued native event',async()=>{
  const f=fixture();await f.ready();f.cast(.224016,1);
  // currentTime changes synchronously, but seeking is a queued browser event.
  // A normal bind/animation-frame scan can see HAVE_METADATA before that event.
  f.v.currentTime=2.2;f.v.readyState=1;f.v.seeking=true;
  f.api.mediaReport(f.v);
  assert.equal(f.calls.length,1,'scan must capture the visible local seek before replay can overwrite it');
  assert.equal(f.calls[0].args.media_time,2.2);
  f.cast(.224016,1);
  assert.equal(f.v.currentTime,2.2,'old cast cannot erase intent before native seeking dispatch');
  f.event('seeking');f.event('seeked');
  assert.equal(f.calls.length,1,'queued native events must not duplicate the captured seek');
  f.ack(f.calls[0]);await f.flush();f.cast(2.2);
  assert.equal(f.timers.size,0);
  assert.equal(f.calls.length,1);
});

test('repeated readiness scans do not resend a seek while decoding is stalled',async()=>{
  const f=fixture();await f.ready();f.v.paused=false;f.cast(.224016,0);
  f.v.currentTime=2.2;f.v.readyState=1;f.v.seeking=true;f.api.mediaReport(f.v);
  assert.equal(f.calls.length,1);
  f.advance(2000);f.api.mediaReport(f.v);
  assert.equal(f.calls.length,1,'unchanged seek position is not a second local action');
  f.v.currentTime=5.5;f.api.mediaReport(f.v);
  assert.equal(f.calls.length,2,'a newer local seek still replaces pending intent');
  assert.equal(f.calls[1].args.media_time,5.5);
});

test('readiness scan does not send playback drift or read-only seek intent',async()=>{
  const f=fixture();await f.ready();
  f.v.currentTime=2.2;f.v.readyState=1;f.v.seeking=false;f.api.mediaReport(f.v);
  assert.equal(f.calls.length,0,'only active native seeking is captured');
  f.readOnly(true);f.v.seeking=true;f.api.mediaReport(f.v);
  assert.equal(f.calls.length,0,'watch-only viewer cannot send actions from a scan');
});

test('older seek ACK and casts cannot release a newer intent',async()=>{
  const f=fixture();await f.ready();
  f.seek(2.2);f.seek(5.5);
  assert.equal(f.calls.length,2);
  f.ack(f.calls[0]);await f.flush();f.cast(2.2);
  assert.equal(f.v.currentTime,5.5);
  f.cast(5.5,4);
  f.ack(f.calls[1]);await f.flush();
  f.cast(.224016,1);
  assert.equal(f.v.currentTime,5.5,'an unrelated volume cast cannot confirm a seek');
  f.cast(5.5);f.cast(7);
  assert.equal(f.v.currentTime,7);
  assert.equal(f.calls.length,2);
  assert.equal(f.timers.size,0);
});

test('rejected and lost seek replies release bounded intent and restore authoritative state',async()=>{
  for(const lost of [false,true]){
    const f=fixture();await f.ready();f.seek(2.2);f.cast(.224016,1);
    assert.equal(f.v.currentTime,2.2);
    if(lost)f.advance(20001);else f.calls[0].reject(new Error('seek rejected'));
    await f.flush();
    assert.equal(f.v.currentTime,.224016,'failed intent must not pin the viewer forever');
    assert.equal(f.timers.size,0);
    assert.equal(f.errors.length,1);
    f.event('seeking');f.event('seeked');
    assert.equal(f.calls.length,1,'recovery does not echo as another request');
    f.ack(f.calls[0]);await f.flush();f.cast(6);
    assert.equal(f.v.currentTime,6,'late ACK cannot revive a retired intent');
  }
});

test('replaced media source fences the old seek timeout and receipt',async()=>{
  const f=fixture();await f.ready();f.seek(2.2);assert.equal(f.calls.length,1);
  f.v.currentSrc='https://assets.test/p/cap/next.mp4';f.v.currentTime=0;f.v.readyState=0;f.api.mediaReport(f.v);
  f.advance(20001);f.ack(f.calls[0]);await f.flush();
  assert.equal(f.v.currentTime,0);
  assert.deepEqual(f.errors,[]);
  assert.equal(f.timers.size,0);
});

test('delayed seek ACK preserves the newer playing position and does not echo it',async()=>{
  const f=fixture();await f.ready();f.v.paused=false;f.cast(.224016,0);
  f.seek(2.2);assert.equal(f.calls.length,1);
  f.advance(2000);f.cast(.224016,0);
  assert.equal(f.v.currentTime,4.2);
  f.ack(f.calls[0]);await f.flush();
  f.event('seeking');f.event('seeked');
  assert.equal(f.v.currentTime,4.2);
  assert.equal(f.calls.length,1,'an old ACK must not turn elapsed playback into another seek');
});

test('server-clamped seek receipt reconciles the already-replayed local position',async()=>{
  const f=fixture();await f.ready();f.seek(25);
  assert.equal(f.calls.length,1);
  f.cast(16);
  assert.equal(f.v.currentTime,25,'unacknowledged differing state remains pending');
  f.ack(f.calls[0],16);await f.flush();
  assert.equal(f.v.currentTime,16,'clamped authoritative receipt must replace the optimistic time');
  f.event('seeking');f.event('seeked');
  assert.equal(f.calls.length,1);
  assert.equal(f.timers.size,0);
});

test('seek confirmation survives a newer authoritative seek before the ACK',async()=>{
  const f=fixture();await f.ready();f.seek(2.2);
  f.cast(2.2);f.cast(5.5);
  assert.equal(f.v.currentTime,2.2,'local intent remains pending until its receipt');
  f.ack(f.calls[0]);await f.flush();
  assert.equal(f.timers.size,0,'later casts must not erase the matching confirmation');
  assert.equal(f.v.currentTime,5.5,'release applies the newest authoritative state');
  f.event('seeking');f.event('seeked');
  assert.equal(f.calls.length,1);
});
