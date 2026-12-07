import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {ResourceCache} from './cache.mjs';
import {closePublicProxy} from '../public-proxy.mjs';
import {createResourceProxy,resourceURL} from './proxy.mjs';

async function listen(handler){
 const server=http.createServer(handler);
 server.listen(0,'127.0.0.1');await once(server,'listening');
 return {server,url:'http://127.0.0.1:'+server.address().port,close:async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));}};
}
const session=(id,origins,publicWeb=false)=>({id,site:{origins,publicWeb},context:{cookies:async urls=>urls[0].includes('/private')?[{name:'fixture',value:id}]:[]},identity:{userAgent:'FixtureBrowser'},activeTab:{resourceScope:id+':tab',page:{url:()=>origins[0]+'/document'}}});
const extract=u=>new URL(u).pathname;
test('one session token: lazy resources, CSS redirects, scoped cookies and captured cache',async()=>{
 let upstream,edge,proxy;
 const counts=new Map();
 try{
  upstream=await listen((req,res)=>{
   counts.set(req.url,(counts.get(req.url)||0)+1);
   if(req.url==='/start.css')return res.writeHead(302,{Location:'/nested/main.css?theme=dark'}).end();
   if(req.url==='/nested/main.css?theme=dark')return res.writeHead(200,{'Content-Type':'text/css','Cache-Control':'max-age=60'}).end('.a{background:url(../picture.png?x=1#icon)}');
   if(req.url==='/picture.png?x=1')return res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'max-age=60'}).end('picture');
   if(req.url==='/private')return res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'no-store'}).end(req.headers.cookie||'missing');
   if(req.url==='/blocked.html')return res.writeHead(200,{'Content-Type':'text/html'}).end('<script>alert(1)</script>');
   return res.writeHead(404).end();
  });
  let handler;
  edge=await listen((q,s)=>{if(!handler(q,s,new URL(q.url,'http://localhost').pathname))s.writeHead(404).end()});
  const cache=new ResourceCache({origin:edge.url});
  proxy=createResourceProxy({origin:edge.url,cache});handler=proxy.handle;
  const a=session('a',[upstream.url]),b=session('b',[upstream.url]);
  const at=proxy.register(a),bt=proxy.register(b);
  const url=(token,path)=>resourceURL(edge.url,token,upstream.url+path);
  assert.notEqual(at,bt);
  assert.equal(new URL(url(at,'/start.css')).pathname.split('/')[2],new URL(url(at,'/picture.png?x=1')).pathname.split('/')[2]);
  let r=await fetch(url(at,'/start.css'));assert.equal(r.status,200);
  const css=await r.text();assert.ok(css.includes(url(at,'/picture.png?x=1')+'#icon'));
  assert.equal(r.headers.get('content-type'),'text/css; charset=utf-8');
  const etag=r.headers.get('etag');assert.ok(etag);
  r=await fetch(url(at,'/start.css'),{headers:{'If-None-Match':etag}});assert.equal(r.status,304);
  assert.equal(counts.get('/start.css'),1);
  r=await fetch(url(at,'/picture.png?x=1'));assert.equal(await r.text(),'picture');
  r=await fetch(url(at,'/picture.png?x=1'));assert.equal(await r.text(),'picture');
  assert.equal(counts.get('/picture.png?x=1'),1);
  r=await fetch(url(at,'/private'));assert.equal(await r.text(),'fixture=a');
  r=await fetch(url(bt,'/private'));assert.equal(await r.text(),'fixture=b');
  assert.equal(cache.stats().bytes>0,true);
  cache.put(a.activeTab.resourceScope,upstream.url+'/captured.png','image/png',Buffer.from('already captured'));
  r=await fetch(url(at,'/captured.png'));assert.equal(await r.text(),'already captured');
  assert.equal(counts.get('/captured.png'),undefined);
  r=await fetch(url(at,'/blocked.html'));assert.equal(r.status,415);
  r=await fetch(resourceURL(edge.url,at,'http://127.0.0.1:1/other'));assert.equal(r.status,403);
  r=await fetch(url(at,'/picture.png?x=1'),{method:'POST'});assert.equal(r.status,405);
  proxy.release(a);
  r=await fetch(url(at,'/picture.png?x=1'));assert.equal(r.status,404);
 }finally{await proxy?.close();await edge?.close();await upstream?.close();await closePublicProxy()}
});

