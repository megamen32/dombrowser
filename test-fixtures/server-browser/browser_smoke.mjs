#!/usr/bin/env node
// Fixture baseline only. This never accepts the DOMBrowser renderer.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join, resolve, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=dirname(fileURLToPath(import.meta.url));
const reportPath=resolve(process.env.FIXTURE_REPORT || join(root,'reports/fixture-browser-smoke-node.json'));
const report={profile:'fixture-browser-smoke-v2',status:'failed',cases:[],dombrowserAcceptance:'not_run',productionChanged:false,chromiumSandbox:true,unexpectedHttpRequests:[],pageErrors:[]};
const started=performance.now();
const snapshot=()=>globalThis.__DOMBROWSER_FIXTURE__?.snapshot();
const pixels=({id,x,y,video})=>{
  const source=document.getElementById(id),canvas=video?document.createElement('canvas'):source;
  if(video){canvas.width=source.videoWidth;canvas.height=source.videoHeight;canvas.getContext('2d').drawImage(source,0,0);}
  const p=canvas.getContext('2d').getImageData(x,y,2,2).data;
  return [0,1,2].map(c=>Math.round((p[c]+p[c+4]+p[c+8]+p[c+12])/4));
};
let phase='browser_availability',server,browser,serverExit,serverStderr='';
const pass=(name,evidence)=>report.cases.push({name,status:'passed',evidence});
const within=(promise,ms,label)=>{
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]).finally(()=>clearTimeout(timer));
};
try{
  const require=createRequire(join(resolve(process.env.FIXTURE_ENGINE_DIR||process.cwd()),'package.json'));
  const {chromium}=require('playwright-core');
  const executable=process.env.CHROME_BIN||'/usr/bin/google-chrome';
  if(!existsSync(executable))throw Object.assign(Error('Selected browser is missing'),{blocked:true});
  report.browserExecutable=executable;
  server=spawn('python3',[join(root,'server.py'),'--port','0','--frame-port','0'],{stdio:['ignore','pipe','pipe']});
  serverExit=once(server,'exit');
  server.stderr.on('data',b=>{serverStderr=(serverStderr+b.toString()).slice(-1800);});
  let pending='';
  const config=await within(new Promise((res,rej)=>{
    server.on('error',rej);
    server.stdout.on('data',b=>{pending+=b.toString();if(pending.includes('\n')){try{res(JSON.parse(pending.split('\n')[0]));}catch(e){rej(e);}}});
    server.once('exit',code=>rej(Error('Fixture server exited early '+code)));
  }),6000,'Fixture server startup timed out');
  const origins=[new URL(config.url).origin,config.frameOrigin];
  Object.assign(report,{runId:config.runId,origins});
  try{browser=await chromium.launch({executablePath:executable,headless:true,chromiumSandbox:true,timeout:15000});}
  catch(error){throw Object.assign(Error('Sandboxed browser launch failed: '+error.message),{blocked:true});}
  report.browserVersion=browser.version();
  const context=await browser.newContext({viewport:{width:1200,height:900},serviceWorkers:'block'});
  await context.route('**/*',route=>{
    const request=route.request(),url=new URL(request.url());
    if(['http:','https:'].includes(url.protocol)&&!origins.includes(url.origin)){
      report.unexpectedHttpRequests.push({method:request.method(),host:url.hostname,path:url.pathname.slice(0,180)});
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
  report.networkObservation='Browser-context HTTP(S), exact two fixture origins, service workers blocked';
  const page=await context.newPage();
  page.on('pageerror',error=>report.pageErrors.push(error.message.slice(0,700)));
  page.setDefaultTimeout(6000);
  phase='three_documents_ready';
  await page.goto(config.url,{waitUntil:'load',timeout:15000});
  await page.waitForFunction(()=>{const s=globalThis.__DOMBROWSER_FIXTURE__?.snapshot();return s?.ready||s?.error;},null,{timeout:15000});
  const outer=await (await page.locator('#outer-frame').elementHandle()).contentFrame();
  const leaf=await (await outer.locator('#inner-frame').elementHandle()).contentFrame();
  const docs=await Promise.all([page,outer,leaf].map(p=>p.evaluate(snapshot)));
  assert.deepEqual(docs.map(x=>x.documentRole),['main','frame-one','frame-two']);
  assert.deepEqual(docs.map(x=>x.origin),[origins[0],origins[1],origins[0]]);
  assert.ok(docs.every(x=>x.ready&&!x.error&&x.runId===config.runId));
  pass(phase,{bootIds:docs.map(x=>x.bootId),topology:'A → B → A'});

  phase='forms_and_keyboard';
  await page.locator('#text-input').fill('fixture-Ж7');
  await page.locator('#text-input').press('End');await page.locator('#text-input').press('Backspace');
  await page.locator('#text-area').fill('First line\nSecond line');
  await page.locator('#choice-select').selectOption('beta');await page.locator('#check-input').check();
  await page.locator('#range-input').click();await page.locator('#range-input').press('Home');await page.locator('#range-input').press('ArrowRight');
  await page.locator('#form-submit').click();
  const form=await page.evaluate(snapshot);
  assert.deepEqual(form.form.submitted,{text:'fixture-Ж',note:'First line\nSecond line',choice:'beta',checked:true,range:1});
  assert.equal(form.form.submissions,1);assert.ok(form.lastAction.trusted);
  assert.ok((await page.locator('#form-result').innerText()).includes('fixture-Ж'));pass(phase,form.form);

  phase='dynamic_dom_and_delayed_update';
  await page.locator('#add-item').click();assert.equal(await page.locator('#dynamic-list li').count(),3);
  await page.locator('#dynamic-list button[data-item-id="3"]').click();assert.equal((await page.evaluate(snapshot)).dynamic.selected,3);
  await page.locator('#remove-item').click();assert.equal(await page.locator('#dynamic-list li').count(),2);
  await page.locator('#toggle-details').click();assert.ok(await page.locator('#dynamic-details').isVisible());
  await page.locator('#schedule-update').click();
  await page.waitForFunction(()=>globalThis.__DOMBROWSER_FIXTURE__.snapshot().delayed.completed===1);
  const dynamic=await page.evaluate(snapshot);pass(phase,{dynamic:dynamic.dynamic,delayed:dynamic.delayed});

  phase='canvas_pixels_and_animation';
  const sample=()=>page.evaluate(pixels,{id:'main-canvas',x:60,y:60,video:false});
  assert.deepEqual(await sample(),[211,47,47]);await page.locator('#canvas-step').click();assert.deepEqual(await sample(),[22,163,74]);
  const before=(await page.evaluate(snapshot)).canvas.frameSeq;
  await page.locator('#canvas-animate').click();
  await page.waitForFunction(n=>globalThis.__DOMBROWSER_FIXTURE__.snapshot().canvas.frameSeq>=n+3,before);
  await page.locator('#canvas-animate').click();
  const canvas=(await page.evaluate(snapshot)).canvas;assert.ok(!canvas.animating&&canvas.frameSeq>before);
  const rgb=await sample();assert.deepEqual(rgb,[[211,47,47],[22,163,74],[37,99,235],[234,179,8]][canvas.phase]);
  pass(phase,{...canvas,sampleRGB:rgb,pixelReadScope:'original fixture only'});

  phase='cross_origin_frame_input';
  await outer.locator('#frame-one-input').fill('nested-Ж42');
  const count=(await outer.evaluate(snapshot)).actionSequence;await outer.locator('#frame-one-button').click();
  const changed=await outer.evaluate(snapshot);assert.equal(changed.actionSequence,count+1);assert.ok(changed.lastAction.trusted);
  assert.ok((await outer.locator('#frame-one-result').innerText()).includes('nested-Ж42'));pass(phase,{bootId:changed.bootId,lastAction:changed.lastAction});

  phase='nested_video_play_pause_and_seek_pixels';
  await leaf.locator('#video-play').click();
  await leaf.waitForFunction(()=>{const v=document.querySelector('#nested-video');return !v.paused&&v.currentTime>.15&&v.readyState>=2;});
  const progress=await leaf.evaluate(()=>{const v=document.querySelector('#nested-video');return {currentTime:v.currentTime,decodedFrames:v.getVideoPlaybackQuality().totalVideoFrames};});
  assert.ok(progress.decodedFrames>0);await leaf.locator('#video-pause').click();
  await leaf.waitForFunction(()=>document.querySelector('#nested-video').paused);
  await leaf.locator('#video-seek').click();
  await leaf.waitForFunction(()=>{const v=document.querySelector('#nested-video');return v.paused&&!v.seeking&&Math.abs(v.currentTime-2.5)<.05&&v.readyState>=2;});
  const videoRGB=await leaf.evaluate(pixels,{id:'nested-video',x:24,y:24,video:true});
  assert.ok(videoRGB.every((x,i)=>Math.abs(x-[22,163,74][i])<=24),JSON.stringify(videoRGB));
  assert.ok((await leaf.evaluate(snapshot)).lastAction.trusted);pass(phase,{progress,pausedSeekSeconds:2.5,sampleRGB:videoRGB,pixelReadScope:'original fixture only'});

  phase='scroll_resize_and_document_continuity';
  await page.locator('#scroll-bottom').click();await page.waitForFunction(()=>scrollY>500);const scrollY=await page.evaluate(()=>window.scrollY);
  await page.locator('#scroll-top').click();await page.waitForFunction(()=>window.scrollY===0);
  await page.setViewportSize({width:860,height:700});
  await page.waitForFunction(()=>globalThis.__DOMBROWSER_FIXTURE__.snapshot().viewport.width===860);
  const current=await Promise.all([page,outer,leaf].map(p=>p.evaluate(snapshot)));
  assert.deepEqual(current.map(x=>x.bootId),docs.map(x=>x.bootId));assert.equal(await page.locator('#text-input').inputValue(),'fixture-Ж');
  pass(phase,{scrollYReached:scrollY,viewport:current[0].viewport,sameDocuments:true});

  phase='controlled_navigation';await page.locator('#navigate-page-two').click();
  await page.waitForURL(origins[0]+'/page-two.html');await page.waitForFunction(()=>globalThis.__DOMBROWSER_FIXTURE__?.snapshot().ready===true);
  const dest=await page.evaluate(snapshot);assert.notEqual(dest.bootId,docs[0].bootId);assert.equal(dest.runId,config.runId);assert.equal(dest.documentRole,'page-two');
  pass(phase,{url:dest.url,bootId:dest.bootId,title:await page.title()});
  phase='no_external_http_or_script_errors';assert.deepEqual(report.unexpectedHttpRequests,[]);assert.deepEqual(report.pageErrors,[]);
  pass(phase,{unexpectedHttpRequests:0,pageErrors:0});report.status='passed';
}catch(error){
  report.status=error.blocked||error.code==='MODULE_NOT_FOUND'?'blocked':'failed';
  report.cases.push({name:phase,status:report.status,error:(error.stack||String(error)).slice(0,2200)});
}finally{
  report.cleanupErrors=[];
  if(browser){try{await browser.close();}catch(e){report.cleanupErrors.push(e.message);}}
  report.ownedBrowserClosed=!browser||!browser.isConnected();
  if(server&&server.exitCode===null&&server.signalCode===null){server.kill('SIGTERM');try{await within(serverExit,5000,'Fixture server cleanup timed out');}catch(e){report.cleanupErrors.push(e.message);server.kill('SIGKILL');await serverExit;}}
  report.ownedServersStopped=!server||server.exitCode!==null||server.signalCode!==null;
  if(serverStderr)report.serverStderr=serverStderr;
  if(report.cleanupErrors.length||!report.ownedBrowserClosed||!report.ownedServersStopped)report.status='failed';
  report.seconds=Number(((performance.now()-started)/1000).toFixed(3));
  report.fixtureFiles={};
  function inventory(dir){for(const name of readdirSync(dir,{withFileTypes:true})){const p=join(dir,name.name);if(name.isDirectory())inventory(p);else report.fixtureFiles[relative(join(root,'site'),p)]=createHash('sha256').update(readFileSync(p)).digest('hex');}}
  inventory(join(root,'site'));mkdirSync(dirname(reportPath),{recursive:true});writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n');
}
console.log(JSON.stringify({status:report.status,report:reportPath,dombrowserAcceptance:report.dombrowserAcceptance}));
process.exitCode={passed:0,failed:1,blocked:2}[report.status];
