// Private DAV1 operation affinity. Explicit initialization and one kernel-locked
// writer keep an unknown native outcome attached to its original process.
import {constants} from 'node:fs';
import {open,mkdir,lstat,readFile,rename,unlink,link} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {validRoute,capabilityRoute} from './routing.mjs';

export const OPEN_RECOVERY_MS=12*60*60*1000;
const MAX_ENTRIES=16384,MAX_JOURNAL_BYTES=16*1024*1024;
const operationRE=/^op-([0-9]{13})-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
export const validWorkerInstance=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{16,128}$/.test(value);
export const validTransferJournal=value=>typeof value==='string'&&/^cst1-[A-Za-z0-9_-]{43}$/.test(value);
const durable=record=>record.commitIntent===true||record.terminalExpiresAt!==undefined;
const sessionCopies=record=>record.sessionBindings||(record.sessionID?[{id:record.sessionID,instanceId:record.instanceId}]:[]);
const failure=(status,message,code='handoff_open_pending')=>Object.assign(Error(message),{status,code});
const unavailable=()=>failure(503,'The private handoff journal is unavailable; retain the source and recovery record');
const hash=value=>createHash('sha256').update(value).digest('hex');
const validHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
function clockValue(now){const value=now();if(!Number.isSafeInteger(value)||value<0)throw unavailable();return value;}
function issuedAt(id){
 const match=typeof id==='string'&&operationRE.exec(id);
 if(!match)throw failure(400,'Pool handoff requires a timestamped operation identity','open_operation_identity');
 return Number(match[1]);
}
const serverOperations=new Set(['open-server','open-server-status','abort-server-open']);
const serverBinding=id=>hash('dombrowser:server-open:v1\n'+id);
function serverRequest(operation,message){
 const allowed=operation==='open-server'?['open_operation_id','url','mode']:['open_operation_id'];
 if(Object.keys(message).some(key=>!allowed.includes(key)))throw failure(400,'Ordinary server launch does not accept transfer data','open_operation_identity');
 if(operation==='open-server'&&(message.url!==undefined&&typeof message.url!=='string'||message.mode!==undefined&&!['dom','pixels'].includes(message.mode)))throw failure(400,'Invalid ordinary server launch','open_operation_identity');
 return serverBinding(message.open_operation_id);
}
function binding(message){
 const {source_instance:source,storage_scope:scope,owner_capability_digest:owner}=message;
 if([source,scope].some(value=>typeof value!=='string'||!value||value.length>256||/[\0\r\n]/.test(value))||!validHash(owner))
  throw failure(400,'Invalid handoff operation owner','open_operation_identity');
 return hash(JSON.stringify([source,scope,owner]));
}
async function privateDirectory(directory,create=false){
 if(typeof directory!=='string'||!isAbsolute(directory))throw unavailable();
 if(create)await mkdir(directory,{recursive:true,mode:0o700});
 const stat=await lstat(directory);
 if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077)!==0||(process.getuid&&stat.uid!==process.getuid()))throw unavailable();
}
async function syncDirectory(directory){const handle=await open(directory,'r');try{await handle.sync();}finally{await handle.close();}}
async function save(directory,state,exclusive=false){
 const path=join(directory,'journal.json'),temporary=join(directory,'.journal-'+randomUUID()+'.tmp');
 const handle=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
 try{
  try{await handle.writeFile(JSON.stringify(state)+'\n');await handle.sync();}finally{await handle.close();}
  if(exclusive)await link(temporary,path);else await rename(temporary,path);
  await syncDirectory(directory);
 }finally{await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}
export async function initializeOpenOperations(directory,{now=Date.now,maxEntries=MAX_ENTRIES}={}){
 if(!Number.isSafeInteger(maxEntries)||maxEntries<1||maxEntries>MAX_ENTRIES)throw Error('Invalid handoff journal bound');
 await privateDirectory(directory,true);
 const lease=await writerLease(directory,()=>{});
 try{
  const timestamp=clockValue(now);
  await save(directory,{version:1,initializedAt:timestamp,highWater:timestamp,maxEntries,records:[]},true);
 }finally{await lease.release();}
}
function checkedState(value){
 if(!value||value.version!==1||!Number.isSafeInteger(value.initializedAt)||!Number.isSafeInteger(value.highWater)||value.highWater<value.initializedAt||
  !Number.isSafeInteger(value.maxEntries)||value.maxEntries<1||value.maxEntries>MAX_ENTRIES||!Array.isArray(value.records)||value.records.length>value.maxEntries)throw unavailable();
 const ids=new Set(),sessions=new Map();
 for(const record of value.records){
  const issued=issuedAt(record?.id);
  if(ids.has(record.id)||issued<=value.initializedAt||issued>value.highWater||record.expiresAt!==issued+OPEN_RECOVERY_MS||!validRoute(record.route)||
   !validWorkerInstance(record.instanceId)||!validHash(record.binding)||(record.digest!==null&&!validHash(record.digest)))throw unavailable();
  if(record.kind!==undefined&&!['return','server'].includes(record.kind)||record.kind==='return'&&record.committedVersion!==1||record.kind==='server'&&(record.committedVersion!==undefined||record.binding!==serverBinding(record.id)))throw unavailable();
  const url=new URL(record.url);
  if(!['http:','https:'].includes(url.protocol)||url.origin!==record.url||url.username||url.password)throw unavailable();
  if(record.committedVersion!==undefined){
   if(record.committedVersion!==1||!validTransferJournal(record.transferJournalId)||record.commitIntent!==undefined&&typeof record.commitIntent!=='boolean'||
    record.nativeBaselineDigest!==undefined&&!validHash(record.nativeBaselineDigest)||record.terminalExpiresAt!==undefined&&(!Number.isSafeInteger(record.terminalExpiresAt)||record.terminalExpiresAt<record.expiresAt)||
    record.terminalPhase!==undefined&&!['acknowledged','aborted'].includes(record.terminalPhase)||record.sessionBindings!==undefined&&(!Array.isArray(record.sessionBindings)||record.sessionBindings.length>4))throw unavailable();
  }else if(record.commitIntent||record.transferJournalId||record.sessionBindings||record.terminalExpiresAt)throw unavailable();
  const local=new Set();
  for(const copy of sessionCopies(record)){
   if(capabilityRoute(copy?.id,32)!==record.route||!validWorkerInstance(copy.instanceId)||local.has(copy.id))throw unavailable();
   const prior=sessions.get(copy.id);
   if(prior&&(prior.instanceId!==copy.instanceId||prior.committedVersion!==1||record.committedVersion!==1))throw unavailable();
   sessions.set(copy.id,{instanceId:copy.instanceId,committedVersion:record.committedVersion});local.add(copy.id);
  }
  if(record.sessionID!==undefined&&!local.has(record.sessionID))throw unavailable();
  ids.add(record.id);
 }
 return value;
}
async function loadState(directory){
 const path=join(directory,'journal.json'),handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const stat=await handle.stat();
  if(!stat.isFile()||(stat.mode&0o077)!==0||(process.getuid&&stat.uid!==process.getuid())||stat.size>MAX_JOURNAL_BYTES)throw unavailable();
  return checkedState(JSON.parse(await handle.readFile('utf8')));
 }finally{await handle.close();}
}
async function writerLease(directory,onLost){
 const path=join(directory,'writer.lock'),handle=await open(path,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
 try{if(!(await handle.stat()).isFile())throw unavailable();}finally{await handle.close();}
 // flock holds a kernel lock while cat owns the pipe. A gateway crash closes
 // stdin, so no stale PID lock or manual crash cleanup is needed.
 const child=spawn('flock',['--nonblock','--exclusive',path,'cat'],{stdio:['pipe','pipe','pipe']});
 let released=false,alive=true,output='';
 const exited=new Promise(resolve=>{
  child.once('close',()=>{alive=false;if(!released)onLost();resolve();});
 });
 child.stdin.on('error',()=>{});child.stderr.resume();
 async function release(){
  if(released)return exited;
  released=true;child.stdin.end();
  const timer=setTimeout(()=>{child.stdin.destroy();child.kill('SIGTERM');},3000);timer.unref?.();
  await exited;clearTimeout(timer);
 }
 try{
  await new Promise((resolve,reject)=>{
   const marker=randomUUID()+'\n',timer=setTimeout(()=>reject(unavailable()),3000);
   timer.unref?.();
   const done=(error)=>{clearTimeout(timer);child.stdout.off('data',data);child.off('error',errorEvent);child.off('close',closeEvent);error?reject(error):resolve();};
   const data=chunk=>{output+=chunk;if(output===marker)done();else if(output.length>=marker.length)done(unavailable());};
   const errorEvent=()=>done(unavailable()),closeEvent=()=>done(unavailable());
   child.stdout.on('data',data);child.once('error',errorEvent);child.once('close',closeEvent);
   child.stdin.write(marker);
  });
  child.stdout.resume();
  return {release,alive:()=>alive&&!released};
 }catch(error){await release();throw error;}
}
export function createOpenOperations({directory,now=Date.now}={}){
 let state,lease,readyPromise,closePromise,closed=false,poisoned=false,queue=Promise.resolve();
 async function ready(){
  if(closed||poisoned)throw unavailable();
  if(!readyPromise)readyPromise=(async()=>{
   try{
    await privateDirectory(directory);
    lease=await writerLease(directory,()=>{poisoned=true;});
    state=await loadState(directory);
   }catch(error){poisoned=true;await lease?.release();throw unavailable();}
  })();
  await readyPromise;
  if(closed||poisoned||!lease.alive())throw unavailable();
 }
 function transaction(fn){
  const result=queue.then(async()=>{
   await ready();
   const highWater=Math.max(state.highWater,clockValue(now));
   let dirty=highWater!==state.highWater;
   state.highWater=highWater;
   const before=state.records.length;
   state.records=state.records.filter(record=>record.commitIntent===true||(record.terminalExpiresAt??record.expiresAt)>highWater);
   dirty ||= before!==state.records.length;
   let result,error;
   try{result=await fn(()=>{dirty=true;});}catch(cause){error=cause;}
   if(dirty){
    if(poisoned||!lease.alive())throw unavailable();
    try{await save(directory,state);}catch{result?.admission?.release?.();poisoned=true;throw unavailable();}
   }
   if(error)throw error;
   return result;
  });
  queue=result.catch(()=>{});
  return result;
 }
 function timed(id){
  const issued=issuedAt(id);
  if(issued<=state.initializedAt||issued+OPEN_RECOVERY_MS<=state.highWater)
   throw failure(410,'Handoff recovery window expired; retain the source and recovery record','open_operation_expired');
  if(issued>state.highWater)throw failure(400,'Handoff operation time is ahead of the gateway clock','open_operation_identity');
  return issued;
 }
 async function resolveOpen(operation,message,payload,allocate){
  return transaction(async changed=>{
   const server=serverOperations.has(operation),status=operation==='open-status'||operation==='open-server-status';
   const id=message.open_operation_id,previous=state.records.find(record=>record.id===id);
   const issued=previous&&durable(previous)?issuedAt(id):timed(id);
   const owner=server?serverRequest(operation,message):status?null:binding(message);
   const digest=['open','open-server'].includes(operation)?hash(payload):null;
   if(previous&&(previous.kind==='server')!==server)throw failure(409,'Operation belongs to a different launch protocol','open_operation_conflict');
   if(previous){
    if(owner&&previous.binding!==owner||digest&&previous.digest&&previous.digest!==digest)
     throw failure(409,'Handoff operation payload or owner changed','open_operation_conflict');
    if(digest&&!previous.digest){previous.digest=digest;changed();}
    return {record:{...previous}};
   }
   if(status)throw failure(404,'Unknown browser operation','open_operation_unknown');
   if(state.records.length>=state.maxEntries)throw failure(503,'Handoff recovery capacity reached; retain the source');
   const admission=await allocate();
   if(!admission)throw failure(503,'No worker is available for this handoff; retain the source');
   const worker=admission.worker;
   if(!validRoute(worker?.routeId)||!validWorkerInstance(worker?.instanceId)){
    admission.release?.();throw failure(503,'Worker cannot prove its handoff process identity; retain the source');
   }
   const record={id,route:worker.routeId,instanceId:worker.instanceId,url:worker.url,binding:owner,digest,expiresAt:issued+OPEN_RECOVERY_MS};
   if(server)record.kind='server';
   if(message.committedStorageTransferVersion===1){
    if(worker.committedStorageTransferVersion!==1||!validTransferJournal(worker.transferJournalId)){admission.release?.();throw failure(503,'Worker cannot prove its durable supported-storage journal');}
    Object.assign(record,{committedVersion:1,transferJournalId:worker.transferJournalId,sessionBindings:[]});
   }
   state.records.push(record);changed();
   return {record:{...record},admission};
  });
 }
 function copyRecord(record,sessionID){
  const copy={...record,sessionBindings:record.sessionBindings?.map(value=>({...value}))};
  if(sessionID){const native=sessionCopies(record).find(value=>value.id===sessionID);if(native)copy.instanceId=native.instanceId;}
  return copy;
 }
 function findSession(id){
  const all=state.records.filter(record=>sessionCopies(record).some(copy=>copy.id===id));
  if(!all.length)return null;
  const records=all.map(record=>copyRecord(record,id));
  if(records.some(record=>record.route!==records[0].route||record.url!==records[0].url||record.instanceId!==records[0].instanceId))throw unavailable();
  return records.find(record=>record.commitIntent)||records.at(-1);
 }
 function acceptTransferReceipt(record,reply,native,changed){
  if(reply?.committedStorageTransferVersion!==1||reply.transfer_id!==record.id||reply.transfer_journal_id!==record.transferJournalId||binding(reply)!==record.binding||!validHash(reply.baseline_digest))throw unavailable();
  if(record.kind!=='return'&&record.digest!==reply.baseline_digest||record.nativeBaselineDigest&&record.nativeBaselineDigest!==reply.baseline_digest)throw unavailable();
  if(record.nativeBaselineDigest!==reply.baseline_digest){record.nativeBaselineDigest=reply.baseline_digest;changed();}
  const terminal=['acknowledged','aborted'].includes(reply.transfer_phase);
  if(terminal){
   if(!record.terminalPhase){record.terminalPhase=reply.transfer_phase;record.terminalExpiresAt=Math.max(record.expiresAt,state.highWater+OPEN_RECOVERY_MS);record.commitIntent=false;changed();}
   else if(record.terminalPhase!==reply.transfer_phase)throw unavailable();
  }else if(!['prepared'].includes(reply.transfer_phase)&&!record.terminalPhase&&!record.commitIntent){record.commitIntent=true;changed();}
  // Pure durable status may describe an old, unavailable copy. Only a native
  // prepared/live receipt may publish a new session-to-process association.
  const provesCopy=reply.storage_verified===true&&reply.activation_state==='prepared'||reply.alive===true&&reply.activation_state==='activated'||record.kind==='return'&&reply.transfer_phase==='prepared'&&typeof reply.return_token==='string';
  if(reply.session_id&&provesCopy){
   const id=reply.session_id,instanceId=native?.instanceId;
   if(capabilityRoute(id,32)!==record.route||!validWorkerInstance(instanceId)||reply.session_instance_id!==undefined&&reply.session_instance_id!==instanceId)throw unavailable();
   const prior=sessionCopies(record).find(copy=>copy.id===id),other=findSession(id);
   if(prior&&prior.instanceId!==instanceId||other&&other.instanceId!==instanceId)throw unavailable();
   if(!prior){
    record.sessionBindings??=[];
    if(record.sessionBindings.length>=4)throw unavailable();
    record.sessionBindings.push({id,instanceId});record.sessionID??=id;changed();
   }
  }
 }
 function bindSession(id,reply){
  return transaction(changed=>{
   const record=state.records.find(value=>value.id===id);
   if(!record)throw unavailable();if(!durable(record))timed(id);
   if(record.committedVersion===1){acceptTransferReceipt(record,reply,{instanceId:record.instanceId},changed);return;}
   if(record.kind==='server'){
    if(reply?.server_only!==true||reply.open_operation_id!==id||reply.nativeInstanceId!==record.instanceId||reply.open_expires_at!==record.expiresAt||
     record.digest&&reply.open_payload_digest!==record.digest&&!(reply.open_state==='aborted'&&reply.closed===true&&!reply.session_id))throw unavailable();
    if(!reply.session_id)return;
    if(capabilityRoute(reply.session_id,32)!==record.route||record.sessionID&&record.sessionID!==reply.session_id||state.records.some(value=>value.id!==id&&value.sessionID===reply.session_id))throw unavailable();
    if(record.sessionID!==reply.session_id){record.sessionID=reply.session_id;changed();}
    return;
   }
   if(reply?.deferredActivationVersion!==1||reply.open_operation_id!==id||binding(reply)!==record.binding||
    capabilityRoute(reply.session_id,32)!==record.route||reply.open_payload_digest!==record.digest||
    record.sessionID&&record.sessionID!==reply.session_id||state.records.some(value=>value.id!==id&&value.sessionID===reply.session_id))throw unavailable();
   if(record.sessionID!==reply.session_id){record.sessionID=reply.session_id;changed();}
  });
 }
 function bindTransferReceipt(id,reply,native){return transaction(changed=>{
  const record=state.records.find(value=>value.id===id);if(!record||record.committedVersion!==1)throw unavailable();
  acceptTransferReceipt(record,reply,native,changed);
 });}
 function resolveTransfer(operation,message,payload,sourceWorker){return transaction(async changed=>{
  let id=message.transfer_id||message.open_operation_id;const owner=binding(message);
  if(!id&&operation==='transfer-status'&&message.session_id){
   const matches=state.records.filter(record=>record.kind==='return'&&record.binding===owner&&!record.terminalPhase&&sessionCopies(record).some(copy=>copy.id===message.session_id));
   if(matches.length>1)throw failure(409,'Native source has ambiguous return operations');
   if(matches.length===1)id=matches[0].id;
   else{
    const source=findSession(message.session_id);if(!source)throw failure(503,'The original source session binding is unavailable');
    const worker=await sourceWorker?.(source);
    if(!worker||worker.routeId!==source.route||worker.url!==source.url||worker.instanceId!==source.instanceId||worker.committedStorageTransferVersion!==1||!validTransferJournal(worker.transferJournalId)||source.transferJournalId&&source.transferJournalId!==worker.transferJournalId)throw failure(503,'The original source process and durable journal are unavailable');
    return {record:{...source,id:undefined,binding:owner,committedVersion:1,transferJournalId:worker.transferJournalId,lookupSource:true}};
   }
  }
  let record=state.records.find(value=>value.id===id);
  if(!record){
   const issued=timed(id);
   if(operation!=='prepare-return')throw failure(404,'Unknown committed handoff operation','open_operation_unknown');
   if(state.records.length>=state.maxEntries)throw failure(503,'Handoff recovery capacity reached; committed records retained');
   const source=findSession(message.session_id);if(!source)throw failure(503,'The original source session binding is unavailable');
   const worker=await sourceWorker?.(source);
   if(!worker||worker.routeId!==source.route||worker.url!==source.url||worker.instanceId!==source.instanceId||worker.committedStorageTransferVersion!==1||!validTransferJournal(worker.transferJournalId)||source.transferJournalId&&source.transferJournalId!==worker.transferJournalId)throw failure(503,'The original source process and durable journal are unavailable');
   record={id,route:source.route,url:source.url,instanceId:source.instanceId,binding:owner,digest:hash(payload),expiresAt:issued+OPEN_RECOVERY_MS,committedVersion:1,transferJournalId:worker.transferJournalId,kind:'return',sessionID:message.session_id,sessionBindings:[{id:message.session_id,instanceId:source.instanceId}]};
   state.records.push(record);changed();
  }
  if(record.committedVersion!==1||record.binding!==owner||message.transfer_journal_id&&message.transfer_journal_id!==record.transferJournalId||record.nativeBaselineDigest&&message.baseline_digest&&message.baseline_digest!==record.nativeBaselineDigest)throw failure(409,'Committed handoff owner, baseline or journal changed','open_operation_conflict');
  if(operation==='prepare-return'&&record.kind==='return'&&record.digest!==hash(payload))throw failure(409,'Return preparation payload changed','open_operation_conflict');
  if(!durable(record))timed(id);
  if(['commit-transfer','retire-return','finalize-transfer','activate-transfer','final-return','ack-final-return','ack-transfer'].includes(operation)&&!record.terminalPhase&&!record.commitIntent){
   if(!validHash(message.baseline_digest)||message.baseline_digest!==(record.nativeBaselineDigest||record.digest))throw failure(409,'Exact baseline digest is required before commitment');
   record.commitIntent=true;changed();
  }
  return {record:copyRecord(record)};
 });}
 function session(id){return transaction(()=>findSession(id));}
 function close(){
  if(!closePromise)closePromise=(async()=>{
   await queue;closed=true;
   await readyPromise?.catch(()=>{});
   await lease?.release();
  })();
  return closePromise;
 }
 return {ready,resolveOpen,resolveTransfer,bindSession,bindTransferReceipt,session,close};
}
if(process.argv[1]&&new URL(import.meta.url).pathname===process.argv[1]){
 if(process.argv[2]!=='init'||process.argv.length!==4)throw Error('Usage: node pool/open-operations.mjs init /absolute/private/directory');
 await initializeOpenOperations(process.argv[3]);
 console.log('Private handoff journal initialized');
}
