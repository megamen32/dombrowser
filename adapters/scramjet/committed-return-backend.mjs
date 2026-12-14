import {createHash,createHmac,randomUUID} from 'node:crypto';
import {sessionStorageTransferOf} from './handoff.mjs';
const operation=/^op-[1-9][0-9]{12}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const scope=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest=/^[a-f0-9]{64}$/;
const phases=new Set(['prepared','committed','final-ready','acknowledged','aborted']);
const fail=()=>Object.assign(Error('Committed browser return identity changed'),{status:409,code:'committed_transfer_binding'});
const pending=()=>Object.assign(Error('Committed browser return remains pending; retained data is unchanged'),{status:503,code:'committed_transfer_pending'});
const hash=raw=>createHash('sha256').update(raw).digest('hex');
export function createCommittedReturnBackend({key,request,newOperationId=()=>`op-${Date.now()}-${randomUUID()}`}){
 const remembered=new Map();
 const derived=(kind,id)=>createHmac('sha256',key).update('dombrowser:committed-return:v1:'+kind+'\n'+id).digest();
 function uuid(kind,id){const bytes=derived(kind,id).subarray(0,16);bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;const x=bytes.toString('hex');return `${x.slice(0,8)}-${x.slice(8,12)}-${x.slice(12,16)}-${x.slice(16,20)}-${x.slice(20)}`;}
 function identity(id){
  if(typeof id!=='string'||!id||id.length>256||/[\0\r\n]/.test(id))throw fail();
  const capability=derived('capability',id).toString('base64url');
  return {session_id:id,source_instance:uuid('owner',id),storage_scope:uuid('scope',id),owner_capability_digest:hash(capability),capability};
 }
 function source(id){const {capability,...binding}=identity(id);return binding;}
 function lineage(id,args){
  const binding=source(id);
  if(!operation.test(args?.transfer_id)||!digest.test(args.baseline_digest)||typeof args.transfer_journal_id!=='string'||!args.transfer_journal_id||typeof args.commit_token!=='string'||!args.commit_token||
    Object.entries(binding).some(([k,v])=>args[k]!==v))throw fail();
  return {...binding,transfer_id:args.transfer_id,transfer_journal_id:args.transfer_journal_id,commit_token:args.commit_token,baseline_digest:args.baseline_digest,committedStorageTransferVersion:1};
 }
 function checked(id,value,expected){
  const binding=source(id);
  if(value?.committedStorageTransferVersion!==1||!phases.has(value.transfer_phase)||!operation.test(value.transfer_id)||!digest.test(value.baseline_digest)||
    typeof value.transfer_journal_id!=='string'||!value.transfer_journal_id||typeof value.commit_token!=='string'||!value.commit_token||!Number.isSafeInteger(value.transfer_revision)||value.transfer_revision<1)throw pending();
  if(Object.entries(binding).some(([k,v])=>value[k]!==v)||expected&&Object.entries(expected).some(([k,v])=>value[k]!==v))throw fail();
  const old=remembered.get(value.transfer_id);
  if(old&&(['transfer_journal_id','commit_token','baseline_digest'].some(k=>old[k]!==value[k])||value.transfer_revision<old.transfer_revision||old.final_operation_id&&old.final_operation_id!==value.final_operation_id||old.final_payload_digest&&old.final_payload_digest!==value.final_payload_digest||old.destination_scope&&old.destination_scope!==value.destination_scope))throw fail();
  if(value.final_operation_id&&!operation.test(value.final_operation_id))throw fail();
  if(value.final_payload_digest&&(!digest.test(value.final_payload_digest)||value.final_generation!==1))throw fail();
  let snapshot;
  const raw=value.payload_json??value.final_payload_json??value.baseline_payload_json;
  if(raw!==undefined){
   if(typeof raw!=='string'||Buffer.byteLength(raw)>8*1024*1024||hash(raw)!==(value.final_payload_digest||value.baseline_digest))throw fail();
   try{snapshot=JSON.parse(raw);}catch{throw fail();}
   if(snapshot.storageTransferVersion!==2||snapshot.storageState?.storageVersion!==2||!Array.isArray(snapshot.storageState.origins)||!Array.isArray(snapshot.storageState.cookies)||
     sessionStorageTransferOf(snapshot)?.sessionStorageTransferVersion!==1||typeof snapshot.return_token!=='string'||!snapshot.return_token||typeof snapshot.url!=='string')throw fail();
  }
  const small=Object.fromEntries(['transfer_journal_id','commit_token','baseline_digest','transfer_revision','final_operation_id','final_payload_digest','destination_scope'].filter(k=>value[k]!==undefined).map(k=>[k,value[k]]));
  remembered.set(value.transfer_id,small);
  return {...value,...(snapshot?{payload_json:raw,snapshot}:{})};
 }
 async function recover(id,args){const expected=args?lineage(id,args):source(id);return checked(id,await request('transfer-status',{...expected,committedStorageTransferVersion:1}),args?{transfer_id:args.transfer_id}:undefined);}
 async function perform(id,args,action,extra={}){
  const owner=lineage(id,args),payload={...owner,...extra};
  let value;
  try{value=await request(action,payload);}
  catch(error){if(error.status===409)throw error;value=await request('transfer-status',owner);}
  return checked(id,value,{transfer_id:owner.transfer_id,...(extra.final_operation_id?{final_operation_id:extra.final_operation_id}:{})});
 }
 function finalIdentity(args){if(!operation.test(args.final_operation_id)||!digest.test(args.final_payload_digest)||args.final_generation!==1)throw fail();return {final_operation_id:args.final_operation_id,final_payload_digest:args.final_payload_digest,final_generation:args.final_generation};}
 return Object.freeze({identity,recover,
  async prepare(id,{idleMs=0}={}){
   try{return await recover(id);}catch(error){
    if(error.status!==404||error.operationReceipt?.code!=='transfer_operation_unknown'||error.operationReceipt.source_alive!==true||typeof error.operationReceipt.source_document_id!=='string'||!error.operationReceipt.source_document_id)throw error;
   }
   const transfer_id=newOperationId();if(!operation.test(transfer_id))throw fail();
   let value;
   try{value=await request('prepare-return',{...source(id),transfer_id,committedStorageTransferVersion:1,storageTransferVersion:2,sessionStorageTransferVersion:1,idleMs});}
   catch(error){if(error.status===409)throw error;return recover(id);}
   return checked(id,value,{transfer_id});
  },
  async retire(id,args){
   if(!operation.test(args.final_operation_id)||args.final_operation_id===args.transfer_id)throw fail();
   const current=await recover(id,args),snapshot=current.snapshot;
   if(current.final_operation_id&&current.final_operation_id!==args.final_operation_id)throw fail();
   if(!snapshot)throw pending();
   return perform(id,args,'retire-return',{return_token:snapshot.return_token,final_operation_id:args.final_operation_id});
  },
  async final(id,args){
   const current=await recover(id,args);if(current.final_payload_digest){if(!current.snapshot)throw pending();return current;}
   if(current.final_operation_id!==args.final_operation_id||!current.snapshot)throw fail();
   const result=await perform(id,args,'final-return',{return_token:current.snapshot.return_token,final_operation_id:args.final_operation_id});
   if(!result.final_payload_digest||!result.snapshot)throw pending();return result;
  },
  async ackFinal(id,args){
   const final=finalIdentity(args),current=await recover(id,args),proof=args.destination_proof;
   if(Object.entries(final).some(([key,value])=>current[key]!==value)||!proof||proof.storage_verified!==true||proof.final_payload_digest!==final.final_payload_digest||proof.storage_scope!==current.storage_scope||!scope.test(proof.destination_scope)||current.destination_scope&&current.destination_scope!==proof.destination_scope)throw fail();
   // A successful live ACK may have released native snapshot bytes before
   // its response reached Local. Exact durable disposal metadata is enough
   // here; the following live ACK still requires a current Local witness.
   if(current.source_closed===true){
    if(current.destination_scope!==proof.destination_scope||!['final-ready','acknowledged'].includes(current.transfer_phase))throw fail();
    return current;
   }
   if(!current.snapshot)throw pending();
   const result=await perform(id,args,'ack-final-return',{...final,return_token:current.snapshot.return_token,destination_proof:proof});
   if(result.source_closed!==true||result.destination_scope!==proof.destination_scope)throw pending();return result;
  },
  async acknowledge(id,args){
   const final=finalIdentity(args),current=await recover(id,args),proof=args.destination_proof;
   if(current.source_closed!==true||!proof||proof.alive!==true||proof.final_payload_digest!==current.final_payload_digest||proof.storage_scope!==current.storage_scope||proof.destination_scope!==current.destination_scope||!scope.test(proof.source_instance)||typeof proof.document_id!=='string'||!proof.document_id)throw fail();
   const result=await perform(id,args,'ack-transfer',{...final,destination_proof:proof});
   if(result.transfer_phase!=='acknowledged'||result.alive!==true)throw pending();return result;
  }
 });
}
