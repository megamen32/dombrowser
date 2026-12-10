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
  if(op==='prepare-return')return reply(200,{session_id:'fixture-owned',return_token:'private-ticket',url:control.url||'https://www.iana.org/domains/reserved',storageState:state});
  if(op==='commit-return'){control.alive=false;if(control.loseCommit){control.loseCommit=false;return req.socket.destroy();}return reply(200,{closed:true});}
  if(op==='cancel-return')return reply(200,{cancelled:true});
  if(op==='expire'){control.alive=false;if(control.loseExpire){control.loseExpire=false;return req.socket.destroy();}return reply(200,{closed:true});}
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
  if(child.exitCode!==null)throw Error('Viewer exited before HTTP readiness (exit '+child.exitCode+', '+(output.match(/\b(?:EADDRINUSE|EACCES|EAGAIN|ENOMEM|ERR_MODULE_NOT_FOUND)\b/)?.[0]||(/Pinned Scramjet asset changed|fragment changed|storage hook asset/.test(output)?'asset-contract':'unclassified'))+')');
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
 async function post(path,body,token=clientToken,isView=false,requestInstance=instance){
  const res=await fetch((isView?mirror:base)+path,{method:'POST',headers:{Connection:'close','content-type':'application/json','authorization':(isView?'View ':'Client ')+token,'x-client-instance':requestInstance,...(isView?{Host:new URL(mirror).host}:{})},body:JSON.stringify(body)});
  return {status:res.status,body:await res.json()};
 }
 const initial=await post('/hello',{});assert.equal(initial.status,200);
 const request={url:'https://www.iana.org/domains/reserved',cookies:{},storage:[],mode:'dom',storageVersion:2,storageScope:initial.body.storageScope,origins:[]};
 if(options.legacy){delete request.storageVersion;delete request.storageScope;delete request.origins;}
 const handoff=await post('/handoff',request);
 if(options.legacy)return {post,control,calls,handoff};
 assert.equal(handoff.status,200);
 const viewToken=decodeURIComponent(new URL(handoff.body.viewer_url).hash.slice(1));
 if(options.forward)return {post,clientToken,returnToken:clientToken,viewToken,control,calls,state,handoff,initial,base,instance,request};
 if(handoff.body.phase==='handoff-prepared'){
  const committed=await post('/complete-handoff',{revision:handoff.body.handoffRevision,storageScope:handoff.body.storageScope});
  assert.equal(committed.status,200);assert.equal(committed.body.phase,'transferred');
 }
 const returned=await post('/view-api/return-client',{},viewToken,true);
 assert.equal(returned.status,200);
 const returnToken=decodeURIComponent(new URL(returned.body.viewer_url).hash.slice(1));
 return {post,returnToken,control,calls,state,handoff,base,instance};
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
 const done=await f.post('/complete-return',{revision:hello.body.returnRevision,storageScope:hello.body.storageScope},f.returnToken);
 assert.equal(done.status,200);assert.equal(f.control.alive,false);assert.equal(done.body.phase,'client');
 assert.equal((await f.post('/complete-return',{revision:hello.body.returnRevision,storageScope:hello.body.storageScope},f.returnToken)).status,200);
 assert.equal(f.calls.filter(c=>c.op==='commit-return').length,1);
});
test('failed local restoration returns to the intact server without any commit',async t=>{
 const f=await fixture(t);
 const hello=await f.post('/hello',{},f.returnToken);
 const cancelled=await f.post('/cancel-return',{revision:hello.body.returnRevision,storageScope:hello.body.storageScope},f.returnToken);
 assert.equal(cancelled.status,200);assert.equal(cancelled.body.viewer_url,f.handoff.body.viewer_url);
 assert.equal(f.control.alive,true);assert.equal(f.calls.filter(c=>c.op==='commit-return').length,0);
 assert.equal((await f.post('/hello',{},f.returnToken)).body.phase,'transferred');
});
test('lost commit response keeps the staged revision and exact state for automatic retry',async t=>{
 const f=await fixture(t);const hello=await f.post('/hello',{},f.returnToken);
 f.control.loseCommit=true;
 const failed=await f.post('/complete-return',{revision:hello.body.returnRevision,storageScope:hello.body.storageScope},f.returnToken);
 assert.equal(failed.status,503);assert.equal(failed.body.code,'return_pending');
 const retry=await f.post('/hello',{},f.returnToken);
 assert.equal(retry.body.returnRevision,hello.body.returnRevision);assert.deepEqual(retry.body.bootstrap,hello.body.bootstrap);
 assert.equal((await f.post('/complete-return',{revision:retry.body.returnRevision,storageScope:retry.body.storageScope},f.returnToken)).status,200);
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
 assert.equal((await f.post('/complete-return',{revision:hello.body.returnRevision,storageScope:hello.body.storageScope},f.returnToken)).body.code,'return_pending');
 assert.equal(f.control.alive,false);
 f.control.reject={op:'commit-return',status:404,error:'unknown client-first browser session'};
 const uncertain=await f.post('/complete-return',{revision:hello.body.returnRevision,storageScope:hello.body.storageScope},f.returnToken);
 assert.equal(uncertain.status,503);assert.equal(uncertain.body.code,'return_pending');
 const retained=await f.post('/hello',{},f.returnToken);
 assert.equal(retained.body.returnRevision,hello.body.returnRevision);
 assert.deepEqual(retained.body.bootstrap,hello.body.bootstrap);
 assert.equal(f.calls.filter(c=>c.op==='prepare-return').length,1);
 assert.equal(f.calls.filter(c=>c.op==='cancel-return').length,0);
});

