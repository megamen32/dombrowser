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

async function fixture(t,options={}){
 const dir=await mkdtemp(join(tmpdir(),'dombrowser-staged-http-'));
 const secret='staged-http-private-token-'.repeat(3),tokenFile=join(dir,'engine.token');
 await writeFile(tokenFile,secret,{mode:0o600});
 const calls=[],control={alive:false,loseCommit:false};
 const state={storageVersion:2,cookies:[],origins:[{origin:'https://www.iana.org',localStorage:[{name:'fixture',value:'preserve'}],indexedDB:[{name:'fixture-db',version:1,stores:[]}]}]};
 const engine=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw||'{}'),op=req.url.split('/').pop();calls.push({op,body});
  const reply=(status,value)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));
  if(control.reject?.op===op)return reply(control.reject.status,{error:control.reject.error});
  if(op==='open'){control.alive=true;return reply(200,{session_id:'fixture-owned',url:'https://www.iana.org/domains/reserved'});}
  if(op==='prepare-return')return reply(200,{session_id:'fixture-owned',return_token:'private-ticket',url:'https://www.iana.org/domains/reserved',storageState:state});
  if(op==='commit-return'){control.alive=false;if(control.loseCommit){control.loseCommit=false;return req.socket.destroy();}return reply(200,{closed:true});}
  if(op==='cancel-return')return reply(200,{cancelled:true});
  if(op==='expire'){control.alive=false;return reply(200,{closed:true});}
  if(op==='capacity')return reply(200,{sessions:control.alive?1:0,pending:0});
  if(op==='status')return reply(200,{idle:false,closed:!control.alive});
  return reply(404,{error:'unknown'});
 });
 engine.listen(0,'127.0.0.1');await once(engine,'listening');
 const reserve=net.createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');
 const port=reserve.address().port;await new Promise(r=>reserve.close(r));
 const base='http://127.0.0.1:'+port,mirror='http://localhost:'+port,socketPath=join(dir,'control.sock');
 const env={...process.env};for(const key of Object.keys(env))if(/^(DOM_MIRROR_|DOM_GO_|DOM_POOL_|CLIENT_FIRST_)/.test(key))delete env[key];
 Object.assign(env,{PORT:String(port),CLIENT_FIRST_ORIGIN:base,CLIENT_FIRST_MIRROR_ORIGIN:mirror,CLIENT_FIRST_SOCKET:socketPath,CLIENT_FIRST_HANDOFF:'1',DOM_GO_ENGINE_URL:'http://127.0.0.1:'+engine.address().port,DOM_GO_ENGINE_TOKEN_FILE:tokenFile});
 const child=spawn(process.execPath,['viewer-server.mjs'],{cwd:new URL('.',import.meta.url),env,stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);
 t.after(async()=>{child.kill('SIGTERM');await Promise.race([once(child,'exit').catch(()=>{}),delay(3000)]);if(child.exitCode===null){child.kill('SIGKILL');await once(child,'exit').catch(()=>{});}engine.closeAllConnections();await new Promise(r=>engine.close(r));await rm(dir,{recursive:true,force:true});});
 for(let n=0;;n++){if(child.exitCode!==null)throw Error('Viewer exited: '+output);try{await access(socketPath);break;}catch{}if(n>100)throw Error('Viewer startup timeout');await delay(30);}
 // The control socket is published immediately before the HTTP listener.
 // Wait for this fixture's actual HTTP surface, not just its Unix path.
 for(let n=0;;n++){
  if(child.exitCode!==null)throw Error('Viewer exited before HTTP readiness');
  try{const response=await fetch(base+'/',{headers:{Connection:'close'},signal:AbortSignal.timeout(1000)});await response.arrayBuffer();if(response.status===200)break;}catch{}
  if(n>100)throw Error('Viewer HTTP startup timeout');await delay(30);
 }
 const minted=await new Promise((resolve,reject)=>{
  const raw=JSON.stringify({url:'https://www.iana.org/domains/reserved'});
  const request=http.request({socketPath,path:'/new',method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(raw)}},response=>{
   let text='';response.on('data',d=>text+=d);response.once('end',()=>{try{resolve(JSON.parse(text));}catch(e){reject(e)}});
  });request.once('error',reject);request.end(raw);
 });
 const instance=randomUUID(),clientToken=decodeURIComponent(new URL(minted.url).hash.slice(1));
 async function post(path,body,token=clientToken,isView=false){
  const res=await fetch((isView?mirror:base)+path,{method:'POST',headers:{Connection:'close','content-type':'application/json','authorization':(isView?'View ':'Client ')+token,'x-client-instance':instance,...(isView?{Host:new URL(mirror).host}:{})},body:JSON.stringify(body)});
  return {status:res.status,body:await res.json()};
 }
 const initial=await post('/hello',{});assert.equal(initial.status,200);
 const request={url:'https://www.iana.org/domains/reserved',cookies:{},storage:[],mode:'dom',storageVersion:2,storageScope:initial.body.storageScope,origins:[]};
 if(options.legacy){delete request.storageVersion;delete request.storageScope;delete request.origins;}
 const handoff=await post('/handoff',request);
 if(options.legacy)return {post,control,calls,handoff};
 assert.equal(handoff.status,200);
 const viewToken=decodeURIComponent(new URL(handoff.body.viewer_url).hash.slice(1));
 const returned=await post('/view-api/return-client',{},viewToken,true);
 assert.equal(returned.status,200);
 const returnToken=decodeURIComponent(new URL(returned.body.viewer_url).hash.slice(1));
 return {post,returnToken,control,calls,state,handoff};
}
test('real adapter HTTP requires staged local restore acknowledgement before Chromium closes',async t=>{
 const f=await fixture(t);assert.equal(f.control.alive,true);
 const hello=await f.post('/hello',{},f.returnToken);
 assert.equal(hello.status,200);assert.equal(hello.body.phase,'returning');
 assert.ok(hello.body.returnRevision);assert.match(hello.body.storageScope,/^[a-f0-9-]{36}$/);
 assert.match(hello.body.clientAssetVersion,/^[a-f0-9]{64}$/);
 assert.equal((await f.post('/cancel-return',{},f.returnToken)).status,409);
 assert.equal(f.calls.filter(c=>c.op==='cancel-return').length,0);
 assert.deepEqual(hello.body.bootstrap.origins,f.state.origins);
 assert.equal((await f.post('/transport',{},f.returnToken)).status,409);
 assert.equal((await f.post('/complete-return',{revision:'wrong'},f.returnToken)).status,409);
 assert.equal(f.control.alive,true);
 const done=await f.post('/complete-return',{revision:hello.body.returnRevision},f.returnToken);
 assert.equal(done.status,200);assert.equal(f.control.alive,false);assert.equal(done.body.phase,'client');
 assert.equal((await f.post('/complete-return',{revision:hello.body.returnRevision},f.returnToken)).status,200);
 assert.equal(f.calls.filter(c=>c.op==='commit-return').length,1);
});
test('failed local restoration returns to the intact server without any commit',async t=>{
 const f=await fixture(t);
 const hello=await f.post('/hello',{},f.returnToken);
 const cancelled=await f.post('/cancel-return',{revision:hello.body.returnRevision},f.returnToken);
 assert.equal(cancelled.status,200);assert.equal(cancelled.body.viewer_url,f.handoff.body.viewer_url);
 assert.equal(f.control.alive,true);assert.equal(f.calls.filter(c=>c.op==='commit-return').length,0);
 assert.equal((await f.post('/hello',{},f.returnToken)).body.phase,'transferred');
});
test('lost commit response keeps the staged revision and exact state for automatic retry',async t=>{
 const f=await fixture(t);const hello=await f.post('/hello',{},f.returnToken);
 f.control.loseCommit=true;
 const failed=await f.post('/complete-return',{revision:hello.body.returnRevision},f.returnToken);
 assert.equal(failed.status,503);assert.equal(failed.body.code,'return_pending');
 const retry=await f.post('/hello',{},f.returnToken);
 assert.equal(retry.body.returnRevision,hello.body.returnRevision);assert.deepEqual(retry.body.bootstrap,hello.body.bootstrap);
 assert.equal((await f.post('/complete-return',{revision:retry.body.returnRevision},f.returnToken)).status,200);
 assert.equal(f.calls.filter(c=>c.op==='prepare-return').length,1);
});

