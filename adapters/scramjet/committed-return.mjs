import {cookiesFromStorageState} from './cookie-bridge.mjs';
const operation=/^op-[1-9][0-9]{12}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest=/^[a-f0-9]{64}$/;
const scope=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pending=()=>Object.assign(Error('Committed return remains pending; both supported-data copies are retained'),{code:'committed_transfer_pending'});
const conflict=()=>Object.assign(Error('Committed return binding changed'),{code:'committed_transfer_binding'});
const clone=value=>structuredClone(value);
export async function committedReturnSnapshot(receipt){
 const raw=receipt.payloadJSON,expected=receipt.finalPayloadDigest||receipt.baselineDigest;
 if(typeof raw!=='string'||!digest.test(expected))throw conflict();
 const bytes=new TextEncoder().encode(raw);if(bytes.byteLength>8*1024*1024)throw conflict();
 const actual=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
 if(actual!==expected)throw conflict();
 let payload;try{payload=JSON.parse(raw);}catch{throw conflict();}
 const state=payload.storageState;
 if(payload.storageTransferVersion!==2||state?.storageVersion!==2||!Array.isArray(state.cookies)||!Array.isArray(state.origins)||payload.sessionStorageTransferVersion!==1||payload.sessionStorage?.version!==1||!Array.isArray(payload.sessionStorage.origins))throw conflict();
 const url=new URL(payload.url);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw conflict();
 return {url:url.href,...(payload.pageState?{pageState:payload.pageState}:{}),storageVersion:2,origins:state.origins,cookies:cookiesFromStorageState(state.cookies),sessionStorageTransferVersion:1,sessionStorage:payload.sessionStorage};
}
export function committedReturnIdentity(receipt){
 return {committedStorageTransferVersion:1,returnSourceSessionId:receipt.returnSourceSessionId,openOperationId:receipt.openOperationId,
  sourceStorageScope:receipt.sourceStorageScope,nativeJournalId:receipt.nativeJournalId,commitToken:receipt.commitToken,baselineDigest:receipt.baselineDigest};
}
export function createCommittedReturn({journal,api,operationId,owner,scope:destinationScope}){
 if(!operation.test(operationId)||!scope.test(owner)||!scope.test(destinationScope))throw conflict();
 async function load(){const r=await journal.read(operationId);if(!r||r.owner!==owner||r.scope!==destinationScope||r.direction!=='to-local')throw conflict();return r;}
 const save=async r=>await journal.write(clone(r))||r;
 function check(value,old){
  if(value?.committedStorageTransferVersion!==1||value.transferDirection!=='to-local'||value.openOperationId!==operationId||!scope.test(value.handoffOwner)||!scope.test(value.sourceStorageScope)||
   typeof value.returnSourceSessionId!=='string'||!value.returnSourceSessionId||typeof value.nativeJournalId!=='string'||!value.nativeJournalId||typeof value.commitToken!=='string'||!value.commitToken||!digest.test(value.baselineDigest)||!Number.isSafeInteger(value.transferRevision)||value.transferRevision<1)throw conflict();
  if(old&&(['returnSourceSessionId','handoffOwner','sourceStorageScope','nativeJournalId','commitToken','baselineDigest'].some(k=>old[k]!==value[k])||value.transferRevision<old.transferRevision||
   old.finalOperationId&&old.finalOperationId!==value.finalOperationId||old.finalPayloadDigest&&old.finalPayloadDigest!==value.finalPayloadDigest))throw conflict();
  if(value.destinationScope&&value.destinationScope!==destinationScope)throw conflict();
  if(value.finalPayloadDigest&&(!digest.test(value.finalPayloadDigest)||!operation.test(value.finalOperationId)||value.finalGeneration!==1))throw conflict();
  return clone(value);
 }
 function args(r){return {...committedReturnIdentity(r.receipt),finalOperationId:r.finalOperationId||r.receipt.finalOperationId,
  finalPayloadDigest:r.receipt.finalPayloadDigest,finalGeneration:r.receipt.finalGeneration};}
 return Object.freeze({read:load,
  async prepare(receipt){
   let r=await journal.read(operationId);if(r)return load();
   const checked=check(receipt);await committedReturnSnapshot(checked);
   r=await save({version:1,direction:'to-local',operationId,owner,scope:destinationScope,phase:'preparing',baseline:{receipt:checked},receipt:checked});
   return save({...r,phase:'prepared'});
  },
  async retire(){
   let r=await load();
   if(r.phase==='preparing')r=await save({...r,phase:'prepared'});
   if(r.phase==='prepared'){
    const finalOperationId=r.receipt.finalOperationId||(await api('/operation-id',args(r))).operationId;
    if(!operation.test(finalOperationId)||finalOperationId===operationId)throw conflict();
    r=await save({...r,phase:'commit-pending',finalOperationId});
   }
   if(r.phase!=='commit-pending')return r;
   const value=r.receipt.finalPayloadDigest?r.receipt:check(await api('/retire-return',args(r)),r.receipt);
   if(!['committed','final-ready','acknowledged'].includes(value.transferPhase)||value.finalOperationId!==r.finalOperationId)throw pending();
   return save({...r,phase:'committed',receipt:value});
  },
  async final(){
   let r=await load();if(r.phase==='committed')r=await save({...r,phase:'retiring'});
   if(r.phase!=='retiring')return r;
   const value=check(await api('/final-return',args(r)),r.receipt);
   if(!['final-ready','acknowledged'].includes(value.transferPhase)||!value.finalPayloadDigest||value.finalOperationId!==r.finalOperationId)throw pending();
   await committedReturnSnapshot(value);
   return save({...r,phase:'retired',receipt:value,finalBody:{payloadJSON:value.payloadJSON,finalPayloadDigest:value.finalPayloadDigest,finalOperationId:value.finalOperationId}});
  },
  async restore(restoreAndVerify){
   let r=await load();if(r.phase==='retired')r=await save({...r,phase:'finalizing'});
   if(r.phase!=='finalizing')return r;
   const state=await committedReturnSnapshot({...r.receipt,payloadJSON:r.finalBody.payloadJSON});
   await restoreAndVerify(state);
   return save({...r,phase:'finalized'});
  },
  async closeSource(){
   let r=await load();if(!['finalized','activated','acknowledged'].includes(r.phase))throw pending();
   const value=check(await api('/ack-final-return',{...args(r),destinationProof:{storage_verified:true,final_payload_digest:r.receipt.finalPayloadDigest,
    storage_scope:r.receipt.sourceStorageScope,destination_scope:destinationScope}}),r.receipt);
   if(value.sourceClosed!==true||value.destinationScope!==destinationScope)throw pending();
   return save({...r,receipt:value});
  },
  async activate(startAndProbe,isCurrent){
   let r=await load();if(!r.receipt.sourceClosed||!['finalized','activated','acknowledged'].includes(r.phase))throw pending();
   // Persist launch intent first. Recovery of this phase must preserve the
   // live destination's current storage instead of re-importing the snapshot.
   if(r.phase==='finalized')r=await save({...r,phase:'activated'});
   const proof=await startAndProbe(await committedReturnSnapshot({...r.receipt,payloadJSON:r.finalBody.payloadJSON}));
   if(proof?.alive!==true||proof.source_instance!==owner||!proof.document_id||!isCurrent(proof))throw pending();
   const value=check(await api('/ack-transfer',{...args(r),destinationProof:{...proof,final_payload_digest:r.receipt.finalPayloadDigest,
    storage_scope:r.receipt.sourceStorageScope,destination_scope:destinationScope}}),r.receipt);
   if(value.transferPhase!=='acknowledged'||value.alive!==true||!isCurrent(proof))throw pending();
   r=await save({...r,phase:'acknowledged',receipt:value});
   await journal.remove(operationId,r);return value;
  }
 });
}
