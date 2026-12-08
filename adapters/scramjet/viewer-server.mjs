// Private client-first viewer. Upstream traffic uses the engine's existing
// public network policy, and the active Scramjet site has its own origin.
import http from 'node:http';
import {readFile,mkdir,chmod,unlink} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {publicProxy,closePublicProxy,parseWebURL,resolvePublic} from '../../engine/public-proxy.mjs';
import {createLiveView} from '../../engine/live-view.mjs';
import {buildClientViewer} from '../../engine/viewer-bundle.mjs';
import {serveResource} from '../../engine/resources/runtime.mjs';
import {open,act,shutdown} from '../../engine/browser.mjs';
import {saveProfile} from '../../engine/profile-store.mjs';
import {toStorageState} from './handoff.mjs';
const {fetch:upstreamFetch,ProxyAgent}=createRequire(new URL('../../engine/package.json',import.meta.url))('undici');

const base=process.env.CLIENT_FIRST_ORIGIN;
const mirror=process.env.CLIENT_FIRST_MIRROR_ORIGIN;
if(!base||!mirror||base===mirror)throw Error('Separate client and mirror origins are required');
const clientHost=new URL(base).host,mirrorHost=new URL(mirror).host;
const port=Number(process.env.PORT||37865),controlPath=process.env.CLIENT_FIRST_SOCKET||'/run/dombrowser-client-first/control.sock';
const owner=randomBytes(32).toString('hex');
const handoffEnabled=process.env.CLIENT_FIRST_HANDOFF==='1';
const live=createLiveView({secret:randomBytes(32).toString('hex'),owner,publicBase:mirror});
const sessions=new Map(),lifetime=12*60*60*1000,maxSessions=4;
const root=new URL('.',import.meta.url);
const assets=new Map([
 ['/viewer.js',['viewer.js','text/javascript; charset=utf-8']],
 ['/sw.js',['sw.js','text/javascript; charset=utf-8']],
 ['/scramjet/scramjet.js',['node_modules/@mercuryworkshop/scramjet/dist/scramjet.js','text/javascript']],
 ['/scramjet/scramjet.wasm',['node_modules/@mercuryworkshop/scramjet/dist/scramjet.wasm','application/wasm']],
 ...['api','sw','inject'].map(k=>['/controller/controller.'+k+'.js',['node_modules/@mercuryworkshop/scramjet-controller/dist/controller.'+k+'.js','text/javascript']])
]);
const staticHeaders={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'};
const json=(res,status,value)=>{res.writeHead(status,{...staticHeaders,'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value))};
function webURL(raw){
 const url=parseWebURL(raw);
 if(!['http:','https:'].includes(url.protocol))throw Error('HTTP(S) URL required');
 return url;
}
async function body(req,limit=8*1024*1024){
 const chunks=[];let size=0;
 for await(const c of req){size+=c.length;if(size>limit)throw Error('Request too large');chunks.push(c)}
 const data=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');
 if(!data||typeof data!=='object'||Array.isArray(data))throw Error('Invalid request');
 return data;
}
let dispatcher;
async function egress(){return dispatcher??=new ProxyAgent({uri:(await publicProxy()).url,connections:8})}
function auth(req){
 const token=/^Client ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization||'')?.[1];
 const s=token&&sessions.get(token);
 if(!s||s.expires<=Date.now())return null;
 return s;
}
function sweep(){
 for(const [key,s] of sessions)if(s.expires<=Date.now()&&!s.inFlight&&!s.handoff)sessions.delete(key);
}
const timer=setInterval(sweep,60_000);timer.unref();
const excluded=new Set(['host','connection','proxy-connection','proxy-authorization','transfer-encoding','content-length','content-encoding','accept-encoding','upgrade','te','trailer','keep-alive']);
async function transport(req,res,s){
 if(s.phase!=='client')return json(res,409,{error:'Browser ownership was transferred'});
 if(s.inFlight>=48)return json(res,429,{error:'Too many requests'});
 s.inFlight++;
 const ctl=new AbortController(),timeout=setTimeout(()=>ctl.abort(),60_000);
 let write=false;
 res.once('close',()=>ctl.abort());
 try{
  const a=await body(req);
  if(!['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'].includes(a.method))return json(res,405,{error:'Method not supported'});
  if(s.phase!=='client')return json(res,409,{error:'Browser ownership was transferred'});
  write=!['GET','HEAD','OPTIONS'].includes(a.method);
  if(write)s.writes++;else s.reads.add(ctl);
  const url=webURL(a.url);
  // PublicProxy performs the authoritative resolution and address validation.
  const headers=new Headers();
  for(const [k,v] of a.headers||[])if(!excluded.has(String(k).toLowerCase()))headers.append(k,v);
  headers.set('accept-encoding','identity');
  const data=a.body==null||['GET','HEAD'].includes(a.method)?undefined:Buffer.from(a.body,'base64');
  const response=await upstreamFetch(url,{method:a.method,headers,body:data,redirect:'manual',dispatcher:await egress(),signal:ctl.signal});
  if(process.env.CLIENT_FIRST_DEBUG==='1')console.log(JSON.stringify({upstream:url.hostname,status:response.status,mime:response.headers.get('content-type')}));
  const outgoing=[...response.headers].filter(([k])=>!['set-cookie','content-encoding','content-length','transfer-encoding','connection','keep-alive'].includes(k));
  for(const value of response.headers.getSetCookie())outgoing.push(['set-cookie',value]);
  const meta=Buffer.from(JSON.stringify({status:response.status,statusText:response.statusText,headers:outgoing})).toString('base64');
  if(meta.length>24000){await response.body?.cancel();return json(res,502,{error:'Upstream headers too large'})}
  res.writeHead(200,{...staticHeaders,'Content-Type':'application/octet-stream','X-DB-Response':meta,'X-Accel-Buffering':'no'});
  if(!response.body){res.end();return}
  await pipeline(Readable.fromWeb(response.body),res,{signal:ctl.signal});
 }catch(e){if(!res.headersSent&&!res.destroyed)json(res,502,{error:'Upstream request failed'});else if(!res.destroyed)res.destroy()}
 finally{clearTimeout(timeout);s.inFlight--;if(write)s.writes--;else s.reads.delete(ctl)}
}
async function handoff(req,res,s){
 if(!handoffEnabled)return json(res,503,{error:'Server handoff is not enabled yet'});
 if(s.phase!=='client'||s.writes)return json(res,409,{error:'Client still has active writes'});
 s.phase='transferring';s.handoff=true;
 for(const ctl of s.reads)ctl.abort();
 try{
  const state=await body(req);
  const url=webURL(state.url);await resolvePublic(url.hostname);
  const mode=state.mode||'dom';if(!['dom','pixels'].includes(mode))throw Error('Invalid display mode');
  const profile='client-'+randomBytes(12).toString('hex');
  const storageState=toStorageState(state,url.origin);
  saveProfile(owner,profile,'public',{storageState,tabs:[url.href],active:0});
  let opened;
  for(let attempt=0;attempt<2;attempt++){
   try{opened=await open(owner,{url:url.href,profile});break}
   catch(e){if(attempt||!/Timeout.*exceeded/i.test(e.message))throw e}
  }
  if(mode==='pixels')await act(owner,{session_id:opened.session_id,action:'display',value:'pixels'});
  s.phase='transferred';s.viewerURL=live.link(opened.session_id);
  return json(res,200,{viewer_url:s.viewerURL});
 }catch(e){s.phase='failed';if(process.env.CLIENT_FIRST_DEBUG==='1')console.log('handoff failed:',String(e.message).slice(0,200));return json(res,502,{error:'Server browser handoff failed'})}
 finally{s.handoff=false}
}
const server=http.createServer({maxHeaderSize:32768},async(req,res)=>{
 try{
  const path=new URL(req.url,'http://127.0.0.1').pathname,host=req.headers.host;
  if(host===mirrorHost){
   if(serveResource(req,res,path))return;
   if(await live.handle(req,res,path))return;
   return json(res,404,{error:'Unknown mirror route'});
  }
  if(host!==clientHost)return json(res,404,{error:'Unknown host'});
  if(req.method==='GET'&&path==='/'){
   res.writeHead(200,{...staticHeaders,'Content-Type':'text/html; charset=utf-8','X-Frame-Options':'SAMEORIGIN'});
   return res.end(buildClientViewer());
  }
  if(req.method==='GET'&&assets.has(path)){
   const [file,mime]=assets.get(path);
   res.writeHead(200,{...staticHeaders,'Content-Type':mime,...(path==='/'?{'X-Frame-Options':'SAMEORIGIN'}:{})});
   return res.end(await readFile(new URL(file,root)));
  }
  if(req.method!=='POST'||!['/hello','/transport','/handoff'].includes(path))return json(res,404,{error:'Unknown client route'});
  const s=auth(req);if(!s)return json(res,401,{error:'Client link expired or invalid'});
  const instance=req.headers['x-client-instance'];
  if(typeof instance!=='string'||!/^[a-f0-9-]{36}$/.test(instance))return json(res,400,{error:'Invalid client instance'});
  if(path==='/hello'){
   if(s.phase==='transferred')return json(res,409,{error:'This link was already handed to the server'});
   if(s.inFlight||s.handoff)return json(res,409,{error:'Previous client is still busy'});
   s.phase='client';s.instance=instance;
   return json(res,200,{url:s.url,handoff:handoffEnabled});
  }
  if(s.instance!==instance)return json(res,409,{error:'A newer client opened this link'});
  if(path==='/transport')return transport(req,res,s);
  return handoff(req,res,s);
 }catch(e){if(!res.headersSent)json(res,500,{error:'Client viewer failed'});else res.end()}
});
const control=http.createServer(async(req,res)=>{
 try{
  if(req.method!=='POST'||req.url!=='/new')return json(res,404,{error:'Unknown control route'});
  sweep();if(sessions.size>=maxSessions)return json(res,409,{error:'Client viewer session capacity reached'});
  const {url:raw}=await body(req,8192),url=webURL(raw||'https://pikabu.ru/');
  await resolvePublic(url.hostname);
  const token=randomBytes(32).toString('base64url');
  sessions.set(token,{url:url.href,phase:'new',expires:Date.now()+lifetime,inFlight:0,writes:0,reads:new Set()});
  json(res,200,{url:base+'/#'+token,expires_in:lifetime/1000});
 }catch(e){json(res,400,{error:'Cannot open this URL'})}
});
await mkdir(new URL('.', 'file://'+controlPath).pathname,{recursive:true,mode:0o700});
await unlink(controlPath).catch(e=>{if(e.code!=='ENOENT')throw e});
await new Promise((resolve,reject)=>control.once('error',reject).listen(controlPath,resolve));
await chmod(controlPath,0o600);
await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
console.log('Client-first viewer listening on loopback; separate mirror origin configured');
let stopping=false;
async function stop(){
 if(stopping)return;stopping=true;clearInterval(timer);control.close();server.close();server.closeAllConnections();
 await dispatcher?.destroy();await shutdown();await closePublicProxy();await unlink(controlPath).catch(()=>{});
}
for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>void stop().finally(()=>process.exit(0)));
