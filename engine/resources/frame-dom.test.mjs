import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';

async function listen(handler){
 const server=http.createServer(handler);
 server.listen(0,'127.0.0.1');await once(server,'listening');
 return {server,url:'http://127.0.0.1:'+server.address().port,close:async()=>{server.closeAllConnections();await new Promise(r=>server.close(r))}};
}
const html=(res,body)=>res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html>'+body);
const contains=(e,text)=>JSON.stringify(e).includes(text);
test('nested cross-origin documents use rrweb attachment events, route actions and do not leak through postMessage',{timeout:90000},async()=>{
 let root,child,viewer,browser,engine,dir,sid;
 const owner='frame-dom-fixture';
 try{
  root=await listen((req,res)=>{
   if(req.url==='/nested')return html(res,'<button id="nested" onclick="this.textContent=\'Nested after\'">Nested before</button>');
   return html(res,'<style>body{margin:0}iframe{display:block;border:0;width:400px;height:180px}</style><script>window.rrwebLeaks=0;addEventListener("message",e=>{if(e.data?.type==="rrweb")rrwebLeaks++})</script><button id="hide" onclick="document.querySelector(\'iframe\').remove()">Close iframe</button><iframe id="outer" src="'+child.url+'/child"></iframe>');
  });
  child=await listen((req,res)=>html(res,'<style>body{margin:0;background:#aabbcc}iframe{width:240px;height:60px;border:0}</style><script>window.rrwebLeaks=0;addEventListener("message",e=>{if(e.data?.type==="rrweb")rrwebLeaks++})</script><button id="child" onclick="this.textContent=\'Child after\'">Child before</button><iframe id="inner" src="'+root.url+'/nested"></iframe>'));
  dir=await mkdtemp(join(tmpdir(),'frame-dom-test-'));
  const sites=join(dir,'sites.json');
  await writeFile(sites,JSON.stringify({fixture:{start:root.url,origins:[root.url,child.url]}}));
  process.env.DOM_MIRROR_SITES=sites;process.env.DOM_MIRROR_FRAME_DOM='1';
  engine=await import('../browser.mjs');
  const opened=await engine.open(owner,{service:'fixture'});sid=opened.session_id;
  let batch;
  const deadline=Date.now()+12000;
  do{batch=(await engine.snapshot(owner,{session_id:sid,view:'dom'})).meta.mirror;
   if(batch.events.some(e=>e.data?.isAttachIframe&&contains(e,'Child before'))&&batch.events.some(e=>e.data?.isAttachIframe&&contains(e,'Nested before')))break;
   await delay(100);
  }while(Date.now()<deadline);
  assert.ok(batch.events.some(e=>e.data?.isAttachIframe&&contains(e,'Child before')),'cross-origin child must be attached as DOM');
  assert.ok(batch.events.some(e=>e.data?.isAttachIframe&&contains(e,'Nested before')),'nested child must be attached as DOM');
  assert.equal(batch.pixels.regions.length,0,'semantic iframe must not emit JPEG overlay');
  const leaks=await engine.withSession(owner,sid,undefined,async s=>Promise.all(s.page.frames().map(f=>f.evaluate(()=>window.rrwebLeaks||0))));
  assert.deepEqual(leaks,leaks.map(()=>0),'no cross-origin DOM events on website postMessage');
  viewer=await listen((q,res)=>html(res,'<div id="root"></div><script>'+engine.rrwebBundle.replace(/<\/script/gi,'<\\/script')+'</script>'));
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:920,height:650}});
  await page.goto(viewer.url);
  await page.evaluate(events=>{window.player=new rrweb.Replayer([],{root:document.querySelector('#root'),liveMode:true,useVirtualDom:false,showWarning:false});player.startLive(Date.now());for(const e of events)player.addEvent(e)},batch.events);
  const replay=page.frameLocator('#root iframe'),outer=replay.frameLocator('#outer'),inner=outer.frameLocator('#inner');
  await outer.locator('#child').filter({hasText:'Child before'}).waitFor({timeout:12000});
  await inner.locator('#nested').waitFor({timeout:12000});
  const childId=await page.evaluate(()=>player.getMirror().getId(document.querySelector('#root iframe').contentDocument.querySelector('#outer').contentDocument.querySelector('#child')));
  const nestedId=await page.evaluate(()=>player.getMirror().getId(document.querySelector('#root iframe').contentDocument.querySelector('#outer').contentDocument.querySelector('#inner').contentDocument.querySelector('#nested')));
  assert.ok(childId>0&&nestedId>0&&childId!==nestedId);
  await engine.act(owner,{session_id:sid,action:'click',target:batch.generation+'.d'+nestedId});
  let next;const changed=Date.now()+8000;
  do{next=(await engine.snapshot(owner,{session_id:sid,view:'dom',after:batch.cursor})).meta.mirror;if(next.events.some(e=>contains(e,'Nested after')))break;await delay(50)}while(Date.now()<changed);
  assert.ok(next.events.some(e=>contains(e,'Nested after')),'nested action must update original recorder');
  await page.evaluate(events=>{for(const e of events)player.addEvent(e)},next.events);
  await inner.locator('#nested').filter({hasText:'Nested after'}).waitFor({timeout:8000});
  assert.equal(await outer.locator('#child').textContent(),'Child before');
  const hideId=await page.evaluate(()=>player.getMirror().getId(document.querySelector('#root iframe').contentDocument.querySelector('#hide')));
  await engine.act(owner,{session_id:sid,action:'click',target:batch.generation+'.d'+hideId});
  await assert.rejects(engine.act(owner,{session_id:sid,action:'click',target:batch.generation+'.d'+nestedId}),/stale|no longer|unknown/i);
  console.log(JSON.stringify({fixture:'nested cross-origin DOM',childId,nestedId,overlays:batch.pixels.regions.length,leaks}));
 }finally{await browser?.close();if(engine)await engine.shutdown();await viewer?.close();await child?.close();await root?.close();if(dir)await rm(dir,{recursive:true,force:true})}
});
