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

test('navigation shows progress, reports failure and survives a same-tab reload',{timeout:120000},async()=>{
 let browser,adapter,fixture,directory,releaseSlow,slowReleased=false;
 const errors=[];
 try{
  directory=await mkdtemp(join(tmpdir(),'dombrowser-navigation-'));
  fixture=http.createServer(async(req,res)=>{
   if(req.url==='/slow'&&!slowReleased)await new Promise(resolve=>{releaseSlow=()=>{slowReleased=true;resolve()}});
   if(req.url==='/broken'){req.socket.destroy();return}
   res.writeHead(200,{'Content-Type':'text/html'});res.end('<!doctype html><title>Navigation fixture</title><h1>Navigation fixture loaded</h1>');
  });
  fixture.listen(0,'127.0.0.1');await once(fixture,'listening');
  const target='http://127.0.0.1:'+fixture.address().port;
  const reservation=http.createServer();reservation.listen(0,'127.0.0.1');await once(reservation,'listening');
  const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  const origin='http://127.0.0.1:'+port, socket=join(directory,'control.sock');
  const env={...process.env};for(const key of Object.keys(env))if(/^(DOM_|CLIENT_FIRST_)/.test(key))delete env[key];
  Object.assign(env,{PORT:String(port),CLIENT_FIRST_ORIGIN:origin,CLIENT_FIRST_MIRROR_ORIGIN:'http://localhost:'+port,CLIENT_FIRST_SOCKET:socket,CLIENT_FIRST_HANDOFF:'0',DOM_MIRROR_ALLOW_ADDRESSES:'127.0.0.1/32',DOM_MIRROR_PROFILE_DIR:join(directory,'profiles')});
  adapter=spawn(process.execPath,['viewer-server.mjs'],{cwd:new URL('.',import.meta.url),env,stdio:['ignore','pipe','pipe']});
  adapter.stderr.on('data',data=>errors.push(String(data).slice(0,200)));
  let ready=false;
  for(let n=0;n<400;n++){try{if((await fetch(origin)).ok){ready=true;break}}catch{}await delay(100)}
  assert.ok(ready,'adapter must start: '+errors.join(' | '));
  const mint=()=>new Promise((resolve,reject)=>{
   const request=http.request({socketPath:socket,path:'/new',method:'POST',headers:{'Content-Type':'application/json'}},response=>{
    let text='';response.on('data',data=>text+=data);response.on('end',()=>{if(response.statusCode!==200)return reject(Error('mint failed'));resolve(JSON.parse(text).url)});
   });request.on('error',reject);request.end('{}');
  });
  const link=await mint();
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  const context=await browser.newContext({viewport:{width:1100,height:760}});
 const page=await context.newPage();
  let dialogs=0;page.on('dialog',dialog=>{dialogs++;void dialog.dismiss()});
  const firstHello=page.waitForResponse(response=>new URL(response.url()).pathname==='/hello');
  await page.goto(link);const sourceScope=(await (await firstHello).json()).storageScope;
  await page.locator('body[data-phase=client]').waitFor({timeout:20000});
  await page.locator('#home-search').fill(target+'/slow');await page.locator('#home-search').press('Enter');
  await page.waitForFunction(()=>document.querySelector('#nav')?.getAttribute('aria-busy')==='true',{},{timeout:5000});
  assert.equal(await page.locator('#navigation-progress').isVisible(),true,'progress is immediately visible');
  assert.match(await page.locator('#state').innerText(),/Открываю|Загрузка/);
  for(let n=0;!releaseSlow&&n<100;n++)await delay(50);
  assert.equal(typeof releaseSlow,'function');releaseSlow();
  await page.frameLocator('#page').getByText('Navigation fixture loaded').waitFor({timeout:20000});
  await page.waitForFunction(()=>document.querySelector('#nav')?.getAttribute('aria-busy')==='false');
  assert.equal(await page.locator('#navigation-progress').isVisible(),false);
  assert.equal(new URL(page.url()).hash,'','capability stays out of the visible URL');
  const cdp=await page.context().newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await page.locator('#address').fill(target+'/after-worker-stop');await page.locator('#address').press('Enter');
  try{await page.waitForFunction(()=>document.querySelector('#page')?.contentDocument?.body?.innerText.includes('Navigation fixture loaded')&&document.querySelector('#nav')?.getAttribute('aria-busy')==='false',{},{timeout:20000});}
  catch(error){console.log(JSON.stringify(await page.evaluate(()=>({phase:document.body.dataset.phase,error:document.querySelector('#error')?.innerText,status:document.querySelector('#state')?.innerText,busy:document.querySelector('#nav')?.getAttribute('aria-busy'),worker:navigator.serviceWorker.controller?.scriptURL,frame:[...document.querySelectorAll('#surface iframe')].map(f=>({body:f.contentDocument?.body?.innerText,href:f.contentWindow.location.href,response:f.contentWindow.performance.getEntriesByType('navigation')[0]?.responseStatus}))}))));throw error;}
  assert.equal(await page.locator('#page').evaluate(f=>f.contentWindow.performance.getEntriesByType('navigation')[0]?.responseStatus),200,'revived worker handles the first new navigation');
  await cdp.detach();
  await page.reload();await page.locator('body[data-phase=client]').waitFor({timeout:20000});
  await page.frameLocator('#page').getByText('Navigation fixture loaded').waitFor({timeout:20000});
  assert.equal(await page.locator('#address').inputValue(),target+'/after-worker-stop');
  // A second tab must not claim server ownership while the first runtime can
  // still write its native localStorage/IndexedDB namespace.
  await page.locator('#page').evaluate(f=>{f.contentWindow.__ownershipHeap={alive:true};f.contentWindow.localStorage.setItem('ownership-marker','original');});
  const duplicate=await page.context().newPage();let duplicateHellos=0;
  duplicate.on('request',request=>{if(new URL(request.url()).pathname==='/hello')duplicateHellos++;});
  await duplicate.goto(link);
  await duplicate.waitForFunction(()=>['failed','client'].includes(document.body.dataset.phase),{},{timeout:20000});
  assert.equal(await duplicate.locator('body').getAttribute('data-phase'),'failed','a competing tab must refuse before taking ownership');
  assert.match(await duplicate.locator('#error').innerText(),/уже открыта|другой вкладке/i);
  assert.equal(duplicateHellos,0,'refused duplicate cannot change the active server owner');
  assert.deepEqual(await page.locator('#page').evaluate(f=>({alive:f.contentWindow.__ownershipHeap?.alive,value:f.contentWindow.localStorage.getItem('ownership-marker')})),{alive:true,value:'original'});
  await duplicate.close();
  // Distinct capabilities must still exclude concurrent runtimes if the
  // authority aliases the same physical storage scope.
  const aliasLink=await mint(),alias=await context.newPage();
  await alias.route(origin+'/hello',async route=>{
   const response=await route.fetch(),value=await response.json();
   await route.fulfill({response,json:{...value,storageScope:sourceScope}});
  });
  await alias.goto(aliasLink);await alias.locator('body[data-phase=failed]').waitFor();
  assert.match(await alias.locator('#error').innerText(),/уже открыта|другой вкладке/i);
  assert.equal(await alias.locator('#surface iframe').count(),0,'scope alias cannot create a competing executor');
  assert.deepEqual(await page.locator('#page').evaluate(f=>({alive:f.contentWindow.__ownershipHeap?.alive,value:f.contentWindow.localStorage.getItem('ownership-marker')})),{alive:true,value:'original'});
  await alias.close();
  const unsupported=await context.newPage();let unsupportedHellos=0;
  await unsupported.addInitScript(()=>Object.defineProperty(navigator,'locks',{value:undefined}));
  unsupported.on('request',request=>{if(new URL(request.url()).pathname==='/hello')unsupportedHellos++;});
  await unsupported.goto(aliasLink);await unsupported.locator('body[data-phase=failed]').waitFor();
  assert.match(await unsupported.locator('#error').innerText(),/блокировк/i);
  assert.equal(unsupportedHellos,0,'unavailable native locks cannot change server ownership');
  assert.equal(await unsupported.locator('#surface iframe').count(),0);
  await unsupported.close();
  await page.locator('#address').fill(target+'/after-duplicate');await page.locator('#address').press('Enter');
  await page.frameLocator('#page').getByText('Navigation fixture loaded').waitFor({timeout:20000});
  await page.reload();await page.locator('body[data-phase=client]').waitFor({timeout:20000});
  await page.frameLocator('#page').getByText('Navigation fixture loaded').waitFor({timeout:20000});
  await page.locator('#address').fill(target+'/broken');await page.locator('#address').press('Enter');
  await page.waitForFunction(()=>/Не удалось открыть|Не удалось загрузить/.test(document.querySelector('#error')?.textContent||''),{},{timeout:20000});
  assert.equal(await page.locator('#navigation-progress').isVisible(),false);
  assert.equal(await page.locator('.foot').isVisible(),true);
  assert.equal(dialogs,0);
  const empty=await browser.newPage();await empty.goto(origin);
  await empty.locator('body[data-phase=failed]').waitFor();
  assert.equal(await empty.locator('#address').isDisabled(),true,'missing session is not an apparently working navigation field');
  assert.match(await empty.locator('.home-message').innerText(),/ссылк|сесси/i);
  assert.equal((await fetch(origin+'/new',{method:'POST',body:'{}'})).status,404,'public page does not mint anonymous capabilities');
 }finally{
  releaseSlow?.();await browser?.close();
  if(adapter&&adapter.exitCode===null){adapter.kill('SIGTERM');await Promise.race([once(adapter,'exit'),delay(5000)]);}
  fixture?.closeAllConnections();if(fixture)await new Promise(resolve=>fixture.close(resolve));
  if(directory)await rm(directory,{recursive:true,force:true});
 }
});
