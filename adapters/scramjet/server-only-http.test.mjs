import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('private launcher opens one ordinary native session at primary root while public Local routes are denied',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-server-entry-')),socketPath=join(directory,'control.sock'),tokenFile=join(directory,'engine.token');
 const secret='server-entry-private-secret-'.repeat(3),calls=[],records=new Map(),instance='native-http-fixture';
 await writeFile(tokenFile,secret,{mode:0o600});
 const native=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const raw=Buffer.concat(chunks).toString(),body=JSON.parse(raw||'{}');
  calls.push({path:req.url,body});const reply=value=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
  assert.equal(req.headers.authorization,'Engine '+secret);
  if(req.url.endsWith('/capacity'))return reply({availableContexts:3,nativeInstanceId:instance,serverOpenVersion:1,allowedModes:['dom','pixels']});
  if(req.url.endsWith('/open-server')){
   assert.equal(req.headers['x-dombrowser-worker-instance'],instance);
   let record=records.get(body.open_operation_id);
   if(!record){record={server_only:true,open_operation_id:body.open_operation_id,open_payload_digest:createHash('sha256').update(raw).digest('hex'),open_expires_at:Number(body.open_operation_id.split('-')[1])+43200000,nativeInstanceId:instance,open_state:'active',alive:true,session_id:records.size?'http-native-'+records.size:'http-native-one',url:body.url||'about:blank',display_mode:body.mode,allowedModes:['dom','pixels']};records.set(body.open_operation_id,record);}
   return reply(record);
  }
  if(req.url.endsWith('/status'))return reply({session_id:body.session_id,server_only:true,alive:true,closed:false,nativeInstanceId:instance,display_mode:'dom',allowedModes:['dom','pixels']});
  return res.writeHead(404).end();
 });
 native.listen(0,'127.0.0.1');await once(native,'listening');
 const probe=http.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
 const origin='http://127.0.0.1:'+port,mirror='http://localhost:'+port;
 const child=spawn(process.execPath,['viewer-server.mjs'],{cwd:new URL('.',import.meta.url),env:{...process.env,PORT:String(port),CLIENT_FIRST_ORIGIN:origin,CLIENT_FIRST_MIRROR_ORIGIN:mirror,CLIENT_FIRST_SOCKET:socketPath,CLIENT_FIRST_HANDOFF:'1',DOM_GO_ENGINE_URL:'http://127.0.0.1:'+native.address().port,DOM_GO_ENGINE_TOKEN_FILE:tokenFile,DOMBROWSER_ENABLE_SCRAMJET:'false',DOMBROWSER_ENABLE_DOM:'true',DOMBROWSER_ENABLE_SCREEN:'true'},stdio:['ignore','pipe','pipe']});
 let log='';child.stdout.on('data',data=>{log+=data;});child.stderr.on('data',data=>{log+=data;});
 t.after(async()=>{
  if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(2000)]);if(child.exitCode===null){child.kill('SIGKILL');await once(child,'exit');}}
  native.closeAllConnections();await new Promise(resolve=>native.close(resolve));await rm(directory,{recursive:true,force:true});
 });
 const deadline=Date.now()+10000;
 for(;;){try{await access(socketPath);break;}catch{if(child.exitCode!==null||Date.now()>deadline)throw Error('Adapter startup failed: '+log.slice(-2000));await delay(30);}}
 const first=await fetch(origin+'/');assert.equal(first.status,200);const html=await first.text();
 assert.ok(html.includes('data-server-viewer'));assert.ok(html.includes('data-allowed-modes="dom pixels"'));
 assert.ok(!html.includes('src="/viewer.js"'));assert.ok(!html.includes('src="/scramjet/scramjet.js"'));
 assert.equal((await fetch(origin+'/new',{method:'POST',body:'{}'})).status,404);
 for(const path of ['/hello','/transport','/handoff'])assert.equal((await fetch(origin+path,{method:'POST',body:'{}'})).status,403,path);
 const openOperationId=`op-${Date.now()}-${randomUUID()}`;
 const launch=input=>{const body=JSON.stringify(input);return new Promise((resolve,reject)=>{
  const req=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{let text='';res.on('data',part=>text+=part);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}));});req.on('error',reject);req.end(body);
 });};
 const unprepared=await launch({openOperationId});assert.equal(unprepared.status,400);assert.equal(unprepared.body.code,'server_launch_preparation_required');
 assert.equal(records.size,0,'a raw old ID cannot allocate on a freshly discovered native worker');
 const prepared=await launch({prepare:true});assert.equal(prepared.status,200);assert.equal(prepared.body.prepared,true);
 assert.equal(records.size,0);assert.equal(prepared.body.nativeInstanceId,instance);
 const input={launchToken:prepared.body.launchToken};
 const opened=await launch(input);assert.equal(opened.status,200);assert.equal(opened.body.server_only,true);
 assert.equal(new URL(opened.body.url).origin,origin);assert.equal(new URL(opened.body.url).pathname,'/');
 const token=new URL(opened.body.url).hash.slice(1);
 const hello=await fetch(origin+'/view-api/hello',{method:'POST',headers:{Authorization:'View '+token,'Content-Type':'application/json'},body:'{}'});
 assert.equal(hello.status,200);assert.equal((await hello.json()).structuredContent.session_id,'http-native-one');
 const replay=await launch(input);assert.equal(replay.body.url,opened.body.url);assert.equal(records.size,1);
 assert.equal(calls.some(call=>call.path==='/internal/client/open'),false,'ordinary launch never enters DAV1 or migration');
 assert.equal((await fetch(mirror+'/view')).status,404,'technical mirror does not become another top-level entry');
 const demoPrepared=await launch({prepare:true,url:'https://demo.invalid/fixture'});assert.equal(demoPrepared.status,200);
 const demo=await launch({launchToken:demoPrepared.body.launchToken});
 assert.equal(demo.status,200,'the exact native built-in fixture does not require public DNS');
 assert.ok(calls.some(call=>call.path.endsWith('/open-server')&&call.body.url==='https://demo.invalid/fixture'));
 const deniedDemo=await launch({prepare:true,url:'https://demo.invalid/another'});assert.equal(deniedDemo.status,400);
});
