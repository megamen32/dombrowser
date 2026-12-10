import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {createGateway} from './gateway.mjs';
import {createServerLaunchTokens} from '../adapters/scramjet/server-launch-token.mjs';

const secret='p'.repeat(48),engineSecret='e'.repeat(48),mcpSecret='m'.repeat(48);
const key=createHash('sha256').update('dombrowser:view-key:v1\n'+engineSecret).digest();
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;}
async function close(server){server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));}
async function fixture(t){
 const fronts=[];
 for(const route of ['a-c','b-c']){
  const front={route,slots:5,prepare:0,attempts:0,opened:[]};
  const codec=createServerLaunchTokens({key,backendOrigin:'https://gateway.private.test',frontRoute:route});
  front.server=http.createServer(async(req,res)=>{
   if(req.headers.authorization!=='Pool '+secret){res.writeHead(401).end();return;}
   res.setHeader('Content-Type','application/json');
   if(req.url==='/internal/pool/status'){
    res.end(JSON.stringify({version:1,kind:'client',routeId:route,availableSlots:front.slots,availableClients:front.slots,sessions:0}));return;
   }
   if(req.url!=='/internal/pool/new'){res.writeHead(404).end();return;}
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   const input=JSON.parse(Buffer.concat(chunks));
   if(input.prepare===true){front.prepare++;res.end(JSON.stringify(codec.prepare({url:input.url,mode:input.mode})));return;}
   front.attempts++;
   try{const proof=codec.verify(input.launchToken);front.opened.push(proof.id);res.end(JSON.stringify({url:'https://browser.public.test/#fixture-'+route}));}
   catch(error){res.writeHead(error.status||400).end(JSON.stringify({error:error.code}));}
  });
  front.url=await listen(front.server);fronts.push(front);
 }
 const config={hosts:{mcp:'mcp.test',client:'client.test',mirror:'mirror.test',resource:'assets.test'},secret,mcpSecret,engineSecret,allowedModes:['dom','pixels'],discover:async()=>fronts.map(front=>({kind:'client',url:front.url}))};
 let gateway=createGateway(config),base=await listen(gateway.control);
 t.after(async()=>{await close(gateway.control);await Promise.all(fronts.map(front=>close(front.server)));});
 return {fronts,get gateway(){return gateway;},
  restart:async()=>{await close(gateway.control);gateway=createGateway(config);base=await listen(gateway.control);},
  request:input=>new Promise((resolve,reject)=>{
   const req=http.request(base+'/new',{method:'POST',headers:{'Content-Type':'application/json'}},response=>{
    let body='';response.on('data',chunk=>body+=chunk);
    response.on('end',()=>{let value;try{value=JSON.parse(body);}catch{}resolve({status:response.statusCode,value});});
   });
   req.on('error',reject);req.end(JSON.stringify(input));
  })};
}

test('ordinary launch preparation and retry stay on the signed original front across capacity change and gateway restart',async t=>{
 const f=await fixture(t),prepared=await f.request({prepare:true,url:'https://example.test/',mode:'dom'});
 assert.equal(prepared.status,200);assert.equal(prepared.value.prepared,true);
 assert.equal(f.fronts[0].prepare,1);assert.equal(f.fronts[1].prepare,0);
 f.fronts[0].slots=0;f.fronts[1].slots=20;await f.gateway.registry.refresh(true);
 const input={launchToken:prepared.value.launchToken};
 assert.equal((await f.request(input)).status,200,'actual allocation was not sent to the preparing front');
 assert.deepEqual(f.fronts.map(front=>front.attempts),[1,0]);
 await f.restart();
 assert.equal((await f.request(input)).status,200);
 assert.deepEqual(f.fronts.map(front=>front.attempts),[2,0]);
 assert.deepEqual(f.fronts[0].opened,[prepared.value.openOperationId,prepared.value.openOperationId]);
 await close(f.fronts[0].server);await f.gateway.registry.refresh(true);
 assert.equal((await f.request(input)).status,503,'missing original front must remain unavailable');
 assert.equal(f.fronts[1].attempts,0,'launch proof was replayed on another front');
});

test('tampered ordinary launch preparation is rejected before any front dispatch',async t=>{
 const f=await fixture(t),prepared=await f.request({prepare:true,url:'https://example.test/',mode:'pixels'});
 assert.equal(prepared.status,200);
 const [body,signature]=prepared.value.launchToken.split('.');
 const token=body+'.'+(signature[0]==='A'?'B':'A')+signature.slice(1);
 assert.equal((await f.request({launchToken:token})).status,400);
 assert.equal(f.fronts.reduce((sum,front)=>sum+front.attempts,0),0,'unverified proof reached a front');
});

test('bounded ordinary launch proof fits the control route after a supported long target URL',async t=>{
 const f=await fixture(t),prepared=await f.request({prepare:true,url:'https://example.test/'+('a'.repeat(6500)),mode:'dom'});
 assert.equal(prepared.status,200);assert.ok(prepared.value.launchToken.length>8192);
 assert.equal((await f.request({launchToken:prepared.value.launchToken})).status,200);
 assert.deepEqual(f.fronts.map(front=>front.attempts),[1,0]);
});
