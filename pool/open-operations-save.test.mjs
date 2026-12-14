import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,open,readFile,readlink,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {initializeOpenOperations,createOpenOperations} from './open-operations.mjs';

const worker={routeId:'a-m',instanceId:'a'.repeat(32),url:'http://127.0.0.1:1234'};

for(const phase of ['write','sync','close']){
 test('journal '+phase+' failure removes its temporary file and preserves the prior durable state',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'dombrowser-journal-save-'));
  let store,probe,injected=false,releases=0;
  const initialTime=1700000000000,now=()=>initialTime+10;
  try{
   await initializeOpenOperations(directory,{now:()=>initialTime});
   const original=await readFile(join(directory,'journal.json'),'utf8');
   store=createOpenOperations({directory,now});await store.ready();
   probe=await open(join(directory,'filehandle-probe'),'wx',0o600);
   const prototype=Object.getPrototypeOf(probe),writeFile=prototype.writeFile;
   await probe.close();probe=undefined;
   const error=()=>Object.assign(Error('injected journal '+phase+' failure'),{code:'EIO'});
   t.mock.method(prototype,'writeFile',async function(...args){
    const path=await readlink('/proc/self/fd/'+this.fd);
    if(!injected&&path.startsWith(join(directory,'.journal-'))){
     injected=true;
     if(phase==='write'){await writeFile.call(this,'partial');throw error();}
     if(phase==='sync')this.sync=async()=>{throw error();};
     if(phase==='close'){
      const close=this.close.bind(this);
      this.close=async()=>{await close();throw error();};
     }
    }
    return writeFile.apply(this,args);
   });
   const message={deferredActivationVersion:1,open_operation_id:'op-'+now()+'-'+randomUUID(),source_instance:'source-one',storage_scope:'scope-one',owner_capability_digest:'b'.repeat(64)};
   await assert.rejects(()=>store.resolveOpen('open',message,Buffer.from(JSON.stringify(message)),async()=>({worker,release:()=>releases++})),{status:503});
   assert.equal(injected,true,'the actual temporary-file operation must fail');
   assert.equal(releases,1,'failed persistence must release the unforwarded allocation');
   assert.equal(await readFile(join(directory,'journal.json'),'utf8'),original,'failed save replaced acknowledged state');
   assert.deepEqual((await readdir(directory)).filter(name=>name.startsWith('.journal-')),[],'failed save retained temporary journal bytes');
   await assert.rejects(()=>store.resolveOpen('open-status',{open_operation_id:message.open_operation_id},null,()=>assert.fail('poisoned store allocated again')),{status:503});
   t.mock.restoreAll();await store.close();
   store=createOpenOperations({directory,now});
   await assert.rejects(()=>store.resolveOpen('open-status',{open_operation_id:message.open_operation_id},null,()=>assert.fail('restart allocated again')),{status:404});
  }finally{
   t.mock.restoreAll();await probe?.close();await store?.close();await rm(directory,{recursive:true,force:true});
  }
 });
}
