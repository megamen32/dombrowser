import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {createFixture} from './fixture-server.mjs';
import {toStorageState} from './handoff.mjs';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('Scramjet executes local site JavaScript before any server Chromium handoff',{timeout:60000},async()=>{
 let b,fixture,engine,dir;
 try{
  fixture=await createFixture();
  b=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  const page=await b.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(String(e.message).slice(0,300)));page.on('console',m=>{if(m.type()==='error'||m.type()==='warn')errors.push(m.text().slice(0,300))});
  await page.goto(fixture.viewer.url);
  try{await page.locator('body[data-phase=client]').waitFor({timeout:15000});await page.frameLocator('#page').locator('#local').waitFor({timeout:15000})}
  catch(e){console.log(JSON.stringify({status:await page.locator('#status').textContent(),errors:errors.slice(-10),stats:fixture.stats}));throw e}
  const f=page.frameLocator('#page');
  const requests=fixture.stats.transport,started=performance.now();
  await f.locator('#local').click();
  await f.locator('#menu').filter({hasText:'open'}).waitFor();
  const elapsed=performance.now()-started;
  const handlerMs=Number(await f.locator('#menu').getAttribute('data-handler-ms'));
  assert.ok(Number.isFinite(handlerMs)&&handlerMs>=0);
  assert.equal(fixture.stats.transport,requests,'local menu interaction must not send HTTP RPC');
  await f.locator('#commit').click();await f.locator('#result').filter({hasText:'saved'}).waitFor();
  assert.equal(fixture.stats.commits,1);
  const state=await page.evaluate(()=>window.transferClient());
  assert.equal(await page.locator('#page').count(),0);
  console.log(JSON.stringify({fixture:'Scramjet 2.1',automation_click_ms:Number(elapsed.toFixed(1)),local_handler_ms:Number(handlerMs.toFixed(2)),network_calls_for_local_click:0,commits:fixture.stats.commits,cookieNames:Object.values(state.cookies).map(c=>c.name),storageKeys:state.storage.map(e=>e[0]),urlMatches:state.url===fixture.upstream.url+'/'}));
  assert.equal(state.url,fixture.upstream.url+'/');
  assert.ok(Object.values(state.cookies).some(c=>c.name==='fixture_commit'&&c.value==='committed'));
  assert.deepEqual(Object.fromEntries(state.storage),{menu:'open',saved:'yes'});
  // No remote DOMBrowser instance existed during the local interaction.
  // Transfer to the existing engine through its normal private profile API.
  dir=await mkdtemp(join(tmpdir(),'dombrowser-client-first-'));
  process.env.DOM_MIRROR_PROFILE_DIR=join(dir,'profiles');
  process.env.DOM_MIRROR_SITES=join(dir,'sites.json');
  await writeFile(process.env.DOM_MIRROR_SITES,JSON.stringify({fixture:{start:fixture.upstream.url+'/',origins:[fixture.upstream.url]}}));
  const {saveProfile}=await import('../../engine/profile-store.mjs');
  const owner='client-first-test',profile='handoff';
  const storageState=toStorageState(state,fixture.upstream.url);
  saveProfile(owner,profile,'fixture',{storageState,tabs:[state.url],active:0});
  engine=await import('../../engine/browser.mjs');
  const opened=await engine.open(owner,{service:'fixture',profile,resume:true});
  assert.equal(opened.url,state.url);
  assert.equal(fixture.stats.commits,1,'handoff must never replay a mutation request');
  const remote=await engine.withSession(owner,opened.session_id,undefined,async s=>{
   const actual=await s.page.evaluate(()=>({cookie:document.querySelector('#cookie').textContent,menu:document.querySelector('#menu').textContent,saved:localStorage.getItem('saved')}));
   const cookies=await s.context.cookies([state.url]);
   return {actual,cookie: cookies.some(c=>c.name==='fixture_commit'&&c.httpOnly&&c.value==='committed')};
  });
  assert.deepEqual(remote.actual,{cookie:'committed',menu:'open',saved:'yes'});
  assert.equal(remote.cookie,true);
  assert.equal(await page.locator('#page').count(),0);
  console.log(JSON.stringify({handoff:'existing DOMBrowser profile driver',urlRestored:true,httpOnlyCookieRestored:true,localStorageRestored:true,clientStopped:true,commitRequests:fixture.stats.commits}));
 }finally{await engine?.shutdown();await b?.close();await fixture?.close();if(dir)await rm(dir,{recursive:true,force:true})}
});
