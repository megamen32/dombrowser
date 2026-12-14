import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

const scope='a531acb6-174b-47dc-912a-08af080c9616';
const origin='https://draft.example.test';
const prefix='__dombrowser_storage_v2__|'+scope+'|';
const scopedKey=prefix+encodeURIComponent(JSON.stringify([origin,null]))+'|draft';

test('local handoff guard preserves unsupported native state without detaching its frame',{timeout:45000},async t=>{
  const server=http.createServer(async(req,res)=>{
    const files={'/storage-bridge.js':new URL('./storage-bridge.js',import.meta.url),'/committed-transfer.mjs':new URL('./committed-transfer.mjs',import.meta.url),'/storage-transfer.js':new URL('../../engine/storage-transfer.js',import.meta.url)};
    if(files[req.url]){res.writeHead(200,{'Content-Type':'text/javascript'}).end(await readFile(files[req.url]));return}
    res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><title>Safe source fixture</title><form><input id="text" value="initial"><input id="check" type="checkbox"><input id="file" type="file"><textarea id="notes">original</textarea><select id="pick"><option>first</option><option>second</option></select></form><div id="editor"></div>');
  });
  await new Promise(resolve=>server.listen(0,'0.0.0.0',resolve));
  const port=server.address().port,base='http://127.0.0.1:'+port;
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  try {
    const context=await browser.newContext(),page=await context.newPage();
    await page.goto(base);
    await page.evaluate(async({scope,origin,base})=>{
      const codec=await import('/storage-transfer.js'),{createStorageBridge}=await import('/storage-bridge.js');
      window.bridge=createStorageBridge(codec);window.scope=scope;
      localStorage.setItem('__dombrowser_storage_v2__|'+scope+'|$origins',JSON.stringify([{origin}]));
      const frame=document.createElement('iframe');frame.id='source';frame.src=base+'/frame';
      await new Promise(resolve=>{frame.onload=resolve;document.body.append(frame)});
      window.originalFrame=frame;frame.contentWindow.sourceSentinel={kept:true};
      window.guard=async()=>{try{await bridge.assertTransferable(scope,[{element:frame}]);return {ok:true}}catch(error){return {ok:false,code:error.code,reason:error.reason,message:error.message}}};
    },{scope,origin,base});
    const guarded=()=>page.evaluate(()=>guard());
    const preserved=()=>page.evaluate(()=>originalFrame===document.querySelector('#source')&&originalFrame.isConnected&&originalFrame.contentWindow.sourceSentinel.kept);
    await t.test('unchanged form and unrelated session storage can proceed',async()=>{
      await page.evaluate(()=>sessionStorage.setItem('unrelated-controller-entry','preserved'));
      assert.deepEqual(await guarded(),{ok:true});
    });
    await t.test('the last synchronous check catches an edit queued after asynchronous inspection',async()=>{
      const result=await page.evaluate(async()=>{
        const frames=[{element:originalFrame}];
        await bridge.assertTransferable(scope,frames);
        await Promise.resolve().then(()=>{originalFrame.contentDocument.querySelector('#text').value='late microtask draft'});
        try {
          const value=bridge.assertTransferableNow(scope,frames);
          return {ok:true,promise:value instanceof Promise};
        } catch(error) {
          return {ok:false,code:error.code,reason:error.reason,attached:originalFrame.isConnected};
        } finally {originalFrame.contentDocument.querySelector('form').reset()}
      });
      assert.deepEqual(result,{ok:false,code:'unsupported_runtime_state',reason:'unsaved form',attached:true});
      assert.equal(await page.evaluate(()=>bridge.assertTransferableNow(scope,[{element:originalFrame}])),true);
    });
    await t.test('scoped sessionStorage remains protected after its original frame was removed',async()=>{
      await page.evaluate(async({scopedKey})=>{
        const old=document.createElement('iframe');old.src='/previous-frame';
        await new Promise(resolve=>{old.onload=resolve;document.body.append(old)});
        old.contentWindow.sessionStorage.setItem(scopedKey,'unsaved synthetic draft');
        old.remove();
      },{scopedKey});
      const result=await guarded();assert.equal(result.ok,false);assert.equal(result.code,'unsupported_runtime_state');assert.equal(result.reason,'sessionStorage');
      assert.equal(await preserved(),true);
      assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),scopedKey),'unsaved synthetic draft');
      await page.evaluate(key=>sessionStorage.removeItem(key),scopedKey);
    });
    await t.test('CacheStorage is filtered to the known virtual origins and kept intact',async()=>{
      await page.evaluate(async()=>{await caches.open('https://unrelated.example.test@cache')});
      assert.deepEqual(await guarded(),{ok:true});
      await page.evaluate(async origin=>{const cache=await caches.open(origin+'@site');await cache.put('/synthetic',new Response('kept'))},origin);
      const result=await guarded();assert.equal(result.code,'unsupported_runtime_state');assert.equal(result.reason,'CacheStorage');
      assert.equal(await preserved(),true);
      assert.equal(await page.evaluate(async origin=>(await (await caches.open(origin+'@site')).match('/synthetic')).text(),origin),'kept');
      await page.evaluate(origin=>caches.delete(origin+'@site'),origin);
    });
    await t.test('edited input, checkbox, textarea and select retain their original DOM',async()=>{
      const frame=page.frameLocator('#source');
      for(const [selector,edit] of [
        ['#text',locator=>locator.fill('unsaved draft')],
        ['#check',locator=>locator.check()],
        ['#notes',locator=>locator.fill('unsaved notes')],
        ['#pick',locator=>locator.selectOption({label:'second'})]
      ]){
        await edit(frame.locator(selector));
        const result=await guarded();assert.equal(result.reason,'unsaved form',selector);assert.equal(await preserved(),true);
        await page.evaluate(()=>originalFrame.contentDocument.querySelector('form').reset());
      }
      assert.deepEqual(await guarded(),{ok:true});
    });
    await t.test('file selection and editable content cannot be silently discarded',async()=>{
      const frame=page.frameLocator('#source');
      await frame.locator('#file').setInputFiles({name:'synthetic.txt',mimeType:'text/plain',buffer:Buffer.from('kept')});
      assert.equal((await guarded()).reason,'unsaved form');assert.equal(await preserved(),true);
      await frame.locator('#file').setInputFiles([]);
      await frame.locator('#editor').evaluate(element=>element.setAttribute('contenteditable','true'));
      assert.equal((await guarded()).reason,'editable document','an empty editor may represent deletion of the last unsaved content');
      assert.equal(await preserved(),true);
      await frame.locator('#editor').fill('unsaved editable draft');
      assert.equal((await guarded()).reason,'editable document');assert.equal(await preserved(),true);
      assert.equal(await frame.locator('#editor').textContent(),'unsaved editable draft');
      await frame.locator('#editor').fill('');
      await frame.locator('#editor').evaluate(element=>element.removeAttribute('contenteditable'));
    });
    await t.test('nested frames and open shadow roots are inspected',async()=>{
      await page.evaluate(async base=>{
        const nested=originalFrame.contentDocument.createElement('iframe');nested.src=base+'/nested';
        await new Promise(resolve=>{nested.onload=resolve;originalFrame.contentDocument.body.append(nested)});
        nested.contentDocument.querySelector('#text').value='nested unsaved';
      },base);
      assert.equal((await guarded()).reason,'unsaved form');assert.equal(await preserved(),true);
      await page.evaluate(()=>originalFrame.contentDocument.querySelector('iframe').remove());
      await page.evaluate(()=>{
        const host=originalFrame.contentDocument.createElement('div'),shadow=host.attachShadow({mode:'open'});
        const input=originalFrame.contentDocument.createElement('input');input.value='shadow unsaved';shadow.append(input);originalFrame.contentDocument.body.append(host);window.shadowHost=host;
      });
      assert.equal((await guarded()).reason,'unsaved form');
      await page.evaluate(()=>shadowHost.remove());
      assert.deepEqual(await guarded(),{ok:true});
    });
    await t.test('unreadable child frames preserve the source',async()=>{
      await page.evaluate(async port=>{
        const nested=originalFrame.contentDocument.createElement('iframe');nested.src='http://localhost:'+port+'/unreadable';
        await new Promise(resolve=>{nested.onload=resolve;originalFrame.contentDocument.body.append(nested)});
      },port);
      assert.equal((await guarded()).reason,'unreadable frame');assert.equal(await preserved(),true);
    });
  } finally {await browser.close();await new Promise(resolve=>server.close(resolve))}
});