async function pendingBody(f,path,data){
 const raw=JSON.stringify(data);
 let request;
 const response=new Promise((resolve,reject)=>{
  request=http.request(f.base+path,{method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw),'Expect':'100-continue','Authorization':'Client '+f.returnToken,'X-Client-Instance':f.instance,Connection:'close'}},res=>{
   let text='';res.on('data',d=>text+=d);res.once('end',()=>{try{resolve({status:res.statusCode,body:JSON.parse(text)});}catch(e){reject(e)}});
  });
  request.once('error',reject);
 });
 response.catch(()=>{});
 const admitted=once(request,'continue');request.flushHeaders();await admitted;
 return {finish(){request.end(raw);return response;},destroy(){request.destroy();}};
}
for(const route of ['/complete-return','/cancel-return']){
 test('a superseded instance cannot finish '+route+' after its body is delayed',async t=>{
  const f=await fixture(t),first=await f.post('/hello',{},f.returnToken);
  const held=await pendingBody(f,route,{revision:first.body.returnRevision,storageScope:first.body.storageScope});
  try{
   const next=await f.post('/hello',{},f.returnToken,false,randomUUID());
   assert.equal(next.status,200);
   const late=await held.finish();
   assert.equal(late.status,409,'the old request lost ownership while its body was pending');
   assert.equal(late.body.code,'client_owner');
   assert.equal(f.control.alive,true);
   assert.equal(f.calls.filter(c=>c.op==='commit-return'||c.op==='cancel-return').length,0);
  }finally{held.destroy()}
 });
}
test('each restore owner gets a separate scope and only its exact scope can acknowledge',async t=>{
 const f=await fixture(t),first=await f.post('/hello',{},f.returnToken);
 const repeat=await f.post('/hello',{},f.returnToken);
 assert.equal(repeat.body.storageScope,first.body.storageScope,'same owner can recover the same destination');
 const secondInstance=randomUUID(),second=await f.post('/hello',{},f.returnToken,false,secondInstance);
 assert.equal(second.body.returnRevision,first.body.returnRevision);
 assert.notEqual(second.body.storageScope,first.body.storageScope,'a stale restorer must never share the active destination');
 assert.ok(second.body.retiredStorageScopes.includes(first.body.storageScope));
 const wrong=await f.post('/complete-return',{revision:second.body.returnRevision,storageScope:first.body.storageScope},f.returnToken,false,secondInstance);
 assert.equal(wrong.status,409);assert.equal(f.control.alive,true);
 const done=await f.post('/complete-return',{revision:second.body.returnRevision,storageScope:second.body.storageScope},f.returnToken,false,secondInstance);
 assert.equal(done.status,200);assert.equal(f.control.alive,false);
 const resumed=await f.post('/hello',{},f.returnToken,false,randomUUID());
 assert.equal(resumed.body.phase,'client');assert.equal(resumed.body.storageScope,second.body.storageScope);
 assert.equal(resumed.body.bootstrap,undefined,'committed state must not be replayed over a live local scope');
 assert.ok(resumed.body.retiredStorageScopes.includes(first.body.storageScope));
});
test('a restaged revision publishes the URL from that same preparation',async t=>{
 const f=await fixture(t),first=await f.post('/hello',{},f.returnToken);
 f.control.reject={op:'commit-return',status:409,error:'page changed during transfer; retry'};
 const drift=await f.post('/complete-return',{revision:first.body.returnRevision,storageScope:first.body.storageScope},f.returnToken);
 assert.equal(drift.status,409);assert.equal(drift.body.code,'return_restage');assert.equal(f.control.alive,true);
 f.control.reject=undefined;f.control.url='https://www.iana.org/changed-during-return';
 const next=await f.post('/hello',{},f.returnToken);
 assert.equal(next.status,200);assert.notEqual(next.body.returnRevision,first.body.returnRevision);
 assert.equal(next.body.url,f.control.url);
 assert.notEqual(next.body.storageScope,first.body.storageScope);
});

