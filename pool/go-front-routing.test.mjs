import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {createGateway} from './gateway.mjs';
import {initializeOpenOperations} from './open-operations.mjs';
import {createHandoffOperationId} from '../go-engine/handoff-fixture.mjs';
import {createGoBackend} from '../adapters/scramjet/go-backend.mjs';
import {verifyViewToken} from '../engine/view-token.mjs';

const {WebSocketServer,WebSocket}=createRequire(new URL('../engine/package.json',import.meta.url))('ws');
const hosts={mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'resource.test'};
const poolSecret='pool-test-'.repeat(4),mcpSecret='mcp-test-'.repeat(4),engineSecret='engine-test-'.repeat(4);
const viewKey=createHash('sha256').update('dombrowser:view-key:v1\n'+engineSecret).digest();
const storage={cookies:[],origins:[]};
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;}
async function close(server){server.closeAllConnections();if(server.listening)await new Promise(r=>server.close(r));}
function request(base,path,{payload,token,host=hosts.mirror}={}){
 return new Promise((resolve,reject)=>{
  const raw=payload===undefined?undefined:JSON.stringify(payload);
  const q=http.request(base+path,{method:raw===undefined?'GET':'POST',headers:{Host:host,Origin:'http://'+host,...(token?{Authorization:'View '+token}:{}),...(raw===undefined?{}:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw)})}},res=>{
   const chunks=[];res.on('data',v=>chunks.push(v));res.on('error',reject);res.on('end',()=>{
    const bytes=Buffer.concat(chunks),text=bytes.toString();let value;try{value=JSON.parse(text)}catch{}
    resolve({status:res.statusCode,bytes,text,value});
   });
  });
  q.setTimeout(5000,()=>q.destroy(Error('request timeout')));q.on('error',reject);q.end(raw);
 });
}
async function binary(base,token){
 const ws=new WebSocket(base.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+token],{origin:'http://'+hosts.mirror,headers:{Host:hosts.mirror}});
 try{return await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{ws.terminate();reject(Error('binary timeout'))},5000);
  ws.once('error',e=>{clearTimeout(timer);reject(e)});
  ws.once('unexpected-response',(_,r)=>{r.resume();clearTimeout(timer);reject(Error('upgrade '+r.statusCode))});
  ws.once('message',(data,isBinary)=>{clearTimeout(timer);resolve({data,isBinary})});
 })}finally{ws.terminate()}
}