test('Range and streaming: >8 MiB media, HEAD, 206, 416 and revocation',async()=>{
 let upstream,edge,proxy;
 const length=20*1024*1024,chunk=Buffer.alloc(64*1024,123);
 let sent=0;
 try{
  upstream=await listen((req,res)=>{
   let start=0,end=length-1;const range=req.headers.range;
   if(range){const m=/^bytes=(\d+)-(\d+)$/.exec(range);start=Number(m?.[1]);end=Math.min(Number(m?.[2]),length-1);if(!m||start>=length||start>end)return res.writeHead(416,{'Content-Range':'bytes */'+length}).end()}
   res.writeHead(range?206:200,{'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':end-start+1,...(range?{'Content-Range':'bytes '+start+'-'+end+'/'+length}:{})});
   if(req.method==='HEAD')return res.end();
   let remaining=end-start+1;
   const pump=()=>{while(remaining>0&&!res.destroyed){const n=Math.min(chunk.length,remaining);remaining-=n;sent+=n;if(!res.write(chunk.subarray(0,n)))return res.once('drain',pump)}if(!res.destroyed)res.end()};pump();
  });
  let handler;edge=await listen((q,s)=>{if(!handler(q,s,new URL(q.url,'http://localhost').pathname))s.writeHead(404).end()});
  const cache=new ResourceCache({origin:edge.url});
  proxy=createResourceProxy({origin:edge.url,cache});handler=proxy.handle;
  const s=session('media',[upstream.url]),token=proxy.register(s),url=resourceURL(edge.url,token,upstream.url+'/video.mp4');
  let r=await fetch(url,{method:'HEAD'});assert.equal(r.status,200);assert.equal(Number(r.headers.get('content-length')),length);assert.equal(sent,0);
  r=await fetch(url,{headers:{Range:'bytes=1000-1999'}});assert.equal(r.status,206);assert.equal(r.headers.get('content-range'),'bytes 1000-1999/'+length);assert.equal((await r.arrayBuffer()).byteLength,1000);
  r=await fetch(url,{headers:{Range:'bytes='+length+'-'+(length+10)}});assert.equal(r.status,416);assert.equal(r.headers.get('content-range'),'bytes */'+length);
  r=await fetch(url);assert.equal(r.status,200);let n=0;for await(const part of r.body)n+=part.length;assert.equal(n,length);
  assert.equal(cache.stats().bytes,0,'video must not fill byte cache');
  proxy.release(s);
  assert.equal((await fetch(url)).status,404);
 }finally{await proxy?.close();await edge?.close();await upstream?.close();await closePublicProxy()}
});

test('public sessions use existing browser proxy and cannot reach loopback',async()=>{
 let upstream,edge,proxy,requests=0;
 try{
  upstream=await listen((q,s)=>{requests++;s.writeHead(200,{'Content-Type':'image/png'}).end('unexpected')});
  let handler;edge=await listen((q,s)=>{if(!handler(q,s,new URL(q.url,'http://localhost').pathname))s.writeHead(404).end()});
  proxy=createResourceProxy({origin:edge.url,cache:new ResourceCache({origin:edge.url})});handler=proxy.handle;
  const t=proxy.register(session('public',[upstream.url],true));
  const r=await fetch(resourceURL(edge.url,t,upstream.url+'/protected.png'));assert.ok([403,502].includes(r.status));assert.equal(requests,0);
 }finally{await proxy?.close();await edge?.close();await upstream?.close();await closePublicProxy()}
});

test('cancelled media requests and closed sessions stop the upstream stream',async()=>{
 let upstream,edge,proxy,closed=0;
 try{
  upstream=await listen((req,res)=>{
   res.writeHead(200,{'Content-Type':'video/mp4'});
   const timer=setInterval(()=>{if(!res.destroyed)res.write(Buffer.alloc(1024,5))},10);
   res.once('close',()=>{clearInterval(timer);closed++});
  });
  let handler;edge=await listen((q,s)=>{if(!handler(q,s,new URL(q.url,'http://localhost').pathname))s.writeHead(404).end()});
  proxy=createResourceProxy({origin:edge.url,cache:new ResourceCache({origin:edge.url})});handler=proxy.handle;
  const s=session('cancel',[upstream.url]),token=proxy.register(s);
  const url=resourceURL(edge.url,token,upstream.url+'/slow.mp4');
  const controller=new AbortController();
  const first=await fetch(url,{signal:controller.signal});
  assert.equal((await first.body.getReader().read()).done,false);
  controller.abort();
  for(let i=0;i<100&&closed<1;i++)await delay(20);
  assert.equal(closed,1,'upstream must close after client cancellation');
  const second=await fetch(url);assert.equal(second.status,200);
  const reader=second.body.getReader();await reader.read();
  proxy.release(s);
  await assert.rejects(reader.read());
  for(let i=0;i<100&&closed<2;i++)await delay(20);
  assert.equal(closed,2,'upstream must close after session closes');
 }finally{await proxy?.close();await edge?.close();await upstream?.close()}
});
