// Opt-in real-site acceptance test using the real MCP Apps viewer bundle and public assets origin.
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync} from 'node:fs';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {setTimeout as delay} from 'node:timers/promises';

const endpoint=process.env.DOM_MIRROR_SMOKE_MCP||'http://127.0.0.1:37864/mcp';
const target=process.env.DOM_MIRROR_SMOKE_URL||'https://pikabu.ru/';
const expectedOrigin=process.env.DOM_MIRROR_SMOKE_ORIGIN||'https://assets.dombrowser.bezrabotnyi.com';
const requireRoboto=/(^|\.)pikabu\.ru$/.test(new URL(target).hostname);
const ephemeral=process.env.DOM_MIRROR_SMOKE_EPHEMERAL==='1';
let token,child,dir;
if(!ephemeral){
 const credential=process.env.DOM_MIRROR_SECRET_FILE;
 if(!credential)throw Error('Provide the isolated canary credential file or enable ephemeral mode');
 token=readFileSync(credential,'utf8').trim();
}
const resourcePath=process.env.DOM_MIRROR_RESOURCE_PROXY_V2==='1'?'/p/':'/r/';
const redact=s=>String(s).replace(/\/p\/[A-Za-z0-9_-]{32}\/[A-Za-z0-9_-]+/g,'/p/<capability>').replace(/\/r\/[A-Za-z0-9_-]{32}/g,'/r/<capability>').slice(0,350);
let id=0,browser,host,sid;
const responses=new Map(),errors=[],calls=[];
const rpc=async(method,params)=>{
 const r=await fetch(endpoint,{method:'POST',headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params}),signal:AbortSignal.timeout(35000)});
 assert.equal(r.status,200);const j=await r.json();if(j.error)throw Error(j.error.message);return j.result;
};
const call=async(name,args)=>{
 const r=await rpc('tools/call',{name,arguments:args});
 if(r.isError)throw Error(r.content?.[0]?.text||name+' failed');
 if(name==='browser_snapshot'&&args.view==='dom')calls.push({fallback:!!r._meta?.mirror?.fallback,events:r._meta?.mirror?.events?.length||0,packed:!!r._meta?.mirror?.events_gz});
 return r;
};
try{
 if(ephemeral){
  const u=new URL(endpoint);
  if(u.hostname!=='127.0.0.1'||!u.port)throw Error('Ephemeral engine must listen on loopback');
  dir=await mkdtemp(join(tmpdir(),'dombrowser-live-smoke-'));
  const credential=join(dir,'mcp.token');
  token=randomBytes(32).toString('hex');
  await writeFile(credential,token,{mode:0o600});
  await mkdir(join(dir,'profiles'),{mode:0o700});
  child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url),env:{...process.env,PORT:u.port,DOM_MIRROR_SECRET_FILE:credential,DOM_MIRROR_PROFILE_DIR:join(dir,'profiles'),DOM_MIRROR_RESOURCE_ORIGIN:expectedOrigin},stdio:['ignore','ignore','pipe']});
  let stderr='';child.stderr.on('data',d=>{stderr=(stderr+d).slice(-2000)});
  let ready=false;
  for(let i=0;i<80;i++){
   if(child.exitCode!==null)break;
   try{const r=await fetch(u.origin+'/view');await r.arrayBuffer();ready=true;break}catch{}
   await delay(100);
  }
  if(!ready||child.exitCode!==null)throw Error('Ephemeral engine failed to start: '+redact(stderr));
 }
 const resource=(await rpc('resources/read',{uri:'ui://dom-mirror/browser-v1.html'})).contents[0];
 assert.deepEqual(resource._meta.ui.csp.resourceDomains,[expectedOrigin]);
 assert.deepEqual(resource._meta['openai/widgetCSP'].resource_domains,[expectedOrigin]);
 const opened=await call('browser_open',{url:target});sid=opened.structuredContent.session_id;
 console.log('Opened real site:',opened.structuredContent.url);
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
 const ctx=await browser.newContext({viewport:{width:920,height:690}}),page=await ctx.newPage();
 page.on('response',r=>{if(r.url().startsWith(expectedOrigin+resourcePath))responses.set(r.url(),{status:r.status(),mime:r.headers()['content-type']||''})});
 page.on('console',m=>{if(m.type()==='error'||m.type()==='warning')errors.push(redact(m.text()))});
 page.on('pageerror',e=>errors.push(redact(e.message)));
 page.on('requestfailed',r=>{if(r.url().startsWith(expectedOrigin+resourcePath))errors.push(redact(r.failure()?.errorText))});
 await page.exposeBinding('forwardTool',(_,params)=>call(params.name,params.arguments));
 await page.exposeBinding('initialResult',()=>opened);
 host=http.createServer((req,res)=>{
  if(new URL(req.url,'http://127.0.0.1').pathname==='/widget'){
   const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' "+expectedOrigin+"; img-src "+expectedOrigin+" data: blob:; font-src "+expectedOrigin+" data:; frame-src 'self' blob: data:; connect-src 'none'";
   return res.writeHead(200,{'Content-Type':'text/html','Content-Security-Policy':policy}).end(resource.text);
  }
  return res.writeHead(200,{'Content-Type':'text/html'}).end(`<style>html,body{margin:0;overflow:hidden}iframe{width:100vw;height:100vh;border:0;display:block}</style><iframe src="/widget"></iframe><script>
    addEventListener('message',async e=>{const m=e.data;if(e.source!==frames[0]||!m||m.jsonrpc!=='2.0')return;const send=v=>e.source.postMessage({jsonrpc:'2.0',...v},e.origin);
      if(m.method==='ui/initialize')send({id:m.id,result:{protocolVersion:m.params.protocolVersion,hostInfo:{name:'Canary acceptance',version:'1'},hostCapabilities:{}}});
      else if(m.method==='ui/notifications/initialized')send({method:'ui/notifications/tool-result',params:await initialResult()});
      else if(m.method==='tools/call'){try{send({id:m.id,result:await forwardTool(m.params)})}catch(err){send({id:m.id,error:{code:-32000,message:err.message}})}}
    });</script>`);
 });
 await new Promise(r=>host.listen(0,'127.0.0.1',r));
 await page.goto('http://127.0.0.1:'+host.address().port);
 let report;
 const measure=()=>page.evaluate(({origin,resourcePath})=>{
  const w=document.querySelector('iframe')?.contentDocument,d=w?.querySelector('#surface iframe')?.contentDocument;
  const imgs=[...(d?.images||[])],links=[...(d?.querySelectorAll('link[rel="stylesheet"]')||[])];
  const body=d?.body,view=d?.defaultView;
  const frames=[...(d?.querySelectorAll('iframe')||[])];
  let populatedFrames=0;for(const f of frames)try{if(f.contentDocument?.body?.childElementCount)populatedFrames++}catch{}
  const visible=imgs.filter(i=>{const r=i.getBoundingClientRect();return r.width>4&&r.height>4&&r.bottom>0&&r.top<view.innerHeight});
  return {frames:frames.length,populatedFrames,overlays:d?.querySelectorAll('[data-dom-mirror-pixel]').length||0,state:w?.querySelector('#state')?.textContent,error:w?.querySelector('#error')?.textContent,pixel:w?.querySelector('#display')?.getAttribute('aria-pressed'),nodes:d?.querySelectorAll('*').length||0,styles:links.filter(l=>l.href.startsWith(origin+resourcePath)&&l.sheet).length,styleLinks:links.length,images:imgs.length,loadedImages:imgs.filter(i=>i.complete&&i.naturalWidth>0&&i.src.startsWith(origin+resourcePath)).length,visibleImages:visible.length,loadedVisibleImages:visible.filter(i=>i.complete&&i.naturalWidth>0).length,font:body&&view.getComputedStyle(body).fontFamily,loadedFonts:[...(d?.fonts||[])].filter(f=>f.status==='loaded').map(f=>f.family)};
 },{origin:expectedOrigin,resourcePath});
 const until=Date.now()+45000;
 do{await delay(400);report=await measure();if(report.pixel==='false'&&report.nodes>100&&report.styles>0&&report.loadedImages>0&&(!requireRoboto||report.loadedFonts.some(f=>f.includes('Roboto'))))break}while(Date.now()<until);
 const good=[...responses.entries()].filter(([,r])=>r.status===200),css=good.filter(([,r])=>r.mime.includes('text/css')),images=good.filter(([,r])=>r.mime.startsWith('image/')),fonts=good.filter(([,r])=>/font|woff/.test(r.mime));
 console.log(JSON.stringify({report,successful:{css:css.length,images:images.length,fonts:fonts.length},statuses:[...responses.values()].reduce((a,r)=>(a[r.status]=(a[r.status]||0)+1,a),{}),mirrorCalls:calls.length,domFrames:calls.filter(x=>!x.fallback).length,errors:errors.slice(-10).map(redact)}));
 if(!css.length&&report.styleLinks){
  const href=await page.evaluate(()=>document.querySelector('iframe')?.contentDocument?.querySelector('#surface iframe')?.contentDocument?.querySelector('link[rel="stylesheet"]')?.href);
  if(href?.startsWith(expectedOrigin+resourcePath)){
   const path=new URL(href).pathname;
   const results=await Promise.allSettled([['public',href],['engine',new URL(endpoint).origin+path]].map(async([label,url])=>{
    const r=await fetch(url,{signal:AbortSignal.timeout(20000),headers:{Accept:'text/css,*/*;q=0.1'}});
    const body=await r.arrayBuffer();
    return {label,status:r.status,mime:r.headers.get('content-type'),cors:r.headers.get('access-control-allow-origin'),server:r.headers.get('server'),bytes:body.byteLength};
   }));
   console.log('CSS diagnostics:',JSON.stringify(results.map(r=>r.status==='fulfilled'?r.value:{error:redact(r.reason?.message)})));
  }
 }
 assert.equal(report.pixel,'false','unexpected pixel fallback');
 assert.ok(report.nodes>100&&report.styles>0&&css.length>0,'external stylesheet not applied');
 assert.ok(report.loadedImages>0&&images.length>0,'no mirrored images loaded');
 if(requireRoboto)assert.ok(fonts.length>0&&report.loadedFonts.some(f=>f.includes('Roboto')),'original Roboto font not loaded');
 const sample=css[0][0];
 assert.equal((await fetch(sample)).status,200);
 await call('browser_action',{session_id:sid,action:'close'});sid=undefined;
 assert.equal((await fetch(sample)).status,404,'resource capability must be revoked');
 console.log('PASS real widget, resource delivery and session revocation');
}finally{
 if(sid)await call('browser_action',{session_id:sid,action:'close'}).catch(()=>{});
 await browser?.close();
 if(host){host.closeAllConnections();await new Promise(r=>host.close(r))}
 if(child&&child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(5000)]);}
 if(dir)await rm(dir,{recursive:true,force:true});
}
