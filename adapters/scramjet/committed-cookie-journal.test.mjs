import test from 'node:test';
import assert from 'node:assert/strict';
import {createCookieBridge} from './cookie-bridge.mjs';
const scope='11111111-1111-4111-8111-111111111111',prefix='__dombrowser_storage_v2__|'+scope+'|';
function native(){
 const records=new Map();let reject=false;
 const global={localStorage:{getItem:k=>records.get(k)??null,setItem(k,v){if(reject)throw Error('quota');records.set(k,v)}}};global.parent=global;
 function create(){
  class Jar{getCookies(){} setCookies(){} load(){} clear(){} dump(){} defaultPath(){} pathMatches(){} static parseCookies(){}}
  const bridge=createCookieBridge({CookieJar:Jar,global,clientSymbol:Symbol.for('fixture-client'),siteForURL:value=>new URL(value).origin});global.DOMBrowserCookieBridge=bridge;return bridge;
 }
 return {create,records,source(){global[Symbol.for('fixture-client')]={global,descriptors:{get(_name,value){return value.parent;}}};},fail(){reject=true}};
}
test('database names publish to native parent storage synchronously and survive controller replacement',()=>{
 const f=native(),bridge=f.create(),name=prefix+'database';bridge.noteStorageDatabaseLocal(scope,name);
 assert.deepEqual(JSON.parse(f.records.get(prefix+'$database-admissions')),[name]);
 assert.deepEqual(f.create().knownStorageDatabases(scope),[name]);
});
test('failed database admission journal does not suppress the native operation and retains unknown outcome',()=>{
 const f=native(),bridge=f.create();f.fail();let nativeOperation=false;
 bridge.noteStorageDatabaseLocal(scope,prefix+'database');nativeOperation=true;
 assert.equal(nativeOperation,true);assert.ok(bridge.activity(scope).untracked>0);
});
test('corrupt admitted-name inventory is not interpreted as an empty database set',()=>{
 const f=native();f.records.set(prefix+'$database-admissions',JSON.stringify(['outside-scope']));
 assert.throws(()=>f.create().knownStorageDatabases(scope),/unreadable/);
});


test('terminal shared URL rewrite marks actual uncovered producer before native dispatch and only exact known options bypass it',()=>{
 const f=native(),bridge=f.create(),reasons=[];f.source();
 bridge.installCommittedOwner(scope,{scope,annotate(){},admit(){},cancel(){},receive(){},cookie(){},untracked(reason){reasons.push(reason)}});
 const context={config:{domBrowserStorage:{scope}}};let dispatched=0;
 const client={rewriteUrl(value,options){bridge.noteNativeRewrite(context,options);dispatched++;return value;}};
 assert.equal(bridge.rewriteAdmittedRequest(client,'/known'),'/known');assert.equal(reasons.length,0);
 client.rewriteUrl('/native-img',{admitted:true});assert.equal(dispatched,2);assert.equal(reasons.length,1);
 assert.match(reasons[0],/native URL rewrite/);
});


test('parent-owned response URL rewriting does not masquerade as an uncovered source producer',()=>{
 const f=native(),bridge=f.create(),reasons=[];bridge.installCommittedOwner(scope,{scope,annotate(){},admit(){},cancel(){},receive(){},cookie(){},untracked(reason){reasons.push(reason)}});
 bridge.noteNativeRewrite({config:{domBrowserStorage:{scope}}},undefined);assert.deepEqual(reasons,[]);
});
