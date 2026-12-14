#!/usr/bin/env node
// Post-deploy naked-root smoke. A fresh browser receives its access through
// the public UI. Administrative credentials are used only for own-session
// readback/cleanup; no private launcher link or preseeded browser storage.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,mkdirSync,lstatSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {openOwnedTabFixture,probeTabStrip,tabFixtureURL} from './tab_strip_probe.mjs';

const {values:arg}=parseArgs({options:{release:{type:'string'},'source-commit':{type:'string'},output:{type:'string'},
  browser:{type:'string',default:'/usr/bin/google-chrome'},'tab-strip-control-socket':{type:'string'},
  credential:{type:'string',default:'/run/credentials/dombrowser-client-first.service/engine.token'}}});
const primary='https://dombrowser.bezrabotnyi.com',engine='http://127.0.0.1:37863',target='https://www.iana.org/domains/reserved';
const report={profile:'production-public-root-dom-screen-v1',status:'failed',primary,cases:[],timings:[],cleanup:{},
  browser_startup_scope:'fresh viewer entry; production Chromium may already serve other users'};
const began=performance.now(),at=()=>Number((performance.now()-began).toFixed(3));
const hash=value=>createHash('sha256').update(value).digest('hex'),delay=ms=>new Promise(r=>setTimeout(r,ms));
let phase='configuration',secret='',bootstrap,browser,page,output,privatePath,reportPath,latestScreen,wsCount=0,binaryCount=0,fixturePrepared,fixtureResolved=false;
const secrets=new Set(),sessions=new Map(),viewTokens=new Map();let startRequests=0,startResponses=0,launcherRequests=0;
const record=(name,evidence)=>{report.cases.push({name,status:'passed',evidence});console.log(JSON.stringify({case:name,status:'passed'}));};
function safe(value){let text=value?.message||String(value);for(const token of secrets)if(token)text=text.replaceAll(token,'<redacted>');return text.replace(/#\S+/g,'#<capability>').replace(/\b(?:Launch|View|Engine|Bearer)\s+\S+/g,'<authorization>').slice(0,2000);}
function timing(name,start){const end=at();report.timings.push({name,start_ms:start,end_ms:end,duration_ms:Number((end-start).toFixed(3)),boundary:'observed readiness including native status confirmation'});}
async function until(fn,label,ms=20000){const end=Date.now()+ms;let error;while(Date.now()<end){try{const value=await fn();if(value)return value;}catch(e){error=e;}await delay(100);}throw Error(label+(error?': '+safe(error):''));}
function privateRecord(){writeFileSync(privatePath,JSON.stringify({test_only:true,automatically_issued_access:bootstrap,fixture_prepared:fixturePrepared,sessions:[...sessions.keys()]},null,2)+'\n',{mode:0o600});}
async function native(action,id){const r=await fetch(engine+'/internal/client/'+action,{method:'POST',headers:{Authorization:'Engine '+secret,'Content-Type':'application/json'},body:JSON.stringify({session_id:id}),signal:AbortSignal.timeout(15000)});assert.equal(r.status,200);return r.json();}
async function status(id){const s=await native('status',id);assert.equal(s.session_id,id);assert.equal(s.server_only,true);assert.equal(s.alive,true);assert.deepEqual(s.allowedModes,['dom','pixels']);return s;}
async function frame(id){const r=await fetch(primary+'/view-api/rpc',{method:'POST',headers:{Authorization:'View '+viewTokens.get(id),'Content-Type':'application/json'},body:JSON.stringify({name:'browser_snapshot',arguments:{session_id:id,view:'dom',after:0}}),signal:AbortSignal.timeout(15000)});assert.equal(r.status,200);const body=await r.json();assert.ok(!body.isError,body.content?.[0]?.text);assert.ok(body._meta?.mirror);return body._meta.mirror;}
function remember(value){
  if(typeof value?.url==='string'){secrets.add(value.url);const u=new URL(value.url);assert.equal(u.origin,primary);const token=decodeURIComponent(u.hash.slice(1));secrets.add(token);if(value.session_id)viewTokens.set(value.session_id,token);}
  assert.equal(value.server_only,true);assert.ok(value.session_id);if(!sessions.has(value.session_id))sessions.set(value.session_id,{closed:false});privateRecord();
}
function watch(p){
  p.setDefaultTimeout(15000);
  p.on('request',r=>{const path=new URL(r.url()).pathname;if(path==='/view-api/start')startRequests++;if(path==='/view-api/launcher')launcherRequests++;});
  p.on('response',async r=>{if(new URL(r.url()).pathname!=='/view-api/start')return;try{const value=await r.json();startResponses++;if(r.status()===200)remember(value);}catch{}});
  p.on('websocket',socket=>{
    const u=new URL(socket.url());if(u.origin!=='wss://dombrowser.bezrabotnyi.com'||u.pathname!=='/view-api/ws')return;
    const sequence=++wsCount;
    socket.on('framereceived',event=>{if(!Buffer.isBuffer(event.payload)||event.payload.length<4)return;
      try{const b=event.payload,n=b.readUInt32BE(0);if(n<2||n>16000000||n>b.length-4)return;
        const m=JSON.parse(b.subarray(4,4+n).toString('utf8')),v=m.value;
        if(m.event!=='mirror'||!sessions.has(v?.session_id)||!v.fallback||!v.pixels?.full)return;
        const sizes=(v.pixels.regions||[]).map(r=>r.jpeg_size);
        if(!sizes.length||sizes.some(size=>!Number.isSafeInteger(size)||size<=0)||sizes.reduce((a,b)=>a+b,0)!==b.length-4-n)return;
        binaryCount++;latestScreen={sequence,session_id:v.session_id,active_tab:v.active_tab,url:v.url,jpeg_bytes:b.length-4-n};
      }catch{}});
  });
}
async function startReply(p,action){
  const began=at(),pending=p.waitForResponse(r=>new URL(r.url()).pathname==='/view-api/start',{timeout:35000});pending.catch(()=>{});
  await action();const response=await pending,value=await response.json();
  if(response.status()!==200){report.startFailure={http_status:response.status(),code:value.code,error:safe(value.error||'Start failed')};throw Error('Automatic launcher start failed');}
  remember(value);timing('viewer_entry_to_start_response',began);return value;
}
async function dom(p,id){
  await until(async()=>/IANA-managed Reserved Domains/i.test(await p.frameLocator('#surface iframe').first().locator('body').innerText({timeout:1500})),'Actual IANA DOM is not visible');
  const s=await status(id);assert.equal(s.display_mode,'dom');assert.equal(s.url,target);return s;
}
async function switchMode(p,id,mode){
  const began=at(),previousBinary=binaryCount;await p.locator('#mode-toggle').click();await p.locator('#settings-view-mode').click();
  assert.equal(await p.locator('#mode-scramjet').isVisible(),false);await p.locator(mode==='dom'?'#mode-dom':'#display').click();
  let evidence;
  if(mode==='dom'){await dom(p,id);evidence={rendered_text:'IANA-managed Reserved Domains'};}
  else{await until(()=>binaryCount>previousBinary&&latestScreen?.session_id===id&&latestScreen.url===target,'Real WSS Screen frame missing');
    const image=p.locator('#surface > [data-dom-mirror-pixel]').first();await image.waitFor({state:'visible'});
    const dimensions=await until(()=>image.evaluate(img=>img.complete&&img.naturalWidth>100&&img.naturalHeight>100?{width:img.naturalWidth,height:img.naturalHeight}:null),'Screen image did not decode');
    const s=await status(id);assert.equal(s.display_mode,'pixels');assert.equal(latestScreen.active_tab,s.active_tab);
    evidence={...dimensions,binary_frames:binaryCount,wire_jpeg_bytes:latestScreen.jpeg_bytes,screenshot_sha256:hash(await image.screenshot())};}
  timing('mode_'+mode+'_presented_and_confirmed',began);return evidence;
}

try{
  assert.ok(arg.output&&arg.release&&/^[a-f0-9]{40}$/.test(arg['source-commit']||''));assert.notEqual(process.getuid?.(),0,'Run as roomhacker with sandbox intact');
  output=resolve(arg.output);mkdirSync(output,{mode:0o700});privatePath=join(output,'private-test-grant.json');reportPath=join(output,'report.json');
  const manifestBytes=readFileSync(join(arg.release,'RELEASE.json')),manifest=JSON.parse(manifestBytes);assert.equal(manifest.source_commit,arg['source-commit']);
  report.expected_source_commit=arg['source-commit'];report.release_manifest_sha256=hash(manifestBytes);report.runner_sha256=hash(readFileSync(fileURLToPath(import.meta.url)));report.tab_strip_helper_sha256=hash(readFileSync(new URL('./tab_strip_probe.mjs',import.meta.url)));
  const st=lstatSync(arg.credential);assert.ok(st.isFile()&&(st.mode&0o077)===0);secret=readFileSync(arg.credential,'utf8').trim();assert.match(secret,/^[\x21-\x7e]{32,4096}$/);secrets.add(secret);
  const {chromium}=createRequire(join(resolve(arg.release),'engine/package.json'))('playwright-core');
  phase='sandboxed_viewer';browser=await chromium.launch({executablePath:arg.browser,headless:true,chromiumSandbox:true,args:['--enable-features=WebMCPTesting']});
  const context=await browser.newContext({viewport:{width:1280,height:1000}});page=await context.newPage();watch(page);
  await page.addInitScript(()=>{if(window===window.top)globalThis.__launcherProbeCleanEntry={url:location.href,localEntries:localStorage.length,sessionEntries:sessionStorage.length};});
  assert.deepEqual(await context.cookies(primary),[]);
  phase='clean_primary_https_automatic_entry';let tls,loadStatus;
  const issued=page.waitForResponse(r=>new URL(r.url()).pathname==='/view-api/launcher',{timeout:20000});issued.catch(()=>{});
  const opened=await startReply(page,async()=>{
    const r=await page.goto(primary+'/',{waitUntil:'domcontentloaded',timeout:30000});loadStatus=r?.status();tls=await r?.securityDetails();
    const response=await issued;bootstrap=await response.json();if(typeof bootstrap.launcher_token==='string')secrets.add(bootstrap.launcher_token);
    assert.equal(response.status(),200,safe(bootstrap.error||'Public access issuance failed'));assert.ok(bootstrap.launcher_token);
    const headers=await response.request().allHeaders();assert.equal(response.request().method(),'POST');assert.equal(headers.origin,primary);assert.equal(headers.authorization,undefined);
    assert.equal(bootstrap.startURL,'https://airlockrun.ru/');assert.deepEqual(bootstrap.allowedModes,['dom','pixels']);assert.equal(bootstrap.session_id,undefined);assert.equal(bootstrap.url,undefined);
    const entry=await page.evaluate(()=>globalThis.__launcherProbeCleanEntry);assert.deepEqual(entry,{url:primary+'/',localEntries:0,sessionEntries:0});privateRecord();
    record('public_root_bootstrap_without_private_link',{entry,private_link_used:false,authorization_sent:false,method:'POST',path:'/view-api/launcher',
      native_session_in_issuance_reply:false,allocation_check:'isolated canonical probe verifies zero native allocation; production aggregate counts are not used'});
  });
  assert.equal(loadStatus,200);assert.equal(await page.evaluate(()=>isSecureContext),true);const id=opened.session_id,initial=await status(id);assert.equal(initial.url,'about:blank');
  record('primary_https_automatic_blank_warmup',{tls_protocol:tls?.protocol,secure_context:true,session_sha256:hash(id),active_tab_sha256:hash(initial.active_tab),start_url:bootstrap.startURL,automatic_start:true});
  phase='home_iana_navigation';await page.locator('#home-search').waitFor({state:'visible'});assert.equal(await page.locator('#home-search').isEnabled(),true);
  await page.locator('#home-search').fill(target);let began=at();await page.locator('#home-search').press('Enter');
  let s=await dom(page,id);assert.equal(s.active_tab,initial.active_tab);timing('home_enter_to_iana_dom',began);assert.equal(new URL(page.url()).hash,'');
  record('home_navigation_renders_native_dom',{url:s.url,rendered_text:'IANA-managed Reserved Domains',same_native_tab:true});
  phase='dom_screen_dom';const pixels=await switchMode(page,id,'pixels');s=await status(id);assert.equal(s.active_tab,initial.active_tab);assert.equal(s.url,target);
  const rendered=await switchMode(page,id,'dom');s=await status(id);assert.equal(s.active_tab,initial.active_tab);assert.equal(s.url,target);
  report.mode_sequence=['dom','pixels','dom'];record('https_wss_dom_screen_dom_same_session',{secure_ws_connections:wsCount,pixels,dom:rendered,same_native_session:true,same_native_tab:true});
  phase='same_tab_reload';began=at();await page.reload({waitUntil:'domcontentloaded'});s=await dom(page,id);assert.equal(s.active_tab,initial.active_tab);timing('reload_to_iana_dom',began);record('reload_preserves_native_session',{same_native_session:true,same_native_tab:true});
  phase='new_tab_bare_root';const previous=page;page=await context.newPage();watch(page);
  await page.addInitScript(()=>{if(window===window.top)globalThis.__launcherProbeHadViewAtBoot=Boolean(sessionStorage.getItem('dombrowser:view-token'));});
  began=at();const reused=await startReply(page,()=>page.goto(primary+'/',{waitUntil:'domcontentloaded',timeout:30000}));assert.equal(reused.session_id,id);assert.equal(reused.reused,true);
  assert.equal(await page.evaluate(()=>globalThis.__launcherProbeHadViewAtBoot),false);s=await dom(page,id);assert.equal(s.active_tab,initial.active_tab);timing('new_tab_root_to_iana_dom',began);await previous.close();
  record('new_tab_root_reuses_saved_grant',{same_native_session:true,same_native_tab:true,initial_view_token_absent:true,fragment_absent:new URL(page.url()).hash===''});
  assert.equal(launcherRequests,1,'Reload/new tab must reuse the automatically issued access');
  if(arg['tab-strip-control-socket']){
    phase='owned_native_tab_strip_fixture';report.fixture_checks={requested:true,offline:true,url:tabFixtureURL,setup:'separate owned private prepared operation; not public-root acceptance'};
    const fixture=await openOwnedTabFixture({controlPath:arg['tab-strip-control-socket'],onPrepared:value=>{fixturePrepared=value;secrets.add(value.launchToken);privateRecord();},onOpened:value=>{remember(value);fixtureResolved=true;}});
    const previous=page;page=await context.newPage();watch(page);await page.goto(fixture.url,{waitUntil:'domcontentloaded',timeout:30000});
    const fixtureRecord=(name,evidence)=>record(name,Object.fromEntries(Object.entries(evidence).map(([key,value])=>['session_id','active_tab','opener','popup','closed_tab'].includes(key)?[key+'_sha256',hash(value)]:[key,value])));
    await probeTabStrip({page,sessionId:fixture.session_id,readFrame:frame,readStatus:status,until,record:fixtureRecord,timed:(name,start,evidence)=>{timing(name,start);Object.assign(report.timings.at(-1),evidence);},at});
    phase='owned_webmcp_readback';
    const input=page.frameLocator('#surface iframe').locator('#search');
    await input.waitFor({timeout:15000});
    const tools=await page.evaluate(async()=>{
      const api=document.modelContext,tools=await api.getTools();
      const invoke=async(name,args)=>{
        const result=await api.executeTool(tools.find(t=>t.name===name),JSON.stringify(args));
        return typeof result==='string'?JSON.parse(result):result;
      };
      const tabId=(await invoke('browser_tabs',{})).find(t=>t.active).tabId;
      const target={tabId,selector:'#search'};
      if(!(await invoke('browser_snapshot',{tabId})).nodes.some(n=>n.selector===target.selector))throw Error('Missing fixture input');
      if(!(await invoke('browser_click',target)).ok||!(await invoke('browser_type',{...target,text:'AirlockQA',clear:true})).ok)throw Error('WebMCP input failed');
      return tools.map(t=>t.name).sort();
    });
    await until(async()=>await input.inputValue({timeout:1000})==='AirlockQA','WebMCP input not mirrored',5000);
    record('webmcp_input_visible_in_dom',{tools});
    await page.close();page=previous;
  }
  report.status='passed';
}catch(error){report.failure={phase,message:safe(error),type:error?.name||'Error'};}
finally{
  if(browser)try{await browser.close();}catch(error){report.cleanup.viewer_error=safe(error);}report.cleanup.viewer_closed=!browser||!browser.isConnected();
  if(fixturePrepared&&!fixtureResolved)try{await openOwnedTabFixture({controlPath:arg['tab-strip-control-socket'],prepared:fixturePrepared,onOpened:value=>{remember(value);fixtureResolved=true;}});}catch(error){report.cleanup.fixture_error=safe(error);}
  report.cleanup.unresolved_fixture_launch=Boolean(fixturePrepared&&!fixtureResolved);
  for(const [id,value] of sessions){try{const closed=await native('expire',id);assert.equal(closed.closed,true);assert.equal((await native('status',id)).closed,true);value.closed=true;}catch(error){value.error=safe(error);}}
  report.cleanup.owned_session_count=sessions.size;report.cleanup.owned_sessions_closed=[...sessions.values()].every(value=>value.closed);
  report.cleanup.unresolved_start_replies=startRequests>startResponses;report.cleanup.issued_access_record_retained=Boolean(bootstrap);report.cleanup.other_sessions_enumerated_or_touched=false;
  if(!report.cleanup.viewer_closed||!report.cleanup.owned_sessions_closed||report.cleanup.unresolved_start_replies||report.cleanup.unresolved_fixture_launch)report.status='failed';
  if(bootstrap)privateRecord();report.completed_at=new Date().toISOString();report.seconds=Number(((performance.now()-began)/1000).toFixed(3));
  if(reportPath)writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify({profile:report.profile,status:report.status,phase,cleanup:report.cleanup,report:reportPath}));
}
process.exitCode=report.status==='passed'?0:1;
