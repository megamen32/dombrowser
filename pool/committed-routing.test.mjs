import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createGateway} from './gateway.mjs';
import {initializeOpenOperations,OPEN_RECOVERY_MS} from './open-operations.mjs';

const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
const close=server=>new Promise(resolve=>server.close(resolve));
const secret='engine-secret-for-pure-pool-test-0001';
function request(port,path,body,headers={}){return new Promise((resolve,reject)=>{
 const raw=Buffer.from(JSON.stringify(body));const req=http.request({hostname:'127.0.0.1',port,path,method:'POST',headers:{Authorization:'Engine '+secret,'Content-Type':'application/json','Content-Length':raw.length,...headers}},res=>{
  const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.once('end',()=>{const text=Buffer.concat(chunks).toString();resolve({status:res.statusCode,text,value:JSON.parse(text)});});
 });req.once('error',reject);req.end(raw);
});}
test('lost commit ACK and gateway restart recover only the original stable native journal',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-cst-routing-'));let now=1800000000000;
 await initializeOpenOperations(directory,{now:()=>now});now++;
 const journalID='cst1-'+'j'.repeat(43),owner={source_instance:'local-source',storage_scope:'scope-a',owner_capability_digest:'a'.repeat(64)};
 const id=`op-${now}-00000000-0000-4000-8000-000000000001`;let nativeRecord,commitCalls=0,statusCalls=0,lastHeaders;
 const native=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const raw=Buffer.concat(chunks),message=JSON.parse(raw);lastHeaders=req.headers;
  if(req.url==='/internal/client/open'){
   const digest=createHash('sha256').update(raw).digest('hex');nativeRecord={...owner,committedStorageTransferVersion:1,deferredActivationVersion:1,transfer_id:id,transfer_journal_id:journalID,commit_token:'native-commit-token',baseline_digest:digest,open_operation_id:id,open_payload_digest:digest,transfer_phase:'prepared',transfer_revision:2,session_id:'go-a~'+'s'.repeat(32),activation_token:'baseline-ticket',activation_state:'prepared',storage_verified:true};
  }else if(req.url==='/internal/client/commit-transfer'){
   commitCalls++;nativeRecord={...nativeRecord,transfer_phase:'committed',transfer_revision:3,activation_state:undefined,storage_verified:undefined};req.socket.destroy();return;
  }else if(req.url==='/internal/client/transfer-status'){statusCalls++;assert.equal(message.transfer_id,id);}
  else{res.writeHead(404).end('{}');return;}
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(nativeRecord));
 });const nativePort=await listen(native);
 let worker={kind:'mcp',routeId:'go-a',url:'http://127.0.0.1:'+nativePort,instanceId:'native-original-00000001',transferJournalId:journalID,committedStorageTransferVersion:1,clientHandoff:true,availableSlots:1};
 const registry={async choose(){return worker;},async acquire(){return {worker,release(){}};},async refresh(){return new Map([['go-a',worker]]);},async capacityRecords(){return new Map([['go-a',worker]]);}};
 const config={hosts:{mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'resource.test'},secret:'pool-secret-distinct-000000000000001',mcpSecret:'mcp-secret-distinct-0000000000000001',engineSecret:secret,openOperationsDir:directory,now:()=>now};
 let gateway=createGateway(config,{registry});await gateway.openOperations.ready();let port=await listen(gateway.server);
 t.after(async()=>{await close(gateway.server);await gateway.openOperations.close();await close(native);await rm(directory,{recursive:true,force:true});});
 const baseline=await request(port,'/internal/client/open',{...owner,open_operation_id:id,committedStorageTransferVersion:1,deferredActivationVersion:1});assert.equal(baseline.status,200);
 const envelope={...owner,committedStorageTransferVersion:1,transfer_id:id,transfer_journal_id:journalID,commit_token:nativeRecord.commit_token,baseline_digest:nativeRecord.baseline_digest};
 const unknown=await request(port,'/internal/client/commit-transfer',envelope);assert.equal(unknown.status,502);assert.equal(commitCalls,1);
 await close(gateway.server);await gateway.openOperations.close();now+=2*OPEN_RECOVERY_MS;
 worker={...worker,instanceId:'native-restarted-00000002'};gateway=createGateway(config,{registry});await gateway.openOperations.ready();port=await listen(gateway.server);
 const recovered=await request(port,'/internal/client/transfer-status',envelope);assert.equal(recovered.status,200);assert.equal(recovered.value.transfer_phase,'committed');assert.equal(statusCalls,1);
 assert.equal(lastHeaders['x-dombrowser-transfer-journal'],journalID);assert.equal(lastHeaders['x-dombrowser-worker-instance'],worker.instanceId);
 assert.equal((await gateway.openOperations.session(nativeRecord.session_id)).instanceId,'native-original-00000001');
 worker={...worker,transferJournalId:'cst1-'+'x'.repeat(43)};const wrong=await request(port,'/internal/client/transfer-status',envelope);assert.equal(wrong.status,503);assert.equal(statusCalls,1);
});