test('revocation proof never retires the active scope after a lost successful ACK and client takeover',async t=>{
 const f=await fixture(t),first=await f.post('/hello',{},f.returnToken);
 const ack={revision:first.body.returnRevision,storageScope:first.body.storageScope};
 assert.equal((await f.post('/complete-return',ack,f.returnToken)).status,200);
 // The server completed A's ACK, but A did not observe that response.
 const b=await f.post('/hello',{},f.returnToken,false,randomUUID());
 assert.equal(b.body.phase,'client');assert.equal(b.body.storageScope,first.body.storageScope);
 const stale=await f.post('/complete-return',ack,f.returnToken);
 assert.equal(stale.status,409);assert.equal(stale.body.code,'client_owner');
 assert.equal(stale.body.retiredStorageScope,undefined,'the current client scope is never retired by stale-owner rejection');
});
test('revocation proof requires a completed different destination and the exact issued lease',async t=>{
 const f=await fixture(t),first=await f.post('/hello',{},f.returnToken);
 const ack={revision:first.body.returnRevision,storageScope:first.body.storageScope};
 f.control.loseCommit=true;
 assert.equal((await f.post('/complete-return',ack,f.returnToken)).status,503);
 assert.equal(f.control.alive,false,'the native commit succeeded but its response was lost');
 const bInstance=randomUUID(),b=await f.post('/hello',{},f.returnToken,false,bInstance);
 assert.notEqual(b.body.storageScope,first.body.storageScope);
 const unconfirmed=await f.post('/complete-return',ack,f.returnToken);
 assert.equal(unconfirmed.status,409);assert.equal(unconfirmed.body.retiredStorageScope,undefined,'a new destination which has not ACKed is not retirement proof');
 assert.equal((await f.post('/complete-return',{revision:b.body.returnRevision,storageScope:b.body.storageScope},f.returnToken,false,bInstance)).status,200);
 // Real client activity consumes the delivered cleanup list; proof must
 // retain its exact lease binding independently of that delivery list.
 assert.equal((await f.post('/transport',{method:'TRACE'},f.returnToken,false,bInstance)).status,405);
 for(const route of ['/complete-return','/cancel-return']){
  const retired=await f.post(route,ack,f.returnToken);
  assert.equal(retired.status,409);assert.equal(retired.body.code,'client_owner');
  assert.equal(retired.body.retiredStorageScope,first.body.storageScope);
  const unknown=await f.post(route,{...ack,storageScope:randomUUID()},f.returnToken);
  assert.equal(unknown.body.retiredStorageScope,undefined);
  const wrongRevision=await f.post(route,{...ack,revision:'unissued'},f.returnToken);
  assert.equal(wrongRevision.body.retiredStorageScope,undefined);
 }
});

