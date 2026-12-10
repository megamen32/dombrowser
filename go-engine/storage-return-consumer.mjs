// Test-owned native consumer for the staged local return. The real original
// viewer restores its fresh scope; this observer checks native storage before
// allowing that viewer's acknowledgement to reach the server.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

export async function createStorageReturnConsumer(){
 const {chromium}=createRequire(new URL('../engine/package.json',import.meta.url))('playwright-core');
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
 const context=await browser.newContext();
 return {
  async complete(url){
   const page=await context.newPage();
   const hellos=new Map(),helloWaiters=new Map(),validated=new WeakMap();
   let latest,fail,acknowledge,status=0,timer;
   const failure=new Promise((_,reject)=>{fail=reject});failure.catch(()=>{});
   const acknowledged=new Promise(resolve=>{acknowledge=resolve});
   const helloFor=revision=>{
    if(hellos.has(revision))return Promise.resolve(hellos.get(revision));
    return new Promise(resolve=>{
     const list=helloWaiters.get(revision)||[];list.push(resolve);helloWaiters.set(revision,list);
    });
   };
   page.on('response',response=>{
    const path=new URL(response.url()).pathname;
    if(path==='/hello'&&response.status()===200){
     response.json().then(data=>{
      if(data.phase!=='returning')return;
      latest=data;hellos.set(data.returnRevision,data);
      for(const resolve of helloWaiters.get(data.returnRevision)||[])resolve(data);
      helloWaiters.delete(data.returnRevision);
     }).catch(()=>fail(Error('Local return bootstrap could not be read')));
    }
    if(path!=='/complete-return')return;
    const responseStatus=response.status();status=responseStatus;
    (async()=>{
     const body=await response.json();
     if(responseStatus===503&&['return_pending','return_busy'].includes(body.code))return;
     if(responseStatus===409&&body.code==='return_restage')return;
     assert.equal(response.status(),200);
     const accepted=validated.get(response.request());
     assert.ok(accepted);
     assert.equal(accepted.hello.returnRevision,latest?.returnRevision);
     assert.equal(body.phase,'client');assert.equal(body.storageScope,accepted.hello.storageScope);
     acknowledge(accepted);
    })().catch(()=>fail(Error('Local return acknowledgement was not accepted')));
   });
   await page.route('**/complete-return',async route=>{
    try{
     const request=route.request(),revision=request.postDataJSON().revision;
     const hello=await helloFor(revision);
     assert.equal(hello.storageTransferVersion,2);
     assert.equal(hello.bootstrap.storageVersion,2);
     assert.equal(revision,hello.returnRevision);
     const instance=request.headers()['x-client-instance'];assert.ok(instance);
     const exact=await page.evaluate(async({scope,expected,sessionVersion})=>{
      const codec=await import('/storage-transfer.js');
      const {createStorageBridge}=await import('/storage-bridge.js');
      const bridge=createStorageBridge(codec),actual=await bridge.collect(scope,sessionVersion===1?{sessionStorageTransferVersion:1}:[]);
      const wanted={storageVersion:2,origins:expected.origins};
      if(sessionVersion===1){
       // sessionStorage belongs to this exact Local tab. A separate observer
       // page would read a different native namespace even on the same origin.
       actual.sessionStorageTransferVersion=1;
       actual.sessionStorage=await bridge.collectSessionStorage(scope);
       wanted.sessionStorageTransferVersion=1;
       wanted.sessionStorage=codec.canonicalSessionStorageTransfer(expected.sessionStorage||{version:1,origins:[]});
      }
      const canonical=value=>JSON.stringify(value,(_,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
      return canonical(actual)===canonical(wanted);
     },{scope:hello.storageScope,expected:hello.bootstrap,sessionVersion:hello.sessionStorageTransferVersion});
     assert.equal(exact,true,'native scoped storage differs before acknowledgement');
     validated.set(request,{hello,instance});
     await route.continue();
    }catch{
     fail(Error('Native local storage readback failed before acknowledgement'));
     await route.abort().catch(()=>{});
    }
   });
   // The original viewer retries pending disposal for 55 seconds after native
   // restoration. This bounded observer covers bootstrap plus that retry window.
   timer=setTimeout(()=>fail(Error('Local return acknowledgement deadline')),90000);
   try{
    await page.goto(url,{waitUntil:'domcontentloaded',timeout:30000});
    const {hello,instance}=await Promise.race([acknowledged,failure]);
    return {bootstrap:hello.bootstrap,storageScope:hello.storageScope,revision:hello.returnRevision,instance};
   }catch{
    // Numeric status is useful; capability URLs, raw bodies and transferred
    // storage must never be copied into a test report.
    throw Error('Original local viewer did not complete native storage restoration'+(status?' (HTTP '+status+')':''));
   }finally{clearTimeout(timer);await page.close().catch(()=>{})}
  },
  async close(){await browser.close()}
 };
}
