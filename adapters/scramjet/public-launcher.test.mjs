import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPublicLauncher,configuredPublicLaunch} from './public-launcher.mjs';
import {createServerLauncher} from './server-launcher.mjs';

async function fixture(t,{enabled=true,launcher,owner=null}={}){
 let handler;
 const server=http.createServer((req,res)=>handler.handle(req,res));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 let mints=0,clock=1_800_000_000_000;
 launcher??={bootstrap:()=>({startURL:'https://airlockrun.ru/',allowedModes:['dom','pixels']}),mint:async()=>{
  mints++;return {url:origin+'/#launcher=fixture.'+'a'.repeat(43),expires_in:2592000};
 }};
 handler=createPublicLauncher({origin,enabled,launcher,owner,now:()=>clock});
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 async function request(headers={},method='POST',body='{}'){
  const response=await fetch(origin+'/view-api/launcher',{method,headers,body:method==='GET'?undefined:body});
  return {status:response.status,headers:response.headers,value:await response.json()};
 }
 return {origin,handler,request,get mints(){return mints;},advance:value=>{clock+=value;}};
}

test('public launch is explicit and invalid configuration fails startup',()=>{
 assert.equal(configuredPublicLaunch(undefined),false);
 for(const raw of ['true','TRUE',' 1 '])assert.equal(configuredPublicLaunch(raw),true);
 for(const raw of ['false','FALSE',' 0 '])assert.equal(configuredPublicLaunch(raw),false);
 for(const raw of ['','yes','2'])assert.throws(()=>configuredPublicLaunch(raw),/DOMBROWSER_PUBLIC_LAUNCH/);
});

test('public grant route requires exact browser origin and rejects absent, opaque and cross-origin requests',async t=>{
 const f=await fixture(t);
 for(const headers of [{},{origin:'null'},{origin:'https://elsewhere.example'},{origin:f.origin+'/'},{origin:f.origin,'sec-fetch-site':'cross-site'}]){
  const result=await f.request(headers);assert.equal(result.status,403);assert.equal(result.value.code,'launcher_origin_mismatch');
 }
 assert.equal((await f.request({origin:f.origin},'GET')).status,405);assert.equal(f.mints,0);
 const accepted=await f.request({origin:f.origin,'sec-fetch-site':'same-origin'});
 assert.equal(accepted.status,200);assert.equal(accepted.value.launcher_token,'fixture.'+'a'.repeat(43));
 assert.deepEqual(Object.keys(accepted.value).sort(),['allowedModes','expires_in','launcher_token','startURL']);
 assert.equal(accepted.headers.get('cache-control'),'no-store');assert.equal(accepted.headers.get('access-control-allow-origin'),null);
 assert.equal(f.mints,1);
});

test('disabled public grant route cannot mint and mint admission is bounded',async t=>{
 const disabled=await fixture(t,{enabled:false});
 assert.equal((await disabled.request({origin:disabled.origin})).status,403);assert.equal(disabled.mints,0);
 const f=await fixture(t);
 for(let i=0;i<30;i++)assert.equal((await f.request({origin:f.origin})).status,200);
 const limited=await f.request({origin:f.origin});assert.equal(limited.status,429);assert.equal(limited.value.code,'public_launch_rate_limited');assert.equal(f.mints,30);
 f.advance(60_000);assert.equal((await f.request({origin:f.origin})).status,200);
});

test('a signed-in owner gets their own session before the public opt-in',async t=>{
  const addresses=[];
  const owner=(req,address)=>{addresses.push(address);return req.headers.cookie==='gptadmin_auth=alice'?'https://viewer.example/?return=1#capability':null;};
  const closed=await fixture(t,{enabled:false,owner});
  const mine=await closed.request({origin:closed.origin,cookie:'gptadmin_auth=alice'},'POST','{"url":"https://example.com/page"}');
  assert.equal(mine.status,200);assert.deepEqual(mine.value,{owner_url:'https://viewer.example/?return=1#capability'});assert.equal(closed.mints,0);
  assert.deepEqual(addresses,['https://example.com/page']);
  const anonymous=await closed.request({origin:closed.origin});
  assert.equal(anonymous.status,403);assert.equal(anonymous.value.code,'public_launch_disabled');
  assert.deepEqual(addresses,['https://example.com/page','']);
  const open=await fixture(t,{owner});
  const guest=await open.request({origin:open.origin,cookie:'gptadmin_auth=bob'});
  assert.equal(guest.status,200);assert.equal(guest.value.launcher_token,'fixture.'+'a'.repeat(43));
  for(const body of ['{"other":1}','{"url":"https://example.com/","other":1}','[]'])assert.equal((await open.request({origin:open.origin},'POST',body)).status,400);
  assert.equal((await open.request({origin:open.origin},'POST','{"url":5}')).status,200);
});

test('public mint allocates no native session and its grant reuses existing durable start admission',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-public-launch-'));
 let launcher,handler,allocations=0,preparations=0;
 const server=http.createServer((req,res)=>handler.handle(req,res));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 launcher=createServerLauncher({key:Buffer.alloc(32,23),origin,directory,allowedModes:()=>['dom','pixels'],checkURL:async url=>url,
  prepare:async input=>{preparations++;assert.equal(input.url,'');return {prepared:true,launchToken:'owned-operation',openOperationId:'operation-1'};},
  open:async()=>{allocations++;return {open_state:'active',alive:true,session_id:'native-1',nativeInstanceId:'worker-1',open_expires_at:Date.now()+43200000,display_mode:'dom'};},
  status:async()=>({alive:true,session_id:'native-1',display_mode:'dom'}),link:id=>origin+'/#view-'+id});
 handler=createPublicLauncher({origin,enabled:true,launcher});
 t.after(async()=>{await launcher.close();await new Promise(resolve=>server.close(resolve));await rm(directory,{recursive:true,force:true});});
 const response=await fetch(origin+'/view-api/launcher',{method:'POST',headers:{origin},body:'{}'}),minted=await response.json();
 assert.equal(response.status,200);assert.equal(allocations,0);assert.equal(preparations,0);
 const results=await Promise.all([1,2].map(()=>launcher.start({authorization:'Launch '+minted.launcher_token,requestOrigin:origin,input:{url:''}})));
 assert.equal(allocations,1);assert.equal(preparations,1);assert.equal(results[0].session_id,results[1].session_id);
});
