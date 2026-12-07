// Loopback-only, fixed synthetic upstream. This is NOT an internet proxy.
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
const dir=new URL('.',import.meta.url);
const assets=new Map([
 ['/scramjet/scramjet.js',['node_modules/@mercuryworkshop/scramjet/dist/scramjet.js','text/javascript']],
 ['/scramjet/scramjet.wasm',['node_modules/@mercuryworkshop/scramjet/dist/scramjet.wasm','application/wasm']],
 ...['api','sw','inject'].map(k=>['/controller/controller.'+k+'.js',['node_modules/@mercuryworkshop/scramjet-controller/dist/controller.'+k+'.js','text/javascript']]),
 ['/client.js',['client.js','text/javascript']],['/sw.js',['sw.js','text/javascript']]
]);
async function listen(handler){
 const server=http.createServer((q,s)=>Promise.resolve(handler(q,s)).catch(()=>{if(!s.headersSent)s.writeHead(500);s.end('Fixture failure')}));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 return {server,url:'http://127.0.0.1:'+server.address().port,close:async()=>{server.closeAllConnections();await new Promise(r=>server.close(r))}};
}
async function jsonBody(req){const chunks=[];let n=0;for await(const c of req){n+=c.length;if(n>262144)throw Error('Fixture request too large');chunks.push(c)}return JSON.parse(Buffer.concat(chunks).toString('utf8'))}
export async function createFixture(){
 const stats={commits:0,requests:0,transport:0};
 const upstream=await listen((q,s)=>{
  stats.requests++;
  if(q.url==='/commit'&&q.method==='POST'){
   stats.commits++;
   return s.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'fixture_commit=committed; Path=/; HttpOnly; SameSite=Lax'}).end('{"ok":true}');
  }
  if(q.url!=='/'||q.method!=='GET')return s.writeHead(404).end();
  const committed=(q.headers.cookie||'').includes('fixture_commit=committed');
  s.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(`<!doctype html><h1>Client-first fixture</h1><p id="cookie">${committed?'committed':'not committed'}</p><button id="local">Local menu</button><output id="menu">closed</output><button id="commit">Commit once</button><output id="result"></output><script>
   document.querySelector('#local').onclick=()=>{const t=performance.now();const el=document.querySelector('#menu');el.textContent='open';localStorage.setItem('menu','open');el.dataset.handlerMs=String(performance.now()-t)};
   document.querySelector('#commit').onclick=async()=>{const r=await fetch('/commit',{method:'POST'});if(r.ok){localStorage.setItem('saved','yes');document.querySelector('#result').textContent='saved'}};
   document.querySelector('#menu').textContent=localStorage.getItem('menu')||'closed';
  </script>`);
 });
 const viewer=await listen(async(q,s)=>{
  if(q.url==='/')return s.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Referrer-Policy':'no-referrer'}).end('<!doctype html><p id="status">Starting</p><iframe id="page" style="width:800px;height:500px"></iframe><script src="/scramjet/scramjet.js"></script><script src="/controller/controller.api.js"></script><script src="/client.js"></script>');
  if(q.url==='/config')return s.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({origin:upstream.url}));
  if(q.url==='/transport'&&q.method==='POST'){
   const a=await jsonBody(q),url=new URL(a.url);
   if(url.origin!==upstream.url||!['/','/commit'].includes(url.pathname)||!['GET','POST','HEAD'].includes(a.method))return s.writeHead(403).end();
   stats.transport++;
   const headers=new Headers(a.headers||[]);
   for(const h of ['host','connection','content-length','transfer-encoding','proxy-authorization','accept-encoding'])headers.delete(h);
   const response=await fetch(url,{method:a.method,headers,body:a.body===null?undefined:Buffer.from(a.body,'base64'),redirect:'manual',signal:AbortSignal.timeout(10000)});
   const data=Buffer.from(await response.arrayBuffer());
   if(data.length>262144)return s.writeHead(413).end();
   const outgoing=[...response.headers].filter(([k])=>!['set-cookie','content-encoding','content-length','transfer-encoding'].includes(k));
   for(const value of response.headers.getSetCookie())outgoing.push(['set-cookie',value]);
   return s.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify({status:response.status,statusText:response.statusText,headers:outgoing,body:data.toString('base64')}));
  }
  const file=assets.get(q.url);
  if(file)return s.writeHead(200,{'Content-Type':file[1]}).end(await readFile(new URL(file[0],dir)));
  s.writeHead(404).end();
 });
 return {upstream,viewer,stats,close:async()=>{await viewer.close();await upstream.close()}};
}
