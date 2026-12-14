import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,stat,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServerLauncher} from './server-launcher.mjs';

const origin='https://launcher.example',key=Buffer.alloc(32,19);
async function fixture(t){
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-launcher-')),instances=[],records=new Map(),calls={prepare:[],open:[],status:[]};
 let seconds=1800000000,sequence=0,links=0,loseNext=false,allocations=0;
 function create(extra={}){
  const launcher=createServerLauncher({key,origin,directory,now:()=>seconds,startURL:'https://airlockrun.ru/',allowedModes:()=>['dom','pixels'],
   checkURL:async url=>url,
   prepare:async input=>{const operation={prepared:true,launchToken:'private-operation-'+(++sequence),openOperationId:'operation-'+sequence,targetURL:input.url,mode:input.mode};calls.prepare.push({...input,operation});return operation;},
   open:async ({launchToken})=>{
    calls.open.push(launchToken);await new Promise(resolve=>setTimeout(resolve,10));
    if(!records.has(launchToken)){allocations++;records.set(launchToken,{open_state:'active',alive:true,session_id:'native-'+allocations,nativeInstanceId:'native-original',open_expires_at:(seconds+43200)*1000,display_mode:'dom'});}
    if(loseNext){loseNext=false;throw Error('lost native response');}return {...records.get(launchToken)};
   },
   status:async session=>{calls.status.push(session);const value=[...records.values()].find(record=>record.session_id===session.id);
    if(!value||value.closed||session.expires<=seconds*1000){if(value)value.closed=true;return {closed:true};}return {...value};},
   link:id=>origin+'/#view-'+id+'-'+(++links),...extra});instances.push(launcher);return launcher;
 }
 t.after(async()=>{for(const instance of instances)await instance.close();await rm(directory,{recursive:true,force:true});});
 return {directory,create,calls,records,get allocations(){return allocations;},advance:value=>{seconds+=value;},loseResponse:()=>{loseNext=true;}};
}
function authorization(minted){return 'Launch '+new URL(minted.url).hash.slice('#launcher='.length);}

test('private grant mint does not allocate and requires correct purpose, origin, signature and lifetime',async t=>{
 const f=await fixture(t),launcher=f.create(),minted=await launcher.mint(),auth=authorization(minted);
 assert.equal(minted.launcher,true);assert.equal(minted.expires_in,2592000);assert.equal(f.allocations,0);assert.equal(f.calls.prepare.length,0);
 assert.deepEqual(launcher.bootstrap(),{startURL:'https://airlockrun.ru/',allowedModes:['dom','pixels']});
 for(const bad of [undefined,auth+'x','View '+auth.slice(7)])await assert.rejects(launcher.start({authorization:bad,input:{url:''}}),error=>error.status===401);
 await assert.rejects(f.create({origin:'https://other.example'}).start({authorization:auth,input:{url:''}}),error=>error.status===401);
 await assert.rejects(f.create({key:Buffer.alloc(32,20)}).start({authorization:auth,input:{url:''}}),error=>error.status===401);
 await assert.rejects(launcher.start({authorization:auth,requestOrigin:'https://other.example',input:{url:''}}),error=>error.status===403);
 f.advance(2592000);await assert.rejects(launcher.start({authorization:auth,input:{url:''}}),error=>error.code==='launch_grant_expired');
 assert.equal(f.allocations,0);
});

test('concurrent blank starts allocate once and live reuse does not silently navigate',async t=>{
 const f=await fixture(t),launcher=f.create(),auth=authorization(await launcher.mint());
 const results=await Promise.all(Array.from({length:8},()=>launcher.start({authorization:auth,input:{url:''}})));
 assert.equal(f.allocations,1);assert.equal(f.calls.prepare.length,1);assert.equal(f.calls.prepare[0].url,'');assert.equal(f.calls.prepare[0].mode,'dom');
 assert.equal(new Set(results.map(value=>value.session_id)).size,1);assert.equal(results.filter(value=>value.reused===false).length,1);
 const reused=await launcher.start({authorization:auth,input:{url:'https://different.example/'}});
 assert.equal(reused.reused,true);assert.equal(reused.session_id,results[0].session_id);assert.notEqual(reused.url,results[0].url);
 assert.equal(f.calls.prepare.length,1);
 const info=await stat(join(f.directory,'launcher-state.json'));assert.equal(info.mode&0o777,0o600);
});

test('lost open response survives adapter restart through the same persisted signed operation',async t=>{
 const f=await fixture(t),first=f.create(),auth=authorization(await first.mint());f.loseResponse();
 await assert.rejects(first.start({authorization:auth,input:{url:''}}),error=>error.status===409&&error.code==='launch_pending');
 const saved=JSON.parse(await readFile(join(f.directory,'launcher-state.json'),'utf8'));
 assert.equal(Object.values(saved.grants)[0].phase,'pending');assert.equal(f.allocations,1);
 await first.close();const next=f.create();
 const restored=await next.start({authorization:auth,input:{url:''}});
 assert.equal(restored.session_id,'native-1');assert.equal(f.allocations,1);assert.equal(f.calls.prepare.length,1);
 assert.deepEqual(f.calls.open,['private-operation-1','private-operation-1']);
 const ready=await next.start({authorization:auth,input:{url:''}});assert.equal(ready.reused,true);assert.notEqual(ready.url,restored.url);
});

test('same grant creates a new ordinary operation only after prior session is confirmed closed or expired',async t=>{
 const f=await fixture(t),launcher=f.create(),auth=authorization(await launcher.mint());
 const first=await launcher.start({authorization:auth,input:{url:''}});
 f.records.get('private-operation-1').closed=true;
 const second=await launcher.start({authorization:auth,input:{url:''}});
 assert.notEqual(second.session_id,first.session_id);assert.equal(second.reused,false);assert.equal(f.allocations,2);
 f.advance(43201);
 const third=await launcher.start({authorization:auth,input:{url:''}});
 assert.notEqual(third.session_id,second.session_id);assert.equal(f.allocations,3);assert.equal(f.calls.prepare.length,3);
});

test('missing durable state never treats an already issued grant as a fresh launcher',async t=>{
 const f=await fixture(t),launcher=f.create(),auth=authorization(await launcher.mint());
 await unlink(join(f.directory,'launcher-state.json'));
 await assert.rejects(launcher.start({authorization:auth,input:{url:''}}),error=>error.status===503);
 assert.equal(f.allocations,0);assert.equal(f.calls.prepare.length,0);
});

test('two frontend instances converge on the same durable operation without duplicate allocation',async t=>{
 const f=await fixture(t),first=f.create(),second=f.create(),auth=authorization(await first.mint());
 const replies=await Promise.all([first.start({authorization:auth,input:{url:''}}),second.start({authorization:auth,input:{url:''}})]);
 assert.equal(replies[0].session_id,replies[1].session_id);assert.equal(f.allocations,1);
 assert.equal(new Set(f.calls.open).size,1);
});
