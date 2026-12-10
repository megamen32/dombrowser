import test from 'node:test';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {initializeOpenOperations,createOpenOperations,OPEN_RECOVERY_MS} from './open-operations.mjs';

const worker={routeId:'a-m',instanceId:'a'.repeat(32),url:'http://127.0.0.1:1234'};
const identity=(issued)=>({deferredActivationVersion:1,open_operation_id:'op-'+issued+'-'+randomUUID(),source_instance:'source-one',storage_scope:'scope-one',owner_capability_digest:'b'.repeat(64),url:'https://example.com/'});
const encode=message=>Buffer.from(JSON.stringify(message));
async function fixture(options={}){
 const directory=await mkdtemp(join(tmpdir(),'dombrowser-open-journal-'));
 let clock=1700000000000;
 await initializeOpenOperations(directory,{now:()=>clock,...options});
 clock+=10;
 return {directory,now:()=>clock,setNow:value=>clock=value,advance:value=>clock+=value,close:()=>rm(directory,{recursive:true,force:true})};
}
test('operation affinity survives restart, rejects changed bytes and publishes session binding durably',async()=>{
 const f=await fixture();let store=createOpenOperations({directory:f.directory,now:f.now}),allocations=0,releases=0;
 const allocate=async()=>{allocations++;return {worker,release:()=>releases++}};
 const message=identity(f.now()),payload=encode(message);
 try{
  const first=await store.resolveOpen('open',message,payload,allocate);first.admission.release();
  assert.equal(first.record.route,worker.routeId);assert.equal(allocations,1);
  const copies=await Promise.all([1,2,3].map(()=>store.resolveOpen('open',message,payload,allocate)));
  assert.ok(copies.every(value=>value.record.route===worker.routeId&&!value.admission));assert.equal(allocations,1);
  await assert.rejects(()=>store.resolveOpen('open',{...message,url:'https://example.org/'},encode({...message,url:'https://example.org/'}),allocate),error=>error.status===409);
  await store.bindSession(message.open_operation_id,{deferredActivationVersion:1,open_operation_id:message.open_operation_id,session_id:'a-m~'+'s'.repeat(32),open_payload_digest:createHash('sha256').update(payload).digest('hex'),...message});
  await store.close();store=createOpenOperations({directory:f.directory,now:f.now});
  const restored=await store.resolveOpen('open-status',{open_operation_id:message.open_operation_id},null,()=>assert.fail('recovery allocated another worker'));
  assert.equal(restored.record.instanceId,worker.instanceId);
  assert.equal((await store.session('a-m~'+'s'.repeat(32))).id,message.open_operation_id);
  assert.equal(releases,1);
 }finally{await store.close();await f.close();}
});
test('unknown abort is bound before dispatch and late open retains the same owner',async()=>{
 const f=await fixture(),store=createOpenOperations({directory:f.directory,now:f.now}),message=identity(f.now());let allocations=0;
 const allocate=async()=>{allocations++;return {worker,release(){}}};
 try{
  await assert.rejects(()=>store.resolveOpen('open-status',{open_operation_id:message.open_operation_id},null,allocate),error=>error.status===404);
  const aborted=await store.resolveOpen('abort-open',message,encode(message),allocate);
  assert.equal(aborted.record.route,worker.routeId);
  const late=await store.resolveOpen('open',message,encode(message),allocate);
  assert.equal(late.record.instanceId,worker.instanceId);assert.equal(allocations,1);
  await assert.rejects(()=>store.resolveOpen('abort-open',{...message,source_instance:'different'},null,allocate),error=>error.status===409);
 }finally{await store.close();await f.close();}
});
test('expiry is fixed and old operation cannot become fresh after pruning and clock rollback',async()=>{
 const f=await fixture();let store=createOpenOperations({directory:f.directory,now:f.now});
 const message=identity(f.now()),issued=f.now();let allocations=0;
 const allocate=async()=>{allocations++;return {worker,release(){}}};
 try{
  await store.resolveOpen('open',message,encode(message),allocate);
  f.setNow(issued+OPEN_RECOVERY_MS);
  await assert.rejects(()=>store.resolveOpen('open-status',{open_operation_id:message.open_operation_id},null,allocate),error=>error.status===410);
  await store.close();f.setNow(issued+100);store=createOpenOperations({directory:f.directory,now:f.now});
  await assert.rejects(()=>store.resolveOpen('open',message,encode(message),allocate),error=>error.status===410);
  assert.equal(allocations,1);
 }finally{await store.close();await f.close();}
});
test('journal is bounded, requires explicit init, and fails closed on state loss or corruption',async()=>{
 const f=await fixture({maxEntries:1});let store=createOpenOperations({directory:f.directory,now:f.now});
 const allocate=async()=>({worker,release(){}});
 try{
  const first=identity(f.now());await store.resolveOpen('open',first,encode(first),allocate);
  const second=identity(f.now());await assert.rejects(()=>store.resolveOpen('open',second,encode(second),allocate),error=>error.status===503);
  await store.close();await rm(join(f.directory,'journal.json'));
  store=createOpenOperations({directory:f.directory,now:f.now});
  await assert.rejects(()=>store.resolveOpen('open',second,encode(second),allocate),error=>error.status===503);
  await store.close();f.advance(10);await initializeOpenOperations(f.directory,{now:f.now});store=createOpenOperations({directory:f.directory,now:f.now});
  await assert.rejects(()=>store.resolveOpen('open',first,encode(first),allocate),error=>error.status===410);
  await store.close();await writeFile(join(f.directory,'journal.json'),'broken',{mode:0o600});store=createOpenOperations({directory:f.directory,now:f.now});
  await assert.rejects(()=>store.resolveOpen('open',identity(f.now()),Buffer.from('{}'),allocate),error=>error.status===503);
 }finally{await store.close();await f.close();}
});
test('second writer cannot use the same journal while the owner is alive',async()=>{
 const f=await fixture(),first=createOpenOperations({directory:f.directory,now:f.now}),second=createOpenOperations({directory:f.directory,now:f.now});
 try{
  await first.ready();
  await assert.rejects(()=>second.ready(),error=>error.status===503);
  assert.equal(JSON.parse(await readFile(join(f.directory,'journal.json'),'utf8')).version,1);
 }finally{await first.close();await second.close();await f.close();}
});
test('missing native process identity and untimed or future IDs never allocate',async()=>{
 const f=await fixture(),store=createOpenOperations({directory:f.directory,now:f.now});let allocations=0;
 const allocate=async()=>{allocations++;return {worker:{...worker,instanceId:undefined},release(){}}};
 try{
  const untimed={...identity(f.now()),open_operation_id:randomUUID()};
  await assert.rejects(()=>store.resolveOpen('open',untimed,encode(untimed),allocate),error=>error.status===400);
  const future=identity(f.now()+1);await assert.rejects(()=>store.resolveOpen('open',future,encode(future),allocate),error=>error.status===400);
  assert.equal(allocations,0);
  const valid=identity(f.now());await assert.rejects(()=>store.resolveOpen('open',valid,encode(valid),allocate),error=>error.status===503);
 }finally{await store.close();await f.close();}
});

