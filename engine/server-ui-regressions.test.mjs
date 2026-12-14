import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=process.env.DOMBROWSER_REVIEW_SOURCE_ROOT||fileURLToPath(new URL('../',import.meta.url));
const source=path=>readFileSync(resolve(root,path),'utf8');

test('live server launch keeps its fragment when session storage cannot retain the capability',()=>{
 const history=[],context={location:{hash:'#owned-test-capability',pathname:'/',search:''},sessionStorage:{setItem(){throw Error('quota');},getItem(){return null;}},
  document:{body:{dataset:{canonicalEntry:'/'},hasAttribute:()=>true},querySelector(){return null;},addEventListener(){}},history:{replaceState(...args){history.push(args);}},addEventListener(){}};
 context.window=context;vm.runInNewContext(source('engine/live-host.js'),context);
 assert.deepEqual(history,[],'reload must retain the only usable capability');
});



test('only dispatched navigation reports a connection',async()=>{
 const body=source('engine/widget.js').split('function action(params){')[1].split('function wheelFallback')[0];
 for(const [result,message] of [[undefined,'Переход отменён'],[{},'Подключено']]){
  const finished=[];
  vm.runInNewContext('function action(params){'+body+";action({action:'navigate'})",{
   returningClient:false,inputSync:{action:async()=>result},DOMBrowserNavigation:{begin:()=>7,finish:(...args)=>finished.push(args)}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(finished.map(([ticket,text])=>[ticket,text]),[[7,message]]);
 }
});

test('a late generic failure cannot finish a newer navigation ticket',()=>{
 const finished=[],error={textContent:''},navigation={current:()=>2,finish(...args){finished.push(args);}};
 const body=/function fail\(e\)\{[^\n]+\}/.exec(source('engine/widget.js'))?.[0];assert.ok(body);
 const context={error,DOMBrowserNavigation:navigation};vm.runInNewContext(body+'; fail(new Error("older navigation A failed"));',context);
 assert.deepEqual(finished,[],'only the action that captured ticket B may finish it');assert.match(error.textContent,/older navigation/);
});



test('a forged Local handoff cannot start an eager legacy Node destination',async()=>{
 const text=source('adapters/scramjet/viewer-server.mjs'),start=text.indexOf('async function handoff(req,res,s){'),end=text.indexOf('const server=http.createServer',start);
 assert.ok(start>=0&&end>start);let calls=0;
 const session={phase:'client',inFlight:0},context={goBackend:null,handoffEnabled:true,session,
  json(_res,status,value){return {status,value};},body(){calls++;throw Error('must reject before state parsing');},
  openHandoff(){calls++;throw Error('must reject before creating a browser');}};
 vm.runInNewContext(text.slice(start,end)+';globalThis.testHandoff=handoff;',context);
 const response=await context.testHandoff({},null,session);
 assert.equal(response.status,403);assert.equal(response.value.code,'handoff_backend_unavailable');assert.equal(calls,0);assert.equal(session.phase,'client');
});
