import {randomUUID} from 'node:crypto';

// Timestamped IDs keep bounded pool recovery from placing an old operation anew.
export const createHandoffOperationId=()=>`op-${Date.now()}-${randomUUID()}`;

// Protocol helper for test-owned synthetic sources. Real browser acceptance
// exercises viewer.js and retires its actual iframe through the production UI.
// Callers retain the source backup until this helper confirms live activation.
export async function activateHandoffFixture({
 post,prepared,operationId,owner,scope,retireSource,
 now=Date.now,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),timeoutMs=55000
}){
 if(typeof post!=='function'||typeof retireSource!=='function'||!Number.isFinite(timeoutMs)||timeoutMs<=0)throw Error('Invalid synthetic handoff consumer');
 const digest=prepared?.openPayloadDigest,expires=prepared?.openExpiresAt,viewer=prepared?.viewer_url;
 const bound=value=>value?.deferredActivationVersion===1&&value.openOperationId===operationId&&value.handoffRevision===operationId&&
  value.handoffOwner===owner&&value.storageScope===scope&&value.openPayloadDigest===digest&&value.openExpiresAt===expires&&
  value.viewer_url===viewer&&value.handoffRecoveryOnly!==true&&value.closed!==true&&value.usable!==false;
 if([operationId,owner,scope].some(value=>typeof value!=='string'||!value)||
  !/^[a-f0-9]{64}$/.test(digest||'')||!Number.isSafeInteger(expires)||expires<=now()||
  typeof viewer!=='string'||!/^https?:\/\//.test(viewer)||!bound(prepared)||prepared.phase!=='handoff-prepared'||
  prepared.handoffStatus!=='prepared'||prepared.handoffActivationState!=='prepared')throw Error('Synthetic handoff preparation is not bound and inert');
 const completed=await post('/complete-handoff',{revision:operationId,storageScope:scope});
 if(completed?.status!==200||!bound(completed.body)||completed.body.phase!=='transferred'||
  completed.body.handoffStatus!=='completed'||completed.body.handoffActivationState!=='prepared'||expires<=now())throw Error('Synthetic handoff seal is not confirmed');
 if(await retireSource()!==true)throw Error('Synthetic source retirement is not confirmed');
 const activation=Object.freeze({revision:operationId,storageScope:scope,sourceRetired:true});
 const deadline=Math.min(expires,now()+Math.min(timeoutMs,55000));
 for(let attempt=0;attempt<80&&now()<deadline;attempt++){
  let response;
  try{response=await post('/activate-handoff',activation);}
  catch{
   if(now()>=deadline)break;
   await wait(Math.min(750,deadline-now()));continue;
  }
  if(response?.status===200){
   if(!bound(response.body)||response.body.phase!=='transferred'||response.body.handoffStatus!=='completed'||
    response.body.handoffActivationState!=='activated'||expires<=now())throw Error('Synthetic handoff activation receipt does not match');
   return response.body;
  }
  if(!(response?.status===503&&response.body?.code==='handoff_activation_pending'||
    response?.status===409&&response.body?.code==='handoff_busy'))throw Error('Synthetic handoff activation was rejected');
  if(now()>=deadline)break;
  await wait(Math.min(750,deadline-now()));
 }
 // No reopen, cancellation or backup deletion follows uncertain activation.
 throw Error('Synthetic handoff activation recovery deadline');
}