test('a crashed journal writer releases its kernel lease and retains the original assignment',async()=>{
 const f=await fixture(),message=identity(f.now()),moduleURL=new URL('./open-operations.mjs',import.meta.url).href;
 const program='import {createOpenOperations} from '+JSON.stringify(moduleURL)+';'+
  'const cfg='+JSON.stringify({directory:f.directory,clock:f.now(),message,worker})+';'+
  'const journal=createOpenOperations({directory:cfg.directory,now:()=>cfg.clock});'+
  'await journal.resolveOpen("open",cfg.message,Buffer.from(JSON.stringify(cfg.message)),async()=>({worker:cfg.worker,release(){}}));'+
  'console.log("ready");';
 const child=spawn(process.execPath,['--input-type=module','-e',program],{stdio:['ignore','pipe','pipe']});
 let output='',errors='',closed=false;
 const exited=new Promise(resolve=>child.once('exit',()=>{closed=true;resolve();}));
 child.stderr.on('data',chunk=>{errors+=chunk.toString();});
 let recovered;
 try{
  await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('writer startup timeout: '+errors)),5000);
   child.stdout.on('data',chunk=>{output+=chunk;if(output.includes('ready\n')){clearTimeout(timer);resolve();}});
   child.once('error',error=>{clearTimeout(timer);reject(error);});
   child.once('exit',()=>{clearTimeout(timer);if(!output.includes('ready\n'))reject(Error('writer exited: '+errors));});
  });
  child.kill('SIGKILL');await exited;
  // The killed process closed the pipe; let its flock/cat child observe EOF.
  await new Promise(resolve=>setTimeout(resolve,100));
  recovered=createOpenOperations({directory:f.directory,now:f.now});
  const result=await recovered.resolveOpen('open-status',{open_operation_id:message.open_operation_id},null,()=>assert.fail('crash recovery allocated again'));
  assert.equal(result.record.route,worker.routeId);assert.equal(result.record.instanceId,worker.instanceId);
 }finally{
  if(!closed){child.kill('SIGKILL');await exited;}
  await recovered?.close();await f.close();
 }
});