test('public gateway returns Go client sessions through their authenticated original front without proxy loops',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-front-routing-'));
 const tokenFile=join(directory,'engine.token');await writeFile(tokenFile,engineSecret,{mode:0o600});
 const instanceId='routing-worker-process-identity',operations=new Map();
 const calls=[],upgrades=[],sessions=new Set(),fronts=[];let serial=0,gateway;
 const wss=new WebSocketServer({noServer:true,handleProtocols:ps=>ps.has('dombrowser-v1')?'dombrowser-v1':false});
 const worker=http.createServer(async(req,res)=>{
  const send=(status,value)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
  if(req.url==='/internal/pool/status'){
   if(req.headers.authorization!=='Pool '+poolSecret)return send(401,{});
   return send(200,{version:1,routeId:'browser-a',instanceId,kind:'mcp',clientHandoff:true,sessions:sessions.size,pending:0,availableSlots:8-sessions.size,mcpAvailableSlots:8-sessions.size,sessionLimit:8,ownerLimit:8});
  }
  const chunks=[];for await(const p of req)chunks.push(p);const raw=Buffer.concat(chunks),value=JSON.parse(raw.toString()||'{}');
  calls.push({path:req.url,auth:req.headers.authorization,host:req.headers.host,value});
  if(req.url.startsWith('/internal/client/')){
   if(req.headers.authorization!=='Engine '+engineSecret)return send(401,{});
   switch(req.url){
    case '/internal/client/open':{
     assert.equal(req.headers['x-dombrowser-worker-instance'],instanceId);
     let receipt=operations.get(value.open_operation_id);
     if(!receipt){const id='browser-a~'+String(++serial).padStart(32,'a');sessions.add(id);
      receipt={...value,session_id:id,activation_token:'private-ticket',activation_state:'prepared',storage_verified:true,
       open_payload_digest:createHash('sha256').update(raw).digest('hex'),open_expires_at:Number(value.open_operation_id.split('-')[1])+43200000};operations.set(value.open_operation_id,receipt);}
     return send(200,receipt);
    }
    case '/internal/client/open-status':return send(200,operations.get(value.open_operation_id));
    case '/internal/client/activate':
    case '/internal/client/activation-status':return send(200,{session_id:value.session_id,activation_state:'activated'});
    case '/internal/client/abort-prepared':sessions.delete(value.session_id);return send(200,{session_id:value.session_id,activation_state:'aborted',closed:true});
    case '/internal/client/prepare-return':return send(200,{session_id:value.session_id,return_token:'one-return-ticket',url:'https://example.com/',storageState:storage});
    case '/internal/client/commit-return':
    case '/internal/client/expire':sessions.delete(value.session_id);return send(200,{closed:true});
    case '/internal/client/cancel-return':return send(200,{cancelled:true});
    default:return send(404,{});
   }
  }
  if(req.url.startsWith('/p/')){res.writeHead(200,{'Content-Type':'image/png'}).end(Buffer.from([0,255,1,128]));return}
  const claims=verifyViewToken(viewKey,String(req.headers.authorization||'').replace(/^View /,''),Math.floor(Date.now()/1000));
  if(!claims||!sessions.has(claims.session_id))return send(401,{});
  if(req.url==='/view-api/hello')return send(200,{structuredContent:{session_id:claims.session_id,mode:claims.mode,url:'https://example.com/'}});
  if(req.url==='/view-api/rpc')return send(200,{worker:'browser-a'});
  return send(404,{error:'Go does not own local client state'});
 });
 worker.on('upgrade',(req,socket,head)=>{
  const raw=String(req.headers['sec-websocket-protocol']).split(',').map(s=>s.trim()).find(s=>s.startsWith('view.'))?.slice(5);
  const claims=verifyViewToken(viewKey,raw,Math.floor(Date.now()/1000));
  if(!claims||!sessions.has(claims.session_id)){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return}
  upgrades.push(req.headers);
  wss.handleUpgrade(req,socket,head,ws=>ws.send(Buffer.from([0,255,1,128,42]),{binary:true}));
 });
 const workerURL=await listen(worker);
 const openOperationsDir=join(directory,'open-operations');await initializeOpenOperations(openOperationsDir);
 gateway=createGateway({hosts,secret:poolSecret,mcpSecret,engineSecret,openOperationsDir,discover:async()=>[{kind:'mcp',url:workerURL},...fronts.map(f=>({kind:'client',url:f.url}))]});
 const gatewayURL=await listen(gateway.server);
 t.after(async()=>{
  for(const front of fronts)await front.api.shutdown();
  for(const ws of wss.clients)ws.terminate();wss.close();
  await Promise.all(fronts.map(f=>close(f.server)));await close(gateway.server);await gateway.openOperations.close();await close(worker);await rm(directory,{recursive:true,force:true});
 });
 for(const route of ['front-a','front-b']){
  const front={route,requests:[],returns:0,upgrades:0};
  front.server=http.createServer(async(req,res)=>{
   if(req.url==='/internal/pool/status'){
    if(req.headers.authorization!=='Pool '+poolSecret){res.writeHead(401).end();return}
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({version:1,routeId:route,kind:'client',sessions:0,pending:0,availableSlots:8,availableClients:8}));return;
   }
   front.requests.push({path:req.url,auth:req.headers.authorization});
   if(front.requests.length>20){res.writeHead(508).end('proxy loop');return}
   try{if(await front.api.live.handle(req,res,new URL(req.url,'http://localhost').pathname))return;res.writeHead(404).end()}catch{res.writeHead(500).end()}
  });
  front.url=await listen(front.server);
  front.api=await createGoBackend({url:gatewayURL,tokenFile,publicBase:'http://'+hosts.mirror,frontRoute:route,
   onHello:()=>({front:route,recent:['https://example.com/']}),
   onReturnClient:async id=>{front.returns++;const state=await front.api.returnHandoff('owner',id,(url,value)=>({url,value}));return {viewer_url:'http://'+hosts.client+'/#returned',url:state.url}},
  });
  front.server.on('upgrade',()=>{front.upgrades++});front.api.live.attach(front.server,hosts.mirror);fronts.push(front);
 }
 const opened=await fronts[0].api.openHandoff('owner',{url:'https://example.com/',open_operation_id:createHandoffOperationId(),source_instance:'routing-source',storage_scope:'routing-scope',owner_capability_digest:'a'.repeat(64)},storage,'dom');
 assert.equal(opened.activation_state,'prepared');assert.equal(opened.storage_verified,true);
 // This synthetic fixture owns no Local iframe; its retained storage payload
 // stays in this test through explicit activation. Real UI tests retire theirs.
 assert.equal((await fronts[0].api.activateForward('owner',opened.session_id)).activation_state,'activated');
 const link=fronts[0].api.live.link(opened.session_id),token=decodeURIComponent(new URL(link).hash.slice(1));
 const hello=await request(gatewayURL,'/view-api/hello',{payload:{},token});
 assert.equal(hello.status,200,hello.text);
 assert.equal(hello.value.structuredContent.front,'front-a','public mirror hello bypassed the original front');
 assert.equal(verifyViewToken(viewKey,token,Math.floor(Date.now()/1000)).front_route,'front-a');
 const rpc={name:'browser_snapshot',arguments:{session_id:opened.session_id,view:'dom'}};
 assert.equal((await request(gatewayURL,'/view-api/rpc',{payload:rpc,token})).value.worker,'browser-a');
 assert.equal(fronts[0].requests.filter(r=>r.path==='/view-api/rpc').length,0,'public RPC detoured through front');
 assert.equal((await request(fronts[0].url,'/view-api/rpc',{payload:rpc,token})).value.worker,'browser-a');
 assert.equal(fronts[0].requests.filter(r=>r.path==='/view-api/rpc').length,1,'front-to-gateway proxy looped');
 const frame=await binary(gatewayURL,token);assert.equal(frame.isBinary,true);assert.deepEqual(frame.data,Buffer.from([0,255,1,128,42]));
 assert.equal(fronts[0].upgrades,0,'public WebSocket detoured through front');
 const proxied=await binary(fronts[0].url,token);assert.equal(proxied.isBinary,true);assert.equal(fronts[0].upgrades,1,'front WebSocket looped');
 const asset=await request(gatewayURL,'/p/'+opened.session_id+'/dGVzdA',{host:hosts.resource});assert.equal(asset.status,200);assert.deepEqual(asset.bytes,Buffer.from([0,255,1,128]));
 assert.equal(calls.find(c=>c.path.startsWith('/p/')).auth,undefined);
 assert.ok(calls.filter(c=>c.path.startsWith('/view-api/')).every(c=>c.auth==='View '+token),'internal credential entered public forwarding');
 assert.ok(upgrades.every(h=>h.authorization===undefined&&h['sec-websocket-protocol'].includes('view.'+token)));
 const [encoded,signature]=token.split('.'),claims=JSON.parse(Buffer.from(encoded,'base64url').toString());claims.f='front-b';
 const forged=Buffer.from(JSON.stringify(claims)).toString('base64url')+'.'+signature;
 assert.equal((await request(gatewayURL,'/view-api/return-client',{payload:{},token:forged})).status,401,'tampered front hint was accepted');
 assert.equal(fronts[0].returns,0);assert.equal(fronts[1].returns,0);assert.equal(fronts[1].requests.length,0,'forged hint reached another front');assert.ok(sessions.has(opened.session_id));
 const watch=decodeURIComponent(new URL(fronts[0].api.live.link(opened.session_id,'watch')).hash.slice(1));
 assert.equal((await request(gatewayURL,'/view-api/return-client',{payload:{},token:watch})).status,403);
 const returned=await request(gatewayURL,'/view-api/return-client',{payload:{},token});
 assert.equal(returned.status,200,returned.text);assert.equal(returned.value.viewer_url,'http://'+hosts.client+'/#returned');
 assert.equal(fronts[0].returns,1);assert.equal(fronts[1].returns,0);assert.equal(sessions.size,0);
 assert.equal(calls.filter(c=>c.path==='/view-api/return-client').length,0,'local return reached the Go worker');
});
