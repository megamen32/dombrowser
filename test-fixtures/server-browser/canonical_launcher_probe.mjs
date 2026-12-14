#!/usr/bin/env node
// Reusable local/CI launcher probe. Owns both servers and sandboxed viewer.
// Requires public IANA access; the public blank session deliberately cannot use
// the reserved offline fixture. No production service or access policy changes.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync,existsSync} from 'node:fs';
import {dirname,join,resolve,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {openOwnedTabFixture,probeTabStrip,tabFixtureURL} from './tab_strip_probe.mjs';

const root=dirname(fileURLToPath(import.meta.url));
const engineDir=resolve(process.env.FIXTURE_ENGINE_DIR||join(root,'../../engine'));
const adapterDir=resolve(process.env.FIXTURE_ADAPTER_DIR||join(engineDir,'../adapters/scramjet'));
const binary=process.env.DOMBROWSER_TEST_BINARY,assets=process.env.DOMBROWSER_TEST_ASSETS;
const reportPath=resolve(process.env.DOMBROWSER_TEST_REPORT||join(root,'reports/canonical-launcher-probe.json'));
const destination='https://www.iana.org/domains/reserved',startURL='https://airlockrun.ru/';
const scenario=process.env.DOMBROWSER_TEST_SCENARIO||'all';assert.ok(['all','tabs'].includes(scenario),'DOMBROWSER_TEST_SCENARIO must be all or tabs');
const policy={DOMBROWSER_ENABLE_SCRAMJET:'false',DOMBROWSER_ENABLE_DOM:'true',DOMBROWSER_ENABLE_SCREEN:'true',DOMBROWSER_START_URL:startURL};
const report={profile:scenario==='tabs'?'canonical-offline-tab-strip-v1':'canonical-public-root-cold-entry-v1',boundary:'owned-canonical-launcher',releaseAcceptance:false,tabStripRegressionVersion:1,
  status:'failed',productionChanged:false,cases:[],timings:[],startRequests:[],pageErrors:[],unexpectedHttpRequests:[],cleanupErrors:[],modePolicy:policy,
  networkDependency:scenario==='tabs'?{target:tabFixtureURL,offline:true,reason:'Only the separately owned built-in fixture session is exercised; public-root acceptance is not claimed.'}:{target:destination,offline:false,reason:'Public-root startup still uses IANA; the additional tab-strip fixture itself is offline.'}};
const began=performance.now(),at=()=>Number((performance.now()-began).toFixed(3));
const own=mkdtempSync(join(tmpdir(),'dbl-')),nativeTmp=join(own,'n'),stateDir=join(own,'state'),socketPath=join(own,'control.sock');
for(const p of [nativeTmp,stateDir])mkdirSync(p,{mode:0o700});
let native,adapter,browser,page,nativeExit,adapterExit,adapterStopping=false,base='',primary='',resourceOrigin='',auth='',engineSecret='',phase='configuration';
let nativeLog='',adapterLog='',releaseFirst,firstSeenResolve,firstHeld=false,holdTimer,holdTrace={},currentSession,fixturePrepared,fixtureResolved=false;
const secrets=new Set(),sessions=new Map(),viewTokens=new Map();
const firstSeen=new Promise(resolve=>{firstSeenResolve=resolve;}),firstReleased=new Promise(resolve=>{releaseFirst=resolve;});
const sha=data=>createHash('sha256').update(data).digest('hex'),hash=path=>sha(readFileSync(path));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function safe(error){let text=error?.message||String(error);for(const value of secrets)if(value)text=text.replaceAll(value,'<redacted>');return text.replace(/#\S+/g,'#<capability>').replace(/\b(?:Launch|View|Engine|Bearer)\s+\S+/g,'<authorization>').slice(0,2000);}
const record=(name,evidence)=>{report.cases.push({name,status:'passed',evidence});console.log(JSON.stringify({case:name,status:'passed'}));};
const timed=(name,start,evidence={})=>{const end=at();report.timings.push({name,start_ms:start,end_ms:end,duration_ms:Number((end-start).toFixed(3)),...evidence});};
async function until(fn,label,ms=20000){const deadline=Date.now()+ms;let last;while(Date.now()<deadline){try{const value=await fn();if(value)return value;}catch(error){last=error;}if(native&&native.exitCode!==null)throw Error('Owned native exited early');if(adapter&&!adapterStopping&&adapter.exitCode!==null)throw Error('Owned adapter exited early');await delay(100);}throw Error(label+(last?': '+safe(last):''));}
async function bounded(promise,ms,label){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]);}finally{clearTimeout(timer);}}
async function freePort(){const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;await new Promise(r=>server.close(r));return port;}
async function nativeRequest(action,body={}){const r=await fetch(base+'/internal/client/'+action,{method:'POST',headers:{Authorization:'Engine '+engineSecret,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});assert.equal(r.status,200);return r.json();}
async function status(id){const s=await nativeRequest('status',{session_id:id});assert.equal(s.session_id,id);assert.equal(s.server_only,true);assert.equal(s.alive,true);assert.deepEqual(s.allowedModes,['dom','pixels']);return s;}
async function metrics(){const r=await fetch(base+'/internal/metrics',{headers:{Authorization:'Bearer '+auth},signal:AbortSignal.timeout(3000)});assert.equal(r.status,200);return r.json();}
async function frame(id){const r=await fetch(primary+'/view-api/rpc',{method:'POST',headers:{Authorization:'View '+viewTokens.get(id),'Content-Type':'application/json'},body:JSON.stringify({name:'browser_snapshot',arguments:{session_id:id,view:'dom',after:0}}),signal:AbortSignal.timeout(15000)});assert.equal(r.status,200);const body=await r.json();assert.ok(!body.isError,body.content?.[0]?.text);assert.ok(body._meta?.mirror);return body._meta.mirror;}
function rememberStart(value){
  if(typeof value?.url==='string'){secrets.add(value.url);const u=new URL(value.url);assert.equal(u.origin,primary);const token=decodeURIComponent(u.hash.slice(1));secrets.add(token);if(value.session_id)viewTokens.set(value.session_id,token);}
  if(value?.session_id){assert.equal(value.server_only,true);sessions.set(value.session_id,{closed:false});}
}
function observePage(p){
  p.setDefaultTimeout(15000);p.on('pageerror',error=>report.pageErrors.push(safe(error)));
  p.on('websocket',socket=>{const u=new URL(socket.url());if(u.host===new URL(primary).host&&u.pathname==='/view-api/ws'){report.viewerWebSockets=(report.viewerWebSockets||0)+1;socket.on('framereceived',event=>{if(Buffer.isBuffer(event.payload)&&event.payload.length>4)report.binaryFrames=(report.binaryFrames||0)+1;});}});
  p.on('response',async response=>{if(new URL(response.url()).pathname!=='/view-api/hello')return;try{const body=await response.json();report.timings.push({name:'viewer_hello_response',at_ms:at(),http_status:response.status(),session_id:body.structuredContent?.session_id});}catch{}});
}
async function startReply(p,action){
  const pending=p.waitForResponse(r=>new URL(r.url()).pathname==='/view-api/start',{timeout:30000});
  pending.catch(()=>{});
  await action();const response=await pending,value=await response.json();rememberStart(value);
  assert.equal(response.status(),200,safe(value.error||value.code||'Launcher failed'));assert.ok(value.session_id);return value;
}
async function domReady(p,id){
  const mirror=p.frameLocator('#surface iframe').first();
  await until(async()=>{const text=await mirror.locator('body').innerText({timeout:1500});return /IANA-managed Reserved Domains/i.test(text);},'Actual IANA DOM was not rendered');
  const f=await frame(id),s=await status(id);assert.equal(Boolean(f.fallback),false);assert.equal(s.display_mode,'dom');assert.equal(s.url,destination);assert.equal(f.active_tab,s.active_tab);return s;
}
async function changeMode(p,id,mode){
  const start=at();await p.locator('#mode-toggle').click();await p.locator('#settings-view-mode').click();
  assert.equal(await p.locator('#mode-scramjet').isVisible(),false);
  await p.locator(mode==='dom'?'#mode-dom':'#display').click();let evidence;
  if(mode==='dom'){await domReady(p,id);evidence={rendered_text:'IANA-managed Reserved Domains'};}
  else{const image=p.locator('#surface > [data-dom-mirror-pixel]').first();await image.waitFor({state:'visible'});
    const dimensions=await until(()=>image.evaluate(img=>img.complete&&img.naturalWidth>100&&img.naturalHeight>100?{width:img.naturalWidth,height:img.naturalHeight}:null),'Screen image did not decode');
    await until(async()=>{const f=await frame(id),s=await status(id);return f.fallback&&f.pixels?.full&&s.display_mode==='pixels';},'Native Screen mode not confirmed');
    evidence={...dimensions,screenshot_sha256:sha(await image.screenshot()),binary_frames:report.binaryFrames||0};assert.ok(evidence.binary_frames>0);}
  timed('mode_'+mode+'_first_presentation',start,evidence);return evidence;
}
async function expire(id){const closed=await nativeRequest('expire',{session_id:id});assert.equal(closed.closed,true);const proof=await nativeRequest('status',{session_id:id});assert.equal(proof.closed,true);sessions.set(id,{closed:true});}

try{
  assert.ok(binary&&existsSync(binary));assert.ok(assets&&existsSync(join(assets,'viewer.html')));
  const {chromium}=createRequire(join(engineDir,'package.json'))('playwright-core');
  auth=randomBytes(32).toString('hex');engineSecret=randomBytes(32).toString('hex');secrets.add(auth);secrets.add(engineSecret);
  const authFile=join(own,'mcp.token'),engineFile=join(own,'engine.token');writeFileSync(authFile,auth,{mode:0o600});writeFileSync(engineFile,engineSecret,{mode:0o600});
  const port=await freePort(),frontPort=await freePort();base='http://127.0.0.1:'+port;primary='http://127.0.0.1:'+frontPort;resourceOrigin='http://localhost:'+frontPort;
  const clean=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('DOM_')&&!name.startsWith('DOMBROWSER_')&&!name.startsWith('CLIENT_FIRST_')));
  report.binarySha256=hash(binary);report.runnerSha256=hash(fileURLToPath(import.meta.url));report.tabStripHelperSha256=hash(new URL('./tab_strip_probe.mjs',import.meta.url));report.assets={viewer:hash(join(assets,'viewer.html')),widget:hash(join(assets,'widget.html'))};
  report.runtimeFiles={};for(const [directory,names] of [[adapterDir,['viewer-server.mjs','go-backend.mjs']],[engineDir,['live-host.js','widget.js','viewer-bundle.mjs']]])for(const name of names)report.runtimeFiles[relative(resolve(engineDir,'..'),join(directory,name))]=hash(join(directory,name));
  phase='owned_native_start';let started=at();
  native=spawn(binary,['-listen',`127.0.0.1:${port}`,'-chrome',process.env.CHROME_BIN||'/usr/bin/google-chrome',
    '-fixture',join(engineDir,'fixture.html'),'-next',join(engineDir,'next.html'),'-rrweb',join(engineDir,'node_modules/rrweb/dist/rrweb.umd.min.cjs'),
    '-canonical-assets',assets,'-preview','-public-web','-mcp-token-file',authFile,'-client-token-file',engineFile,'-public-base',primary,'-resource-origin',resourceOrigin],
    {cwd:own,env:{...clean,...policy,TMPDIR:nativeTmp,DOM_MIRROR_FRAME_DOM:'1',DOM_MIRROR_NATIVE_MEDIA:'1',DOM_MIRROR_CHROME_IDLE_MS:'50'},stdio:['ignore','pipe','pipe']});
  nativeExit=once(native,'exit');nativeExit.catch(()=>{});for(const stream of [native.stdout,native.stderr])stream.on('data',data=>{nativeLog=(nativeLog+data).slice(-6000);});
  await until(async()=>{const r=await fetch(base+'/healthz',{signal:AbortSignal.timeout(1000)});return r.ok;},'Native readiness');timed('native_service_ready',started);
  report.initialMetrics=await metrics();assert.equal(report.initialMetrics.capacity.sessions,0);assert.equal(report.initialMetrics.capacity.pending,0);assert.equal(report.initialMetrics.chromiumRunning,false);
  phase='owned_adapter_start';
  adapter=spawn(process.execPath,['viewer-server.mjs'],{cwd:adapterDir,env:{...clean,...policy,PORT:String(frontPort),CLIENT_FIRST_ORIGIN:primary,CLIENT_FIRST_MIRROR_ORIGIN:resourceOrigin,
    CLIENT_FIRST_SOCKET:socketPath,DOM_GO_ENGINE_URL:base,DOM_GO_ENGINE_TOKEN_FILE:engineFile,DOM_MIRROR_RESOURCE_ORIGIN:resourceOrigin,DOMBROWSER_LAUNCHER_STATE_DIR:stateDir,DOMBROWSER_PUBLIC_LAUNCH:'true'},stdio:['ignore','pipe','pipe']});
  adapterExit=once(adapter,'exit');adapterExit.catch(()=>{});for(const stream of [adapter.stdout,adapter.stderr])stream.on('data',data=>{adapterLog=(adapterLog+data).slice(-6000);});
  await until(async()=>existsSync(socketPath)&&(await fetch(primary+'/',{signal:AbortSignal.timeout(1000)})).ok,'Adapter readiness');
  report.publicLauncherRequests=0;
  phase='sandboxed_viewer';browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true,timeout:15000});
  report.browserVersion=browser.version();report.chromiumSandbox=true;const context=await browser.newContext({viewport:{width:1280,height:1000},serviceWorkers:'block'});
  await context.route('**/*',async route=>{
    const request=route.request(),u=new URL(request.url());
    if(['http:','https:'].includes(u.protocol)&&![primary,resourceOrigin].includes(u.origin)){report.unexpectedHttpRequests.push({method:request.method(),origin:u.origin,path:u.pathname});return route.abort('blockedbyclient');}
    if(u.origin===primary&&u.pathname==='/view-api/launcher'){
      report.publicLauncherRequests++;const requestAt=at();
      try{
        const headers=await request.allHeaders();assert.equal(request.method(),'POST');assert.equal(headers.origin,primary);assert.equal(headers.authorization,undefined);
        const entry=await request.frame().evaluate(()=>globalThis.__launcherProbeCleanEntry);
        assert.deepEqual(entry,{url:primary+'/',localEntries:0,sessionEntries:0});
        const response=await route.fetch({timeout:15000}),value=await response.json();
        if(typeof value.launcher_token==='string')secrets.add(value.launcher_token);
        assert.equal(response.status(),200,safe(value.error||'Public launcher issuance failed'));
        assert.ok(value.launcher_token);assert.equal(value.startURL,startURL);assert.deepEqual(value.allowedModes,['dom','pixels']);
        assert.equal(value.session_id,undefined);assert.equal(value.url,undefined);
        const m=await metrics();assert.equal(m.capacity.sessions,0);assert.equal(m.capacity.pending,0);assert.equal(report.startRequests.length,0);
        timed('public_launcher_issue_http',requestAt);
        record('clean_public_root_bootstrap_without_native_allocation',{entry,private_link_used:false,authorization_sent:false,
          method:'POST',path:'/view-api/launcher',start_url:value.startURL,allowed_modes:value.allowedModes,sessions:0,pending:0});
        await route.fulfill({response});
      }catch(error){report.publicLauncherFailure=safe(error);await route.abort('failed').catch(()=>{});}return;
    }
    if(u.origin===primary&&u.pathname==='/view-api/start'){
      const requestAt=at(),body=request.postDataJSON();const entry={request_at_ms:requestAt,url:body.url};report.startRequests.push(entry);
      const first=!firstHeld;if(first){firstHeld=true;holdTrace.request_at_ms=requestAt;firstSeenResolve();holdTimer=setTimeout(releaseFirst,25000);}
      try{const response=await route.fetch({timeout:30000}),value=await response.json();rememberStart(value);entry.backend_response_at_ms=at();entry.http_status=response.status();entry.session_id=value.session_id;entry.reused=value.reused;entry.error=value.error?safe(value.error):undefined;
        report.timings.push({name:first?'cold_native_session_allocation_http':'native_session_start_http',start_ms:requestAt,end_ms:entry.backend_response_at_ms,duration_ms:Number((entry.backend_response_at_ms-requestAt).toFixed(3)),boundary:'real POST start through adapter/native response; includes Chrome startup when cold, not Chrome-only',reused:value.reused});
        if(first){holdTrace.backend_response_at_ms=at();await firstReleased;clearTimeout(holdTimer);holdTrace.response_released_at_ms=at();}
        await route.fulfill({response});entry.browser_response_published_at_ms=at();
      }catch(error){entry.error=safe(error);await route.abort('failed').catch(()=>{});}return;
    }
    return route.continue();
  });
  if(scenario==='all'){
  page=await context.newPage();observePage(page);
  await page.addInitScript(()=>{if(window===window.top)globalThis.__launcherProbeCleanEntry={url:location.href,localEntries:localStorage.length,sessionEntries:sessionStorage.length};});
  assert.deepEqual(await context.cookies(primary),[]);phase='cold_home_queued_navigation';started=at();
  const firstReply=page.waitForResponse(r=>new URL(r.url()).pathname==='/view-api/start',{timeout:35000});
  firstReply.catch(()=>{});
  await page.goto(primary+'/',{waitUntil:'domcontentloaded',timeout:15000});await bounded(firstSeen,10000,'No automatic warmup start');
  await page.locator('#home-search').waitFor({state:'visible'});assert.equal(await page.locator('#home-search').isEnabled(),true);assert.equal(await page.locator('#address').isEnabled(),true);
  await page.locator('#home-search').fill(destination);holdTrace.user_enter_at_ms=at();await page.locator('#home-search').press('Enter');
  assert.equal(report.startRequests.length,1,'Pending URL entry duplicated the warmup request');assert.equal(report.startRequests[0].url,'');
  releaseFirst();const firstResponse=await firstReply,opened=await firstResponse.json();rememberStart(opened);assert.equal(firstResponse.status(),200,safe(opened.error||'Start failed'));
  currentSession=opened.session_id;assert.ok(currentSession);const firstState=await domReady(page,currentSession);const initialTab=firstState.active_tab;
  assert.equal(report.startRequests.length,1);assert.ok(holdTrace.response_released_at_ms>=holdTrace.user_enter_at_ms);assert.equal(new URL(page.url()).hash,'');
  timed('cold_entry_to_first_rendered_dom',started);timed('queued_url_enter_to_visible_iana',holdTrace.user_enter_at_ms);
  report.heldWarmup=holdTrace;record('cold_home_queues_url_during_real_warmup',{session_id:currentSession,active_tab:initialTab,url:firstState.url,start_requests:1,home_enabled:true,address_enabled:true,response_barrier:'exact real response held until user Enter',rendered_text:'IANA-managed Reserved Domains'});
  phase='real_mode_switches';const screenEvidence=await changeMode(page,currentSession,'pixels');let s=await status(currentSession);assert.equal(s.active_tab,initialTab);assert.equal(s.url,destination);
  const domEvidence=await changeMode(page,currentSession,'dom');s=await status(currentSession);assert.equal(s.active_tab,initialTab);assert.equal(s.url,destination);
  report.mode_sequence=['dom','pixels','dom'];record('dom_screen_dom_same_native_session',{session_id:currentSession,active_tab:initialTab,screen:screenEvidence,dom:domEvidence});
  phase='same_tab_reload';started=at();const origin=await page.evaluate(()=>performance.timeOrigin);await page.reload({waitUntil:'domcontentloaded'});s=await domReady(page,currentSession);assert.equal(s.active_tab,initialTab);assert.notEqual(await page.evaluate(()=>performance.timeOrigin),origin);timed('reload_to_rendered_dom',started);record('same_tab_reload_retains_native',{session_id:currentSession,active_tab:initialTab});
  phase='new_tab_saved_grant';const oldPage=page;page=await context.newPage();observePage(page);
  await page.addInitScript(()=>{if(window===window.top)globalThis.__launcherProbeHadViewAtBoot=Boolean(sessionStorage.getItem('dombrowser:view-token'));});
  started=at();const reused=await startReply(page,()=>page.goto(primary+'/',{waitUntil:'domcontentloaded'}));
  assert.equal(await page.evaluate(()=>globalThis.__launcherProbeHadViewAtBoot),false);assert.equal(reused.session_id,currentSession);assert.equal(reused.reused,true);
  s=await domReady(page,currentSession);assert.equal(s.active_tab,initialTab);timed('new_tab_saved_grant_to_rendered_dom',started);await oldPage.close();
  record('new_tab_root_reuses_saved_grant',{session_id:currentSession,active_tab:initialTab,initial_view_token_absent:true,new_start_reused:true,fragment_absent:new URL(page.url()).hash===''});
  phase='owned_expiry_recovery';const oldSession=currentSession;await expire(oldSession);started=at();
  const fresh=await startReply(page,()=>page.reload({waitUntil:'domcontentloaded'}));assert.notEqual(fresh.session_id,oldSession);assert.equal(fresh.reused,false);currentSession=fresh.session_id;
  timed('expired_view_to_fresh_native_session',started);await page.locator('#home-search').waitFor({state:'visible'});await page.locator('#home-search').fill(destination);const navigationAt=at();await page.locator('#home-search').press('Enter');
  const recovered=await domReady(page,currentSession);timed('recovery_url_enter_to_rendered_dom',navigationAt);assert.equal((await nativeRequest('status',{session_id:oldSession})).closed,true);
  record('expired_owned_session_recovers_via_same_grant',{old_session_id:oldSession,new_session_id:currentSession,old_closed:true,new_alive:recovered.alive,new_url:recovered.url});
  assert.equal(report.publicLauncherRequests,1,'Reload/new tab/recovery must reuse the automatically issued access');
  }
  phase='owned_native_tab_strip_fixture';
  const fixture=await openOwnedTabFixture({controlPath:socketPath,onPrepared:value=>{fixturePrepared=value;secrets.add(value.launchToken);},onOpened:value=>{rememberStart(value);fixtureResolved=true;}});
  const previousPage=page;page=await context.newPage();observePage(page);
  await page.goto(fixture.url,{waitUntil:'domcontentloaded',timeout:15000});
  report.tabStrip=await probeTabStrip({page,sessionId:fixture.session_id,readFrame:frame,readStatus:status,until,record,timed,at});
  await page.close();page=previousPage;await expire(fixture.session_id);
  if(scenario==='tabs')assert.equal(report.publicLauncherRequests,0,'Offline fixture setup is separate from public-root startup');
  assert.deepEqual(report.unexpectedHttpRequests,[]);assert.deepEqual(report.pageErrors,[]);assert.ok(report.viewerWebSockets>0);report.status='passed';
}catch(error){
  report.cases.push({name:phase,status:'failed',error:safe(error)});
  if(page&&!page.isClosed())try{const visible=await page.evaluate(()=>({error:document.querySelector('#error')?.textContent,state:document.querySelector('#state')?.textContent,homeVisible:!!document.querySelector('#home-search')?.getClientRects().length}));report.visibleFailure={...visible,error:safe(visible.error||''),state:safe(visible.state||'')};}catch{}
}finally{
  clearTimeout(holdTimer);releaseFirst();if(browser)try{await browser.close();}catch(error){report.cleanupErrors.push(safe(error));}
  report.ownedViewerClosed=!browser||!browser.isConnected();
  if(fixturePrepared&&!fixtureResolved)try{await openOwnedTabFixture({controlPath:socketPath,prepared:fixturePrepared,onOpened:value=>{rememberStart(value);fixtureResolved=true;}});}catch(error){report.cleanupErrors.push(safe(error));}
  report.unresolvedFixtureLaunch=Boolean(fixturePrepared&&!fixtureResolved);
  for(const [id,value] of sessions)if(!value.closed)try{await expire(id);}catch(error){report.cleanupErrors.push(safe(error));}
  report.sessions=sessions.size;report.ownedSessionsClosed=[...sessions.values()].every(value=>value.closed);
  if(adapter&&adapter.exitCode===null){adapterStopping=true;adapter.kill('SIGTERM');try{await bounded(adapterExit,7000,'Owned adapter stop');}catch(error){report.cleanupErrors.push(safe(error));adapter.kill('SIGKILL');await adapterExit.catch(()=>{});}}
  report.ownedAdapterStopped=!adapter||adapter.exitCode!==null||adapter.signalCode!==null;
  if(native&&native.exitCode===null){try{report.finalMetrics=await until(async()=>{const m=await metrics();return m.capacity.sessions===0&&m.capacity.pending===0&&!m.chromiumRunning&&m;},'Owned native resources did not become idle',10000);}catch(error){report.cleanupErrors.push(safe(error));}
    native.kill('SIGTERM');try{await bounded(nativeExit,7000,'Owned native stop');}catch(error){report.cleanupErrors.push(safe(error));native.kill('SIGKILL');await nativeExit.catch(()=>{});}}
  report.ownedNativeStopped=!native||native.exitCode!==null||native.signalCode!==null;if(nativeLog)report.nativeLog=safe(nativeLog);if(adapterLog)report.adapterLog=safe(adapterLog);
  rmSync(own,{recursive:true,force:true});report.privateTmpRemoved=!existsSync(own);
  if(report.cleanupErrors.length||!report.ownedViewerClosed||!report.ownedSessionsClosed||!report.ownedAdapterStopped||!report.ownedNativeStopped||!report.privateTmpRemoved||report.unresolvedFixtureLaunch)report.status='failed';
  report.seconds=Number(((performance.now()-began)/1000).toFixed(3));mkdirSync(dirname(reportPath),{recursive:true});writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n',{mode:0o600});
}
console.log(JSON.stringify({status:report.status,profile:report.profile,report:reportPath}));process.exitCode=report.status==='passed'?0:1;
