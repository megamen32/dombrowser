// Opt-in bounded load gate:100 local client capabilities,20-100 real Go contexts,
// the original Node adapter and gateway, binary viewer frames, then release.
// Run inside a dedicated memory-limited cgroup; this never touches live units.
import assert from 'node:assert/strict';
import {createStorageReturnConsumer} from './storage-return-consumer.mjs';
import http from 'node:http';
import net from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createRequire} from 'node:module';
import {createGateway} from '../pool/gateway.mjs';
import {initializeOpenOperations} from '../pool/open-operations.mjs';
import {activateHandoffFixture,createHandoffOperationId} from './handoff-fixture.mjs';
import {urlForReport,reportJSON,requestFailure,failureForReport} from './load-report.mjs';
const {WebSocket}=createRequire(new URL('../engine/package.json',import.meta.url))('ws');
if(process.env.GO_LOAD_TEST!=='1'){console.log('SKIP set GO_LOAD_TEST=1');process.exit(0);}
const binary=resolve(process.env.STAGE_BINARY||''),assets=resolve(process.env.CANONICAL_ASSETS||'');
if(!process.env.STAGE_BINARY||!process.env.CANONICAL_ASSETS)throw Error('Set STAGE_BINARY and CANONICAL_ASSETS');
const serverCount=Number(process.env.GO_LOAD_SERVER_CONTEXTS||20);
if(!Number.isInteger(serverCount)||serverCount<2||serverCount>100)throw Error('GO_LOAD_SERVER_CONTEXTS must be an integer from2 through100');
const holdMs=Number(process.env.GO_LOAD_HOLD_MS||5000);
if(!Number.isInteger(holdMs)||holdMs<5000||holdMs>900000)throw Error('GO_LOAD_HOLD_MS must be an integer from5000 through900000');
const target=process.env.GO_LOAD_TARGET||'https://example.com/';
let targetURL;
try{targetURL=new URL(target)}catch{throw Error('GO_LOAD_TARGET must be a valid public HTTP(S) URL')}
if(!['http:','https:'].includes(targetURL.protocol)||targetURL.username||targetURL.password||targetURL.port)throw Error('GO_LOAD_TARGET must be an ordinary public HTTP(S) URL');
if(process.env.GO_LOAD_ACTIVITY&&!['0','1'].includes(process.env.GO_LOAD_ACTIVITY))throw Error('GO_LOAD_ACTIVITY must be0 or1');
const activeViewers=process.env.GO_LOAD_ACTIVITY==='1';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),children=[],reservations=[],sockets=new Set();
const assetNames=['viewer.html','widget.html','rewrite.js','storage.js','frame-dom.js','media-control.js','pixel-geometry.js'];
const assetHashes=Object.fromEntries(await Promise.all(assetNames.map(async name=>[name,createHash('sha256').update(await readFile(join(assets,name))).digest('hex')])));
const report={phase:'startup',scenario:`100 allocated local clients;${serverCount} real server handoffs;2 Go workers on one host`,started:new Date().toISOString(),binary_sha256:createHash('sha256').update(await readFile(binary)).digest('hex'),canonical_assets_sha256:assetHashes};
let directory,gateway,diagnosticMetrics,consumer;
const upstreamErrors=[];
const wireStats={frames:0,bytes:0,textFrames:0,textBytes:0},socketFrames=new Map();
let handoffsCompleted=0;
const cleanEnv=()=>{const env={...process.env};for(const k of Object.keys(env))if(/^(DOM_|CLIENT_FIRST_)/.test(k))delete env[k];return env;};
async function port(){for(let n=14320;n<14360;n++){const s=net.createServer();try{await new Promise((ok,no)=>{s.once('error',no);s.listen(n,'127.0.0.1',ok)});reservations.push(s);return{port:n,release:()=>new Promise(r=>s.close(r))}}catch{s.close()}}throw Error('No load-test port available');}
function child(command,args,env,cwd){const p=spawn(command,args,{cwd,env,stdio:['ignore','ignore','ignore']});children.push(p);return p;}
async function until(fn,message,ms=30000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await delay(100)}throw Error(message);}
async function json(url,auth,payload,instance,timeoutMs=45000){const r=await fetch(url,{method:payload===undefined?'GET':'POST',headers:{Authorization:auth,...(payload===undefined?{}:{'Content-Type':'application/json'}),...(instance?{'X-Client-Instance':instance}:{})},...(payload===undefined?{}:{body:JSON.stringify(payload)}),signal:AbortSignal.timeout(timeoutMs)});const path=new URL(url).pathname;if(r.status!==200){await r.body?.cancel();throw requestFailure(path,r.status)}try{return await r.json()}catch{throw requestFailure(path,r.status,'invalid_json')};}
function mint(socketPath,url){return new Promise((ok,no)=>{const data=Buffer.from(JSON.stringify({url}));const q=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':data.length},signal:AbortSignal.timeout(10000)},r=>{if(r.statusCode!==200){r.resume();no(requestFailure('/new',r.statusCode));return}let b='';r.on('data',d=>b+=d);r.on('end',()=>{try{ok(JSON.parse(b).url)}catch{no(requestFailure('/new',r.statusCode,'invalid_json'))}})});q.on('error',no);q.end(data)});}
const token=url=>decodeURIComponent(new URL(url).hash.slice(1));
async function parallel(items,concurrency,fn){let cursor=0,stopped=false;const results=await Promise.allSettled(Array.from({length:concurrency},async()=>{while(!stopped&&cursor<items.length){const i=cursor++;try{await fn(items[i],i)}catch(e){stopped=true;throw e}}}));const failed=results.find(r=>r.status==='rejected');if(failed)throw failed.reason;}
function processTree(pid){const rows=execFileSync('ps',['-eo','pid,ppid,rss,comm'],{encoding:'utf8'}).trim().split('\n').slice(1).map(l=>l.trim().split(/\s+/));const seen=new Set([String(pid)]);for(let changed=true;changed;){changed=false;for(const [p,parent] of rows)if(seen.has(parent)&&!seen.has(p)){seen.add(p);changed=true}}return rows.filter(r=>seen.has(r[0]));}
const chromeCount=pid=>processTree(pid).filter(r=>r[3]==='chrome').length;
async function cgroupMemory(){try{const path=(await readFile('/proc/self/cgroup','utf8')).split('\n').find(l=>l.startsWith('0::')).slice(3);const dir=join('/sys/fs/cgroup',path);return{current:Number((await readFile(join(dir,'memory.current'),'utf8')).trim()),peak:Number((await readFile(join(dir,'memory.peak'),'utf8')).trim())}}catch{return null}}
async function cgroupTasks(){try{const path=(await readFile('/proc/self/cgroup','utf8')).split('\n').find(l=>l.startsWith('0::')).slice(3);const dir=join('/sys/fs/cgroup',path);const events=(await readFile(join(dir,'pids.events'),'utf8')).trim().split('\n').map(l=>l.split(/\s+/));return{current:Number((await readFile(join(dir,'pids.current'),'utf8')).trim()),limit:(await readFile(join(dir,'pids.max'),'utf8')).trim(),rejected:Number(events.find(e=>e[0]==='max')?.[1]||0)}}catch{return null}}
async function binaryFrame(url){const u=new URL(url),ws=new WebSocket(u.origin.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+token(url)],{origin:u.origin});let ready=false,first=false;sockets.add(ws);socketFrames.set(ws,0);try{const id=await new Promise((ok,no)=>{const timer=setTimeout(()=>no(Error('viewer binary frame timeout')),30000);const finish=(error,value)=>{clearTimeout(timer);error?no(error):ok(value)};ws.once('error',e=>finish(e));ws.once('unexpected-response',(_,r)=>{r.resume();finish(requestFailure('/view-api/ws',r.statusCode))});ws.on('message',(data,binary)=>{socketFrames.set(ws,(socketFrames.get(ws)||0)+1);if(!binary){wireStats.textFrames++;wireStats.textBytes+=data.length;return}wireStats.frames++;wireStats.bytes+=data.length;if(first)return;try{const frame=JSON.parse(data.subarray(4,4+data.readUInt32BE(0)));if(frame.value?.session_id){first=true;finish(null,frame.value.session_id)}}catch(e){finish(e)}})});ready=true;return id}finally{if(!ready){ws.terminate();sockets.delete(ws)}}}
try{
 directory=await mkdtemp(join(tmpdir(),'dombrowser-go-load-'));
 const poolSecret=randomBytes(32).toString('hex'),mcpSecret=randomBytes(32).toString('hex'),engineSecret=randomBytes(32).toString('hex');
 const poolKey=join(directory,'pool.key'),mcpKey=join(directory,'mcp.key'),engineKey=join(directory,'engine.key');
 for(const [p,v] of [[poolKey,poolSecret],[mcpKey,mcpSecret],[engineKey,engineSecret]])await writeFile(p,v,{mode:0o600});
 const clientPort=await port(),gatewayPort=await port();
 const clientURL='http://127.0.0.1:'+clientPort.port,mirrorURL='http://localhost:'+gatewayPort.port,control=join(directory,'control.sock');
 const workers=[];
 for(const route of ['load-a','load-b']){
  const p=await port();await p.release();const url='http://127.0.0.1:'+p.port;
  const env={...cleanEnv(),GOMAXPROCS:'2',DOM_MIRROR_ROUTE_ID:route,DOM_POOL_SECRET_FILE:poolKey,DOM_MIRROR_MAX_SESSIONS:String(Math.max(16,Math.ceil(serverCount/2)+4)),DOM_MIRROR_MAX_STREAMS:String(Math.max(16,Math.ceil(serverCount/2)+4)),DOM_MIRROR_MAX_SESSIONS_PER_OWNER:'5',DOM_MIRROR_HOST_RESERVE_MIB:serverCount>20?'8192':'1024',DOM_MIRROR_CGROUP_RESERVE_MIB:serverCount>20?'2048':'512',DOM_MIRROR_CHROME_IDLE_MS:'500',DOM_MIRROR_FRAME_DOM:'1',DOM_MIRROR_NATIVE_MEDIA:'1',DOM_MIRROR_PROFILE_DIR:join(directory,route)};
  const process=child(binary,['--listen','127.0.0.1:'+p.port,'--fixture',join(root,'engine/fixture.html'),'--next',join(root,'engine/next.html'),'--rrweb',join(root,'engine/node_modules/rrweb/dist/rrweb.umd.min.cjs'),'--canonical-assets',assets,'--public-web','--public-base','https://mcp.load.test','--resource-origin','https://assets.load.test','--client-token-file',engineKey,'--mcp-token-file',mcpKey],env,root);
  await until(async()=>{if(process.exitCode!==null)throw Error('worker exited');try{return(await fetch(url+'/healthz',{signal:AbortSignal.timeout(3000)})).ok}catch{return false}},'worker unavailable');workers.push({url,process});
 }
 const openOperationsDir=join(directory,'gateway-open-operations');await initializeOpenOperations(openOperationsDir);
 gateway=createGateway({hosts:{mcp:'mcp.load.test',client:new URL(clientURL).host,mirror:new URL(mirrorURL).host,resource:'assets.load.test'},secret:poolSecret,mcpSecret,engineSecret,openOperationsDir,discover:async()=>[...workers.map(w=>({kind:'mcp',url:w.url})),{kind:'client',url:clientURL}]});
 // Failed internal opens retain only a local operation label and HTTP status.
 // Their response bodies may echo target secrets in arbitrary representations.
 gateway.server.prependListener('request',(req,res)=>{
  if(req.url!=='/internal/client/open')return;
  res.once('finish',()=>{if(res.statusCode>=400&&upstreamErrors.length<8)upstreamErrors.push({operation:'/internal/client/open',status:res.statusCode})});
 });
 await gatewayPort.release();gateway.server.listen(gatewayPort.port,'127.0.0.1');await once(gateway.server,'listening');
 await clientPort.release();
 const frontend=child(process.execPath,['viewer-server.mjs'],{...cleanEnv(),PORT:String(clientPort.port),CLIENT_FIRST_ORIGIN:clientURL,CLIENT_FIRST_MIRROR_ORIGIN:mirrorURL,CLIENT_FIRST_SOCKET:control,CLIENT_FIRST_HANDOFF:'1',CLIENT_FIRST_DEBUG:'1',CLIENT_FIRST_MAX_SESSIONS:'128',CLIENT_FIRST_IDLE_RETURN_MS:'3600000',DOM_MIRROR_ROUTE_ID:'load-front',DOM_POOL_SECRET_FILE:poolKey,DOM_GO_ENGINE_URL:'http://127.0.0.1:'+gatewayPort.port,DOM_GO_ENGINE_TOKEN_FILE:engineKey,DOM_MIRROR_RESOURCE_ORIGIN:'https://assets.load.test'},join(root,'adapters/scramjet'));
 await until(async()=>{if(frontend.exitCode!==null)throw Error('frontend exited');try{return(await fetch(clientURL,{signal:AbortSignal.timeout(3000)})).ok}catch{return false}},'frontend unavailable');
 const metrics=()=>Promise.all(workers.map(w=>json(w.url+'/internal/metrics','Bearer '+mcpSecret,undefined,undefined,5000)));
 diagnosticMetrics=async()=>{const cgroupBytes=await cgroupMemory(),tasks=await cgroupTasks();return{cgroupBytes,tasks,workers:await Promise.all(workers.map(async w=>{const state={chromeProcesses:chromeCount(w.process.pid),exitCode:w.process.exitCode};try{const s=await json(w.url+'/internal/metrics','Bearer '+mcpSecret,undefined,undefined,5000);Object.assign(state,{capacity:s.capacity,publicProxy:s.publicProxy,chromiumRunning:s.chromiumRunning,goHeapBytes:s.goHeapBytes})}catch(e){state.error=failureForReport(e)}return state}))}};
 report.phase='local';
 const clients=[];
 for(let i=0;i<100;i++){const local=await mint(control,target),instance=randomUUID();const hello=await json(clientURL+'/hello','Client '+token(local),{},instance);clients.push({local,instance,storageScope:hello.storageScope})}
 let stats=await metrics();assert.ok(stats.every(s=>!s.chromiumRunning&&s.sessions.length===0));
 assert.equal(chromeCount(frontend.pid),0);
 const initialChrome=workers.map(w=>chromeCount(w.process.pid));assert.ok(initialChrome.every(n=>n===0));
 report.local={clients:clients.length,serverContexts:0,workerChromiumProcesses:initialChrome,cgroupBytes:await cgroupMemory(),workerGoHeapBytes:stats.map(s=>s.goHeapBytes)};
 console.log('PASS100 local capabilities allocate0 server Chromium contexts');
 const latency=[];
 report.phase='handoff';
 await parallel(clients.slice(0,serverCount),4,async c=>{
  const start=performance.now(),sourceState={openOperationId:createHandoffOperationId(),sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[]},url:target,cookies:{},storageVersion:2,storageScope:c.storageScope,origins:[],mode:'pixels'};
  // Load fixtures retire owned JSON references; actual UI acceptance is separate.
  const source={value:sourceState};
  const prepared=await json(clientURL+'/handoff','Client '+token(c.local),source.value,c.instance);assert.equal(prepared.phase,'handoff-prepared');
  const opened=await activateHandoffFixture({prepared,operationId:sourceState.openOperationId,owner:c.instance,scope:c.storageScope,
   post:async(path,body)=>({status:200,body:await json(clientURL+path,'Client '+token(c.local),body,c.instance)}),retireSource(){source.value=null;return source.value===null;}});
  assert.equal(opened.handoffActivationState,'activated');latency.push(performance.now()-start);c.viewer=opened.viewer_url;assert.ok(c.viewer);handoffsCompleted++;
  if(handoffsCompleted%20===0)console.log('handoffs completed',handoffsCompleted,JSON.stringify(await cgroupTasks()));
 });
 report.phase='viewers';
 let frames=0;await parallel(clients.slice(0,serverCount),4,async c=>{c.session=await binaryFrame(c.viewer);frames++});
 const holdStart=Date.now(),samples=[];
 let activityRounds=0;
 while(Date.now()-holdStart<holdMs){
  await delay(Math.min(10000,holdMs-(Date.now()-holdStart)));
  if(activeViewers){
   const before=new Map(socketFrames);
   activityRounds++;
   await parallel(clients.slice(0,serverCount),4,async c=>{
    const action=async args=>{
     const value=await json(mirrorURL+'/view-api/rpc','View '+token(c.viewer),{name:'browser_action',arguments:{session_id:c.session,...args}});
     if(value.isError)throw requestFailure('/view-api/rpc',200,'tool_error');
    };
    await action({action:'display',value:activityRounds%2?'dom':'pixels'});
    await action({action:'resize',width:activityRounds%2?1080:1100,height:activityRounds%2?720:740});
    await action({action:'wheel',x:500,y:400,dx:0,dy:activityRounds%2?360:-360});
   });
   await until(()=>[...sockets].every(ws=>(socketFrames.get(ws)||0)>(before.get(ws)||0)),'viewer activity did not produce fresh application frames on every stream',15000);
  }
  const current=await metrics(),memory=await cgroupMemory(),tasks=await cgroupTasks();
  const openSockets=[...sockets].filter(ws=>ws.readyState===WebSocket.OPEN).length;
  assert.equal(openSockets,serverCount,'a viewer disconnected during hold');
  assert.equal(current.reduce((n,s)=>n+s.capacity.sessions,0),serverCount,'a browser context disappeared during hold');
  assert.ok(current.every(s=>s.chromiumRunning&&s.publicProxy.rejected===0),'worker stopped or proxy rejected during hold');
  assert.equal(chromeCount(frontend.pid),0,'Node frontend started Chromium during hold');
  if(tasks)assert.equal(tasks.rejected,0,'cgroup task ceiling rejected work');
  samples.push({elapsedMs:Date.now()-holdStart,openViewers:openSockets,perWorker:current.map(s=>s.capacity.sessions),
   workerGoHeapBytes:current.map(s=>s.goHeapBytes),historyLogicalBytes:current.reduce((n,s)=>n+s.historyLogicalBytes,0),
   historyStoredBytes:current.reduce((n,s)=>n+s.historyStoredBytes,0),busySessionMetricsSkipped:current.reduce((n,s)=>n+s.busySessionsSkipped,0),
   publicProxy:current.map(s=>s.publicProxy),cgroupBytes:memory,tasks,binaryFrames:wireStats.frames,binaryBytes:wireStats.bytes,textFrames:wireStats.textFrames,textBytes:wireStats.textBytes});
  if(holdMs>5000)console.log('hold sample',JSON.stringify(samples.at(-1)));
 }
 report.hold={requestedMs:holdMs,actualMs:Date.now()-holdStart,target:urlForReport(targetURL),activity:activeViewers?'DOM/pixel mode, resize and scroll':'none',activityRounds,samples};
 const simultaneousViewers=[...sockets].filter(ws=>ws.readyState===WebSocket.OPEN).length;assert.equal(simultaneousViewers,serverCount);
 stats=await metrics();const count=stats.reduce((n,s)=>n+s.capacity.sessions,0);assert.equal(count,serverCount);assert.ok(stats.every(s=>s.capacity.sessions>0));assert.equal(frames,serverCount);
 assert.ok(stats.every(s=>s.publicProxy&&s.publicProxy.rejected===0),'public proxy rejected a request under the configured load');
 assert.equal(chromeCount(frontend.pid),0);
 latency.sort((a,b)=>a-b);
 report.mixed={localClients:100-serverCount,serverContexts:count,perWorker:stats.map(s=>s.capacity.sessions),viewersWithBinaryFrame:frames,binaryFramesReceived:wireStats.frames,binaryBytesReceived:wireStats.bytes,textFramesReceived:wireStats.textFrames,textBytesReceived:wireStats.textBytes,simultaneousViewers,concurrentHandoffs:4,liveViewerHoldMs:report.hold.actualMs,workerChromiumProcesses:workers.map(w=>chromeCount(w.process.pid)),publicProxy:stats.map(s=>s.publicProxy),cgroupBytes:await cgroupMemory(),tasks:await cgroupTasks(),handoffLatencyMs:{p50:Math.round(latency[Math.floor(latency.length*.5)]),p95:Math.round(latency[Math.floor(latency.length*.95)])},historyLogicalBytes:stats.reduce((n,s)=>n+s.historyLogicalBytes,0),historyStoredBytes:stats.reduce((n,s)=>n+s.historyStoredBytes,0),busySessionMetricsSkipped:stats.reduce((n,s)=>n+s.busySessionsSkipped,0)};
 console.log(`PASS${100-serverCount} local +${serverCount} server contexts across2 workers;${simultaneousViewers} simultaneous binary viewer streams; Node owns0 Chromium`);
 for(const ws of sockets)ws.terminate();sockets.clear();
 report.phase='return';
 consumer=await createStorageReturnConsumer();
 await parallel(clients.slice(0,serverCount),4,async c=>{const returned=await json(mirrorURL+'/view-api/return-client','View '+token(c.viewer),{});assert.ok(returned.viewer_url);await consumer.complete(returned.viewer_url)});
 await consumer.close();consumer=null;
 await until(async()=>{const s=await metrics();return s.every(x=>!x.chromiumRunning&&x.capacity.sessions===0)&&workers.every(w=>chromeCount(w.process.pid)===0)},'empty workers did not release Chromium',30000);
 report.released={serverContexts:0,restoredClients:serverCount,restoration:'original viewer, native scoped readback and commit acknowledgement',workerChromiumProcesses:workers.map(w=>chromeCount(w.process.pid)),cgroupBytes:await cgroupMemory()};report.finished=new Date().toISOString();report.phase='complete';report.success=true;
 console.log(`PASS all${serverCount} contexts returned; both shared Chromium processes released`);
 console.log(reportJSON(report));
 if(process.env.LOAD_REPORT_FILE)await writeFile(process.env.LOAD_REPORT_FILE,reportJSON(report)+'\n');
}catch(error){report.success=false;report.failure={...failureForReport(error),handoffsCompleted,upstreamErrors,processes:children.map((p,index)=>({index,pid:p.pid,exitCode:p.exitCode,signalCode:p.signalCode}))};try{report.failure.state=await diagnosticMetrics?.()}catch(e){report.failure.diagnosticsError=failureForReport(e)}console.error(reportJSON(report));if(process.env.LOAD_REPORT_FILE)await writeFile(process.env.LOAD_REPORT_FILE,reportJSON(report)+'\n');process.exitCode=1}
finally{
 await consumer?.close();
 for(const s of sockets)s.terminate();
 for(const p of children.reverse()){if(p.exitCode!==null||p.signalCode!==null)continue;const exited=once(p,'exit');p.kill('SIGTERM');await Promise.race([exited,delay(8000)]);if(p.exitCode===null&&p.signalCode===null){p.kill('SIGKILL');await exited}}
 for(const s of [gateway?.server,gateway?.control])if(s?.listening){s.closeAllConnections();await new Promise(r=>s.close(r))}
 for(const s of reservations)if(s.listening)await new Promise(r=>s.close(r));
 await gateway?.openOperations?.close();
 if(directory)await rm(directory,{recursive:true,force:true});
}
