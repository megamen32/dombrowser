import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {attachCapture} from './capture.mjs';
import {ResourceCache} from './cache.mjs';
import {rewriteCss,rewriteMirrorEvents} from './rewrite.mjs';
import {resourceHandler} from './serve.mjs';

const origin='https://assets.example.test';
const base='https://site.test/a/main.css';
const scope='session-a:tab-a';
test('rewrites cross-origin CSS, imports, fonts, image-set and custom properties',()=>{
 const seen=[];
 const resolve=(url)=>{seen.push(url);return origin+'/r/'+seen.length};
 const css=rewriteCss('@import "../theme.css" screen;@font-face{font-family:T;src:url(../f.woff2)}.card{--bg:url(./x.png);background:image-set("a.webp" 1x,url(b.webp) 2x);mask:url(#icon)}',base,resolve);
 assert.deepEqual(seen,['https://site.test/theme.css','https://site.test/f.woff2','https://site.test/a/x.png','https://site.test/a/a.webp','https://site.test/a/b.webp']);
 assert.ok(!css.includes('../') && css.includes('#icon') && css.includes(origin+'/r/5'));
});
test('full and incremental rrweb snapshots preserve ids and rewrite resource attributes without mutating original',()=>{
 const input=[{type:2,data:{node:{type:0,childNodes:[{type:2,id:3,tagName:'link',attributes:{rel:'stylesheet',href:'https://cdn.test/main.css',integrity:'sha256-original'}},{type:2,id:4,tagName:'img',attributes:{src:'https://cdn.test/a.webp'}}]}}},{type:3,data:{source:0,attributes:[{id:4,attributes:{src:'https://cdn.test/b.webp'}}],adds:[]}}];
 const index=new Map(), resolve=url=>origin+'/r/'+encodeURIComponent(url);
 const output=rewriteMirrorEvents(input,{base:'https://site.test/',resolve,index});
 assert.equal(output[0].data.node.childNodes[0].attributes.href,resolve('https://cdn.test/main.css'));
 assert.equal(output[0].data.node.childNodes[0].attributes.integrity,undefined);
 assert.equal(output[1].data.attributes[0].attributes.src,resolve('https://cdn.test/b.webp'));
 assert.equal(output[0].data.node.childNodes[1].id,4);
 assert.equal(input[0].data.node.childNodes[0].attributes.href,'https://cdn.test/main.css');
});
test('session-bound opaque resources, dedup and memory budget, no active MIME',()=>{
 const cache=new ResourceCache({origin,maxBytes:8,maxScopeBytes:8,maxResourceBytes:8});
 const a=cache.reference(scope,'https://site.test/a.png');
 const b=cache.reference(scope,'https://site.test/b.png');
 const c=cache.reference('session-b:tab-a','https://site.test/a.png');
 assert.notEqual(a,c);
 assert.equal(cache.put(scope,'https://site.test/a.png','image/png',Buffer.from('abc')),true);
 assert.equal(cache.put(scope,'https://site.test/b.png','image/png',Buffer.from('abc')),true);
 assert.equal(cache.stats().bytes,3);
 assert.equal(cache.put(scope,'https://site.test/c.png','image/png',Buffer.alloc(7)),false);
 assert.equal(cache.put(scope,'https://site.test/x.svg','image/svg+xml',Buffer.from('<svg/>')),false);
 assert.equal(cache.put(scope,'https://site.test/x.js','text/javascript',Buffer.from('x')),false);
 assert.equal(cache.get(new URL(a).pathname.split('/').pop()).body.toString(),'abc');
 assert.equal(cache.get(new URL(c).pathname.split('/').pop()).body,null);
 cache.releaseScope(scope);
 assert.equal(cache.get(new URL(a).pathname.split('/').pop()),undefined);
 assert.equal(cache.stats().bytes,0);
});
test('HTTP resource origin serves only captured capability; pending, ETag and revocation',async()=>{
 const cache=new ResourceCache({origin});
 const url=cache.reference(scope,'https://site.test/a.css');
 const path=new URL(url).pathname;
 const handle=resourceHandler(cache);
 const server=http.createServer((req,res)=>{if(!handle(req,res,new URL(req.url,'http://localhost').pathname))res.writeHead(404).end()});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
 const root='http://127.0.0.1:'+server.address().port;
 let r=await fetch(root+path);assert.equal(r.status,503);assert.equal(r.headers.get('cache-control'),'no-store');
 assert.equal(cache.put(scope,'https://site.test/a.css','text/css',Buffer.from('.a{color:red}')),true);
 r=await fetch(root+path);assert.equal(r.status,200);assert.equal(r.headers.get('x-content-type-options'),'nosniff');assert.equal(r.headers.get('access-control-allow-origin'),'*');assert.match(await r.text(),/color:red/);
 const etag=r.headers.get('etag');assert.ok(etag);
 r=await fetch(root+path,{headers:{'If-None-Match':etag}});assert.equal(r.status,304);
 r=await fetch(root+'/r/https://example.com');assert.equal(r.status,404);
 r=await fetch(root+path,{method:'POST'});assert.equal(r.status,405);
 cache.releaseScope(scope);
 r=await fetch(root+path);assert.equal(r.status,404);
 }finally{await new Promise(r=>server.close(r))}
});

test('octet-stream font capture accepts only validated WOFF2 from a font request',async()=>{
 const cache=new ResourceCache({origin});
 const page=new EventEmitter();
 const capture=attachCapture(page,cache,scope);
 const font=Buffer.alloc(64);
 font.write('wOF2');font.writeUInt32BE(0x00010000,4);
 font.writeUInt32BE(font.length,8);font.writeUInt16BE(1,12);
 font.writeUInt32BE(128,16);font.writeUInt32BE(8,20);
 const send=(url,type,body)=>{
  const request={resourceType:()=>type,sizes:async()=>({responseBodySize:body.length}),redirectedFrom:()=>null};
  page.emit('response',{request:()=>request,headers:()=>({'content-type':'application/octet-stream','content-length':String(body.length)}),status:()=>200,finished:async()=>null,body:async()=>body,url:()=>url});
 };
 const good='https://cdn.test/valid.woff2',bad='https://cdn.test/bad.woff2',wrongType='https://cdn.test/not-a-font';
 try{
  send(good,'font',font);
  send(bad,'font',Buffer.from('<script>alert(1)</script>'));
  send(wrongType,'image',font);
  const malformed=Buffer.from(font);malformed.writeUInt32BE(9999,8);
  send('https://cdn.test/truncated.woff2','font',malformed);
  await capture.waitIdle(1000);
  const entry=url=>cache.get(new URL(cache.reference(scope,url)).pathname.split('/').pop());
  assert.equal(entry(good).mime,'font/woff2');
  assert.deepEqual(entry(good).body,font);
  assert.equal(entry(bad).body,null);
  assert.equal(entry(wrongType).body,null);
  assert.equal(entry('https://cdn.test/truncated.woff2').body,null);
  assert.equal(capture.stats.captured,1);
 }finally{capture.close()}
});
