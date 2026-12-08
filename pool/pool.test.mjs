import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRegistry,dnsWorkers,staticWorkers} from './registry.mjs';
import {capabilityRoute,viewRoute,wsRoute,resourceRoute,clientRoute,mcpTarget} from './routing.mjs';
const a='a'.repeat(32),b='b'.repeat(43),route='node-a-m';
const view=Buffer.from(JSON.stringify({s:route+'~'+a,m:'control',e:123})).toString('base64url')+'.'+b;
test('all capability types route by prefix; unprefixed or malformed values fail closed',()=>{
 assert.equal(capabilityRoute(route+'~'+a,32),route);
 assert.equal(capabilityRoute(a,32),null);
 assert.equal(clientRoute('Client node-c~'+b),'node-c');
 assert.equal(viewRoute(view),route);
 assert.equal(wsRoute('dombrowser-v1, view.'+view),route);
 assert.equal(resourceRoute('/p/'+route+'~'+a+'/encoded'),route);
 assert.equal(resourceRoute('/r/'+route+'~'+a),route);
 assert.equal(viewRoute('bad.token'),null);
 assert.equal(wsRoute('view.'+view+', view.'+view),null);
 assert.deepEqual(mcpTarget({method:'tools/call',params:{name:'browser_open',arguments:{}}}),{kind:'mcp',newSession:true});
 assert.throws(()=>mcpTarget({method:'tools/call',params:{name:'browser_open',arguments:{profile:'p'}}}),/PROFILE_ROUTE/);
 assert.equal(mcpTarget({method:'tools/call',params:{name:'browser_open',arguments:{profile:'p'}}},route).route,route);
 assert.equal(mcpTarget({method:'tools/call',params:{name:'browser_snapshot',arguments:{session_id:route+'~'+a}}}).route,route);
});
test('registry places concurrent admissions without oversubscription and never reassigns pinned sessions',async()=>{
 const endpoints=[{kind:'mcp',url:'http://a.test'},{kind:'mcp',url:'http://b.test'}];
 const state={'http://a.test':{routeId:'node-a',availableSlots:1,sessions:0},'http://b.test':{routeId:'node-b',availableSlots:1,sessions:0}};
 const registry=createRegistry({discover:async()=>endpoints,secret:'secret',fetcher:async url=>{
  const s=state[new URL(url).origin];return new Response(JSON.stringify(s?{version:1,kind:'mcp',...s}:{}),{status:s?200:503});
 }});
 const reservations=await Promise.all([1,2,3].map(()=>registry.acquire({kind:'mcp',newSession:true},'browser')));
 assert.deepEqual(reservations.map(r=>r?.worker.routeId||null),['node-a','node-b',null]);
 reservations[0].release();reservations[1].release();
 delete state['http://a.test'];await registry.refresh(true);
 assert.equal(await registry.choose({kind:'mcp',route:'node-a'}),null);
 assert.equal((await registry.choose({kind:'mcp',newSession:true})).routeId,'node-b');
});
test('DNS returns individual pod addresses and no k8s SDK; duplicate route IDs are excluded',async()=>{
 const dns=await dnsWorkers([{kind:'mcp',hostname:'workers.default.svc',port:37863}],async()=>[{address:'10.0.0.1',family:4},{address:'fd00::1',family:6}]);
 assert.equal(dns[1].url,'http://[fd00::1]:37863');
 assert.throws(()=>staticWorkers('[{"kind":"mcp","url":"http://x/path"}]'));
 const reg=createRegistry({discover:async()=>dns,secret:'x',fetcher:async()=>new Response(JSON.stringify({version:1,routeId:'same',kind:'mcp',availableSlots:1,sessions:0}))});
 assert.equal((await reg.refresh()).size,0);
});
