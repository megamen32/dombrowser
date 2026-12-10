#!/usr/bin/env node
// An owned canonical-adapter diagnostic. It uses the unchanged offline feature
// checker; immutable release binding and production routing remain separate gates.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import http from 'node:http';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync,existsSync,readdirSync} from 'node:fs';
import {dirname,join,resolve,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {pinOwnedNativeProcess,connectOwnedNativeObserver} from './owned_native_observer.mjs';

const root=dirname(fileURLToPath(import.meta.url));
const engineDir=resolve(process.env.FIXTURE_ENGINE_DIR||join(root,'../../engine'));
const binary=process.env.DOMBROWSER_TEST_BINARY;
const assets=process.env.DOMBROWSER_TEST_ASSETS;
const resourceMap=process.env.DOMBROWSER_TEST_RESOURCE_MAP;
const reportPath=resolve(process.env.DOMBROWSER_TEST_REPORT||join(root,'reports/canonical-adapter-probe.json'));
const report={profile:'canonical-adapter-probe-v1',boundary:'canonical-adapter-probe',releaseAcceptance:false,status:'failed',productionChanged:false,cases:[],unexpectedHttpRequests:[],pageErrors:[],cleanupErrors:[],modePolicy:{scramjet:false,dom:true,screen:true}};
const started=performance.now();
let native,adapter,browser,page,observer,processPin,sessionId,nativeExit,adapterExit,adapterExpectedExit=false,nativeOutput='',adapterOutput='',base='',primary='',resourceOrigin='',auth='',engineSecret='',launchToken='',launchPreparation,phase='configuration',mcp;
const adapterDir=resolve(process.env.FIXTURE_ADAPTER_DIR||join(engineDir,'../adapters/scramjet'));
const owned=mkdtempSync(join(tmpdir(),'dbc-'));
const nativeTmp=join(owned,'n');mkdirSync(nativeTmp,{mode:0o700});
const socketPath=join(owned,'control.sock');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const within=(promise,ms,label)=>{
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]).finally(()=>clearTimeout(timer));
};
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const record=(name,evidence)=>{report.cases.push({name,status:'passed',evidence});console.log(JSON.stringify({case:name,status:'passed'}));};
async function freePort(){const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;await new Promise(r=>server.close(r));return port;}
async function waitFor(fn,timeout,label){const end=performance.now()+timeout;let error;while(performance.now()<end){try{const result=await fn();if(result)return result;}catch(e){error=e;}if(native&&native.exitCode!==null)throw Error('Owned native process exited early: '+native.exitCode);if(adapter&&!adapterExpectedExit&&adapter.exitCode!==null)throw Error('Owned adapter process exited early: '+adapter.exitCode);await delay(100);}throw Error(label+(error?': '+error.message:''));}
async function metrics(){const res=await fetch(base+'/internal/metrics',{headers:{Authorization:'Bearer '+auth},signal:AbortSignal.timeout(3000)});assert.equal(res.status,200);return await res.json();}
function safeError(error){let text=error?.stack||String(error);for(const token of [auth,engineSecret,launchToken])if(token)text=text.replaceAll(token,'<owned-test-credential>');return text.replace(/#(?:[^\s"'<>]+)/g,'#<capability>').slice(0,3500);}

try{
  assert.ok(binary&&existsSync(binary),'DOMBROWSER_TEST_BINARY must identify an existing candidate');
  assert.ok(assets&&existsSync(join(assets,'viewer.html')),'DOMBROWSER_TEST_ASSETS must identify generated candidate assets');
  assert.ok(resourceMap&&existsSync(resourceMap),'DOMBROWSER_TEST_RESOURCE_MAP must identify the exact owned fixture map');
  const require=createRequire(join(engineDir,'package.json'));
  const {chromium}=require('playwright-core');
  const WebSocket=require('ws');
  const resourceDefinition=JSON.parse(readFileSync(resourceMap,'utf8'));
  const configSource=Buffer.from(resourceDefinition['https://demo.invalid/fixture-config.js'].body,'base64').toString('utf8');
  const configPrefix='globalThis.FIXTURE_CONFIG = Object.freeze(';
  assert.ok(configSource.startsWith(configPrefix)&&configSource.endsWith(');\n'));
  const fixtureConfig=JSON.parse(configSource.slice(configPrefix.length,-3));
  assert.equal(fixtureConfig.version,1);assert.equal(fixtureConfig.primaryOrigin,'https://demo.invalid');assert.ok(fixtureConfig.runId);
  auth=randomBytes(32).toString('hex');
  const authFile=join(owned,'mcp.token');writeFileSync(authFile,auth,{mode:0o600});
  const siteFile=join(owned,'sites.json');
  writeFileSync(siteFile,JSON.stringify({demo:{start:'https://demo.invalid/fixture',origins:['https://demo.invalid']}}));
  const port=await freePort();base='http://127.0.0.1:'+port;
  const adapterPort=await freePort();primary='http://127.0.0.1:'+adapterPort;resourceOrigin='http://localhost:'+adapterPort;
  engineSecret=randomBytes(32).toString('hex');const engineTokenFile=join(owned,'engine.token');writeFileSync(engineTokenFile,engineSecret,{mode:0o600});
  const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('DOM_')&&!name.startsWith('DOMBROWSER_')&&!name.startsWith('CLIENT_FIRST_')));
  const policy={DOMBROWSER_ENABLE_SCRAMJET:'false',DOMBROWSER_ENABLE_DOM:'true',DOMBROWSER_ENABLE_SCREEN:'true'};
  report.binarySha256=hash(binary);report.resourceMapSha256=hash(resourceMap);report.runnerSha256=hash(fileURLToPath(import.meta.url));
  report.assets={};for(const name of readdirSync(assets)){const path=join(assets,name);try{report.assets[name]=hash(path);}catch{}}
  report.fixtureFiles={};
  const inventory=dir=>{for(const entry of readdirSync(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isDirectory())inventory(path);else report.fixtureFiles[relative(join(root,'site'),path)]=hash(path);}};inventory(join(root,'site'));
  phase='owned_native_start';
  native=spawn(binary,['-listen','127.0.0.1:'+port,'-chrome',process.env.CHROME_BIN||'/usr/bin/google-chrome',
    '-fixture',join(root,'site/index.html'),'-next',join(root,'site/page-two.html'),'-rrweb',join(engineDir,'node_modules/rrweb/dist/rrweb.umd.min.cjs'),
    '-canonical-assets',assets,'-fixture-resources',resourceMap,'-preview','-mcp-token-file',authFile,'-client-token-file',engineTokenFile,'-public-base',primary,'-resource-origin',resourceOrigin,'-sites',siteFile],
    {cwd:owned,env:{...cleanEnv,...policy,TMPDIR:nativeTmp,DOM_MIRROR_FRAME_DOM:'1',DOM_MIRROR_NATIVE_MEDIA:'1',DOM_MIRROR_CHROME_IDLE_MS:'50'},stdio:['ignore','pipe','pipe']});
  nativeExit=once(native,'exit');nativeExit.catch(()=>{});
  for(const stream of [native.stdout,native.stderr])stream.on('data',data=>{nativeOutput=(nativeOutput+data.toString()).slice(-8000);});
  processPin=await pinOwnedNativeProcess({pid:native.pid,binaryPath:binary,tmpDir:nativeTmp});
  await waitFor(async()=>{const r=await fetch(base+'/healthz',{signal:AbortSignal.timeout(1000)});return r.ok;},10000,'Native readiness timed out');
  let id=0;
  const request=async(method,params)=>{
    const r=await fetch(base+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params}),signal:AbortSignal.timeout(30000)});
    assert.equal(r.status,200,'MCP request failed');const body=await r.json();if(body.error)throw Error(body.error.message);return body.result;
  };
  mcp=async(name,args)=>{const r=await request('tools/call',{name,arguments:args});if(r.isError)throw Error(r.content?.find(x=>x.type==='text')?.text||'MCP tool failed');return r;};
  const catalog=await request('tools/list',{});report.availableTools=catalog.tools.map(x=>x.name);
  report.initialMetrics=await metrics();
  assert.equal(report.initialMetrics.capacity.sessions,0);assert.equal(report.initialMetrics.capacity.pending,0);
  phase='owned_adapter_start';
  adapter=spawn(process.execPath,['viewer-server.mjs'],{cwd:adapterDir,env:{...cleanEnv,...policy,PORT:String(adapterPort),CLIENT_FIRST_ORIGIN:primary,
    CLIENT_FIRST_MIRROR_ORIGIN:resourceOrigin,CLIENT_FIRST_SOCKET:socketPath,DOM_GO_ENGINE_URL:base,DOM_GO_ENGINE_TOKEN_FILE:engineTokenFile,
    DOM_MIRROR_RESOURCE_ORIGIN:resourceOrigin},stdio:['ignore','pipe','pipe']});
  adapterExit=once(adapter,'exit');adapterExit.catch(()=>{});
  for(const stream of [adapter.stdout,adapter.stderr])stream.on('data',data=>{adapterOutput=(adapterOutput+data.toString()).slice(-8000);});
  await waitFor(async()=>existsSync(socketPath)&&(await fetch(primary+'/',{signal:AbortSignal.timeout(1000)})).ok,10000,'Adapter readiness timed out');
  const privateLaunch=input=>new Promise((resolve,reject)=>{
    const body=JSON.stringify(input),request=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},response=>{
      let text='';response.on('data',part=>{text+=part;if(text.length>32768)request.destroy(Error('Private launcher response too large'));});
      response.on('end',()=>{try{resolve({status:response.statusCode,value:JSON.parse(text)});}catch(error){reject(error);}});
    });request.setTimeout(30000,()=>request.destroy(Error('Private launch timed out')));request.on('error',reject);request.end(body);
  });
  phase='private_server_preparation';
  const prepared=await privateLaunch({prepare:true,url:'https://demo.invalid/fixture',mode:'dom'});
  assert.equal(prepared.status,200);assert.equal(prepared.value.prepared,true);assert.ok(prepared.value.launchToken);
  launchPreparation=prepared.value;launchToken=prepared.value.launchToken;
  const beforeLaunch=await metrics();assert.equal(beforeLaunch.capacity.sessions,0);assert.equal(beforeLaunch.capacity.pending,0);
  phase='private_server_launch';
  const opened=await privateLaunch({launchToken});
  if(opened.status!==200){
    report.launchFailure={status:opened.status,code:opened.value.code,error:safeError(opened.value.error||'Private launch failed')};
    const response=await fetch(base+'/internal/client/open-server-status',{method:'POST',headers:{Authorization:'Engine '+engineSecret,'Content-Type':'application/json','X-DOMBrowser-Worker-Instance':launchPreparation.nativeInstanceId},body:JSON.stringify({open_operation_id:launchPreparation.openOperationId}),signal:AbortSignal.timeout(10000)});
    const value=await response.json();report.nativeLaunchFailure={status:response.status,open_state:value.open_state,opening:value.opening,closed:value.closed,code:value.code,error:value.error?safeError(value.error):undefined};
  }
  assert.equal(opened.status,200);assert.equal(opened.value.server_only,true);
  sessionId=opened.value.session_id;const viewerURL=opened.value.url;
  assert.ok(typeof sessionId==='string'&&sessionId);assert.ok(viewerURL&&new URL(viewerURL).origin===primary&&new URL(viewerURL).pathname==='/', 'Private launch did not provide the primary root viewer');
  assert.equal(opened.value.openOperationId,prepared.value.openOperationId);
  report.tested_user_origin=new URL(viewerURL).origin;
  report.tested_resource_origin=new URL(resourceOrigin).origin;
  assert.notEqual(report.tested_user_origin,report.tested_resource_origin);
  const nativeStatusResponse=await fetch(base+'/internal/client/status',{method:'POST',headers:{Authorization:'Engine '+engineSecret,'Content-Type':'application/json'},body:JSON.stringify({session_id:sessionId}),signal:AbortSignal.timeout(10000)});
  assert.equal(nativeStatusResponse.status,200);const nativeStatus=await nativeStatusResponse.json();
  assert.equal(nativeStatus.session_id,sessionId);assert.equal(nativeStatus.server_only,true);assert.equal(nativeStatus.alive,true);
  assert.deepEqual(nativeStatus.allowedModes,['dom','pixels']);
  report.nativeModePolicy={allowedModes:nativeStatus.allowedModes,source:'private-status'};
  const viewToken=new URL(viewerURL).hash.slice(1);
  const viewerRequest=async(path,body)=>{
    const response=await fetch(primary+path,{method:'POST',headers:{Authorization:'View '+viewToken,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
    assert.equal(response.status,200,'Authenticated canonical viewer request failed');const value=await response.json();
    if(value.isError)throw Error(value.content?.find(item=>item.type==='text')?.text||'Viewer RPC error');return value;
  };
  const actualHello=await viewerRequest('/view-api/hello',{});
  assert.equal(actualHello.structuredContent?.session_id,sessionId);assert.deepEqual(actualHello.structuredContent?.allowedModes,['dom','pixels']);
  report.viewerModePolicy={helloAllowedModes:actualHello.structuredContent.allowedModes};
  const statuses={};
  for(const path of ['/hello','/transport','/handoff'])statuses[path]=(await fetch(primary+path,{method:'POST',body:'{}'})).status;
  statuses['/new']=(await fetch(primary+'/new',{method:'POST',body:'{}'})).status;
  statuses['resource/view']=(await fetch(resourceOrigin+'/view')).status;
  assert.deepEqual(statuses,{'/hello':403,'/transport':403,'/handoff':403,'/new':404,'resource/view':404});
  record('canonical_private_entry_and_backend_policy',{primary_path:'/',separate_resource_origin:true,prepare_allocated_sessions:0,public_route_statuses:statuses});
  report.runtimeFiles={};
  for(const [directory,names] of [[adapterDir,['viewer-server.mjs','go-backend.mjs','server-launch-token.mjs']],[engineDir,['mode-policy.mjs','mode-policy-client.js','viewer-bundle.mjs','live-host.js','widget.js','mode-picker.js']]])for(const name of names)report.runtimeFiles[relative(resolve(engineDir,'..'),join(directory,name))]=hash(join(directory,name));
  report.sessionId=sessionId;
  const currentFrame=async()=>{const value=await viewerRequest('/view-api/rpc',{name:'browser_snapshot',arguments:{session_id:sessionId,view:'dom',after:0}});assert.ok(value._meta?.mirror,'Native DOM snapshot has no mirror metadata');return value._meta.mirror;};
  phase='owned_native_fixture_observation';
  observer=await connectOwnedNativeObserver({processPin,fixtureURL:'https://demo.invalid/fixture',expectedRunId:fixtureConfig.runId,allowedNextURL:'https://demo.invalid/page-two.html',WebSocket,timeoutMs:10000});
  report.sourceObservation=observer.identityProof();
  phase='sandboxed_viewer';
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true,timeout:15000});
  report.browserVersion=browser.version();report.chromiumSandbox=true;
  const context=await browser.newContext({viewport:{width:1280,height:1000},serviceWorkers:'block'});
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(['http:','https:'].includes(url.protocol)&&![primary,resourceOrigin].includes(url.origin)){report.unexpectedHttpRequests.push({method:route.request().method(),origin:url.origin,path:url.pathname.slice(0,180)});return route.abort('blockedbyclient');}
    return route.continue();
  });
  page=await context.newPage();page.setDefaultTimeout(15000);
  page.on('pageerror',error=>report.pageErrors.push(error.message.slice(0,700)));
  report.viewerActions=[];
  const actionRequests=new WeakMap();
  page.on('request',request=>{
    if(new URL(request.url()).pathname!=='/view-api/rpc'||request.method()!=='POST')return;
    let body;try{body=request.postDataJSON();}catch{return;}
    if(body?.name!=='browser_action'||report.viewerActions.length>=200)return;
    const args=body.arguments||{},entry={phase:report.activeFeature,action:args.action,target:args.target,has_edit_id:Boolean(args.edit_id),...(args.action==='media'?{media_op:args.value}:{})};
    actionRequests.set(request,entry);report.viewerActions.push(entry);
  });
  page.on('response',async response=>{
    const entry=actionRequests.get(response.request());if(!entry)return;
    entry.status=response.status();
    try{const body=await response.json();entry.isError=Boolean(body.isError||body.error);if(entry.isError)entry.error=safeError(typeof body.error==='string'?body.error:body.error?.message||body.content?.filter(item=>item.type==='text').map(item=>item.text).join('\n')||'RPC error');if(entry.action==='media')entry.native=body.structuredContent?.native;}
    catch(error){entry.responseReadError=safeError(error);}
  });
  page.on('requestfailed',request=>{const entry=actionRequests.get(request);if(entry)entry.requestFailed=request.failure()?.errorText;});
  report.viewerWebSockets=0;
  page.on('websocket',socket=>{const target=new URL(socket.url());if(target.host===new URL(primary).host&&target.pathname==='/view-api/ws')report.viewerWebSockets++;else report.unexpectedHttpRequests.push({method:'WEBSOCKET',origin:target.origin,path:target.pathname});});
  await page.goto(viewerURL,{waitUntil:'domcontentloaded',timeout:15000});
  const modulePath=process.env.DOMBROWSER_FEATURE_MODULE||join(root,'dombrowser_features.mjs');
  const {runFeatures}=await import(pathToFileURL(modulePath).href);
  phase='canonical_viewer_features';
  const changeMode=async mode=>{await page.locator('#mode-toggle').click();await page.locator('#settings-view-mode').click();await page.locator(mode==='dom'?'#mode-dom':'#display').click();};
  await runFeatures({page,mcp,sessionId,viewerURL,currentFrame,record,report,changeMode,
    readSource:()=>observer.readFixtureState(),readRootRect:selector=>observer.readRootRect(selector),
    beforeControlledNavigation:()=>observer.readFixtureState({allowNavigationTo:'https://demo.invalid/page-two.html'})});
  report.sourceObservation=observer.identityProof();
  await page.locator('#mode-toggle').click();await page.locator('#settings-view-mode').click();
  report.viewerModePolicy.visible={scramjet:await page.locator('#mode-scramjet').isVisible(),dom:await page.locator('#mode-dom').isVisible(),pixels:await page.locator('#display').isVisible()};
  assert.deepEqual(report.viewerModePolicy.visible,{scramjet:false,dom:true,pixels:true},'Actual settings menu must expose both enabled server modes');
  await page.keyboard.press('Escape');
  const deniedReturn=await fetch(primary+'/view-api/return-client',{method:'POST',headers:{Authorization:'View '+viewToken,'Content-Type':'application/json'},body:'{}'});
  assert.equal(deniedReturn.status,403);
  record('disabled_local_absent_and_denied',{local_menu_visible:false,return_status:deniedReturn.status});
  assert.ok(report.cases.length>0&&report.cases.every(item=>item.status==='passed'),'Feature checker did not pass its cases');
  assert.deepEqual(report.unexpectedHttpRequests,[]);assert.deepEqual(report.pageErrors,[]);
  assert.ok(report.viewerWebSockets>=1,'canonical viewer never connected its WebSocket stream');
  record('viewer_no_external_http_or_script_errors',{unexpectedHttpRequests:0,pageErrors:0});
  report.status='passed';
}catch(error){
  if(observer)report.sourceObservation=observer.identityProof();
  report.cases.push({name:phase,status:'failed',error:safeError(error)});
  if(page&&!page.isClosed())try{
    const screenshot=reportPath.replace(/\.json$/,'')+'-failure.png';
    mkdirSync(dirname(screenshot),{recursive:true});
    await page.screenshot({path:screenshot,timeout:5000});report.failureScreenshot=screenshot;
  }catch(screenshotError){report.screenshotError=safeError(screenshotError);}
}
finally{
  if(observer){try{await observer.close();report.ownedObserverDisconnected=true;}catch(e){report.cleanupErrors.push(safeError(e));}}
  if(browser){try{await browser.close();}catch(e){report.cleanupErrors.push(safeError(e));}}
  report.ownedViewerClosed=!browser||!browser.isConnected();
  if(!sessionId&&launchPreparation&&base&&engineSecret){try{const aborted=await fetch(base+'/internal/client/abort-server-open',{method:'POST',headers:{Authorization:'Engine '+engineSecret,'Content-Type':'application/json','X-DOMBrowser-Worker-Instance':launchPreparation.nativeInstanceId},body:JSON.stringify({open_operation_id:launchPreparation.openOperationId}),signal:AbortSignal.timeout(10000)});assert.equal(aborted.status,200);assert.equal((await aborted.json()).closed,true);report.uncertainLaunchClosed=true;}catch(e){report.cleanupErrors.push(safeError(e));}}
  if(sessionId&&base&&engineSecret){try{const closed=await fetch(base+'/internal/client/expire',{method:'POST',headers:{Authorization:'Engine '+engineSecret,'Content-Type':'application/json'},body:JSON.stringify({session_id:sessionId}),signal:AbortSignal.timeout(10000)});assert.equal(closed.status,200);report.sessionClosed=true;}catch(e){report.cleanupErrors.push(safeError(e));}}
  if(adapter&&adapter.exitCode===null){adapterExpectedExit=true;adapter.kill('SIGTERM');try{await within(adapterExit,7000,'Owned adapter did not stop');}catch(e){report.cleanupErrors.push(safeError(e));adapter.kill('SIGKILL');await adapterExit.catch(()=>{});}}
  report.ownedAdapterStopped=!adapter||adapter.exitCode!==null||adapter.signalCode!==null;
  if(native&&native.exitCode===null){
    try{report.finalMetrics=await waitFor(async()=>{const m=await metrics();return m.capacity.sessions===0&&m.capacity.pending===0&&!m.chromiumRunning?m:null;},10000,'Native resources did not become idle');}catch(e){report.cleanupErrors.push(safeError(e));}
    native.kill('SIGTERM');try{await within(nativeExit,7000,'Owned native process did not stop');}catch(e){report.cleanupErrors.push(safeError(e));native.kill('SIGKILL');await nativeExit.catch(()=>{});}
  }
  report.ownedNativeStopped=!native||native.exitCode!==null||native.signalCode!==null;
  if(nativeOutput)report.nativeLog=safeError(nativeOutput);if(adapterOutput)report.adapterLog=safeError(adapterOutput);
  rmSync(owned,{recursive:true,force:true});report.privateTmpRemoved=!existsSync(owned);
  if(report.cleanupErrors.length||!report.ownedViewerClosed||!report.ownedNativeStopped||!report.ownedAdapterStopped||!report.privateTmpRemoved)report.status='failed';
  report.seconds=Number(((performance.now()-started)/1000).toFixed(3));
  mkdirSync(dirname(reportPath),{recursive:true});writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n');
}
console.log(JSON.stringify({status:report.status,boundary:report.boundary,releaseAcceptance:false,report:reportPath}));
process.exitCode=report.status==='passed'?0:1;
