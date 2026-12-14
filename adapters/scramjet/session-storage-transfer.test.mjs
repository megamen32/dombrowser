import test from 'node:test';
import assert from 'node:assert/strict';
import * as codec from '../../engine/storage-transfer.js';
import * as handoff from './handoff.mjs';
const empty = () => ({version:1,origins:[]});
const origin = 'https://session.example';
const envelope = () => ({version:1,origins:[{origin,entries:[
  {name:'\ue000',value:'bmp'}, {name:'\ud800',value:'\udfff'}, {name:'\ud83d\ude00',value:'astral'}, {name:'__proto__',value:'own'}
]},{origin,partition:{topLevelSite:'https://top.example',hasCrossSiteAncestor:true},entries:[{name:'key',value:'partition'}]}]});
const local = sessionStorage => ({url:origin+'/',storageVersion:2,cookies:{},origins:[],sessionStorageTransferVersion:1,sessionStorage});
test('tab session envelope keeps native partitions and raw UTF-16 in a stable isolated copy',()=>{
 assert.equal(codec.SESSION_STORAGE_TRANSFER_VERSION,1);
 const input=envelope(),before=JSON.stringify(input);
 const result=codec.canonicalSessionStorageTransfer(input);
 assert.equal(codec.validateSessionStorageTransfer(result),true);
 assert.deepEqual(result.origins[0].entries.map(x=>x.name),['__proto__','\ud800','\ud83d\ude00','\ue000']);
 assert.equal(result.origins[0].entries[1].value,'\udfff');
 assert.deepEqual(codec.canonicalSessionStorageTransfer(empty()),empty());
 result.origins[0].entries[0].value='changed';result.origins[1].partition.topLevelSite='https://changed.example';
 assert.equal(JSON.stringify(input),before,'canonicalization must not mutate the caller');
});
test('tab session envelope rejects ambiguous scopes, unknown fields and incomplete entries',()=>{
 const bad=[
 {version:2,origins:[]}, {version:1,origins:[],ignored:true},
 {version:1,origins:[{origin,entries:[]}]},
 {version:1,origins:[{origin:origin+'/',entries:[{name:'a',value:'b'}]}]},
 {version:1,origins:[{origin,partition:{topLevelSite:'https://top.example',hasCrossSiteAncestor:true,extra:true},entries:[{name:'a',value:'b'}]}]},
 {version:1,origins:[{origin,entries:[{name:'a',value:'b'},{name:'a',value:'c'}]}]},
 {version:1,origins:[{origin,entries:[{name:'a',value:'b'}]},{origin,entries:[{name:'z',value:'q'}]}]},
 {version:1,origins:[{origin,entries:[{name:'a'}]}]},
 {version:1,origins:[{origin,entries:[{name:1,value:'a'}]}]},
 {version:1,origins:[{origin,entries:[{name:'a',value:'b',unknown:1}]}]},
 ];
 for(const value of bad)assert.throws(()=>codec.validateSessionStorageTransfer(value));
 const twoLone={version:1,origins:[{origin,entries:[{name:'\ud800',value:'a'},{name:'\ud801',value:'b'}]}]};
 assert.equal(codec.validateSessionStorageTransfer(twoLone),true,'distinct lone surrogate keys remain distinct');
});
test('legacy Node refuses nonempty tab state before persistent conversion',()=>{
 assert.throws(()=>handoff.toStorageState(local(envelope()),origin,{legacy:true}),/sessionStorage/);
 assert.deepEqual(handoff.toStorageState(local(empty()),origin,{legacy:true}),{cookies:[],origins:[]});
});
test('session transfer requires explicit negotiation and remains outside persistent storage',()=>{
 const state=local(envelope());
 const persistent=handoff.toStorageState(state,origin);
 assert.deepEqual(persistent,{storageVersion:2,cookies:[],origins:[]});
 const transfer=handoff.sessionStorageTransferOf(state);
 assert.deepEqual(transfer,{sessionStorageTransferVersion:1,sessionStorage:codec.canonicalSessionStorageTransfer(state.sessionStorage)});
 const restored=handoff.fromStorageState(state.url,persistent,transfer);
 assert.equal(restored.sessionStorageTransferVersion,1);
 assert.deepEqual(restored.sessionStorage,transfer.sessionStorage);
 assert.equal('sessionStorage' in handoff.fromStorageState(state.url,persistent),false);
 assert.throws(()=>handoff.sessionStorageTransferOf({sessionStorage:empty()}),/sessionStorage/);
 assert.throws(()=>handoff.sessionStorageTransferOf({sessionStorageTransferVersion:1}),/sessionStorage/);
 assert.throws(()=>handoff.sessionStorageTransferOf({sessionStorageTransferVersion:7,sessionStorage:empty()}),/sessionStorage/);
});
