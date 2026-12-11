// Isolated real UI CST1 cycle. Native/browser execution belongs to the serial
// release queue; this file never attaches to a service or existing profile.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,rm,access} from 'node:fs/promises';
import {randomBytes,createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const {chromium}=createRequire(new URL('../adapters/scramjet/package.json',import.meta.url))('playwright-core');
const binary=process.env.STAGE_BINARY,assets=process.env.CANONICAL_ASSETS;
if(process.env.PUBLIC_WEB_TEST!=='1'||!binary||!assets)throw Error('Explicit PUBLIC_WEB_TEST=1, STAGE_BINARY and CANONICAL_ASSETS are required');
await access(binary);await access(assets);
const target=process.env.PUBLIC_WEB_TEST_URL||'https://www.iana.org/help/example-domains';
const logs=[],children=[],dialogs=[],apiCalls=[];let dir,browser,page,finalReceipt,verified=0;
let rejectReturnResponse;const returnResponseFailure=new Promise((_,reject)=>{rejectReturnResponse=reject;});returnResponseFailure.catch(()=>{});
function cleanEnv(){const env={...process.env};for(const key of Object.keys(env))if(/^(DOM_MIRROR_|DOM_POOL_|DOM_GO_|DOM_TRANSFER_|CLIENT_FIRST_)/.test(key))delete env[key];return env;}
function owned(command,args,env,cwd){const child=spawn(command,args,{cwd,env,stdio:['ignore','pipe','pipe']});for(const stream of [child.stdout,child.stderr])stream.on('data',data=>logs.push(String(data).slice(0,2000)));children.push(child);return child;}
async function port(){const s=net.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const value=s.address().port;await new Promise(r=>s.close(r));return value;}
async function wait(check,message,timeout=60000){const until=Date.now()+timeout;while(Date.now()<until){if(await check())return;await delay(100);}throw Error(message);}
async function stop(child){if(child.exitCode!==null||child.signalCode!==null)return;child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(10000,undefined,{ref:false})]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await once(child,'exit');}}
async function changeMode(page,selector){await page.locator('#mode-toggle').click();await page.locator('#settings-view-mode').click();await page.locator(selector).click();}
async function waitURL(page,predicate){
 await Promise.race([returnResponseFailure,page.waitForURL(predicate,{timeout:120000}),page.waitForFunction(()=>{const e=document.querySelector('#error');return e?.textContent&&e.getClientRects().length&&['failed','handoff-pending'].includes(document.body.dataset.phase);},undefined,{timeout:120000}).then(async()=>{throw Error('Visible transfer failure: '+await page.locator('#error').textContent());})]);
}
function mint(socketPath,url){return new Promise((resolve,reject)=>{const body=JSON.stringify({url}),q=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},r=>{let text='';r.on('data',p=>text+=p);r.on('end',()=>{try{assert.equal(r.statusCode,200);resolve(JSON.parse(text).url)}catch(e){reject(e)}})});q.on('error',reject);q.end(body);});}
try{
 dir=await mkdtemp(join(tmpdir(),'dombrowser-cst-ui-'));
 const clientToken=join(dir,'client.token'),mcpToken=join(dir,'mcp.token'),journal=join(dir,'transfer-journal');
 await writeFile(clientToken,randomBytes(32).toString('hex'),{mode:0o600});await writeFile(mcpToken,randomBytes(32).toString('hex'),{mode:0o600});
 execFileSync(binary,['--init-transfer-journal='+journal],{cwd:root,env:cleanEnv(),timeout:10000,stdio:'pipe'});
 const goPort=await port(),nodePort=await port(),engineURL='http://127.0.0.1:'+goPort,clientURL='http://127.0.0.1:'+nodePort,mirrorURL='http://localhost:'+nodePort,socketPath=join(dir,'control.sock');
 const go=owned(binary,['--listen','127.0.0.1:'+goPort,'--fixture',join(root,'engine/fixture.html'),'--next',join(root,'engine/next.html'),'--rrweb',join(root,'engine/node_modules/rrweb/dist/rrweb.umd.min.cjs'),'--canonical-assets',assets,'--public-web','--client-token-file',clientToken,'--mcp-token-file',mcpToken,'--resource-origin',mirrorURL,'--public-base',mirrorURL,'--transfer-journal-dir',journal],{...cleanEnv(),GOMAXPROCS:'2',DOM_MIRROR_FRAME_DOM:'1',DOM_MIRROR_NATIVE_MEDIA:'1',DOM_MIRROR_CHROME_IDLE_MS:'200',DOM_MIRROR_PROFILE_DIR:join(dir,'profiles')},root);
 await wait(async()=>{if(go.exitCode!==null)throw Error('Go exited');try{return(await fetch(engineURL+'/healthz')).ok}catch{return false}},'Go readiness');
 const adapter=owned(process.execPath,['viewer-server.mjs'],{...cleanEnv(),PORT:String(nodePort),CLIENT_FIRST_ORIGIN:clientURL,CLIENT_FIRST_MIRROR_ORIGIN:mirrorURL,CLIENT_FIRST_SOCKET:socketPath,CLIENT_FIRST_HANDOFF:'1',CLIENT_FIRST_IDLE_RETURN_MS:'300000',DOM_GO_ENGINE_URL:engineURL,DOM_GO_ENGINE_TOKEN_FILE:clientToken,DOM_MIRROR_RESOURCE_ORIGIN:mirrorURL,DOM_CST_DEBUG:'1'},join(root,'adapters/scramjet'));
 await wait(async()=>{if(adapter.exitCode!==null)throw Error('Adapter exited');try{return(await fetch(clientURL)).ok}catch{return false}},'Adapter readiness');
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});page=await browser.newPage();
 page.on('pageerror',error=>logs.push('pageerror: '+error.message));page.on('dialog',dialog=>{dialogs.push(dialog.type());void dialog.dismiss();});
 page.on('response',async response=>{const path=new URL(response.url()).pathname;if(['/hello','/handoff','/commit-handoff','/finalize-handoff','/activate-handoff','/retire-return','/final-return','/ack-final-return','/ack-transfer','/view-api/return-client'].includes(path)){const item={path,status:response.status()};apiCalls.push(item);try{const value=await response.json();for(const key of ['phase','transferPhase','transferRevision','finalGeneration','sourceClosed','alive','code','error'])if(value[key]!==undefined)item[key]=value[key];}catch{}console.log(JSON.stringify({cstUIAPI:item}));if(path==='/view-api/return-client'&&response.status()>=400)rejectReturnResponse(Error('Return request failed before Local navigation (HTTP '+response.status()+')'));}});
 await page.route('**/final-return',async route=>{const response=await route.fetch();if(response.status()===200){const value=await response.json();if(value.finalPayloadDigest&&value.payloadJSON)finalReceipt=value;}await route.fulfill({response});});
 await page.route('**/ack-final-return',async route=>{
  try{
   const request=route.request().postDataJSON();assert.ok(finalReceipt,'final payload precedes disposal');
   assert.equal(createHash('sha256').update(finalReceipt.payloadJSON).digest('hex'),finalReceipt.finalPayloadDigest);
   assert.equal(request.finalPayloadDigest,finalReceipt.finalPayloadDigest);assert.equal(request.destinationProof.storage_verified,true);
   const comparison=await page.evaluate(async({scope,raw})=>{
    const codec=await import('/storage-transfer.js'),{createStorageBridge}=await import('/storage-bridge.js'),cookies=await import('/cookie-bridge.mjs');
    const expected=JSON.parse(raw),actual=await createStorageBridge(codec).collect(scope,{sessionStorageTransferVersion:1});
    const nativeCookies=JSON.parse(await DOMBrowserCookieBridge.readPersistedCookies(scope));
    const canonical=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
    const byOrigin=values=>values.slice().sort((a,b)=>canonical([a.origin,a.partition]).localeCompare(canonical([b.origin,b.partition])));
    const byCookie=values=>values.slice().sort((a,b)=>canonical([a.domain,a.path,a.name,a.partitionKey,a._crHasCrossSiteAncestor]).localeCompare(canonical([b.domain,b.path,b.name,b.partitionKey,b._crHasCrossSiteAncestor])));
    return {storage:canonical(byOrigin(actual.origins))===canonical(byOrigin(expected.storageState.origins)),session:canonical(codec.canonicalSessionStorageTransfer(actual.sessionStorage))===canonical(codec.canonicalSessionStorageTransfer(expected.sessionStorage)),cookies:canonical(byCookie(cookies.cookiesToStorageState(nativeCookies)))===canonical(byCookie(expected.storageState.cookies)),frames:document.querySelectorAll('#surface iframe').length};
   },{scope:request.destinationProof.destination_scope,raw:finalReceipt.payloadJSON});
   assert.deepEqual(comparison,{storage:true,session:true,cookies:true,frames:0});verified++;await route.continue();
  }catch(error){logs.push('independent final readback: '+error.stack);await route.abort('failed');throw error;}
 });
 await page.goto(await mint(socketPath,target));await page.waitForFunction(()=>document.body.dataset.phase==='client',undefined,{timeout:60000});
 await page.frameLocator('#page').locator('body').waitFor({timeout:60000});
 await page.waitForFunction(()=>{const e=document.querySelector('#page');return e?.contentDocument?.readyState==='complete'&&e.contentWindow?.DOMBrowserCookieBridge?.hasStorageActivity?.(e.contentWindow.DOMBrowserCookieBridge.scope)===true;},undefined,{timeout:60000});
 await changeMode(page,'#mode-dom');await waitURL(page,url=>url.hostname==='localhost'&&url.pathname==='/view');
 await changeMode(page,'#mode-scramjet');
 await waitURL(page,url=>url.hostname==='127.0.0.1'&&url.searchParams.has('return'));
 await Promise.race([page.waitForFunction(()=>document.body.dataset.phase==='client'&&document.querySelector('#page')?.contentDocument?.readyState==='complete',undefined,{timeout:120000}),page.waitForFunction(()=>{const e=document.querySelector('#error');return e?.textContent&&e.getClientRects().length&&['failed','handoff-pending'].includes(document.body.dataset.phase);},undefined,{timeout:120000}).then(async()=>{throw Error('Visible return failure: '+await page.locator('#error').textContent());})]);
 await wait(()=>apiCalls.filter(value=>value.path==='/ack-transfer'&&value.status===200).length>=2,'two live destination acknowledgments',30000);
 assert.equal(verified,1);assert.deepEqual(dialogs,[]);
 for(const path of ['/handoff','/commit-handoff','/finalize-handoff','/activate-handoff','/retire-return','/final-return','/ack-final-return'])assert.ok(apiCalls.some(value=>value.path===path&&value.status===200),path+' was exercised');
 console.log(JSON.stringify({ok:true,target,cycles:1,independentFinalReadback:true,dialogs,apiCalls}));
}catch(error){console.error(error.stack);if(page)console.error(JSON.stringify(await page.evaluate(async()=>{
 const output={url:location.origin+location.pathname,phase:document.body.dataset.phase,error:document.querySelector('#error')?.textContent,state:document.querySelector('#state')?.textContent,connectedFrames:document.querySelectorAll('#surface iframe').length,journals:[],tails:[]};
 for(let i=0;i<localStorage.length;i++){const key=localStorage.key(i);if(!key?.startsWith('dombrowser:committed-tail:v1:'))continue;try{const t=JSON.parse(localStorage.getItem(key)).tail;output.tails.push({terminal:t.terminal,retired:t.retired,uncovered:t.uncovered,admissions:t.admissions?.map(({kind,state})=>({kind,state})),cookies:t.cookies?.map(({state})=>({state}))});}catch{output.tails.push({unreadable:true})}}
 if((await indexedDB.databases()).some(db=>db.name==='__dombrowser_committed_transfers_v1'))await new Promise(resolve=>{const q=indexedDB.open('__dombrowser_committed_transfers_v1');q.onerror=()=>resolve();q.onsuccess=()=>{const db=q.result,tx=db.transaction(['transfers'],'readonly'),request=tx.objectStore('transfers').getAll();request.onsuccess=()=>{output.journals=request.result.map(r=>({direction:r.direction||'to-native',phase:r.phase,journalRevision:r.journalRevision,nativePhase:r.receipt?.transferPhase,nativeRevision:r.receipt?.transferRevision,finalGeneration:r.receipt?.finalGeneration,hasBaseline:Boolean(r.baseline),hasFinalBody:Boolean(r.finalBody)}));};tx.oncomplete=tx.onabort=()=>{db.close();resolve();};};});
 return output;
 }).catch(()=>null)));console.error(JSON.stringify({apiCalls}));console.error(logs.slice(-40).join('\n'));process.exitCode=1;}
finally{await browser?.close();for(const child of children.reverse())await stop(child);if(dir)await rm(dir,{recursive:true,force:true});}
