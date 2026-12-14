import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const source=await readFile(new URL('sw.js',import.meta.url),'utf8');
function harness({ready=false,revive=true}={}){
 const listeners=new Map();let now=0,messages=0,handled,prefix;
 const client={postMessage(value){assert.deepEqual(JSON.parse(JSON.stringify(value)),{dombrowserControllerRevive:{prefix}});messages++;if(revive)ready=true}};
 const self={clients:{claim:async()=>{},matchAll:async()=>[client]},skipWaiting:()=>{},addEventListener:(name,fn)=>listeners.set(name,fn)};
 const controller={shouldRoute:()=>ready,route:async()=>new Response('proxied',{status:200})};
 vm.runInNewContext(source,{self,clients:self.clients,$scramjetController:controller,importScripts:()=>{},URL,Response,Date:{now:()=>now},setTimeout:fn=>{now+=50;queueMicrotask(fn)},clearTimeout:()=>{},console});
 return {fetch(path){prefix=path.match(/^\/~\/sj\/[^/]+\//)?.[0]||path;const event={request:{url:'https://client.test'+path},respondWith:p=>{handled=Promise.resolve(p)}};listeners.get('fetch')(event);return handled;},messages:()=>messages};
}
test('a resumed service worker recovers its controller before routing a website',async()=>{
 const h=harness();const responsePromise=h.fetch('/~/sj/controller/frame/https%3A%2F%2Fexample.com%2F');
 assert.ok(responsePromise,'a proxy navigation must never fall through to the HTTP server');
 const response=await responsePromise;assert.equal(response.status,200);assert.equal(await response.text(),'proxied');assert.equal(h.messages(),1);
});
test('a stale proxy route fails visibly instead of passing to Unknown client route',async()=>{
 const h=harness({revive:false});const pending=h.fetch('/~/sj/missing/frame/https%3A%2F%2Fexample.com%2F');
 assert.ok(pending);const response=await pending;assert.equal(response.status,503);assert.match(await response.text(),/браузер|сесс|соедин/i);
});
test('ordinary application routes are not captured and warm controllers use the normal path',async()=>{
 const plain=harness();assert.equal(plain.fetch('/viewer.js'),undefined);
 const warm=harness({ready:true});const response=await warm.fetch('/~/sj/controller/frame/https%3A%2F%2Fexample.com%2F');assert.equal(response.status,200);assert.equal(warm.messages(),0);
});
