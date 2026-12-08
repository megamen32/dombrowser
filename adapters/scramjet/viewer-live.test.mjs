import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';

const target=process.env.CLIENT_FIRST_TEST_URL||'https://example.com/';
const expected=process.env.CLIENT_FIRST_TEST_TEXT||'This domain is for use in documentation examples';
function mint(socketPath,url){
 return new Promise((resolve,reject)=>{
  const data=JSON.stringify({url});
  const q=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}},res=>{
   let text='';res.on('data',d=>text+=d);res.on('end',()=>{if(res.statusCode!==200)return reject(Error('Mint HTTP '+res.statusCode));resolve(JSON.parse(text).url)});
  });q.on('error',reject);q.end(data);
 });
}
test('real public client-first viewer and handoff',{timeout:180000},async()=>{
 let browser,child,dir;
 const errors=[];
 try{
  dir=await mkdtemp(join(tmpdir(),'dombrowser-client-viewer-'));
  const server=http.createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;await new Promise(r=>server.close(r));
  const origin='http://127.0.0.1:'+port,mirror='http://localhost:'+port,socket=join(dir,'control.sock');
  child=spawn(process.execPath,['viewer-server.mjs'],{env:{...process.env,PORT:String(port),CLIENT_FIRST_ORIGIN:origin,CLIENT_FIRST_MIRROR_ORIGIN:mirror,CLIENT_FIRST_SOCKET:socket,CLIENT_FIRST_HANDOFF:process.env.CLIENT_FIRST_SKIP_HANDOFF==='1'?'0':'1',DOM_MIRROR_PROFILE_DIR:join(dir,'profiles'),DOM_MIRROR_RESOURCE_ORIGIN:mirror,DOM_MIRROR_RESOURCE_PROXY_V2:'1',DOM_MIRROR_FRAME_DOM:'1',DOM_MIRROR_NATIVE_MEDIA:'1'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',d=>{if(process.env.CLIENT_FIRST_DEBUG==='1')console.log(String(d).slice(0,1000));});child.stderr.on('data',d=>errors.push(String(d).slice(0,200)));
  let ready=false;
  for(let i=0;i<80;i++){try{const r=await fetch(origin);if(r.ok){ready=true;break}}catch{}await delay(100)}
  assert.ok(ready,'viewer did not start');
  const rejected=await fetch(origin+'/transport',{method:'POST',body:'{}'});assert.equal(rejected.status,401);
  assert.equal((await fetch(origin+'/new',{method:'POST',body:'{}'})).status,404);
  const link=await mint(socket,target);
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1050,height:760}});
  const failures=[];const network=[];
  page.on('pageerror',e=>failures.push(e.message.slice(0,180)));
  page.on('console',m=>{if(['debug','error'].includes(m.type()))failures.push(m.text().replace(/#[-\w]{43}/g,'#<link>').slice(0,200))});
  const mirrorTraffic=[];
  page.on('response',r=>{
   if(r.url()===origin+'/transport')network.push(r.status());
   if(r.url().startsWith(mirror+'/view-api/')){
    mirrorTraffic.push({path:new URL(r.url()).pathname,status:r.status()});
    if(r.url().endsWith('/hello'))void r.json().then(v=>mirrorTraffic.push({hello:!!v.structuredContent?.session_id,error:v.isError===true})).catch(()=>{});
   }
  });
  page.on('requestfailed',r=>{if(r.url().startsWith(mirror+'/view-api/'))mirrorTraffic.push({path:new URL(r.url()).pathname,failed:r.failure()?.errorText})});
  await page.goto(link);
  try{
   await page.locator('body[data-phase=client]').waitFor({timeout:15000});
   await page.frameLocator('#page').getByText(expected,{exact:false}).first().waitFor({timeout:45000});
  }catch(e){console.log(JSON.stringify({status:await page.locator('#state').textContent(),frame:await page.locator('#page').evaluate(f=>({url:f.contentWindow?.location?.href?.split('/~/sj/')[0],text:f.contentDocument?.body?.innerText?.slice(0,350),title:f.contentDocument?.title})).catch(e=>({error:e.message})),failures:failures.slice(-12),transport:network.reduce((a,x)=>(a[x]=(a[x]||0)+1,a),{}),childErrors:errors.slice(-4)}));throw e}
  console.log(JSON.stringify({client:true,site:new URL(target).hostname,title:await page.locator('#page').evaluate(f=>f.contentDocument.title),transport:network.length,expectedText:expected}));
  // Real browser geometry and interaction, not merely shared class names.
  const layout=await page.evaluate(()=>{
   const r=id=>document.querySelector(id).getBoundingClientRect();
   const n=r('#nav'),t=r('#tabbar'),f=r('#page');
   return {floating:innerHeight-n.bottom<=12&&Math.abs(n.left+n.width/2-innerWidth/2)<2,top:t.top<16,full:f.width===innerWidth&&f.height===innerHeight,rounded:getComputedStyle(document.querySelector('#nav')).borderRadius==='999px'};
  });
  assert.deepEqual(layout,{floating:true,top:true,full:true,rounded:true});
  assert.equal(await page.locator('#mode-toggle').isVisible(),true);
  for(const id of ['mode-scramjet','mode-dom','display'])assert.equal(await page.locator('#'+id).isVisible(),false);
  await page.locator('#mode-toggle').click();
  await page.locator('#settings-view-mode').click();
  for(const id of ['mode-scramjet','mode-dom','display'])assert.equal(await page.locator('#'+id).isVisible(),true);
  assert.equal(await page.locator('#mode-scramjet').getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('#mode-dom').isDisabled(),process.env.CLIENT_FIRST_SKIP_HANDOFF==='1');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#mode-menu').isVisible(),false);
  const old=await page.locator('#tabs').inputValue();
  await page.locator('#tab-new').click();
  assert.equal(await page.locator('#tabs option').count(),2);
  assert.equal(await page.locator('#address').inputValue(),'');
  assert.notEqual(await page.locator('#tabs').inputValue(),old);
  await page.locator('#tabs').selectOption(old);
  await page.frameLocator('#page').getByText(expected,{exact:false}).first().waitFor({timeout:15000});
  assert.equal(await page.locator('#address').inputValue(),target);
  await page.locator('#tabs').selectOption({index:1});
  await page.locator('#tab-close').click();
  assert.equal(await page.locator('#tabs option').count(),1);
  assert.equal(await page.locator('#tabs').inputValue(),old);
  console.log('PASS canonical floating chrome, single mode picker, local tabs and retained page');
  if(process.env.CLIENT_FIRST_SKIP_HANDOFF==='1')return;
  const before=Date.now();
  const firstMode=process.env.CLIENT_FIRST_TEST_MODE==='pixels'?'pixels':'dom';
  const firstButton=firstMode==='pixels'?'#display':'#mode-dom';
  while(Date.now()-before<12000){
   await page.locator('#mode-toggle').click();
  await page.locator('#settings-view-mode').click();
   await page.locator(firstButton).click();await delay(400);
   if(page.url().startsWith(mirror)||['draining','transferring','failed'].includes(await page.locator('body').getAttribute('data-phase')))break;
  }
  try{
   await page.waitForURL(u=>u.origin===mirror,{timeout:55000});
   await page.locator('#mode-toggle[data-mode='+firstMode+'][aria-busy=false]').waitFor({timeout:25000});
   if(firstMode==='pixels')await page.locator('#surface > [data-dom-mirror-pixel]').waitFor({timeout:10000});
   else await page.frameLocator('#surface iframe').getByText(expected,{exact:false}).first().waitFor({timeout:25000});
  }catch(e){console.log(JSON.stringify({mirrorTraffic,transportPresent:await page.evaluate(()=>!!window.DOMBrowserTransport).catch(()=>null),hidden:await page.evaluate(()=>document.hidden).catch(()=>null),surface:await page.locator('#surface').evaluate(e=>e.innerHTML.slice(0,200)).catch(()=>null),handoffStatus:await page.locator('#state').textContent().catch(()=>null),phase:await page.locator('body').getAttribute('data-phase').catch(()=>null),error:await page.locator('#error').textContent().catch(()=>null),failures:failures.slice(-10),childErrors:errors.slice(-4)}));throw e}
  await page.locator('#mode-toggle').click();
  await page.locator('#settings-view-mode').click();
  await page.locator(firstMode==='pixels'?'#mode-dom':'#display').click();
  await page.locator('#mode-toggle[data-mode='+(firstMode==='pixels'?'dom':'pixels')+'][aria-busy=false]').waitFor({timeout:25000});
  if(firstMode==='dom'){
   await page.locator('#surface > [data-dom-mirror-pixel]').waitFor({timeout:10000});
   await page.locator('#mode-toggle').click();
  await page.locator('#settings-view-mode').click();
   await page.locator('#mode-dom').click();
   await page.locator('#mode-toggle[data-mode=dom][aria-busy=false]').waitFor({timeout:25000});
  }
  await page.frameLocator('#surface iframe').getByText(expected,{exact:false}).first().waitFor({timeout:25000});
  console.log('PASS actual public site and server Chromium handoff');
 }finally{
  await browser?.close();
  if(child&&child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(5000)]);}
  if(dir)await rm(dir,{recursive:true,force:true});
 }
});
