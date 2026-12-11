import test from 'node:test';
import assert from 'node:assert/strict';
import {toStorageState,fromStorageState} from './handoff.mjs';
import {cookiesFromStorageState} from './cookie-bridge.mjs';

const url='https://app.example.test/path';
const origin='https://app.example.test';
const ordinaryCookies=[{name:'session',value:'preserve',domain:'app.example.test',path:'/',expires:-1,httpOnly:true,secure:true,sameSite:'Lax'}];
function envelope(overrides={}){
 return {url,storageVersion:2,cookies:cookiesFromStorageState(ordinaryCookies),
  origins:[{origin,localStorage:[{name:'native',value:'полный набор'}],indexedDB:[]},{origin:'https://other.example.test',localStorage:[{name:'other',value:'keep'}],indexedDB:[]}],
  storage:[['old-flat','must not replace full origins']],...overrides};
}
function refusesBeforeOpen(state,pattern){
 let launched=false;
 const open=()=>{launched=true;};
 assert.throws(()=>open(toStorageState(state,origin,{legacy:true})),pattern);
 assert.equal(launched,false);
}

test('legacy ordinary conversion emits only lossless Playwright v1 state',()=>{
 const state=envelope(),before=structuredClone(state);
 assert.deepEqual(toStorageState(state,origin,{legacy:true}),{
  cookies:ordinaryCookies,
  origins:state.origins.map(({origin,localStorage})=>({origin,localStorage}))
 });
 assert.deepEqual(structuredClone(state),before);
 const old=envelope({storageVersion:undefined,origins:undefined,storage:[['old-flat','preserved']]});
 assert.deepEqual(toStorageState(old,origin,{legacy:true}),{cookies:ordinaryCookies,origins:[{origin,localStorage:[{name:'old-flat',value:'preserved'}]}]});
});

test('legacy conversion refuses IndexedDB including an empty database schema before open',()=>{
 for(const indexedDB of [
  [{name:'empty-schema',version:1,stores:[]}],
  [{name:'data',version:3,stores:[{name:'records',keyPath:null,autoIncrement:true,records:[{keyGraph:{root:1,nodes:[]},valueGraph:{root:'kept',nodes:[]}}]}]}]
 ]){
  refusesBeforeOpen(envelope({origins:[{origin,localStorage:[],indexedDB}]}),/IndexedDB|legacy|Legacy/);
 }
});

test('legacy conversion refuses origin partitions even with only localStorage',()=>{
 refusesBeforeOpen(envelope({origins:[{origin,partition:{topLevelSite:'https://other.test',hasCrossSiteAncestor:true},localStorage:[{name:'partitioned',value:'kept'}],indexedDB:[]}]}),/partition|legacy|Legacy/);
});

test('legacy conversion refuses both CHIPS ancestor variants before open',()=>{
 for(const ancestor of [false,true]){
  const cookie={...ordinaryCookies[0],sameSite:'None',partitionKey:'https://top.test',_crHasCrossSiteAncestor:ancestor};
  refusesBeforeOpen(envelope({cookies:cookiesFromStorageState([cookie])}),/partition|legacy|Legacy/);
 }
});

test('legacy conversion cannot hide supplied rich origins behind a missing version',()=>{
 refusesBeforeOpen(envelope({storageVersion:undefined,origins:[{origin,localStorage:[],indexedDB:[{name:'not-discarded',version:1,stores:[]}]}]}),/IndexedDB|version|legacy|Legacy/);
 refusesBeforeOpen(envelope({storageVersion:undefined,origins:[{origin,partition:{topLevelSite:'https://top.test',hasCrossSiteAncestor:true},localStorage:[{name:'kept',value:'kept'}],indexedDB:[]}]}),/partition|legacy|Legacy/);
});

test('default Go conversion retains complete graph, schema and partition metadata',()=>{
 const cookie={...ordinaryCookies[0],sameSite:'None',partitionKey:'https://top.test',_crHasCrossSiteAncestor:false};
 const state=envelope({cookies:cookiesFromStorageState([cookie]),origins:[{origin,partition:{topLevelSite:'https://top.test',hasCrossSiteAncestor:true},localStorage:[{name:'kept',value:'kept'}],indexedDB:[{name:'db',version:4,stores:[]}]}]});
 assert.deepEqual(toStorageState(state,origin),{storageVersion:2,cookies:[cookie],origins:state.origins});
});

test('legacy return exports cannot be converted while any IndexedDB schema is present',()=>{
 const oldState={cookies:ordinaryCookies,origins:[{origin,localStorage:[],indexedDB:[{name:'legacy-db',version:1,stores:[]}]}]};
 assert.throws(()=>fromStorageState(url,oldState),/IndexedDB requires version 2/);
 const plain={cookies:ordinaryCookies,origins:[{origin,localStorage:[{name:'safe',value:'preserved'}]}]};
 assert.deepEqual(fromStorageState(url,plain).origins,[{origin,localStorage:[{name:'safe',value:'preserved'}],indexedDB:[]}]);
});
