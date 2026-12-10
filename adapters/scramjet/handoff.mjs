// Translate the complete client storage envelope. Browser-specific storage
// operations live in the shared codec and scoped browser bridge.
import {cookiesToStorageState,cookiesFromStorageState} from './cookie-bridge.mjs';
import {canonicalSessionStorageTransfer} from '../../engine/storage-transfer.js';

export function sessionStorageTransferOf(state,{legacy=false}={}){
 const hasVersion=Object.hasOwn(state,'sessionStorageTransferVersion'),hasState=Object.hasOwn(state,'sessionStorage');
 if(!hasVersion&&!hasState)return undefined;
 if(!hasVersion||!hasState||state.sessionStorageTransferVersion!==1)throw Error('Explicit sessionStorage transfer version 1 is required');
 const sessionStorage=canonicalSessionStorageTransfer(state.sessionStorage);
 if(legacy){
  if(sessionStorage.origins.length)throw Error('Legacy Node does not support sessionStorage transfer');
  return undefined;
 }
 return {sessionStorageTransferVersion:1,sessionStorage};
}


function originsOf(state){
 if(!state||typeof state!=='object'||!Array.isArray(state.origins))throw Error('Invalid browser storage state');
 const origins=state.origins.map(origin=>{
  if(!origin||typeof origin!=='object'||typeof origin.origin!=='string'||!Array.isArray(origin.localStorage))throw Error('Invalid storage origin');
  if(origin.indexedDB!==undefined&&!Array.isArray(origin.indexedDB))throw Error('Invalid IndexedDB state');
  if(origin.indexedDB?.length&&state.storageVersion!==2)throw Error('IndexedDB requires version 2 storage transfer');
  return {...origin,indexedDB:origin.indexedDB||[]};
 });
 return origins;
}
export function toStorageState(state,origin,{legacy=false}={}){
 sessionStorageTransferOf(state,{legacy});
 const url=new URL(state.url),site=new URL(origin);
 if(url.origin!==site.origin)throw Error('Handoff origin mismatch');
 const origins=state.storageVersion===2||(legacy&&state.origins!==undefined)?originsOf(state):[{
  origin:site.origin,localStorage:(state.storage||[]).map(([name,value])=>({name,value})),indexedDB:[]
 }];
 const cookies=cookiesToStorageState(state.cookies);
 if(legacy){
  // The retained Node engine cannot import graph values, generators, or
  // partitioned origins. Reject before it can create a partial context.
  if(origins.some(o=>o.indexedDB.length))throw Error('Legacy Node does not support IndexedDB transfer');
  if(origins.some(o=>Object.hasOwn(o,'partition')))throw Error('Legacy Node does not support partitioned storage');
  if(cookies.some(c=>Object.hasOwn(c,'partitionKey')||Object.hasOwn(c,'_crHasCrossSiteAncestor')))throw Error('Legacy Node does not support partitioned cookies');
  return {cookies,origins:origins.map(({origin,localStorage})=>({origin,localStorage}))};
 }
 return {storageVersion:2,cookies,origins};
}
export function fromStorageState(url,state,transfer={}){
 const sessionTransfer=sessionStorageTransferOf(transfer);
 const u=new URL(url);
 if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Expected HTTP(S) page');
 const origins=originsOf(state),storage=origins.find(o=>o.origin===u.origin&&!o.partition)?.localStorage||[];
 return {url:u.href,storageVersion:2,cookies:cookiesFromStorageState(state.cookies),origins,...sessionTransfer,
  storage:storage.map(({name,value})=>[name,value])};
}
