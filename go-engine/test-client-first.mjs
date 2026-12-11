// Opt-in real public handoff/return lifecycle test. Starts only owned children
// with synthetic credentials; production services and browser profiles are untouched.
import assert from 'node:assert/strict';
import {createStorageReturnConsumer} from './storage-return-consumer.mjs';
import {activateHandoffFixture,createHandoffOperationId} from './handoff-fixture.mjs';
import http from 'node:http';
import net from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,rm,access} from 'node:fs/promises';
import {randomBytes,randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createRequire} from 'node:module';
const {WebSocket}=createRequire(new URL('../engine/package.json',import.meta.url))('ws');
if(process.env.PUBLIC_WEB_TEST!=='1'){console.log('SKIP set PUBLIC_WEB_TEST=1 for public Go/client-first lifecycle');process.exit(0);}
const binary=process.env.STAGE_BINARY,assets=process.env.CANONICAL_ASSETS;
if(!binary||!assets)throw Error('Set STAGE_BINARY and CANONICAL_ASSETS for an isolated Go candidate');
await access(binary);await access(assets);
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const target=process.env.PUBLIC_WEB_TEST_URL||'https://example.com/';
const targetURL=new URL(target);
if(!['http:','https:'].includes(targetURL.protocol)||targetURL.username||targetURL.password||targetURL.port)throw Error('PUBLIC_WEB_TEST_URL must be an ordinary public HTTP(S) URL');
const cookieDomain=targetURL.hostname;
const logs=[],children=[],ports=[];
let dir,watch,consumer;
function spawnOwned(command,args,env,cwd){
 const child=spawn(command,args,{cwd,env,stdio:['ignore','pipe','pipe']});
 child.stdout.on('data',d=>logs.push(String(d).slice(0,300)));child.stderr.on('data',d=>logs.push(String(d).slice(0,300)));
 children.push(child);return child;
}
function chromeChildren(pid){
 const rows=execFileSync('ps',['-eo','pid,ppid,comm'],{encoding:'utf8'}).trim().split('\n').slice(1).map(l=>l.trim().split(/\s+/));
 const found=new Set([String(pid)]);
 for(let changed=true;changed;){changed=false;for(const [p,parent] of rows)if(found.has(parent)&&!found.has(p)){found.add(p);changed=true;}}
 return rows.filter(([p,,name])=>found.has(p)&&name==='chrome').length;
}
async function waitFor(check,message,timeout=20000){
 const until=Date.now()+timeout;
 while(Date.now()<until){if(await check())return;await delay(200);}
 throw Error(message);
}
async function reservePort(){
 for(let port=14180;port<14220;port++){
  const server=net.createServer();
  try{await new Promise((ok,no)=>{server.once('error',no);server.listen(port,'127.0.0.1',ok);});ports.push(server);return {port,release:()=>new Promise(r=>server.close(r))};}
  catch{server.close();}
 }
 throw Error('No isolated test port available below the Chrome ephemeral range');
}
function cleanEnv(){
 const env={...process.env};
 for(const key of Object.keys(env))if(key.startsWith('DOM_MIRROR_')||key.startsWith('DOM_POOL_')||key.startsWith('DOM_GO_')||key.startsWith('CLIENT_FIRST_'))delete env[key];
 return env;
}
function mint(socketPath,url){
 return new Promise((resolve,reject)=>{
  const raw=Buffer.from(JSON.stringify({url}));
  const q=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':raw.length}},res=>{
   let text='';res.on('data',d=>text+=d);res.once('end',()=>{if(res.statusCode!==200)return reject(Error('Mint HTTP '+res.statusCode));resolve(JSON.parse(text).url);});
  });q.once('error',reject);q.end(raw);
 });
}
const tokenOf=url=>decodeURIComponent(new URL(url).hash.slice(1));
async function post(url,authorization,value={},instance){
 const response=await fetch(url,{method:'POST',headers:{Authorization:authorization,'Content-Type':'application/json',...(instance?{'X-Client-Instance':instance}:{})},body:JSON.stringify(value),signal:AbortSignal.timeout(35000)});
 return {status:response.status,body:await response.json()};
}
async function stopChild(child){
 if(child.exitCode!==null||child.signalCode!==null)return;
 child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(10000,undefined,{ref:false})]);
 if(child.exitCode===null){child.kill('SIGKILL');await Promise.race([once(child,'exit'),delay(2000,undefined,{ref:false})]);}
}
try{
 dir=await mkdtemp(join(tmpdir(),'dombrowser-go-client-lifecycle-'));
 const clientToken=join(dir,'client.token'),mcpToken=join(dir,'mcp.token');
 await writeFile(clientToken,randomBytes(32).toString('hex'),{mode:0o600});
 await writeFile(mcpToken,randomBytes(32).toString('hex'),{mode:0o600});
 const goPort=await reservePort(),nodePort=await reservePort();
 const engineURL='http://127.0.0.1:'+goPort.port,clientURL='http://127.0.0.1:'+nodePort.port,mirrorURL='http://localhost:'+nodePort.port,socketPath=join(dir,'control.sock');
 await goPort.release();
 const go=spawnOwned(binary,['--listen','127.0.0.1:'+goPort.port,'--fixture',join(root,'engine/fixture.html'),'--next',join(root,'engine/next.html'),'--rrweb',join(root,'engine/node_modules/rrweb/dist/rrweb.umd.min.cjs'),'--canonical-assets',assets,'--public-web','--client-token-file',clientToken,'--mcp-token-file',mcpToken,'--resource-origin',mirrorURL,'--public-base',mirrorURL],{...cleanEnv(),GOMAXPROCS:'2',DOM_MIRROR_FRAME_DOM:'1',DOM_MIRROR_NATIVE_MEDIA:'1',DOM_MIRROR_CHROME_IDLE_MS:'200',DOM_MIRROR_PROFILE_DIR:join(dir,'profiles')},root);
 await waitFor(async()=>{if(go.exitCode!==null)throw Error('Go candidate exited');try{return (await fetch(engineURL+'/healthz')).ok;}catch{return false;}},'Go candidate did not start');
 assert.equal(chromeChildren(go.pid),0,'Go must start without a Chromium process');
 await nodePort.release();
 const node=spawnOwned(process.execPath,['viewer-server.mjs'],{...cleanEnv(),PORT:String(nodePort.port),CLIENT_FIRST_ORIGIN:clientURL,CLIENT_FIRST_MIRROR_ORIGIN:mirrorURL,CLIENT_FIRST_SOCKET:socketPath,CLIENT_FIRST_HANDOFF:'1',CLIENT_FIRST_IDLE_RETURN_MS:'5000',CLIENT_FIRST_SWEEP_MS:'200',DOM_GO_ENGINE_URL:engineURL,DOM_GO_ENGINE_TOKEN_FILE:clientToken,DOM_MIRROR_RESOURCE_ORIGIN:mirrorURL},join(root,'adapters/scramjet'));
 await waitFor(async()=>{if(node.exitCode!==null)throw Error('Client adapter exited');try{return (await fetch(clientURL)).ok;}catch{return false;}},'Client adapter did not start');
 const local=await mint(socketPath,target),oldToken=tokenOf(local),instance=randomUUID();
 const initial=await post(clientURL+'/hello','Client '+oldToken,{},instance);assert.equal(initial.status,200);
 const state={openOperationId:createHandoffOperationId(),sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[{origin:targetURL.origin,entries:[{name:'handoff_tab',value:'kept'}]}]},url:target,cookies:{saved:{name:'handoff_cookie',value:'kept',domain:cookieDomain,hostOnly:true,path:'/',secure:targetURL.protocol==='https:',httpOnly:true,sameSite:'lax'}},storageVersion:2,storageScope:initial.body.storageScope,origins:[{origin:targetURL.origin,localStorage:[{name:'handoff_key',value:'kept'}],indexedDB:[]}],mode:'pixels'};
 // The source here is test-owned JSON; genuine site acceptance uses viewer.js.
 const source={value:state};
 const opened=await post(clientURL+'/handoff','Client '+oldToken,source.value,instance);
 assert.equal(opened.status,200,JSON.stringify(opened.body));
 assert.equal(opened.body.phase,'handoff-prepared');
 const forwardCommit=await activateHandoffFixture({prepared:opened.body,operationId:state.openOperationId,owner:instance,scope:state.storageScope,
  post:(path,body)=>post(clientURL+path,'Client '+oldToken,body,instance),retireSource(){source.value=null;return source.value===null;}});
 assert.equal(forwardCommit.handoffActivationState,'activated');
 const viewer=forwardCommit.viewer_url,viewToken=tokenOf(viewer);
 assert.equal(chromeChildren(node.pid),0,'Node adapter must not own Chromium');
 assert.ok(chromeChildren(go.pid)>0,'Go must own the server browser');
 let binaryFrame=false;
 watch=new WebSocket(mirrorURL.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+viewToken],{origin:mirrorURL});
 watch.on('error',e=>logs.push('Viewer socket: '+e.message));
 watch.on('unexpected-response',(_,response)=>{logs.push('Viewer rejection: '+response.statusCode+' '+response.statusMessage);response.resume();watch?.terminate();});
 watch.on('message',(_,binary)=>{if(binary)binaryFrame=true;});
 await once(watch,'open');await waitFor(()=>binaryFrame,'No binary frame crossed the Node adapter');
 await delay(6500);
 const watched=await post(mirrorURL+'/view-api/hello','View '+viewToken);
 assert.equal(watched.status,200);assert.ok(!watched.body.structuredContent.return_url,'a connected viewer must prevent idle return');
 console.log('PASS Go owns Chromium; Node owns none; binary WS preserved; watched session stays active');
 const returned=await post(mirrorURL+'/view-api/return-client','View '+viewToken);
 assert.equal(returned.status,200,JSON.stringify(returned.body));
 const nextToken=tokenOf(returned.body.viewer_url);assert.notEqual(nextToken,oldToken);
 assert.equal((await post(clientURL+'/hello','Client '+oldToken,{},instance)).status,401,'the old local capability must be revoked');
 assert.ok(chromeChildren(go.pid)>0,'preparation must retain Go until native client restoration');
 consumer=await createStorageReturnConsumer();
 const resumed=await consumer.complete(returned.body.viewer_url),nextInstance=resumed.instance,bootstrap=resumed.bootstrap;
 assert.ok(bootstrap.origins.some(o=>o.localStorage.some(v=>v.name==='handoff_key'&&v.value==='kept')));
 assert.equal(bootstrap.sessionStorageTransferVersion,1);assert.deepEqual(bootstrap.sessionStorage,state.sessionStorage);
 assert.ok(Object.values(bootstrap.cookies).some(c=>c.name==='handoff_cookie'&&c.value==='kept'&&c.httpOnly));
 watch.terminate();watch=null;
 await waitFor(()=>chromeChildren(go.pid)===0,'Go did not release its idle Chromium');
 console.log('PASS cookies/localStorage returned; client capability rotated; empty Go Chromium released');
 const nextState={...bootstrap,openOperationId:createHandoffOperationId(),storageScope:resumed.storageScope,mode:'dom'},nextSource={value:nextState};
 const reopened=await post(clientURL+'/handoff','Client '+nextToken,nextSource.value,nextInstance);
 assert.equal(reopened.status,200,JSON.stringify(reopened.body));
 assert.equal(reopened.body.phase,'handoff-prepared');
 const reopenedCommit=await activateHandoffFixture({prepared:reopened.body,operationId:nextState.openOperationId,owner:nextInstance,scope:resumed.storageScope,
  post:(path,body)=>post(clientURL+path,'Client '+nextToken,body,nextInstance),retireSource(){nextSource.value=null;return nextSource.value===null;}});
 assert.equal(reopenedCommit.handoffActivationState,'activated');
 assert.ok(chromeChildren(go.pid)>0,'second handoff must lazily restart Chromium');
 const reopenedToken=tokenOf(reopenedCommit.viewer_url);
 let autoURL;
 await waitFor(async()=>{
  const hello=await post(mirrorURL+'/view-api/hello','View '+reopenedToken);
  autoURL=hello.body.structuredContent?.return_url;return Boolean(autoURL);
 },'disconnected clean session did not automatically return to Scramjet',25000);
 assert.ok(chromeChildren(go.pid)>0,'idle preparation closed before client activation');
 const auto=await consumer.complete(autoURL);
 assert.ok(auto.bootstrap.origins.some(o=>o.localStorage.some(v=>v.name==='handoff_key'&&v.value==='kept')));
 await waitFor(()=>chromeChildren(go.pid)===0,'automatic return did not release Chromium');
 assert.equal(chromeChildren(node.pid),0);
 console.log('PASS second handoff restarted Go Chromium; disconnected clean session returned automatically');
}catch(error){
 console.error('Client-first Go acceptance failed:',error.message);console.error(logs.slice(-12).join('\n'));process.exitCode=1;
}finally{
 await consumer?.close();watch?.terminate();for(const child of children.reverse())await stopChild(child);for(const port of ports)if(port.listening)await new Promise(r=>port.close(r));if(dir)await rm(dir,{recursive:true,force:true});
}
