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

async function listen(handler){
 const s=http.createServer(handler);s.listen(0,'127.0.0.1');await once(s,'listening');
 return {server:s,url:'http://127.0.0.1:'+s.address().port,close:async()=>{s.closeAllConnections();await new Promise(r=>s.close(r))}};
}
function mint(socketPath,url){return new Promise((resolve,reject)=>{
 const data=JSON.stringify({url});
 const q=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}},res=>{
  let text='';res.on('data',d=>text+=d);res.on('end',()=>{if(res.statusCode!==200)return reject(Error('Mint HTTP '+res.statusCode));resolve(JSON.parse(text).url)});
 });q.on('error',reject);q.end(data);
})}
const names=['browser_click','browser_key','browser_navigate','browser_scroll','browser_snapshot','browser_tabs','browser_type'];
async function tools(page){
 await page.waitForFunction(async()=>document.modelContext&&((await document.modelContext.getTools()).length>=7),{},{timeout:15000});
 return page.evaluate(async()=> (await document.modelContext.getTools()).map(t=>t.name).sort());
}
async function invoke(page,name,args={}){
 return page.evaluate(async({name,args})=>{
  const c=document.modelContext;
  const t=(await c.getTools()).find(t=>t.name===name);
  if(!t)throw Error('Missing registered native WebMCP tool '+name);
  // Chrome 152 accepts the JSON-string form; later builds accept objects.
  const result=await c.executeTool(t,JSON.stringify(args));
  return typeof result==='string'?JSON.parse(result):result;
 },{name,args});
}
test('native Chrome WebMCP and roundtrip handoff restore cookies and storage without repeating POST',{timeout:210000},async()=>{
 let upstream,browser,child,dir;
 const diagnostics=[];let commits=0;const requests=[];
 try{
  upstream=await listen((q,s)=>{
   if(q.url==='/commit'&&q.method==='POST'){
    commits++;
    return s.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'roundtrip=server; Path=/; HttpOnly; SameSite=Lax'}).end('{"ok":true}');
   }
   requests.push({path:q.url,ua:q.headers['user-agent'],language:q.headers['accept-language']});
   s.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
   const restored=(q.headers.cookie||'').includes('roundtrip=server');
   s.end(`<!doctype html><title>WebMCP fixture</title><h1>WebMCP fixture</h1><button id="toggle" onclick="document.querySelector('#state').textContent='Clicked'">Click me</button><output id="state">Ready</output><input id="input" aria-label="Test input"><p id="typed"></p><p id="cookie-state">${restored?'restored':'missing'}</p><p id="storage-state"></p><pre id="client-environment"></pre><button id="commit">Commit once</button><output id="committed"></output><script>
    document.body.insertAdjacentHTML('beforeend','<fieldset disabled><button id="blocked">Blocked</button><input id="locked"></fieldset>');
    document.querySelector("#input").addEventListener("input",e=>document.querySelector("#typed").textContent=e.target.value);
    document.querySelector("#storage-state").textContent=localStorage.getItem("roundtrip")||"missing";
    document.querySelector("#client-environment").textContent=JSON.stringify({language:navigator.language,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,userAgent:navigator.userAgent});
    document.querySelector("#commit").onclick=async()=>{const r=await fetch('/commit',{method:'POST'});if(r.ok){localStorage.setItem("roundtrip","server saved");document.querySelector("#committed").textContent="saved"}};
   </script>`);
  });
  dir=await mkdtemp(join(tmpdir(),'dombrowser-webmcp-'));
  const portProbe=await listen((q,s)=>s.end());const port=Number(new URL(portProbe.url).port);await portProbe.close();
  const origin='http://127.0.0.1:'+port,mirror='http://localhost:'+port,socket=join(dir,'control.sock');
  child=spawn(process.execPath,['viewer-server.mjs'],{env:{...process.env,PORT:String(port),CLIENT_FIRST_ORIGIN:origin,CLIENT_FIRST_MIRROR_ORIGIN:mirror,CLIENT_FIRST_SOCKET:socket,CLIENT_FIRST_HANDOFF:'1',DOM_MIRROR_PROFILE_DIR:join(dir,'profiles'),DOM_MIRROR_ALLOW_ADDRESSES:'127.0.0.1/32',DOM_MIRROR_RESOURCE_ORIGIN:mirror,DOM_MIRROR_RESOURCE_PROXY_V2:'1',DOM_MIRROR_FRAME_DOM:'1'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',d=>diagnostics.push(String(d).slice(0,200)));child.stderr.on('data',d=>diagnostics.push(String(d).slice(0,200)));
  for(let i=0;i<100;i++){try{if((await fetch(origin)).ok)break}catch{}await delay(100)}
  const url=process.env.DOMBROWSER_PUBLIC_LAUNCH==='true'?origin+'/':await mint(socket);
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true,args:['--enable-features=WebMCPTesting']});
  const userAgent='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/'+browser.version().split('.')[0]+'.0.0.0 Safari/537.36 DOMBrowserFixture/1.0';
  const page=await browser.newPage({viewport:{width:1100,height:760},locale:'ru-RU',timezoneId:'Asia/Tokyo',userAgent});
  page.on('pageerror',e=>diagnostics.push(e.message.slice(0,200)));
  page.on('console',m=>{if(['warning','error'].includes(m.type()))diagnostics.push(m.text().slice(0,200))});
  await page.goto(url);
  await page.locator('body[data-phase=client]').waitFor({timeout:20000});
  assert.equal(await page.locator('#browser-home').isVisible(),true);
  await page.locator('#home-search').fill(upstream.url+'/');
  await page.locator('#home-search').press('Enter');
  await page.frameLocator('#page').locator('#toggle').waitFor({timeout:20000});
  assert.equal(await page.locator('#browser-home').isVisible(),false);
  await page.locator('#demo').click();
  await page.locator('.home-site').filter({hasText:'127.0.0.1'}).waitFor({timeout:8000});
  await page.locator('#back').click();
  assert.equal(await page.locator('#browser-home').isVisible(),false);
  assert.equal(await page.locator('#forward').isVisible(),false);
  await page.locator('#address').fill(upstream.url+'/?step=2');
  await page.locator('#address').press('Enter');
  await page.frameLocator('#page').locator('#toggle').waitFor({timeout:15000});
  await page.waitForFunction(()=>!document.querySelector('#back').hidden,{},{timeout:8000});
  await page.locator('#back').click();
  await page.waitForFunction(()=>!document.querySelector('#forward').hidden,{},{timeout:8000});
  await page.locator('#forward').click();
  await page.waitForFunction(()=>document.querySelector('#forward').hidden,{},{timeout:8000});
  console.log('PASS start page, Home and real Scramjet history availability');
  assert.deepEqual(await tools(page),names);
  // The upstream document is not a tool consumer of our browser chrome.
  assert.equal(await page.locator('#page').getAttribute('allow'),"tools 'none'");
  const tabs=await invoke(page,'browser_tabs');
  assert.equal(tabs.length,1);
  const tabId=tabs[0].tabId;
  await page.frameLocator('#page').locator('#blocked').waitFor();
  const snapshot=await invoke(page,'browser_snapshot',{tabId});
  assert.ok(snapshot.nodes,JSON.stringify(snapshot));
  assert.equal((await invoke(page,'browser_click',{tabId,selector:'#blocked'})).ok,false);
  assert.equal((await invoke(page,'browser_type',{tabId,selector:'#locked',text:'ignored'})).ok,false);
  assert.equal(snapshot.nodes.find(n=>n.name==='Blocked')?.disabled,true);
  assert.ok(snapshot.nodes.some(n=>n.selector==='#toggle'));
  const click=await invoke(page,'browser_click',{tabId,selector:'#toggle'});assert.equal(click.ok,true,JSON.stringify(click));
  await page.frameLocator('#page').locator('#state').filter({hasText:'Clicked'}).waitFor({timeout:8000});
  const typed=await invoke(page,'browser_type',{tabId,selector:'#input',text:'local text',clear:true});assert.equal(typed.ok,true,JSON.stringify(typed));
  await page.frameLocator('#page').locator('#typed').filter({hasText:'local text'}).waitFor({timeout:8000});
  console.log('PASS native WebMCP: seven tools, Scramjet snapshot, click, type');
  if(process.env.SCRAMJET_LOCAL_ACTIONS_ONLY==='1'){
   const field=page.frameLocator('#page').locator('#input');
   await invoke(page,'browser_snapshot',{tabId});
   await field.evaluate(el=>el.replaceWith(el.cloneNode(true)));
   const stale=await invoke(page,'browser_type',{tabId,selector:'#input',text:'wrong'});
   assert.equal(stale.status,'stale');assert.notEqual(await field.inputValue(),'wrong');
   await page.locator('#page').evaluate(el=>{el.style.transformOrigin='0 0';el.style.transform='scale(0.75)'});
   await field.evaluate(el=>{el.style.marginTop='150vh';el.addEventListener('keydown',e=>el.dataset.last=e.key)});
   await invoke(page,'browser_snapshot',{tabId});
   assert.equal((await invoke(page,'browser_scroll',{tabId,selector:'#input'})).ok,true);
   assert.equal((await invoke(page,'browser_key',{tabId,selector:'#input',key:'End'})).ok,true);
   assert.equal(await field.getAttribute('data-last'),'End');
   await page.waitForFunction(()=>document[Symbol.for('bezbrowser.actionCursor')]?.frame===undefined);
   const box=await field.boundingBox(),[x,y]=await page.evaluate(()=>{const s=document[Symbol.for('bezbrowser.actionCursor')];return [s.x,s.y]});
   assert.ok(x>=box.x&&x<=box.x+box.width&&y>=box.y&&y<=box.y+box.height,JSON.stringify({box,x,y}));
   console.log('PASS Local stale selector, scroll and key with a scaled cursor');return;
  }
  await page.locator('#tabs-hide').click();
  assert.equal(await page.locator('#tabbar').isVisible(),false);
  await page.locator('#mode-toggle').click();
  await page.locator('#settings-view-mode').click();
  const serverRequestStart=requests.length;
  await page.locator('#mode-dom').click();
  await page.waitForURL(u=>u.origin===mirror,{timeout:35000});
  await page.locator('#mode-toggle[data-mode=dom][aria-busy=false]').waitFor({timeout:20000});
  assert.equal(await page.locator('#tabbar').isVisible(),false,'tab visibility follows handoff');
  const env=page.frameLocator('#surface iframe').locator('#client-environment');
  await env.filter({hasText:'DOMBrowserFixture/1.0'}).waitFor({timeout:15000});
  assert.deepEqual(JSON.parse(await env.textContent()),{language:'ru-RU',timeZone:'Asia/Tokyo',userAgent});
  assert.ok(requests.slice(serverRequestStart).some(r=>r.path.includes('step=2')&&r.ua===userAgent&&r.language?.startsWith('ru-RU')),'forwarded document request must use the client preferences');
  console.log('PASS client language, timezone and user-agent preserved during handoff');
  assert.equal(await page.locator('#forward').isVisible(),false);
  await page.waitForFunction(()=>document.querySelector('#surface iframe')?.contentDocument?.querySelector('#toggle'),{},{timeout:12000});
  await page.locator('#address').fill(upstream.url+'/?server=2');
  await page.locator('#address').press('Enter');
  await page.waitForFunction(async()=>{
   try{const c=document.modelContext,t=(await c.getTools()).find(t=>t.name==='browser_tabs');const list=JSON.parse(await c.executeTool(t,'{}'));return list.some(tab=>tab.active&&tab.url.includes('server=2'))}catch{return false}
  },{},{timeout:12000});
  await page.waitForFunction(()=>!document.querySelector('#back').hidden,{},{timeout:12000});
  await page.locator('#back').click();
  await page.waitForFunction(()=>!document.querySelector('#forward').hidden,{},{timeout:12000});
  await page.locator('#forward').click();
  await page.waitForFunction(()=>document.querySelector('#forward').hidden,{},{timeout:12000});
  await page.frameLocator('#surface iframe').locator('#toggle').waitFor({timeout:10000});
  await page.locator('#demo').click();
  await page.locator('.home-site').filter({hasText:'127.0.0.1'}).waitFor({timeout:8000});
  await page.locator('#back').click();
  assert.equal(await page.locator('#browser-home').isVisible(),false);
  assert.deepEqual(await tools(page),names);
  const remote=await invoke(page,'browser_tabs'),id=remote.find(t=>t.active).tabId;
  const snap=await invoke(page,'browser_snapshot',{tabId:id});
  assert.ok(snap.nodes.some(n=>n.selector==='#toggle'),JSON.stringify(snap).slice(0,600));
  const r=await invoke(page,'browser_click',{tabId:id,selector:'#toggle'});assert.equal(r.ok,true,JSON.stringify(r));
  await page.frameLocator('#surface iframe').locator('#state').filter({hasText:'Clicked'}).waitFor({timeout:10000});
  const t=await invoke(page,'browser_type',{tabId:id,selector:'#input',text:'server text',clear:true});assert.equal(t.ok,true,JSON.stringify(t));
  await page.frameLocator('#surface iframe').locator('#typed').filter({hasText:'server text'}).waitFor({timeout:10000});
  console.log('PASS native WebMCP: server DOM click and type through original browser');
  const committed=await invoke(page,'browser_click',{tabId:id,selector:'#commit'});
  assert.equal(committed.ok,true,JSON.stringify(committed));
  await page.frameLocator('#surface iframe').locator('#committed').filter({hasText:'saved'}).waitFor({timeout:10000});
  assert.equal(commits,1);
  // Both server display modes belong to the same executor. Return from Screen.
  await page.locator('#mode-toggle').click();
  await page.locator('#settings-view-mode').click();
  await page.locator('#display').click();
  await page.locator('#mode-toggle[data-mode=pixels][aria-busy=false]').waitFor({timeout:15000});
  await page.locator('#mode-toggle').click();
  await page.locator('#settings-view-mode').click();
  await page.locator('#mode-scramjet').click();
  await page.waitForURL(u=>u.origin===origin,{timeout:25000});
  await page.locator('body[data-phase=client]').waitFor({timeout:20000});
  const local=page.frameLocator('#page');
  await local.locator('#cookie-state').filter({hasText:'restored'}).waitFor({timeout:15000});
  await local.locator('#storage-state').filter({hasText:'server saved'}).waitFor({timeout:15000});
  assert.equal(commits,1,'reverse handoff must not replay POST');
  assert.equal(await page.locator('#mode-scramjet').getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('#tabbar').isVisible(),false,'tab visibility survives return');
  assert.deepEqual(await tools(page),names);
  const returned=await invoke(page,'browser_click',{selector:'#toggle'});
  assert.equal(returned.ok,true,JSON.stringify(returned));
  await local.locator('#state').filter({hasText:'Clicked'}).waitFor({timeout:8000});
  console.log('PASS Scramjet -> DOM -> Screen -> Scramjet; HttpOnly cookie and localStorage restored before load; POST executed once');
  await page.locator('#demo').click();
  await page.locator('.home-site').filter({hasText:'127.0.0.1'}).waitFor({timeout:8000});
  const missing=await browser.newPage();
  await missing.goto(mirror+'/view#invalid');
  await missing.locator('#browser-home .home-message').filter({hasText:'Сессия недоступна'}).waitFor({timeout:10000});
  await missing.close();
  console.log('PASS mirrored history, return to Home and expired-link start page');
 }catch(e){console.log(JSON.stringify({diagnostics:diagnostics.slice(-10)}));throw e}
 finally{
  await browser?.close();
  if(child&&child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(5000)])}
  await upstream?.close();if(dir)await rm(dir,{recursive:true,force:true});
 }
});
