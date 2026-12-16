import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('only microphone requests signal a move to the user device',async()=>{
 const calls=[];
 const realm={navigator:{mediaDevices:{getUserMedia:async opts=>opts}},__domBrowserDevice:value=>calls.push(value)};
 vm.runInNewContext(readFileSync(new URL('./response-drain.js',import.meta.url),'utf8'),realm);
 for(const audio of [false,true,{echoCancellation:true}]){
  const opts={audio};assert.equal(await realm.navigator.mediaDevices.getUserMedia(opts),opts);
 }
 assert.deepEqual(calls,['microphone','microphone']);
});
test('an ignored tracking image fetched on a call page is consumed without disturbing its caller',async()=>{
 const response=new Response('GIF',{headers:{'content-type':'image/gif'}});
 let consumed=false;
 response.clone=()=>({body:{getReader:()=>({read:async()=>{consumed=true;return {done:true}}})}});
 const realm={fetch:async()=>response};vm.runInNewContext(readFileSync(new URL('./response-drain.js',import.meta.url),'utf8'),realm);
 assert.equal(await realm.fetch('/image'),response);
 assert.equal(consumed,true);
 assert.equal(await response.text(),'GIF');
});
test('small JSON reads and writes finish even when the caller ignores the body', async () => {
 const source=readFileSync(new URL('./response-drain.js',import.meta.url),'utf8');
 for(const [method,type,size,expected] of [['POST','application/json',2,1],['GET','application/json',2,1],['GET','application/json',null,1],['GET','text/event-stream',2,0],['GET','application/json',1000000,0],['POST','text/event-stream',2,0],['POST','application/json',1000000,0]]){
  let copies=0;
  const response=new Response('{}',{headers:{'content-type':type,...(size===null?{}:{'content-length':String(size)})}});
  const clone=response.clone.bind(response);
  response.clone=()=>{copies++;return clone()};
  const realm={fetch:async()=>response};vm.runInNewContext(source,realm);
  assert.equal(await realm.fetch('/',{method}),response);
  assert.equal(copies,expected);
  assert.deepEqual(await response.json(),{});
 }
});