test('forward handoff prepares a copy and retires the source scope only after the exact owner ACK',async t=>{
 const f=await fixture(t,{forward:true}),prepared=f.handoff.body;
 assert.equal(prepared.phase,'handoff-prepared');assert.equal(prepared.handoffStatus,'prepared');
 assert.ok(prepared.handoffRevision);assert.equal(prepared.storageScope,f.initial.body.storageScope);assert.equal(f.control.alive,true);
 const hello=await f.post('/hello',{});
 assert.equal(hello.body.handoffRevision,prepared.handoffRevision);
 assert.equal(hello.body.retiredStorageScopes?.includes(prepared.storageScope)||false,false);
 const ack={revision:prepared.handoffRevision,storageScope:prepared.storageScope};
 assert.equal((await f.post('/complete-handoff',{...ack,revision:'wrong'})).status,409);
 assert.equal((await f.post('/complete-handoff',{...ack,storageScope:randomUUID()})).status,409);
 assert.equal((await f.post('/complete-handoff',ack,f.clientToken,false,randomUUID())).status,409);
 assert.equal((await f.post('/hello',{},f.clientToken,false,randomUUID())).status,409,'another window cannot acquire the staged copy');
 const early=await f.post('/view-api/return-client',{},f.viewToken,true);
 assert.notEqual(early.status,200,'prepared copy cannot complete a reverse transfer');
 assert.equal(f.calls.filter(c=>c.op==='prepare-return').length,0);
 const done=await f.post('/complete-handoff',ack);
 assert.equal(done.status,200);assert.equal(done.body.phase,'transferred');assert.equal(done.body.handoffStatus,'completed');
 assert.equal(done.body.viewer_url,prepared.viewer_url);
 const retry=await f.post('/complete-handoff',ack);assert.deepEqual(retry,done,'lost successful ACK is idempotent');
 const confirmed=await f.post('/hello',{});
 assert.equal(confirmed.body.handoffRevision,prepared.handoffRevision);assert.equal(confirmed.body.handoffStatus,'completed');
 assert.ok(confirmed.body.retiredStorageScopes.includes(prepared.storageScope));
 assert.equal((await f.post('/abort-handoff',ack)).status,409,'completed server ownership is never aborted by stale local code');
 assert.equal(f.control.alive,true);
});

test('forward handoff abort closes only the staged copy and preserves the exact original scope',async t=>{
 const f=await fixture(t,{forward:true}),prepared=f.handoff.body;
 const ack={revision:prepared.handoffRevision,storageScope:prepared.storageScope};
 assert.equal((await f.post('/abort-handoff',{...ack,revision:'wrong'})).status,409);
 assert.equal((await f.post('/abort-handoff',{...ack,storageScope:randomUUID()})).status,409);
 assert.equal(f.control.alive,true);
 const aborted=await f.post('/abort-handoff',ack);
 assert.equal(aborted.status,200);assert.equal(aborted.body.phase,'client');assert.equal(aborted.body.handoffStatus,'aborted');
 assert.equal(aborted.body.storageScope,f.initial.body.storageScope);assert.equal(f.control.alive,false);
 assert.deepEqual(await f.post('/abort-handoff',ack),aborted);
 assert.equal(f.calls.filter(c=>c.op==='expire').length,1);
 const preserved=await f.post('/hello',{});
 assert.equal(preserved.body.phase,'client');assert.equal(preserved.body.storageScope,f.initial.body.storageScope);
 assert.equal(preserved.body.handoffRevision,prepared.handoffRevision);assert.equal(preserved.body.handoffStatus,'aborted');
 assert.equal(preserved.body.retiredStorageScopes.includes(f.initial.body.storageScope),false);
 assert.equal((await f.post('/complete-handoff',ack)).status,409);
 const next=await f.post('/handoff',f.request);
 assert.equal(next.status,200);assert.notEqual(next.body.handoffRevision,prepared.handoffRevision);assert.equal(f.control.alive,true);
 assert.equal((await f.post('/abort-handoff',ack)).status,409,'stale abort must not close a newer staged copy');
 assert.equal(f.control.alive,true);
});

