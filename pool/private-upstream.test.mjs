import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import {once} from 'node:events';
import {createRegistry} from './registry.mjs';
import {createGateway} from './gateway.mjs';

const secret='p'.repeat(48),engineSecret='e'.repeat(48),mcpSecret='m'.repeat(48);
const row=(kind,route)=>({version:1,kind,routeId:route,availableSlots:2,availableClients:2,sessions:0});

test('Go pool rejects remote HTTP discovery before sending an authenticated status probe',async()=>{
 const endpoints=[
  {kind:'mcp',url:'http://10.23.0.4:37863',route:'unsafe-m'},
  {kind:'client',url:'http://front.internal:37865',route:'unsafe-c'},
  {kind:'mcp',url:'https://native.internal',route:'secure-m'},
  {kind:'client',url:'https://front.internal',route:'secure-c'},
  {kind:'mcp',url:'http://127.0.0.1:37863',route:'local-m'},
  {kind:'client',url:'http://[::1]:37865',route:'local-c'},
 ];
 const calls=[];
 const registry=createRegistry({secret,engineSecret,discover:async()=>endpoints,fetcher:async(url,options)=>{
  calls.push({url,authorization:options.headers.Authorization});
  const endpoint=endpoints.find(value=>url===value.url+'/internal/pool/status');
  return {ok:true,json:async()=>row(endpoint.kind,endpoint.route)};
 }});
 const records=await registry.refresh(true);
 assert.deepEqual(calls.map(call=>call.url).sort(),endpoints.slice(2).map(endpoint=>endpoint.url+'/internal/pool/status').sort());
 assert.ok(calls.every(call=>call.authorization==='Pool '+secret));
 assert.deepEqual([...records.keys()].sort(),['local-c','local-m','secure-c','secure-m']);
});

test('Go registry cannot downgrade an original TLS worker to HTTP on refresh',async()=>{
 let endpoint='https://native.internal',probes=0;
 const registry=createRegistry({secret,engineSecret,discover:async()=>[{kind:'mcp',url:endpoint}],fetcher:async()=>{probes++;return {ok:true,json:async()=>row('mcp','original-m')};}});
 assert.equal((await registry.refresh(true)).get('original-m').url,endpoint);
 endpoint='http://native.internal';
 assert.equal((await registry.refresh(true)).size,0);
 assert.equal(probes,1,'HTTP downgrade received a credential-bearing probe');
 assert.equal(await registry.choose({kind:'mcp',route:'original-m'}),null);
});

test('legacy Node-only registry retains its separate configured HTTP behavior',async()=>{
 let probes=0;
 const registry=createRegistry({secret,discover:async()=>[{kind:'client',url:'http://front.internal:37865'}],fetcher:async()=>{probes++;return {ok:true,json:async()=>row('client','legacy-c')};}});
 assert.equal((await registry.refresh(true)).size,1);assert.equal(probes,1);
});

test('actual Engine request rejects an unsafe origin before transport and preserves literal loopback',async t=>{
 let upstreamCalls=0,releases=0,unsafeAttempts=0;
 const native=http.createServer((req,res)=>{upstreamCalls++;req.resume();res.writeHead(200,{'Content-Type':'application/json'}).end('{"ok":true}');});
 native.listen(0,'127.0.0.1');await once(native,'listening');
 let worker={kind:'mcp',routeId:'original-m',url:'http://native.internal:'+native.address().port};
 const request=http.request;
 t.mock.method(http,'request',function(url,options,...rest){
  if(url instanceof URL&&url.hostname==='native.internal'){
   // Never connect to the non-loopback test name. Assert the gateway's guard
   // rejects it before even constructing a credential-bearing transport.
   unsafeAttempts++;
   throw Error('Test blocked a non-loopback transport before any network call');
  }
  return request.call(this,url,options,...rest);
 });
 const registry={acquire:async()=>({worker,release:()=>releases++}),choose:async()=>worker};
 const gateway=createGateway({hosts:{mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'assets.test'},secret,mcpSecret,engineSecret},{registry});
 gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
 const call=()=>new Promise((resolve,reject)=>{
  const req=http.request(new URL('http://127.0.0.1:'+gateway.server.address().port+'/internal/client/open'),{method:'POST',headers:{Host:new URL(worker.url).host,Authorization:'Engine '+engineSecret,'Content-Type':'application/json'}},response=>{let body='';response.on('data',chunk=>body+=chunk);response.on('end',()=>resolve({status:response.statusCode,body}));});
  req.on('error',reject);req.end(JSON.stringify({url:'https://example.test/',storageState:{cookies:[],origins:[]}}));
 });
 try{
  const refused=await call();
  assert.equal(unsafeAttempts,0,'gateway attempted an unsafe Engine transport');
  assert.equal(refused.status,503);
  assert.equal(upstreamCalls,0,'Engine capability or browser state crossed the refused HTTP hop');
  assert.equal(releases,1);
  worker={...worker,url:'http://127.0.0.1:'+native.address().port};
  assert.equal((await call()).status,200);assert.equal(upstreamCalls,1);assert.equal(releases,2);
 }finally{
  t.mock.restoreAll();await Promise.all([new Promise(resolve=>gateway.server.close(resolve)),new Promise(resolve=>native.close(resolve))]);
 }
});

test('HTTPS forwarding validates the configured worker hostname while preserving public Host',async t=>{
 let observed;
 t.mock.method(https,'request',(url,options)=>{
  observed={hostname:url.hostname,servername:options.servername,host:options.headers.host,rejectUnauthorized:options.rejectUnauthorized,checkServerIdentity:options.checkServerIdentity};
  throw Error('Test stopped the HTTPS factory before any network call');
 });
 const worker={kind:'mcp',routeId:'original-m',url:'https://native.internal'};
 const registry={acquire:async()=>({worker,release(){}}),choose:async()=>worker};
 const gateway=createGateway({hosts:{mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'assets.test'},secret,mcpSecret,engineSecret},{registry});
 gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
 try{
  await new Promise((resolve,reject)=>{
   const req=http.request('http://127.0.0.1:'+gateway.server.address().port+'/internal/client/open',{method:'POST',headers:{Host:'browser.public.test',Authorization:'Engine '+engineSecret,'Content-Type':'application/json'}},response=>{response.resume();response.on('end',resolve);});
   req.on('error',reject);req.end('{}');
  });
  assert.equal(observed.hostname,'native.internal');
  assert.equal(observed.host,'browser.public.test');
  assert.equal(observed.servername,'native.internal','public Host must not change the TLS peer identity');
  assert.notEqual(observed.rejectUnauthorized,false);
  assert.equal(observed.checkServerIdentity,undefined,'retain Node standard certificate identity validation');
 }finally{t.mock.restoreAll();await new Promise(resolve=>gateway.server.close(resolve));}
});
