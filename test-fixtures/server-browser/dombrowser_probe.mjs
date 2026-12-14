#!/usr/bin/env node
// An owned native-render diagnostic. Release acceptance adds immutable binding,
// the canonical adapter entry, configuration matrix and deployment gates.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync,existsSync,readdirSync} from 'node:fs';
import {dirname,join,resolve,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=dirname(fileURLToPath(import.meta.url));
const engineDir=resolve(process.env.FIXTURE_ENGINE_DIR||join(root,'../../engine'));
const binary=process.env.DOMBROWSER_TEST_BINARY;
const assets=process.env.DOMBROWSER_TEST_ASSETS;
const resourceMap=process.env.DOMBROWSER_TEST_RESOURCE_MAP;
const reportPath=resolve(process.env.DOMBROWSER_TEST_REPORT||join(root,'reports/dombrowser-render-probe.json'));
const report={profile:'dombrowser-render-probe-v1',boundary:'dombrowser-render-probe',releaseAcceptance:false,status:'failed',productionChanged:false,cases:[],unexpectedHttpRequests:[],pageErrors:[],cleanupErrors:[],modePolicy:{scramjet:false,dom:true,screen:true}};
const started=performance.now();
let native,browser,sessionId,nativeExit,nativeOutput='',base='',auth='',phase='configuration',mcp;
const owned=mkdtempSync(join(tmpdir(),'dombrowser-offline-probe-'));
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const within=(promise,ms,label)=>{
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]).finally(()=>clearTimeout(timer));
};
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const record=(name,evidence)=>{report.cases.push({name,status:'passed',evidence});console.log(JSON.stringify({case:name,status:'passed'}));};
async function freePort(){const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;await new Promise(r=>server.close(r));return port;}
async function waitFor(fn,timeout,label){const end=performance.now()+timeout;let error;while(performance.now()<end){try{const result=await fn();if(result)return result;}catch(e){error=e;}if(native&&native.exitCode!==null)throw Error('Owned native process exited early: '+native.exitCode);await delay(100);}throw Error(label+(error?': '+error.message:''));}
async function metrics(){const res=await fetch(base+'/internal/metrics',{headers:{Authorization:'Bearer '+auth},signal:AbortSignal.timeout(3000)});assert.equal(res.status,200);return await res.json();}
function safeError(error){let text=error?.stack||String(error);if(auth)text=text.replaceAll(auth,'<owned-test-credential>');return text.replace(/#(?:[^\s"'<>]+)/g,'#<capability>').slice(0,3500);}

try{
  assert.ok(binary&&existsSync(binary),'DOMBROWSER_TEST_BINARY must identify an existing candidate');
  assert.ok(assets&&existsSync(join(assets,'viewer.html')),'DOMBROWSER_TEST_ASSETS must identify generated candidate assets');
  assert.ok(resourceMap&&existsSync(resourceMap),'DOMBROWSER_TEST_RESOURCE_MAP must identify the exact owned fixture map');
  const require=createRequire(join(engineDir,'package.json'));
  const {chromium}=require('playwright-core');
  auth=randomBytes(32).toString('hex');
  const authFile=join(owned,'mcp.token');writeFileSync(authFile,auth,{mode:0o600});
  const siteFile=join(owned,'sites.json');
  writeFileSync(siteFile,JSON.stringify({demo:{start:'https://demo.invalid/fixture',origins:['https://demo.invalid']}}));
  const port=await freePort();base='http://127.0.0.1:'+port;
  report.binarySha256=hash(binary);report.resourceMapSha256=hash(resourceMap);report.runnerSha256=hash(fileURLToPath(import.meta.url));
  report.assets={};for(const name of readdirSync(assets)){const path=join(assets,name);try{report.assets[name]=hash(path);}catch{}}
  report.fixtureFiles={};
  const inventory=dir=>{for(const entry of readdirSync(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isDirectory())inventory(path);else report.fixtureFiles[relative(join(root,'site'),path)]=hash(path);}};inventory(join(root,'site'));
  phase='owned_native_start';
  native=spawn(binary,['-listen','127.0.0.1:'+port,'-chrome',process.env.CHROME_BIN||'/usr/bin/google-chrome',
    '-fixture',join(root,'site/index.html'),'-next',join(root,'site/page-two.html'),'-rrweb',join(engineDir,'node_modules/rrweb/dist/rrweb.umd.min.cjs'),
    '-canonical-assets',assets,'-fixture-resources',resourceMap,'-preview','-mcp-token-file',authFile,'-public-base',base,'-sites',siteFile],
    {cwd:owned,env:{...process.env,DOMBROWSER_ENABLE_SCRAMJET:'false',DOMBROWSER_ENABLE_DOM:'true',DOMBROWSER_ENABLE_SCREEN:'true',
      DOM_MIRROR_FRAME_DOM:'1',DOM_MIRROR_NATIVE_MEDIA:'1',DOM_MIRROR_CHROME_IDLE_MS:'50',DOM_TRANSFER_JOURNAL_DIR:'',DOM_GO_ENGINE_TOKEN_FILE:'',DOM_MIRROR_RESOURCE_ORIGIN:'',DOM_MIRROR_ROUTE_ID:'',DOM_POOL_SECRET_FILE:''},stdio:['ignore','pipe','pipe']});
  nativeExit=once(native,'exit');nativeExit.catch(()=>{});
  for(const stream of [native.stdout,native.stderr])stream.on('data',data=>{nativeOutput=(nativeOutput+data.toString()).slice(-8000);});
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
  phase='authenticated_native_open';
  const opened=await mcp('browser_open',{service:'demo'});sessionId=opened.structuredContent?.session_id;
  const viewerURL=opened.structuredContent?.viewer_url;
  assert.ok(typeof sessionId==='string'&&sessionId);assert.ok(viewerURL&&new URL(viewerURL).origin===base,'Native open did not provide its canonical viewer');
  report.sessionId=sessionId;
  const sourceSnapshot=()=>mcp('browser_snapshot',{session_id:sessionId});
  const currentFrame=async()=>{const value=await mcp('browser_snapshot',{session_id:sessionId,view:'dom'});assert.ok(value._meta?.mirror,'Native DOM snapshot has no mirror metadata');return value._meta.mirror;};
  phase='sandboxed_viewer';
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true,timeout:15000});
  report.browserVersion=browser.version();report.chromiumSandbox=true;
  const context=await browser.newContext({viewport:{width:1280,height:1000},serviceWorkers:'block'});
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(['http:','https:'].includes(url.protocol)&&url.origin!==base){report.unexpectedHttpRequests.push({method:route.request().method(),origin:url.origin,path:url.pathname.slice(0,180)});return route.abort('blockedbyclient');}
    return route.continue();
  });
  const page=await context.newPage();page.setDefaultTimeout(15000);
  page.on('pageerror',error=>report.pageErrors.push(error.message.slice(0,700)));
  report.viewerActions=[];
  const actionRequests=new WeakMap();
  page.on('request',request=>{
    if(new URL(request.url()).pathname!=='/view-api/rpc'||request.method()!=='POST')return;
    let body;try{body=request.postDataJSON();}catch{return;}
    if(body?.name!=='browser_action'||report.viewerActions.length>=200)return;
    const args=body.arguments||{},entry={phase:report.activeFeature,action:args.action,target:args.target,has_edit_id:Boolean(args.edit_id)};
    actionRequests.set(request,entry);report.viewerActions.push(entry);
  });
  page.on('response',async response=>{
    const entry=actionRequests.get(response.request());if(!entry)return;
    entry.status=response.status();
    try{const body=await response.json();entry.isError=Boolean(body.isError||body.error);if(entry.isError)entry.error=safeError(body.error?.message||body.content?.filter(item=>item.type==='text').map(item=>item.text).join('\n')||'RPC error');}
    catch(error){entry.responseReadError=safeError(error);}
  });
  page.on('requestfailed',request=>{const entry=actionRequests.get(request);if(entry)entry.requestFailed=request.failure()?.errorText;});
  await page.goto(viewerURL,{waitUntil:'domcontentloaded',timeout:15000});
  const modulePath=process.env.DOMBROWSER_FEATURE_MODULE||join(root,'dombrowser_features.mjs');
  const {runFeatures}=await import(pathToFileURL(modulePath).href);
  phase='native_viewer_features';
  await runFeatures({page,mcp,sessionId,viewerURL,sourceSnapshot,currentFrame,record,report});
  assert.ok(report.cases.length>0&&report.cases.every(item=>item.status==='passed'),'Feature checker did not pass its cases');
  assert.deepEqual(report.unexpectedHttpRequests,[]);assert.deepEqual(report.pageErrors,[]);
  record('viewer_no_external_http_or_script_errors',{unexpectedHttpRequests:0,pageErrors:0});
  report.status='passed';
}catch(error){report.cases.push({name:phase,status:'failed',error:safeError(error)});}
finally{
  if(browser){try{await browser.close();}catch(e){report.cleanupErrors.push(safeError(e));}}
  report.ownedViewerClosed=!browser||!browser.isConnected();
  if(sessionId&&mcp){try{await mcp('browser_tabs',{session_id:sessionId,action:'close_session'});report.sessionClosed=true;}catch(e){report.cleanupErrors.push(safeError(e));}}
  if(native&&native.exitCode===null){
    try{report.finalMetrics=await waitFor(async()=>{const m=await metrics();return m.capacity.sessions===0&&m.capacity.pending===0&&!m.chromiumRunning?m:null;},10000,'Native resources did not become idle');}catch(e){report.cleanupErrors.push(safeError(e));}
    native.kill('SIGTERM');try{await within(nativeExit,7000,'Owned native process did not stop');}catch(e){report.cleanupErrors.push(safeError(e));native.kill('SIGKILL');await nativeExit.catch(()=>{});}
  }
  report.ownedNativeStopped=!native||native.exitCode!==null||native.signalCode!==null;
  if(nativeOutput)report.nativeLog=safeError(nativeOutput);
  rmSync(owned,{recursive:true,force:true});report.privateTmpRemoved=!existsSync(owned);
  if(report.cleanupErrors.length||!report.ownedViewerClosed||!report.ownedNativeStopped||!report.privateTmpRemoved)report.status='failed';
  report.seconds=Number(((performance.now()-started)/1000).toFixed(3));
  mkdirSync(dirname(reportPath),{recursive:true});writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n');
}
console.log(JSON.stringify({status:report.status,boundary:report.boundary,releaseAcceptance:false,report:reportPath}));
process.exitCode=report.status==='passed'?0:1;
