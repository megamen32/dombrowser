import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createGateway} from './gateway.mjs';

const hosts={mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'resource.test'};
const secret='storage-pool-test-'.repeat(3),mcpSecret='storage-mcp-test-'.repeat(3);
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;}
async function close(server){server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));}
function request(base,path,{host=hosts.client,method='GET',auth,payload,instance}={}){
 return new Promise((resolve,reject)=>{
  const raw=payload===undefined?undefined:JSON.stringify(payload);
  const req=http.request(base+path,{method,headers:{Host:host,...(auth?{Authorization:auth}:{}),...(instance?{'X-Client-Instance':instance}:{}),...(raw?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw)}:{})}},res=>{
   const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.once('error',reject);res.once('end',()=>{const text=Buffer.concat(chunks).toString();resolve({status:res.statusCode,value:JSON.parse(text||'{}')});});
  });
  req.setTimeout(3000,()=>req.destroy(Error('request timeout')));req.once('error',reject);req.end(raw);
 });
}
async function fixture(t){
 const fronts=[];
 for(const route of ['front-a','front-b']){
  const front={route,calls:[]};
  front.server=http.createServer(async(req,res)=>{
   const send=(status,value)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
   if(req.url==='/internal/pool/status'){
    if(req.headers.authorization!=='Pool '+secret)return send(401,{});
    return send(200,{version:1,routeId:route,kind:'client',sessions:0,pending:0,availableSlots:8,availableClients:8});
   }
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   front.calls.push({path:req.url,method:req.method,auth:req.headers.authorization,payload:Buffer.concat(chunks).toString(),...(req.headers['x-client-instance']?{instance:req.headers['x-client-instance']}:{})});
   return send(200,{route,path:req.url});
  });
  front.url=await listen(front.server);fronts.push(front);
 }
 const gateway=createGateway({hosts,secret,mcpSecret,discover:async()=>fronts.map(front=>({kind:'client',url:front.url}))});
 const base=await listen(gateway.server);
 t.after(async()=>{await close(gateway.server);await Promise.all(fronts.map(front=>close(front.server)));});
 return {base,fronts,gateway};
}
test('public client serves the complete storage module graph and keeps it off other origins',async t=>{
 const f=await fixture(t);
 for(const path of ['/storage-transfer.js','/storage-bridge.js','/cookie-bridge.mjs']){
  const result=await request(f.base,path);
  assert.equal(result.status,200,path);
  assert.equal(result.value.path,path);
  for(const host of [hosts.mcp,hosts.mirror,hosts.resource])assert.equal((await request(f.base,path,{host})).status,404,host+path);
 }
 for(const path of ['/cookie-bridge.generated.js','/internal/client/commit-return','/storage-scope/anything']){
  assert.equal((await request(f.base,path)).status,404,path+' is not a public asset');
 }
});
test('restore acknowledgement and cancellation retain original client affinity and authorization',async t=>{
 const f=await fixture(t),auth='Client front-b~'+'a'.repeat(43),payload={revision:'exact-prepared-revision'};
 for(const path of ['/complete-return','/cancel-return']){
  for(const invalid of [undefined,'Client invalid','View front-b~'+'a'.repeat(43)]){
   assert.equal((await request(f.base,path,{method:'POST',auth:invalid,payload})).status,401);
  }
  assert.equal(f.fronts.reduce((sum,front)=>sum+front.calls.length,0),path==='/complete-return'?0:1,'unauthorized request reached a worker');
  const response=await request(f.base,path,{method:'POST',auth,payload});
  assert.equal(response.status,200,path);assert.equal(response.value.route,'front-b');
  assert.equal(f.fronts[0].calls.length,0,'restore request reached another front');
  assert.deepEqual(f.fronts[1].calls.at(-1),{path,method:'POST',auth,payload:JSON.stringify(payload)});
  assert.equal((await request(f.base,path,{method:'GET',auth})).status,404);
  assert.equal((await request(f.base,path,{method:'POST',host:hosts.mirror,auth,payload})).status,404);
 }
 await close(f.fronts[1].server);await f.gateway.registry.refresh(true);
 assert.equal((await request(f.base,'/complete-return',{method:'POST',auth,payload})).status,503);
 assert.equal(f.fronts[0].calls.length,0,'missing original front caused restore replay on another worker');
});

test('prepared forward acknowledgement and abort retain exact client affinity, payload and owner',async t=>{
 const f=await fixture(t),auth='Client front-b~'+'a'.repeat(43),instance='11111111-2222-4333-8444-555555555555';
 const payload={handoffRevision:'exact-prepared-forward-revision',storageScope:'exact-local-source-scope'};
 const routes=['/complete-handoff','/abort-handoff'];
 for(const [index,path] of routes.entries()){
  for(const invalid of [undefined,'Client invalid','View front-b~'+'a'.repeat(43)]){
   assert.equal((await request(f.base,path,{method:'POST',auth:invalid,payload,instance})).status,401);
  }
  assert.equal(f.fronts.reduce((sum,front)=>sum+front.calls.length,0),index,'unauthorized forward request reached a worker');
  const response=await request(f.base,path,{method:'POST',auth,payload,instance});
  assert.equal(response.status,200,path);
  assert.equal(response.value.route,'front-b','forward ownership changed to another front');
  assert.equal(f.fronts[0].calls.length,0,'forward request reached another front');
  assert.deepEqual(f.fronts[1].calls.at(-1),{path,method:'POST',auth,payload:JSON.stringify(payload),instance});
  assert.equal((await request(f.base,path,{method:'GET',auth,instance})).status,404);
  for(const host of [hosts.mcp,hosts.mirror,hosts.resource]){
   assert.equal((await request(f.base,path,{method:'POST',host,auth,payload,instance})).status,404);
  }
 }
 await close(f.fronts[1].server);await f.gateway.registry.refresh(true);
 for(const path of routes){
  assert.equal((await request(f.base,path,{method:'POST',auth,payload,instance})).status,503);
 }
 assert.equal(f.fronts[0].calls.length,0,'missing original front caused forward ACK/abort replay on another worker');
});
