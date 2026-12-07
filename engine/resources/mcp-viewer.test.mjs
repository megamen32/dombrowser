import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {PNG} from 'pngjs';

const prefix=process.env.DOM_MIRROR_RESOURCE_PROXY_V2==='1'?'/p/':'/r/';
const semanticFrames=process.env.DOM_MIRROR_FRAME_DOM==='1';
const nativeMedia=process.env.DOM_MIRROR_NATIVE_MEDIA==='1';
const movie=nativeMedia?readFileSync(new URL('fixtures/native-media.mp4',import.meta.url)):null;
const png=new PNG({width:24,height:24});png.data.fill(255);
const image=PNG.sync.write(png);
const font=readFileSync(process.env.DOM_MIRROR_TEST_FONT_FILE||'/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
async function listen(handler){
 const server=http.createServer(handler);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return {server,url:'http://127.0.0.1:'+server.address().port,close(){server.closeAllConnections();return new Promise(r=>server.close(r))}};
}
async function waitReady(url){
 for(let i=0;i<80;i++){try{const r=await fetch(url);await r.arrayBuffer();return}catch{}await delay(100)}
 throw Error('engine did not start');
}
test('real MCP Apps widget loads isolated cross-origin CSS/image/font and denies unrelated resources',{timeout:90000},async()=>{
 const servers=[];const dir=await mkdtemp(join(tmpdir(),'dombrowser-resource-widget-'));
 let child,browser;const requests=new Map();
 try{
 const cdn=await listen((req,res)=>{
  requests.set(req.url,(requests.get(req.url)||0)+1);
  if(req.url==='/main.css')return res.writeHead(200,{'Content-Type':'text/css'}).end('@font-face{font-family:ResourceFixture;src:url("/font.ttf")}.card{background:#224466;color:white;font:24px ResourceFixture;padding:20px;width:210px}');
  if(req.url==='/font.ttf')return res.writeHead(200,{'Content-Type':'font/ttf','Access-Control-Allow-Origin':'*'}).end(font);
  if(req.url==='/pic.png')return res.writeHead(200,{'Content-Type':'image/png'}).end(image);
  if(req.url==='/icon.svg')return res.writeHead(200,{'Content-Type':'image/svg+xml'}).end('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#35b36d"/></svg>');
  if(req.url==='/movie.mp4'&&movie){
   const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
   const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(Number(range[2]),movie.length-1):movie.length-1;
   if(start>end||start>=movie.length)return res.writeHead(416,{'Content-Range':'bytes */'+movie.length}).end();
   res.writeHead(range?206:200,{'Content-Type':'video/mp4','Content-Length':end-start+1,'Accept-Ranges':'bytes',...(range?{'Content-Range':'bytes '+start+'-'+end+'/'+movie.length}:{})});
   return res.end(req.method==='HEAD'?undefined:movie.subarray(start,end+1));
  }
  if(req.url==='/popup')return res.writeHead(200,{'Content-Type':'text/html'}).end('<body style="margin:0;background:#f3c342"><button id=popup-action onclick="this.textContent=&quot;Popup after&quot;">Popup before</button></body>');

  return res.writeHead(404).end();
 });servers.push(cdn);
 const upstream=await listen((req,res)=>res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><link rel="stylesheet" href="'+cdn.url+'/main.css"><div class="card">Resource Fixture<img id="pic" src="'+cdn.url+'/pic.png" width="24" height="24"></div><iframe id="popup" src="'+cdn.url+'/popup" style="position:fixed;left:370px;top:80px;width:210px;height:118px;border:0;z-index:8"></iframe>'+(nativeMedia?'<img id="svgicon" src="'+cdn.url+'/icon.svg" width="20" height="20"><video id="movie" controls preload="auto" muted src="'+cdn.url+'/movie.mp4" style="position:fixed;left:14px;top:158px;width:260px;height:146px"></video><button id="remotePlay" style="position:fixed;left:14px;top:310px">Original play</button><output id="mediaStatus" style="position:fixed;left:14px;top:336px"></output><script>const v=document.querySelector("#movie"),out=document.querySelector("#mediaStatus");function state(){out.textContent=(v.paused?"paused":"playing")+" "+v.currentTime.toFixed(1)+" "+v.playbackRate.toFixed(1)+" "+v.volume.toFixed(1)};for(const e of ["play","pause","seeked","ratechange","volumechange","loadeddata"])v.addEventListener(e,state);document.querySelector("#remotePlay").onclick=()=>v.play();state();</script>':'')));servers.push(upstream);
 const probe=await listen((q,s)=>s.end());const base=probe.url;await probe.close();
 const port=new URL(base).port;
 const fixture=join(dir,'sites.json'),credential=join(dir,'mcp.token');
 const token=randomBytes(32).toString('hex');
 await writeFile(credential,token,{mode:0o600});await mkdir(join(dir,'profiles'),{mode:0o700});
 await writeFile(fixture,JSON.stringify({fixture:{start:upstream.url,origins:[upstream.url,cdn.url]}}));
 child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url),env:{...process.env,PORT:port,DOM_MIRROR_SECRET_FILE:credential,DOM_MIRROR_PROFILE_DIR:join(dir,'profiles'),DOM_MIRROR_SITES:fixture,DOM_MIRROR_PUBLIC_URL:base,DOM_MIRROR_RESOURCE_ORIGIN:base},stdio:['ignore','pipe','pipe']});
 child.stdout.resume();let stderr='';child.stderr.on('data',d=>{stderr=(stderr+d).slice(-2000)});
 await waitReady(base+'/view');
 let id=0;
 const rpc=async(method,params)=>{
  const response=await fetch(base+'/mcp',{method:'POST',headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params}),signal:AbortSignal.timeout(35000)});
  assert.equal(response.status,200);const j=await response.json();assert.ok(!j.error,JSON.stringify(j.error));return j.result;
 };
 const call=(name,args)=>rpc('tools/call',{name,arguments:args});
 const resource=(await rpc('resources/read',{uri:'ui://dom-mirror/browser-v1.html'})).contents[0];
 assert.deepEqual(resource._meta.ui.csp.resourceDomains,[base]);
 assert.deepEqual(resource._meta['openai/widgetCSP'].resource_domains,[base]);
 const opened=await call('browser_open',{service:'fixture'});
 assert.ok(!opened.isError,JSON.stringify(opened.content)+stderr);
 const sid=opened.structuredContent.session_id;
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
 const ctx=await browser.newContext({viewport:{width:720,height:480}}),page=await ctx.newPage();
 const resourceResponses=new Map(),unexpectedRequests=[],browserErrors=[],rpcCalls=[];
 let holdDisplay=false,releaseDisplay,rejectDisplay=false;
 page.on('console',m=>{if(m.type()==='error'||m.type()==='warning')browserErrors.push(m.text().replace(/\/p\/[A-Za-z0-9_-]{32}\/[A-Za-z0-9_-]+/g,'/p/<capability>').replace(/\/r\/[A-Za-z0-9_-]{32}/g,'/r/<capability>').slice(0,250))});
 page.on('pageerror',e=>browserErrors.push(e.message.slice(0,250)));
 page.on('response',r=>{if(r.url().startsWith(base+prefix)){
  const previous=resourceResponses.get(r.url());
  if(r.status()===200||previous?.status!==200)resourceResponses.set(r.url(),{status:r.status(),mime:r.headers()['content-type']||''});
 }});
 page.on('request',r=>{if(r.url().startsWith(cdn.url)||r.url().startsWith(upstream.url))unexpectedRequests.push(r.url())});
 await page.exposeBinding('forwardTool',async(_,params)=>{if(params.name==='browser_action'&&params.arguments.action==='display'){if(rejectDisplay)return {isError:true,content:[{type:'text',text:'fixture display failure'}]};if(holdDisplay)await new Promise(r=>{releaseDisplay=r});}const r=await call(params.name,params.arguments);rpcCalls.push({name:params.name,action:params.arguments.action,value:params.arguments.action==='media'?params.arguments.value:undefined,target:params.arguments.target,uiAck:params.arguments.ui_ack===true,hasAX:Array.isArray(r.structuredContent?.nodes),error:r.isError?r.content?.[0]?.text||true:false,mirror:!!r._meta?.mirror,fallback:r._meta?.mirror?.fallback});return r});
 await page.exposeBinding('initialResult',()=>opened);
 // Real widget bundle, actual JSON-RPC messages, isolated host CSP.
 const host=await listen((req,res)=>{
  if(new URL(req.url,'http://127.0.0.1').pathname==='/widget'){
   const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' "+base+"; img-src "+base+" data: blob:; font-src "+base+" data:; media-src "+base+"; frame-src 'self' blob: data:; connect-src 'none'";
   return res.writeHead(200,{'Content-Type':'text/html','Content-Security-Policy':policy}).end(resource.text);
  }
  return res.writeHead(200,{'Content-Type':'text/html'}).end(`<style>html,body{margin:0}iframe{width:100vw;height:100vh;border:0;display:block}</style><iframe src="/widget"></iframe><script>
    addEventListener('message',async e=>{const m=e.data;if(e.source!==frames[0]||!m||m.jsonrpc!=='2.0')return;const send=v=>e.source.postMessage({jsonrpc:'2.0',...v},e.origin);
      if(m.method==='ui/initialize')send({id:m.id,result:{protocolVersion:m.params.protocolVersion,hostInfo:{name:'Resource test',version:'1'},hostCapabilities:{}}});
      else if(m.method==='ui/notifications/initialized')send({method:'ui/notifications/tool-result',params:await initialResult()});
      else if(m.method==='tools/call'){try{send({id:m.id,result:await forwardTool(m.params)})}catch(err){send({id:m.id,error:{code:-32000,message:err.message}})}}
    });</script>`);
 });servers.push(host);
 await page.goto(host.url);
 try{await page.waitForFunction(()=>{const d=document.querySelector('iframe')?.contentDocument?.querySelector('#surface iframe')?.contentDocument;const card=d?.querySelector('.card'),img=d?.querySelector('#pic');return !!card&&d.defaultView.getComputedStyle(card).backgroundColor==='rgb(34, 68, 102)'&&img?.naturalWidth===24&&d.fonts.check('24px ResourceFixture')},{},{timeout:20000});}catch(e){
  const state=await page.evaluate(()=>{const w=document.querySelector('iframe')?.contentDocument,d=w?.querySelector('#surface iframe')?.contentDocument,card=d?.querySelector('.card'),img=d?.querySelector('#pic');return {state:w?.querySelector('#state')?.textContent,error:w?.querySelector('#error')?.textContent,card:!!card,bg:card&&d.defaultView.getComputedStyle(card).backgroundColor,image:img?.naturalWidth,font:d?.fonts.check('24px ResourceFixture'),sheets:d?.styleSheets.length}});
  console.log(JSON.stringify({state,rpcCalls:rpcCalls.slice(-10),resourceResponses:[...resourceResponses.values()],browserErrors:browserErrors.slice(-12),upstream:Object.fromEntries(requests)}));throw e;
 }

 // A third-party iframe is rasterized only as a region tied to the rrweb node.
 const widget=page.frameLocator('iframe[title="App"],body>iframe').first();
 const replay=widget.frameLocator('#surface iframe');
 if(nativeMedia){
  const video=replay.locator('#movie'),status=replay.locator('#mediaStatus');
  await video.waitFor({timeout:15000});
  const deadline=Date.now()+10000;
  while(Date.now()<deadline&&!rpcCalls.some(c=>c.action==='media'&&c.value==='ready'&&!c.error))await delay(100);
  assert.ok(rpcCalls.some(c=>c.action==='media'&&c.value==='ready'&&!c.error),'native media must acknowledge decoded data');
  await replay.locator('[data-dom-mirror-pixel]').first().waitFor({state:'detached',timeout:10000});
  assert.equal(await video.evaluate(v=>v.readyState>=2&&v.currentSrc.includes('/p/')),true);
  assert.equal(await replay.locator('#svgicon').evaluate(i=>i.complete&&i.naturalWidth===20),true);
  await replay.locator('#remotePlay').click();
  await status.filter({hasText:'playing'}).waitFor({timeout:10000});
  const start=Date.now();
  while(Date.now()-start<8000&&await video.evaluate(v=>v.paused))await delay(100);
  assert.equal(await video.evaluate(v=>v.paused),false,'original play must reach native viewer');
  await video.evaluate(v=>v.pause());
  await status.filter({hasText:'paused'}).waitFor({timeout:10000});
  await video.evaluate(v=>{v.currentTime=8});
  await status.filter({hasText:/paused 8\./}).waitFor({timeout:10000});
  await video.evaluate(v=>{v.playbackRate=1.5;v.volume=0.4});
  await status.filter({hasText:/paused 8\.\d 1\.5 0\.4/}).waitFor({timeout:10000});
  await delay(350);
  assert.ok(rpcCalls.some(c=>c.action==='media'&&c.value==='pause'&&!c.error));
  assert.ok(rpcCalls.some(c=>c.action==='media'&&c.value==='seek'&&!c.error));
  assert.ok(rpcCalls.filter(c=>c.action==='media'&&['play','pause','seek','rate','volume'].includes(c.value)).length<=8,'media replay feedback loop');
  console.log('PASS native MP4, SVG, bidirectional playback and no pixel overlay');
 }

 if(semanticFrames){
  const popup=replay.frameLocator('#popup');
  await popup.locator('#popup-action').filter({hasText:'Popup before'}).waitFor({timeout:15000});
  assert.equal(await replay.locator('[data-dom-mirror-pixel]').count(),0,'semantic iframe must not be rasterized');
  await popup.locator('#popup-action').click();
  try{await popup.locator('#popup-action').filter({hasText:'Popup after'}).waitFor({timeout:10000});}catch(e){
   const raw=await call('browser_snapshot',{session_id:sid,query:'Popup',limit:15});
   const info=await page.evaluate(()=>{const w=document.querySelector('iframe')?.contentDocument,d=w?.querySelector('#surface iframe')?.contentDocument,c=d?.querySelector('#popup')?.contentDocument;return {state:w?.querySelector('#state')?.textContent,error:w?.querySelector('#error')?.textContent,child:c?.querySelector('#popup-action')?.textContent,ready:c?.readyState}});
   console.log(JSON.stringify({semanticClick:info,rpcCalls:rpcCalls.filter(c=>c.action).slice(-15),original:raw.content?.[0]?.text,browserErrors:browserErrors.slice(-8)}));
   throw e;
  }
  assert.ok(rpcCalls.some(c=>c.action==='click'&&!c.error),'nested viewer click must reach engine');
 }else{
 await replay.locator('[data-dom-mirror-pixel]').first().waitFor({timeout:10000});
 const anchored=await replay.locator('[data-dom-mirror-pixel]').first().getAttribute('data-node-id');
 assert.ok(Number(anchored)>0,'hybrid overlay must identify its source DOM node');
 // A local layout change must invalidate the old viewport crop immediately.
 await page.evaluate(()=>{
  const d=document.querySelector('iframe').contentDocument.querySelector('#surface iframe').contentDocument;
  d.querySelector('#popup').style.display='none';
  d.dispatchEvent(new Event('scroll',{bubbles:true}));
 });
 await replay.locator('[data-dom-mirror-pixel]').first().waitFor({state:'detached',timeout:3000});
 }
 // A delayed display RPC must show immediate pending feedback, not lie about mode.
 holdDisplay=true;
 await widget.locator('#display').click();
 await widget.locator('#display[aria-busy="true"]').waitFor({timeout:2000});
 assert.match(await widget.locator('#state').textContent(),/Переключаю/);
 assert.equal(await widget.locator('#display').getAttribute('aria-pressed'),'false');
 for(let i=0;i<50&&!releaseDisplay;i++)await delay(20);
 assert.ok(releaseDisplay,'display request was not sent');
 holdDisplay=false;releaseDisplay();
 await widget.locator('#display[aria-pressed="true"][aria-busy="false"]').waitFor({timeout:20000});
 await widget.locator('#surface > [data-dom-mirror-pixel]').waitFor({timeout:10000});
 await widget.locator('#display').click();
 await widget.locator('#display[aria-pressed="false"][aria-busy="false"]').waitFor({timeout:20000});
 await replay.locator('.card').waitFor({timeout:10000});
 await page.waitForFunction(()=>{
  const d=document.querySelector('iframe')?.contentDocument?.querySelector('#surface iframe')?.contentDocument;
  const card=d?.querySelector('.card'),img=d?.querySelector('#pic');
  return !!card&&d.defaultView.getComputedStyle(card).backgroundColor==='rgb(34, 68, 102)'&&img?.naturalWidth===24&&d.fonts.status==='loaded'&&[...d.fonts].some(f=>f.family==='ResourceFixture'&&f.status==='loaded');
 },{},{timeout:10000});
 rejectDisplay=true;
 await widget.locator('#display').click();
 await widget.locator('#error').filter({hasText:'fixture display failure'}).waitFor({timeout:5000});
 assert.equal(await widget.locator('#display').getAttribute('aria-busy'),'false');
 assert.equal(await widget.locator('#display').getAttribute('aria-pressed'),'false');
 rejectDisplay=false;
 assert.ok(rpcCalls.some(c=>c.action==='resize'&&c.uiAck),'widget must opt into lightweight action receipts');
 assert.ok(rpcCalls.filter(c=>c.uiAck).every(c=>!c.hasAX),'widget must not receive unused AX summaries');
 const good=[...resourceResponses.entries()].filter(([,r])=>r.status===200);
 for(const mime of ['text/css','image/png','font/ttf'])assert.ok(good.some(([,r])=>r.mime.includes(mime)),mime+' missing');
 assert.equal(unexpectedRequests.length,0,'viewer contacted upstream directly');
 assert.equal((await fetch(base+prefix+'a'.repeat(32))).status,404);
 assert.equal((await fetch(base+'/r/https://example.com')).status,404);
 assert.equal((await fetch(good[0][0],{method:'POST'})).status,405);
 const cssURL=good.find(([,r])=>r.mime.includes('text/css'))[0];
 const css=await fetch(cssURL);assert.equal(css.headers.get('x-content-type-options'),'nosniff');assert.equal(css.headers.get('access-control-allow-origin'),'*');assert.match(await css.text(),/ResourceFixture/);
 // Closing the session revokes every resource capability immediately.
 await call('browser_action',{session_id:sid,action:'close'});
 assert.equal((await fetch(cssURL)).status,404);
 console.log(JSON.stringify({fixture:'MCP Apps widget',resources:good.length,upstream:Object.fromEntries(requests),revoked:true}));
 }finally{
 await browser?.close();
 if(child&&child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(5000)]);}
 for(const s of servers.reverse())await s.close();
 await rm(dir,{recursive:true,force:true});
 }
});