test('legacy handoff cannot silently omit IndexedDB or its session namespace',async t=>{
 const f=await fixture(t,{legacy:true});
 assert.equal(f.handoff.status,502);assert.equal(f.control.alive,false);
 assert.equal(f.calls.filter(c=>c.op==='open').length,0);
 assert.equal((await f.post('/hello',{})).body.phase,'client');
});

test('lost commit after receipt expiry retains staged storage and never requests destructive restaging',async t=>{
 const f=await fixture(t),hello=await f.post('/hello',{},f.returnToken);
 f.control.loseCommit=true;
 assert.equal((await f.post('/complete-return',{revision:hello.body.returnRevision},f.returnToken)).body.code,'return_pending');
 assert.equal(f.control.alive,false);
 f.control.reject={op:'commit-return',status:404,error:'unknown client-first browser session'};
 const uncertain=await f.post('/complete-return',{revision:hello.body.returnRevision},f.returnToken);
 assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'return_pending');
 const retained=await f.post('/hello',{},f.returnToken);
 assert.equal(retained.body.returnRevision,hello.body.returnRevision);
 assert.deepEqual(retained.body.bootstrap,hello.body.bootstrap);
 assert.equal(f.calls.filter(c=>c.op==='prepare-return').length,1);
 assert.equal(f.calls.filter(c=>c.op==='cancel-return').length,0);
});
