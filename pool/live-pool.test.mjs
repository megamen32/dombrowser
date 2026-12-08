import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createRequire} from 'node:module';
import {createGateway} from './gateway.mjs';
import {capabilityRoute} from './routing.mjs';
const {WebSocket}=createRequire(new URL('../engine/package.json',import.meta.url))('ws');
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;}
async function freePort(){const s=http.createServer();const url=await listen(s);await new Promise(r=>s.close(r));return new URL(url).port;}
function req(url,{host,method='GET',auth,payload,headers={}}={}){
 return new Promise((resolve,reject)=>{
  const data=payload===undefined?undefined:JSON.stringify(payload);
  const r=http.request(url,{method,headers:{...(host?{Host:host}:{}),...(auth?{Authorization:auth}:{}),...(data?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{}),...headers}},res=>{
   const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(chunks).toString()}));
  });r.setTimeout(30000,()=>r.destroy(Error('request timeout')));r.on('error',reject);r.end(data);
 });
}
test('real two-engine pool routes MCP and viewer WS, refuses failed affinity, and mints client sessions without K3s',{timeout:90000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'dombrowser-pool-'));
 const secret=randomBytes(32).toString('hex'),mcpSecret=randomBytes(32).toString('hex');
 const sp=join(dir,'pool.key'),mp=join(dir,'mcp.key');await writeFile(sp,secret,{mode:0o600});await writeFile(mp,mcpSecret,{mode:0o600});
 const hosts={mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'resource.test'};
 const children=[],logs=[],endpoints=[];let gateway,ws;
 async function worker(kind,id,limit){
  const port=await freePort(),profiles=join(dir,id);await mkdir(profiles,{mode:0o700});
  const cwd=new URL(kind==='mcp'?'../engine/':'../adapters/scramjet/',import.meta.url);
  const child=spawn(process.execPath,[kind==='mcp'?'server.mjs':'viewer-server.mjs'],{cwd,env:{...process.env,PORT:port,DOM_MIRROR_ROUTE_ID:id,DOM_POOL_SECRET_FILE:sp,DOM_MIRROR_SECRET_FILE:mp,DOM_MIRROR_PROFILE_DIR:profiles,DOM_MIRROR_MAX_SESSIONS:String(limit),DOM_MIRROR_MAX_SESSIONS_PER_OWNER:String(limit),DOM_MIRROR_HOST_RESERVE_MIB:'512',DOM_MIRROR_CGROUP_RESERVE_MIB:'256',DOM_MIRROR_PUBLIC_URL:'https://'+hosts.mcp,DOM_MIRROR_RESOURCE_ORIGIN:'https://'+hosts.resource,DOM_MIRROR_RESOURCE_PROXY_V2:'1',CLIENT_FIRST_ORIGIN:'https://'+hosts.client,CLIENT_FIRST_MIRROR_ORIGIN:'https://'+hosts.mirror,CLIENT_FIRST_SOCKET:join(dir,id+'.sock'),CLIENT_FIRST_HANDOFF:'1'},stdio:['ignore','pipe','pipe']});
  children.push(child);for(const stream of [child.stdout,child.stderr])stream.on('data',x=>logs.push(id+': '+String(x).slice(0,250)));
  const url='http://127.0.0.1:'+port;
  let ready=false;
  for(let i=0;i<100;i++){try{const r=await req(url+'/internal/pool/status',{auth:'Pool '+secret});if(r.status===200){assert.equal(JSON.parse(r.text).routeId,id);ready=true;break;}}catch{}await delay(100);}
  assert.ok(ready,logs.join('\n'));endpoints.push({kind,url});return child;
 }
 try{
  const a=await worker('mcp','a-m',1),b=await worker('mcp','b-m',2);await worker('client','c-c',2);
  gateway=createGateway({hosts,secret,mcpSecret,discover:async()=>endpoints});
  const base=await listen(gateway.server),control=await listen(gateway.control);
  let id=0;
  async function tool(name,args){
   const r=await req(base+'/mcp',{host:hosts.mcp,method:'POST',auth:'Bearer '+mcpSecret,headers:{Accept:'application/json, text/event-stream'},payload:{jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}}});
   assert.equal(r.status,200,r.text);const j=JSON.parse(r.text);assert.ok(!j.result?.isError,JSON.stringify(j));return j.result;
  }
  assert.equal((await req(base+'/internal/pool/status',{host:hosts.mcp,auth:'Pool '+secret})).status,404);
  assert.equal((await req(base+'/mcp',{host:hosts.mcp,method:'POST',auth:'Bearer wrong',payload:{}})).status,401);
  const first=(await tool('browser_open',{service:'demo'})).structuredContent;
  assert.equal(capabilityRoute(first.session_id,32),'b-m');
  const second=(await tool('browser_open',{service:'demo'})).structuredContent;
  assert.equal(capabilityRoute(second.session_id,32),'a-m');
  for(const s of [first,second]){
   const snap=await tool('browser_snapshot',{session_id:s.session_id,view:'dom'});
   assert.equal(snap.structuredContent.session_id,s.session_id);
   const v=decodeURIComponent(new URL(s.viewer_url).hash.slice(1));
   const hello=await req(base+'/view-api/hello',{host:hosts.mcp,method:'POST',auth:'View '+v,payload:{}});
   assert.equal(hello.status,200);assert.equal(JSON.parse(hello.text).structuredContent.session_id,s.session_id);
  }
  const token=decodeURIComponent(new URL(first.viewer_url).hash.slice(1));
  ws=new WebSocket(base.replace('http:','ws:')+'/view-api/ws',['dombrowser-v1','view.'+token],{origin:'https://'+hosts.mcp,headers:{Host:hosts.mcp}});
  const message=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('No routed frame')),15000);ws.on('message',(data,binary)=>{try{const v=JSON.parse(binary?data.subarray(4,4+data.readUInt32BE(0)):data);if(v.value?.session_id===first.session_id){clearTimeout(timer);resolve(v);}}catch{}});ws.on('error',e=>{clearTimeout(timer);reject(e);});});
  await once(ws,'open');assert.ok(await message);ws.terminate();ws=null;
  const minted=await req(control+'/new',{method:'POST',payload:{}});
  assert.equal(minted.status,200,minted.text);
  const clientToken=decodeURIComponent(new URL(JSON.parse(minted.text).url).hash.slice(1));
  assert.equal(capabilityRoute(clientToken,43),'c-c');
  const hello=await req(base+'/hello',{host:hosts.client,method:'POST',auth:'Client '+clientToken,payload:{},headers:{'X-Client-Instance':randomUUID()}});
  assert.equal(hello.status,200,hello.text);
  b.kill('SIGTERM');await once(b,'exit');await gateway.registry.refresh(true);
  const gone=await req(base+'/mcp',{host:hosts.mcp,method:'POST',auth:'Bearer '+mcpSecret,payload:{jsonrpc:'2.0',id:99,method:'tools/call',params:{name:'browser_snapshot',arguments:{session_id:first.session_id}}}});
  assert.equal(gone.status,503,gone.text);
  assert.equal((await tool('browser_snapshot',{session_id:second.session_id})).structuredContent.session_id,second.session_id);
 }catch(e){console.error(logs.slice(-15));throw e;}
 finally{
  ws?.terminate();
  for(const child of children){if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),delay(3000)]);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');}}
  for(const server of [gateway?.server,gateway?.control])if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
  await rm(dir,{recursive:true,force:true});
 }
});