test('forward handoff keeps the same prepared transaction after an uncertain abort',async t=>{
 const f=await fixture(t,{forward:true}),prepared=f.handoff.body;
 const ack={revision:prepared.handoffRevision,storageScope:prepared.storageScope};
 f.control.loseExpire=true;
 const failed=await f.post('/abort-handoff',ack);assert.equal(failed.status,503);assert.equal(failed.body.code,'handoff_pending');
 assert.equal(f.control.alive,false);
 const pending=await f.post('/hello',{});
 assert.equal(pending.body.phase,'handoff-prepared');assert.equal(pending.body.handoffRevision,prepared.handoffRevision);
 assert.equal(pending.body.retiredStorageScopes.includes(prepared.storageScope),false);
 assert.equal(pending.body.handoffStatus,'aborting');
 const unsafe=await f.post('/complete-handoff',ack);assert.equal(unsafe.status,503);assert.equal(unsafe.body.code,'handoff_pending');
 const retried=await f.post('/abort-handoff',ack);
 assert.equal(retried.status,200);assert.equal(retried.body.phase,'client');
 assert.deepEqual(f.calls.filter(c=>c.op==='expire').map(c=>c.body.session_id),['fixture-owned','fixture-owned']);
});

test('forward handoff ownership stays pinned while a completion request body is delayed',async t=>{
 const f=await fixture(t,{forward:true}),prepared=f.handoff.body;
 const held=await pendingBody(f,'/complete-handoff',{revision:prepared.handoffRevision,storageScope:prepared.storageScope});
 try{
  const takeover=await f.post('/hello',{},f.clientToken,false,randomUUID());
  assert.equal(takeover.status,409);assert.equal(takeover.body.viewer_url,undefined);
  const completed=await held.finish();assert.equal(completed.status,200);assert.equal(completed.body.handoffStatus,'completed');
 }finally{held.destroy()}
});

test('forward receipts identify the exact source owner while a fresh completed viewer can still redirect',async t=>{
 const f=await fixture(t,{forward:true}),prepared=f.handoff.body;
 assert.equal(prepared.handoffOwner,f.instance);
 const ack={revision:prepared.handoffRevision,storageScope:prepared.storageScope};
 const preparedHello=await f.post('/hello',{});
 assert.equal(preparedHello.body.handoffOwner,f.instance);
 const done=await f.post('/complete-handoff',ack);
 assert.equal(done.status,200);assert.equal(done.body.handoffOwner,f.instance);
 const newcomer=randomUUID();
 const redirect=await f.post('/hello',{},f.clientToken,false,newcomer);
 assert.equal(redirect.status,200);assert.equal(redirect.body.phase,'transferred');
 assert.equal(redirect.body.viewer_url,done.body.viewer_url);
 assert.equal(redirect.body.handoffOwner,f.instance);
 assert.notEqual(redirect.body.handoffOwner,newcomer,'fresh-view redirect does not confer source-closure ownership');
 const other=await fixture(t,{forward:true}),staged=other.handoff.body;
 const aborted=await other.post('/abort-handoff',{revision:staged.handoffRevision,storageScope:staged.storageScope});
 assert.equal(aborted.status,200);assert.equal(aborted.body.handoffOwner,other.instance);
 assert.equal((await other.post('/hello',{})).body.handoffOwner,other.instance);
});
