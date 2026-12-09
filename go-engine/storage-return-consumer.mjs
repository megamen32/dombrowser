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
   let helloResolve,fail,instance;
   const helloReady=new Promise(resolve=>{helloResolve=resolve});
   const failure=new Promise((_,reject)=>{fail=reject});failure.catch(()=>{});
   page.on('response',response=>{
    if(new URL(response.url()).pathname!=='/hello'||response.status()!==200)return;
    response.json().then(data=>{
     if(data.phase==='returning')helloResolve(data);
    }).catch(()=>fail(Error('Local return bootstrap could not be read')));
   });
   await page.route('**/complete-return',async route=>{
    try{
     const hello=await helloReady;
     assert.equal(hello.storageTransferVersion,2);
     assert.equal(hello.bootstrap.storageVersion,2);
     assert.equal(route.request().postDataJSON().revision,hello.returnRevision);
     instance=route.request().headers()['x-client-instance'];assert.ok(instance);
     const exact=await page.evaluate(async({scope,expected})=>{
      const codec=await import('/storage-transfer.js');
      const {createStorageBridge}=await import('/storage-bridge.js');
      const actual=await createStorageBridge(codec).collect(scope);
      const canonical=value=>JSON.stringify(value,(_,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
      return canonical(actual)===canonical({storageVersion:2,origins:expected.origins});
     },{scope:hello.storageScope,expected:hello.bootstrap});
     assert.equal(exact,true,'native scoped storage differs before acknowledgement');
     await route.continue();
    }catch{
     fail(Error('Native local storage readback failed before acknowledgement'));
     await route.abort().catch(()=>{});
    }
   });
   const response=page.waitForResponse(response=>new URL(response.url()).pathname==='/complete-return',{timeout:35000});
   response.catch(()=>{});
   try{
    await page.goto(url,{waitUntil:'domcontentloaded',timeout:30000});
    const acknowledgement=await Promise.race([response,failure]);
    assert.equal(acknowledgement.status(),200);
    const done=await acknowledgement.json(),hello=await helloReady;
    assert.equal(done.phase,'client');assert.equal(done.storageScope,hello.storageScope);
    return {bootstrap:hello.bootstrap,storageScope:hello.storageScope,revision:hello.returnRevision,instance};
   }catch{
    // Browser errors can contain the full capability URL. Keep test reports
    // actionable without logging that URL or the transferred browser data.
    throw Error('Original local viewer did not complete native storage restoration');
   }finally{await page.close().catch(()=>{})}
  },
  async close(){await browser.close()}
 };
}
