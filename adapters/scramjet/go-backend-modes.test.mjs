import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createGoBackend} from './go-backend.mjs';

const operationId=()=>`op-${Date.now()}-${randomUUID()}`;
test('a remote engine hop must use authenticated HTTPS before credentials or state are read',async()=>{
 for(const url of ['http://192.0.2.10:37864','http://engine.example.test:37864']){
  await assert.rejects(createGoBackend({url,tokenFile:'/must-not-be-read',allowedModes:['dom','pixels']}),/requires HTTPS/);
 }
});
async function fixture(t,allowedModes=['dom','pixels']) {
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-mode-policy-'));
 const tokenFile=join(directory,'engine.token'),secret='mode-fixture-private-secret-'.repeat(3);
 await writeFile(tokenFile,secret,{mode:0o600});
 const calls=[],operations=new Map(),control={alive:true,serverOnly:true,loseOpen:false,instance:'native-fixture-one',allowedModes};
 const engine=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const raw=Buffer.concat(chunks).toString(),body=JSON.parse(raw||'{}'),path=req.url;
  calls.push({path,body,raw,headers:req.headers});
  const reply=(value,status=200)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));
  if(path==='/view-api/rpc')return reply({structuredContent:{display_revision:2}});
  if(req.headers.authorization!=='Engine '+secret)return reply({error:'Unauthorized'},401);
  const action=path.slice('/internal/client/'.length);
  if(action==='capacity')return reply({availableContexts:3,nativeInstanceId:control.instance,serverOpenVersion:1,allowedModes:control.allowedModes});
  if(action==='status')return reply({session_id:body.session_id,closed:!control.alive,alive:control.alive,
   server_only:control.serverOnly,nativeInstanceId:control.instance,display_mode:control.allowedModes.includes('dom')?'dom':'pixels',allowedModes:control.allowedModes});
  if(action==='expire'){control.alive=false;return reply({closed:true});}
  if(['open-server','open-server-status','abort-server-open'].includes(action)) {
   if(req.headers['x-dombrowser-worker-instance']!==control.instance)return reply({error:'Native instance changed'},409);
   let record=operations.get(body.open_operation_id);
   if(action==='open-server') {
    const digest=createHash('sha256').update(raw).digest('hex');
    if(record&&record.open_payload_digest!==digest)return reply({error:'Operation changed',code:'open_operation_conflict'},409);
    if(!record){record={server_only:true,open_operation_id:body.open_operation_id,open_payload_digest:digest,
     open_expires_at:Number(body.open_operation_id.split('-')[1])+43200000,nativeInstanceId:control.instance,open_state:'active',alive:true,
     session_id:'direct-'+operations.size,url:body.url||'about:blank',display_mode:body.mode,allowedModes:control.allowedModes};operations.set(body.open_operation_id,record);}
    if(control.loseOpen){control.loseOpen=false;req.socket.destroy();return;}
   }
   if(!record)return reply({error:'Unknown operation'},404);
   if(action==='abort-server-open'){record={...record,open_state:'aborted',alive:false,closed:true};operations.set(body.open_operation_id,record);control.alive=false;}
   return reply(record);
  }
  return reply({error:'Unknown test route'},404);
 });
 engine.listen(0,'127.0.0.1');await once(engine,'listening');
 let api;
 const front=http.createServer(async(req,res)=>{if(!await api.live.handle(req,res,new URL(req.url,'http://localhost').pathname))res.writeHead(404).end();});
 front.listen(0,'127.0.0.1');await once(front,'listening');
 const origin='http://127.0.0.1:'+front.address().port;
 const options={url:'http://127.0.0.1:'+engine.address().port,tokenFile,publicBase:origin,canonicalRoot:true,allowedModes,
  onReturnClient:()=>{throw Error('Local return callback must not run');}};
 const create=async()=>api=await createGoBackend(options);
 await create();
 t.after(async()=>{await api.shutdown();front.closeAllConnections();engine.closeAllConnections();await Promise.all([new Promise(r=>front.close(r)),new Promise(r=>engine.close(r))]);await rm(directory,{recursive:true,force:true});});
 const post=(route,token,body={})=>fetch(origin+route,{method:'POST',headers:{Authorization:'View '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
 return {get api(){return api;},create,origin,post,calls,control,operations};
}

test('canonical server shell and authenticated backend both exclude disabled Local',async t=>{
 const f=await fixture(t),prepared=await f.api.prepareServerLaunch({url:''});
 assert.equal(prepared.prepared,true);assert.equal(f.operations.size,0,'preparation allocates no native browser');
 const opened=await f.api.openServer({launchToken:prepared.launchToken});
 assert.equal(opened.alive,true);assert.equal(opened.server_only,true);
 const request=f.calls.find(call=>call.path.endsWith('/open-server'));
 assert.deepEqual(Object.keys(request.body).sort(),['mode','open_operation_id','url']);
 assert.equal(request.body.mode,'dom');assert.equal(request.headers['x-dombrowser-worker-instance'],f.control.instance);
 const link=f.api.live.link(opened.session_id),token=new URL(link).hash.slice(1);
 assert.equal(new URL(link).pathname,'/');
 const page=await(await fetch(f.origin+'/')).text();
 assert.ok(/data-allowed-modes="dom pixels"/.test(page));
 assert.ok(/id="mode-scramjet"[^>]*hidden/.test(page));
 const hello=await(await f.post('/view-api/hello',token)).json();
 assert.deepEqual(hello.structuredContent.allowedModes,['dom','pixels']);
 assert.equal((await f.post('/view-api/return-client',token)).status,403);
 assert.equal(f.calls.some(call=>call.path.endsWith('/prepare-return')),false);
 assert.equal((await f.post('/view-api/rpc',token,{name:'browser_action',arguments:{session_id:opened.session_id,action:'display',value:'pixels'}})).status,200);
});

test('Screen-only starts Screen and rejects disabled native and Local operations before dispatch',async t=>{
 const f=await fixture(t,['pixels']);
 const prepared=await f.api.prepareServerLaunch({url:'https://example.com/'});
 const opened=await f.api.openServer({launchToken:prepared.launchToken});
 assert.equal(f.calls.find(call=>call.path.endsWith('/open-server')).body.mode,'pixels');
 const token=new URL(f.api.live.link(opened.session_id)).hash.slice(1);
 const before=f.calls.filter(call=>call.path==='/view-api/rpc').length;
 const response=await f.post('/view-api/rpc',token,{name:'browser_action',arguments:{session_id:opened.session_id,action:'display',value:'dom'}});
 assert.equal(response.status,403);assert.equal((await response.json()).code,'mode_disabled');
 assert.equal(f.calls.filter(call=>call.path==='/view-api/rpc').length,before);
 await assert.rejects(f.api.openHandoff('',{url:'https://example.com/'},{cookies:[],origins:[]},'pixels'),error=>error.status===403&&error.code==='mode_disabled');
 assert.equal(f.calls.some(call=>call.path==='/internal/client/open'),false);
});

test('lost ordinary open response recovers the exact live operation without a second allocation',async t=>{
 const f=await fixture(t);f.control.loseOpen=true;
 const prepared=await f.api.prepareServerLaunch({url:'https://example.com/'}),input={launchToken:prepared.launchToken};
 const opened=await f.api.openServer(input);
 assert.equal(opened.alive,true);assert.equal(f.operations.size,1);
 assert.equal(f.calls.filter(call=>call.path.endsWith('/open-server')).length,1);
 assert.equal(f.calls.filter(call=>call.path.endsWith('/open-server-status')).length,1);
 await assert.rejects(f.api.openServer({...input,url:'https://other.invalid/'}),error=>error.code==='open_operation_conflict');
 assert.equal(f.operations.size,1);
});

test('adapter restart preserves ordinary session and adopts only current native server-only proof',async t=>{
 const f=await fixture(t),prepared=await f.api.prepareServerLaunch({url:''}),opened=await f.api.openServer({launchToken:prepared.launchToken});
 const token=new URL(f.api.live.link(opened.session_id)).hash.slice(1);
 await f.api.shutdown();
 assert.equal(f.calls.some(call=>call.path.endsWith('/expire')),false,'frontend shutdown does not retire the native session');
 await f.create();
 const hello=await f.post('/view-api/hello',token);
 assert.equal(hello.status,200);assert.equal((await hello.json()).structuredContent.session_id,opened.session_id);
 assert.equal(f.operations.size,1);
 await f.api.shutdown();f.control.serverOnly=false;await f.create();
 assert.equal((await f.post('/view-api/hello',token)).status,409,'ordinary adoption cannot bypass a migration fence');
});

test('a retained preparation fences the original native instance after both native and adapter restart',async t=>{
 const f=await fixture(t),prepared=await f.api.prepareServerLaunch({url:'https://example.com/'}),original=f.control.instance;
 assert.equal(f.operations.size,0);
 await f.api.shutdown();f.control.instance='native-fixture-restarted';await f.create();
 const before=f.calls.length;
 await assert.rejects(f.api.openServer({launchToken:prepared.launchToken}),error=>error.code==='server_open_pending');
 await assert.rejects(f.api.recoverServerOpen({launchToken:prepared.launchToken}),error=>error.status===409);
 await assert.rejects(f.api.abortServerOpen({launchToken:prepared.launchToken}),error=>error.status===409);
 const retries=f.calls.slice(before);
 assert.equal(retries.some(call=>call.path.endsWith('/capacity')),false,'an old operation never discovers a replacement native instance');
 assert.ok(retries.length>=3);assert.ok(retries.every(call=>call.headers['x-dombrowser-worker-instance']===original));
 assert.ok(retries.every(call=>call.body.open_operation_id===prepared.openOperationId));
 assert.equal(f.operations.size,0,'the restarted worker receives no authorized new allocation');
});

test('an unsigned operation ID cannot turn an uncertain old launch into a new allocation',async t=>{
 const f=await fixture(t),before=f.calls.length;
 await assert.rejects(f.api.openServer({open_operation_id:operationId(),url:''}),error=>error.code==='server_launch_preparation_required');
 assert.equal(f.calls.length,before);assert.equal(f.operations.size,0);
});
