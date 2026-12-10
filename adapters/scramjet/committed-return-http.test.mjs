import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {signViewToken} from '../../engine/view-token.mjs';

test('real adapter CST reverse HTTP preserves immutable source identity and fresh destination scope across restart', {timeout:20000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'dombrowser-cst-http-')),secret='test-owned-cst-http-token-'.repeat(3),tokenFile=join(dir,'engine.token');
 await writeFile(tokenFile,secret,{mode:0o600});
 const sourceID='fixture-native-source',sourceURL='https://www.iana.org/domains/reserved',calls=[];
 let record,disposals=0,prepares=0,child,output='';
 const raw=tail=>JSON.stringify({url:sourceURL,return_token:'test-return-lease',storageTransferVersion:2,storageState:{storageVersion:2,cookies:[],origins:[{origin:'https://www.iana.org',localStorage:[{name:'fixture',value:tail}],indexedDB:[]}]},sessionStorageTransferVersion:1,sessionStorage:{version:1,origins:[{origin:'https://www.iana.org',entries:[{name:'tab',value:tail}]}]}});
 const hash=value=>createHash('sha256').update(value).digest('hex');
 const engine=http.createServer((request,response)=>void(async()=>{
  let text='';for await(const chunk of request)text+=chunk;
  const body=JSON.parse(text||'{}'),action=request.url.split('/').pop();calls.push({action,body});
  const reply=(status,value)=>response.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  assert.equal(request.headers.authorization,'Engine '+secret);
  if(action==='capacity')return reply(200,{sessions:1,pending:0,committedStorageTransferVersion:1,transferJournalId:'native-journal'});
  assert.equal(body.committedStorageTransferVersion,1,'every private reverse route explicitly negotiates CST');
  if(action==='transfer-status'){
   if(!record)return reply(404,{code:'transfer_operation_unknown',source_alive:true,source_document_id:'actual-source-document'});
   for(const key of ['session_id','source_instance','storage_scope','owner_capability_digest'])assert.equal(body[key],record[key]);
   return reply(200,record);
  }
  if(action==='prepare-return'){
   prepares++;assert.equal(body.storageTransferVersion,2);assert.equal(body.sessionStorageTransferVersion,1);
   record={...body,transfer_journal_id:'native-journal',commit_token:'test-commit-token',baseline_digest:hash(raw('baseline')),transfer_phase:'prepared',transfer_revision:1,payload_json:raw('baseline')};return reply(200,record);
  }
  assert.ok(record);for(const key of ['session_id','transfer_id','source_instance','storage_scope','owner_capability_digest','transfer_journal_id','commit_token','baseline_digest'])assert.equal(body[key],record[key]);
  if(action==='retire-return'){assert.equal(body.return_token,'test-return-lease');record={...record,transfer_phase:'committed',transfer_revision:2,final_operation_id:body.final_operation_id,final_payload_digest:'',final_generation:0};return reply(200,{...record,payload_json:undefined});}
  if(action==='final-return'){record={...record,transfer_phase:'final-ready',transfer_revision:3,final_generation:1,final_payload_digest:hash(raw('native-final')),payload_json:raw('native-final')};return reply(200,record);}
  if(action==='ack-final-return'){
   assert.equal(body.final_payload_digest,record.final_payload_digest);assert.equal(body.final_operation_id,record.final_operation_id);assert.equal(body.final_generation,1);
   assert.equal(body.destination_proof.storage_verified,true);assert.equal(body.destination_proof.storage_scope,record.storage_scope);
   if(!record.source_closed)disposals++;record={...record,source_closed:true,closed:true,destination_scope:body.destination_proof.destination_scope};return reply(200,{...record,payload_json:undefined});
  }
  if(action==='ack-transfer'){assert.equal(body.destination_proof.destination_scope,record.destination_scope);assert.equal(body.destination_proof.alive,true);record={...record,transfer_phase:'acknowledged',transfer_revision:4,alive:true};return reply(200,{...record,payload_json:undefined});}
  throw Error('Unexpected private action '+action);
 })().catch(error=>{if(!response.headersSent)response.writeHead(500,{'Content-Type':'application/json'});response.end(JSON.stringify({error:'fixture protocol assertion failed'}));output+=error.stack;}));
 engine.listen(0,'127.0.0.1');await once(engine,'listening');
 const reserve=net.createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');const port=reserve.address().port;await new Promise(r=>reserve.close(r));
 const base='http://127.0.0.1:'+port,mirror='http://localhost:'+port,socketPath=join(dir,'control.sock');
 const env={...process.env};for(const key of Object.keys(env))if(/^(DOM_MIRROR_|DOM_GO_|DOM_POOL_|CLIENT_FIRST_|DOM_CST_)/.test(key))delete env[key];
 Object.assign(env,{PORT:String(port),CLIENT_FIRST_ORIGIN:base,CLIENT_FIRST_MIRROR_ORIGIN:mirror,CLIENT_FIRST_SOCKET:socketPath,CLIENT_FIRST_HANDOFF:'1',DOM_GO_ENGINE_URL:'http://127.0.0.1:'+engine.address().port,DOM_GO_ENGINE_TOKEN_FILE:tokenFile});
 async function stop(){if(!child||child.exitCode!==null||child.signalCode!==null)return;child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(2000)]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await once(child,'exit');}}
 async function launch(){child=spawn(process.execPath,['viewer-server.mjs'],{cwd:new URL('.',import.meta.url),env,stdio:['ignore','pipe','pipe']});child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);for(let n=0;n<100;n++){if(child.exitCode!==null)throw Error(output);try{const r=await fetch(base+'/',{headers:{Connection:'close'},signal:AbortSignal.timeout(500)});await r.arrayBuffer();if(r.ok)return;}catch{}await delay(30);}throw Error('Adapter readiness failed: '+output);}
 t.after(async()=>{await stop();engine.closeAllConnections();await new Promise(r=>engine.close(r));await rm(dir,{recursive:true,force:true});});await launch();
 const key=createHash('sha256').update('dombrowser:view-key:v1\n'+secret).digest(),viewToken=signViewToken(key,{session_id:sourceID,mode:'control',exp:Math.floor(Date.now()/1000)+600});
 const instance=randomUUID();
 async function post(path,body,token,isView=false){const response=await fetch((isView?mirror:base)+path,{method:'POST',headers:{Connection:'close','Content-Type':'application/json',Authorization:(isView?'View ':'Client ')+token,'X-Client-Instance':instance},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};}
 const returned=await post('/view-api/return-client',{},viewToken,true);assert.equal(returned.status,200,JSON.stringify(returned.body)+' '+output);
 const local=new URL(returned.body.viewer_url),cap=local.hash.slice(1);assert.equal(local.searchParams.get('return'),sourceID);
 const hello=await post('/hello',{returnSourceSessionId:sourceID},cap);assert.equal(hello.status,200);assert.equal(hello.body.transferPhase,'prepared');assert.equal(prepares,1);
 const identity=r=>({committedStorageTransferVersion:1,returnSourceSessionId:sourceID,openOperationId:r.openOperationId,sourceStorageScope:r.sourceStorageScope,nativeJournalId:r.nativeJournalId,commitToken:r.commitToken,baselineDigest:r.baselineDigest});
 const finalID=`op-${Date.now()}-${randomUUID()}`,args={...identity(hello.body),finalOperationId:finalID};
 const retired=await post('/retire-return',args,cap);assert.equal(retired.status,200,JSON.stringify(retired.body)+' '+output);assert.equal(retired.body.transferPhase,'committed');assert.equal(disposals,0);
 const final=await post('/final-return',args,cap);assert.equal(final.status,200);assert.equal(final.body.finalPayloadDigest,hash(raw('native-final')));
 await stop();await launch();
 const recovered=await post('/hello',{returnSourceSessionId:sourceID},cap);assert.equal(recovered.status,200);assert.equal(recovered.body.openOperationId,hello.body.openOperationId);assert.equal(recovered.body.handoffOwner,hello.body.handoffOwner);assert.equal(recovered.body.sourceStorageScope,hello.body.sourceStorageScope);assert.equal(prepares,1);
 const destination=randomUUID(),finalArgs={...identity(recovered.body),finalOperationId:finalID,finalPayloadDigest:final.body.finalPayloadDigest,finalGeneration:1};
 const closed=await post('/ack-final-return',{...finalArgs,destinationProof:{storage_verified:true,final_payload_digest:final.body.finalPayloadDigest,storage_scope:hello.body.sourceStorageScope,destination_scope:destination}},cap);
 assert.equal(closed.status,200,JSON.stringify(closed.body)+' '+output);assert.equal(closed.body.sourceClosed,true);assert.equal(closed.body.destinationScope,destination);assert.equal(disposals,1);
 const bad=await post('/ack-transfer',{...finalArgs,destinationProof:{alive:true,source_instance:instance,document_id:'document-local',final_payload_digest:final.body.finalPayloadDigest,storage_scope:hello.body.sourceStorageScope,destination_scope:randomUUID()}},cap);assert.equal(bad.status,409);
 const done=await post('/ack-transfer',{...finalArgs,destinationProof:{alive:true,source_instance:instance,document_id:'document-local',final_payload_digest:final.body.finalPayloadDigest,storage_scope:hello.body.sourceStorageScope,destination_scope:destination}},cap);
 assert.equal(done.status,200,JSON.stringify(done.body)+' '+output);assert.equal(done.body.transferPhase,'acknowledged');assert.equal(done.body.alive,true);assert.equal(disposals,1);
 assert.equal(calls.filter(call=>call.action==='prepare-return').length,1);assert.equal(calls.filter(call=>call.action==='retire-return').length,1);
});
