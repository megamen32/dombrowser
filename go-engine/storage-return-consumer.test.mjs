import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm,access} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createStorageReturnConsumer} from './storage-return-consumer.mjs';

test('original native viewer retains persistent and tab state through one retryable disposal response',{timeout:45000,skip:!process.env.CHROME_BIN},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'dombrowser-consumer-retry-'));
 const secret='owned-consumer-retry-secret-'.repeat(3),tokenFile=join(dir,'engine.token');
 await writeFile(tokenFile,secret,{mode:0o600});
 const targetURL='https://www.iana.org/domains/reserved';
 const state={storageVersion:2,cookies:[],origins:[{origin:'https://www.iana.org',localStorage:[{name:'kept',value:'native-retained'}],indexedDB:[{name:'owned-consumer-db',version:1,stores:[]}]}]};
 const tabTransfer={sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[{origin:'https://www.iana.org',entries:[{name:'tab-kept',value:'native-tab-retained'},{name:String.fromCharCode(0xd800),value:String.fromCharCode(0xdfff)}]}]}};
 let alive=false,commits=0,prepares=0;
 const engine=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const requestBody=JSON.parse(raw||'{}');
  const op=req.url.split('/').pop();
  const reply=(status,value)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  if(req.headers.authorization!=='Engine '+secret)return reply(401,{error:'owned auth'});
  if(op==='open'){alive=true;return reply(200,{session_id:'owned-retry',url:targetURL,...(requestBody.sessionStorageTransferVersion===1?{sessionStorageTransferVersion:1}:{})});}
  if(op==='prepare-return'){prepares++;return reply(200,{session_id:'owned-retry',return_token:'owned-private-return-ticket',url:targetURL,storageState:state,...(requestBody.sessionStorageTransferVersion===1?tabTransfer:{})});}
  if(op==='commit-return'){commits++;if(commits===1)return reply(503,{error:'browser disposal is still pending; retry this return'});alive=false;return reply(200,{closed:true});}
  if(op==='status')return reply(200,{idle:false,closed:!alive});
  if(op==='capacity')return reply(200,{sessions:alive?1:0,pending:0});
  if(op==='expire'){alive=false;return reply(200,{closed:true});}
  if(op==='cancel-return')return reply(200,{cancelled:true});
  return reply(404,{error:'unknown owned operation'});
 });
 engine.listen(0,'127.0.0.1');await once(engine,'listening');
 const reserve=net.createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');
 const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
 const base='http://127.0.0.1:'+port,mirror='http://localhost:'+port,socketPath=join(dir,'control.sock');
 const env={...process.env};for(const key of Object.keys(env))if(/^(DOM_MIRROR_|DOM_GO_|DOM_POOL_|CLIENT_FIRST_)/.test(key))delete env[key];
 Object.assign(env,{PORT:String(port),CLIENT_FIRST_ORIGIN:base,CLIENT_FIRST_MIRROR_ORIGIN:mirror,CLIENT_FIRST_SOCKET:socketPath,CLIENT_FIRST_HANDOFF:'1',DOM_GO_ENGINE_URL:'http://127.0.0.1:'+engine.address().port,DOM_GO_ENGINE_TOKEN_FILE:tokenFile});
 const child=spawn(process.execPath,['viewer-server.mjs'],{cwd:new URL('../adapters/scramjet/',import.meta.url),env,stdio:['ignore','ignore','ignore']});
 let startupError;child.on('error',error=>{startupError=error.code||'startup';});
 let consumer;
 t.after(async()=>{
  await consumer?.close();
  if(child.pid&&child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit').catch(()=>{}),delay(3000)]);if(child.exitCode===null){child.kill('SIGKILL');await once(child,'exit').catch(()=>{});}}
  engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));await rm(dir,{recursive:true,force:true});
 });
 for(let n=0;;n++){
  if(startupError||child.exitCode!==null)throw Error('Owned original viewer failed to start');
  try{await access(socketPath);const response=await fetch(base+'/',{headers:{Connection:'close'},signal:AbortSignal.timeout(1000)});await response.arrayBuffer();if(response.status===200)break;}catch{}
  if(n>100)throw Error('Owned original viewer readiness deadline');await delay(30);
 }
 const minted=await new Promise((resolve,reject)=>{
  const raw=JSON.stringify({url:targetURL});
  const request=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw)}},response=>{
   let text='';response.on('data',data=>text+=data);response.once('end',()=>{try{resolve(JSON.parse(text));}catch(error){reject(error)}});
  });request.once('error',reject);request.end(raw);
 });
 const instance=randomUUID(),clientToken=decodeURIComponent(new URL(minted.url).hash.slice(1));
 async function post(path,body,token=clientToken,isView=false){
  const response=await fetch((isView?mirror:base)+path,{method:'POST',headers:{Connection:'close','Content-Type':'application/json','Authorization':(isView?'View ':'Client ')+token,'X-Client-Instance':instance},body:JSON.stringify(body)});
  const value=await response.json();assert.equal(response.status,200);return value;
 }
 const hello=await post('/hello',{});
 const handoff=await post('/handoff',{url:targetURL,cookies:{},storage:[],mode:'dom',storageVersion:2,storageScope:hello.storageScope,origins:[],...tabTransfer});
 assert.equal(handoff.phase,'handoff-prepared');
 const forwardCommit=await post('/complete-handoff',{revision:handoff.handoffRevision,storageScope:handoff.storageScope});
 assert.equal(forwardCommit.handoffStatus,'completed');
 const viewToken=decodeURIComponent(new URL(forwardCommit.viewer_url).hash.slice(1));
 const returned=await post('/view-api/return-client',{},viewToken,true);
 assert.equal(alive,true);
 consumer=await createStorageReturnConsumer();
 let completed;
 try{completed=await consumer.complete(returned.viewer_url);}
 catch(error){
  t.diagnostic('Native consumer failure before retry checks: '+String(error.message));
  assert.equal(commits,1,'failure must occur only after the actual first disposal response');
  assert.equal(prepares,1);
  assert.equal(alive,true);
  t.diagnostic('actual original viewer restored native storage and reached the controlled first commit503; observer stopped instead of awaiting its retry');
  throw error;
 }
 assert.deepEqual(completed.bootstrap.origins,state.origins);
 assert.equal(completed.bootstrap.sessionStorageTransferVersion,1);
 assert.deepEqual(completed.bootstrap.sessionStorage,tabTransfer.sessionStorage);
 assert.equal(commits,2,'the actual viewer must retry the exact disposal');
 assert.equal(prepares,1,'retry must preserve the prepared revision');
 assert.equal(alive,false);
});
