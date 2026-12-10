import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {transformCookieAsset} from './cookie-compat.mjs';
import {cookiesFromStorageState, cookiesToStorageState} from './cookie-bridge.mjs';
const directory = new URL('.', import.meta.url);
const A='https://top.alpha.test', B='https://embed.beta.test', C='https://top.gamma.test';
const cookie=(name,value,domain,partitionKey,ancestor)=>({
  name,value,domain,path:'/',expires:-1,httpOnly:false,secure:true,sameSite:'None',
  ...(partitionKey?{partitionKey,_crHasCrossSiteAncestor:ancestor}:{})
});
const seed=[
  cookie('same','plain','embed.beta.test'),
  cookie('same','under-A','embed.beta.test','https://alpha.test',true),
  cookie('same','under-C','embed.beta.test','https://gamma.test',true),
  cookie('ancestor','first','top.alpha.test','https://alpha.test',false),
  cookie('ancestor','nested','top.alpha.test','https://alpha.test',true),
  cookie('identity','host','embed.beta.test','https://alpha.test',true),
  cookie('identity','domain','.embed.beta.test','https://alpha.test',true),
  cookie('unrelated','kept','unvisited.example.com','https://alpha.test',true)
];
function website() {
  (async()=>{
    document.querySelector('#late').onclick=()=>fetch('/late').catch(()=>{});
    document.querySelector('#forged').onclick=async()=>{
      try{document.querySelector('#forged-result').textContent=JSON.stringify(await(await fetch(document.querySelector('#forged-url').value)).json())}
      catch{document.querySelector('#forged-result').textContent=JSON.stringify({rejected:true})}
    };
    const first=document.cookie;
    const network=(await (await fetch('/echo')).json()).cookie;
    document.cookie='script='+location.hostname+'; Path=/; Secure; SameSite=None; Partitioned';
    const after=document.cookie;
    const afterNetwork=(await (await fetch('/echo')).json()).cookie;
    document.querySelector('#done').textContent=JSON.stringify({first,network,after,afterNetwork,origin:location.origin,path:location.pathname});
    document.body.dataset.ready='yes';
  })().catch(error=>{
    document.querySelector('#done').textContent=error.name+': '+error.message;
    document.body.dataset.failed='yes';
  });
}
async function viewer() {
  let controller,frame,blockResolve,blockRelease,responseResolve,responseRelease;
  const transport={
    ready:true,async init(){},
    connect(_u,_p,_h,_o,_m,_c,error){queueMicrotask(()=>error('No WebSockets in cookie fixture'));return[()=>{},()=>{}]},
    async request(url,method,_body,headers){
      const response=await fetch('/transport',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:url.href,method,headers})});
      if(!response.ok)throw Error('Cookie fixture transport failed');
      const value=await response.json();
      if(url.pathname==='/late'&&responseRelease){
        window.cookieFixture.responseBlocked=true;
        await responseRelease;
      }
      return {...value,body:Uint8Array.from(atob(value.body),c=>c.charCodeAt(0)).buffer};
    }
  };
  await navigator.serviceWorker.register('/sw.js',{scope:'/'});
  await navigator.serviceWorker.ready;
  if(!navigator.serviceWorker.controller)await new Promise(resolve=>navigator.serviceWorker.addEventListener('controllerchange',resolve,{once:true}));
  window.cookieFixture={
    async launch(scope,url,jar){
      globalThis.DOMBrowserCookieBridge?.configure({scope});
      controller=new $scramjetController.Controller({serviceworker:navigator.serviceWorker.controller,transport});
      await controller.wait();controller.cookieJar.clear();controller.cookieJar.load(JSON.stringify(jar));
      await controller.persistCookies();
      const element=document.createElement('iframe');element.id='page';document.body.append(element);
      frame=controller.createFrame(element);frame.go(url);
    },
    go(url){frame.go(url)},
    armPersistenceBarrier(){
      const original=controller.persistCookies.bind(controller);
      blockRelease=new Promise(resolve=>blockResolve=resolve);
      responseRelease=new Promise(resolve=>responseResolve=resolve);
      controller.persistCookies=async()=>{
        if(Object.values(JSON.parse(controller.cookieJar.dump())).some(c=>c.name==='late')&&!this.released){
          this.blocked=true;await blockRelease;
        }
        await original();
      };
    },
    releaseResponse(){responseResolve()},
    release(){this.released=true;blockResolve()},
    async snapshot(){
      const pending=globalThis.DOMBrowserCookieBridge?.flush(controller)??Promise.resolve();
      frame.element.remove();controller.frames.splice(0);frame=undefined;
      await pending;await controller.persistCookies();
      this.snapshotDone=true;
      return JSON.parse(controller.cookieJar.dump());
    },
    encoded(url,context){
      const encoded=new URL(frame.prefix+controller.config.codec.encode(url),location.href);
      encoded.searchParams.set('$cp',JSON.stringify(context));return encoded.href;
    },
    abortPersistence(){
      const original=IDBObjectStore.prototype.put,dbName=DOMBrowserCookieBridge.scopedName('__scramjet_controller',controller.cookieScope);
      this.restorePersistence=()=>{IDBObjectStore.prototype.put=original};
      IDBObjectStore.prototype.put=function(value,key){
        const result=original.call(this,value,key);
        if(this.name==='state'&&key==='cookies'&&this.transaction.db.name===dbName)this.transaction.abort();
        return result;
      };
    },
    async persistProbe(){
      controller.cookieJar.setCookies('persistence=only-in-memory; Path=/; Secure; HttpOnly',new URL('https://top.alpha.test/'));
      try{await controller.persistCookies();return {rejected:false}}catch(error){return {rejected:true,name:error.name}}
    },
    async flushProbe(){
      try{await DOMBrowserCookieBridge.flush(controller);return {rejected:false}}catch(error){return {rejected:true,name:error.name}}
    },
    async committed(){
      return DOMBrowserCookieBridge.readPersistedCookies(controller.cookieScope);
    },
    async rawCommitted(){
      return await new Promise((resolve,reject)=>{
        const request=indexedDB.open(DOMBrowserCookieBridge.scopedName('__scramjet_controller',controller.cookieScope));
        request.onerror=()=>reject(request.error);request.onsuccess=()=>{
          const db=request.result,tx=db.transaction('state','readonly'),read=tx.objectStore('state').get('cookies');
          let record;read.onsuccess=()=>{record=read.result};tx.oncomplete=()=>{db.close();resolve(record.cookies)};
          tx.onerror=tx.onabort=()=>{db.close();reject(tx.error??Error('read aborted'))};
        };
      });
    },
    dump(){return JSON.parse(controller.cookieJar.dump())}
  };
  document.body.dataset.ready='yes';
}
async function fixture(){
  const raw=process.env.DOM_COOKIE_UNPATCHED==='1';
  const assets=new Map([
    ['/scramjet/scramjet.wasm',['application/wasm',await readFile(new URL('node_modules/@mercuryworkshop/scramjet/dist/scramjet.wasm',directory))]],
    ['/sw.js',['text/javascript',await readFile(new URL('sw.js',directory))]]
  ]);
  for(const path of ['/scramjet/scramjet.js',...['api','inject','sw'].map(kind=>'/controller/controller.'+kind+'.js')]){
    const file=path.startsWith('/scramjet/')?'node_modules/@mercuryworkshop/scramjet/dist/scramjet.js':'node_modules/@mercuryworkshop/scramjet-controller/dist/'+path.split('/').pop();
    const source=await readFile(new URL(file,directory),'utf8');
    assets.set(path,['text/javascript',raw?source:transformCookieAsset(path,source)]);
  }
  const server=http.createServer((request,response)=>void(async()=>{
    if(request.url==='/')return response.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><script src="/scramjet/scramjet.js"></script><script src="/controller/controller.api.js"></script><script type="module">('+viewer.toString()+')().catch(error=>{document.body.dataset.failed="yes";document.body.textContent=error.message})</script>');
    if(request.url==='/transport'&&request.method==='POST'){
      let text='';for await(const chunk of request){text+=chunk;if(text.length>65536)throw Error('Fixture limit')}
      const input=JSON.parse(text),url=new URL(input.url);
      if(![A,B,C].includes(url.origin)||input.method!=='GET')return response.writeHead(403).end();
      const headers=input.headers.filter(([name])=>name.toLowerCase()==='cookie').map(([,value])=>value).join('; ');
      let body,status=200,rawHeaders=[['content-type','text/html; charset=utf-8']];
      if(url.pathname==='/echo'){
        body=JSON.stringify({cookie:headers});rawHeaders=[['content-type','application/json']];
      }else if(url.pathname==='/redirect'){
        status=302;body='';rawHeaders.push(['location',A+'/after-redirect']);
      }else if(url.pathname==='/late'){
        body='late';rawHeaders=[['content-type','text/plain'],['set-cookie','late=retained; Path=/; Secure; HttpOnly; SameSite=None; Partitioned']];
      }else{
        const child=(url.origin===A||url.origin===C)&&url.pathname==='/root'?'<iframe id="child" src="'+B+'/child"></iframe>':
          url.origin===B&&url.pathname==='/child'?'<iframe id="grand" src="'+A+'/grand"></iframe>':'';
        body='<!doctype html><html><head><meta charset="utf-8"></head><body><output id="done"></output><a id="replace" href="https://top.alpha.test/replaced">Replace</a><a id="redirect" href="https://embed.beta.test/redirect">Redirect</a><button id="late">Late</button><input id="forged-url"><button id="forged">Forged</button><output id="forged-result"></output>'+child+'<script>('+website.toString()+')()</script></body></html>';
        if(url.origin===B)rawHeaders.push(['set-cookie','server=header; Path=/; Secure; HttpOnly; SameSite=None; Partitioned']);
      }
      return response.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({status,statusText:status===302?'Found':'OK',headers:rawHeaders,body:Buffer.from(body).toString('base64')}));
    }
    if(request.url==='/favicon.ico')return response.writeHead(204).end();
    const asset=assets.get(request.url);if(asset)return response.writeHead(200,{'Content-Type':asset[0]}).end(asset[1]);
    response.writeHead(404).end();
  })().catch(error=>{if(!response.headersSent)response.writeHead(500);response.end('Cookie fixture failed');console.error(error.message)}));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  return{url:'http://127.0.0.1:'+server.address().port,close:async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}};
}
async function result(locator,origin){
  if(origin)await locator.locator('#done').filter({hasText:origin}).waitFor({timeout:15000});
  await locator.locator('body[data-ready=yes],body[data-failed=yes]').waitFor({timeout:15000});
  const value=await locator.locator('#done').textContent();
  assert.equal(await locator.locator('body').getAttribute('data-failed'),null,value);
  return JSON.parse(value);
}
const has=(text,pair)=>text.split('; ').includes(pair);
test('real Scramjet preserves CHIPS network/document isolation, ancestor changes, final response and bootstrap round trip',{timeout:90000},async()=>{
  let server,browser,page;const diagnostics=[];
  try{
    server=await fixture();browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
    page=await browser.newPage();
    page.on('console',m=>{if(['error','warning'].includes(m.type()))diagnostics.push(m.type()+': '+m.text().slice(0,2000))});
    page.on('pageerror',error=>diagnostics.push(error.message));
    await page.goto(server.url);
    await page.waitForFunction(()=>document.body?.dataset.ready==='yes'||document.body?.dataset.failed==='yes');
    assert.equal(await page.locator('body').getAttribute('data-failed'),null,await page.locator('body').textContent());
    const scopes=await page.evaluate(()=>[crypto.randomUUID(),crypto.randomUUID()]);
    await page.evaluate(({scope,url,jar})=>cookieFixture.launch(scope,url,jar),{scope:scopes[0],url:A+'/root',jar:cookiesFromStorageState(seed)});
    let top=page.frameLocator('#page'),child=top.frameLocator('#child'),grand=child.frameLocator('#grand');
    const first=[await result(top),await result(child),await result(grand)];
    assert.equal(has(first[0].first,'ancestor=first'),true);
    assert.equal(has(first[0].first,'ancestor=nested'),false,'top document must not see its nested partition');
    assert.equal(has(first[1].first,'same=plain'),true);
    assert.equal(has(first[1].first,'same=under-A'),true);
    assert.equal(has(first[1].first,'identity=host'),true);
    assert.equal(has(first[1].first,'identity=domain'),true);
    assert.equal(has(first[1].first,'same=under-C'),false,'child must not see another top-level partition');
    assert.equal(has(first[1].first,'server=header'),false,'HttpOnly remains hidden');
    assert.equal(has(first[1].network,'server=header'),true,'network receives its HttpOnly partition');
    assert.equal(has(first[1].afterNetwork,'script=embed.beta.test'),true,'immediate fetch sees the preceding document.cookie write');
    assert.equal(has(first[2].first,'ancestor=nested'),true);
    assert.equal(has(first[2].first,'ancestor=first'),false,'A-B-A cannot read first-party partition');
    await child.locator('#replace').click();
    await child.locator('body[data-ready=yes] #done').filter({hasText:'/replaced'}).waitFor({timeout:15000});
    const replaced=await result(child);
    assert.equal(has(replaced.first,'ancestor=first'),true,'same-site replacement recomputes from parent');
    assert.equal(has(replaced.first,'ancestor=nested'),false);
    await child.locator('#redirect').click();
    await child.locator('body[data-ready=yes] #done').filter({hasText:'/after-redirect'}).waitFor({timeout:15000});
    const redirected=await result(child);
    assert.equal(has(redirected.first,'ancestor=first'),true,'redirect must use final frame ancestry');
    await page.evaluate(url=>cookieFixture.go(url),C+'/root');
    top=page.frameLocator('#page');child=top.frameLocator('#child');
    await result(top,C);const other=await result(child);
    assert.equal(has(other.first,'same=under-C'),true);
    assert.equal(has(other.first,'same=under-A'),false);
    assert.equal(has(other.first,'script=embed.beta.test'),false,'new top partition starts without former script cookie');
    await page.evaluate(()=>cookieFixture.armPersistenceBarrier());
    await child.locator('#late').click();
    await page.waitForFunction(()=>cookieFixture.responseBlocked===true);
    await page.evaluate(()=>{window.cookieSnapshot=cookieFixture.snapshot()});
    assert.equal(await page.evaluate(()=>cookieFixture.snapshotDone===true),false,'export waits for the complete in-flight GET response after frame detach');
    await page.evaluate(()=>cookieFixture.releaseResponse());
    await page.waitForFunction(()=>cookieFixture.blocked===true);
    assert.equal(await page.evaluate(()=>cookieFixture.snapshotDone===true),false,'export also waits for acknowledged Set-Cookie persistence');
    await page.evaluate(()=>cookieFixture.release());
    const jar=await page.evaluate(()=>window.cookieSnapshot);
    const canonical=cookiesToStorageState(jar);
    assert.deepEqual(cookiesToStorageState(cookiesFromStorageState(canonical)),canonical);
    assert.equal(canonical.some(c=>c.name==='unrelated'&&c.domain==='unvisited.example.com'),true,'unvisited session domains survive');
    assert.equal(canonical.some(c=>c.name==='late'&&c.partitionKey==='https://gamma.test'&&c._crHasCrossSiteAncestor===true),true);
    assert.equal(canonical.filter(c=>c.name==='server').length,2,'new Set-Cookie preserved both top partitions');
    await page.evaluate(({scope,url,jar})=>cookieFixture.launch(scope,url,jar),{scope:scopes[1],url:C+'/root',jar:cookiesFromStorageState(canonical)});
    await result(page.frameLocator('#page'));
    const restored=await result(page.frameLocator('#page').frameLocator('#child'));
    assert.equal(has(restored.first,'same=under-C'),true);
    assert.equal(has(restored.first,'same=under-A'),false);
    assert.equal(has(restored.network,'late=retained'),true,'restored HttpOnly partition is usable before page writes');
    await page.evaluate(()=>cookieFixture.snapshot());
    assert.deepEqual(diagnostics,[]);
  }catch(error){
    console.log('COOKIE_DIAGNOSTICS',JSON.stringify(diagnostics));
    if(page)for(const f of page.frames())console.log('COOKIE_FRAME',f.url(),await f.locator('body').textContent({timeout:1000}).catch(()=>'unavailable'));
    throw error;
  }finally{await browser?.close();await server?.close()}
});


async function freshCookieFixture(){
  const server=await fixture();let browser;
  try{
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
    const page=await browser.newPage();await page.goto(server.url);
    await page.waitForFunction(()=>document.body?.dataset.ready==='yes'||document.body?.dataset.failed==='yes');
    assert.equal(await page.locator('body').getAttribute('data-failed'),null,await page.locator('body').textContent());
    const scope=await page.evaluate(()=>crypto.randomUUID());
    return {server,browser,page,scope};
  }catch(error){await browser?.close();await server.close();throw error}
}
test('real aborted cookie persistence rejects export and committed readback recovers without memory-only success',{timeout:45000},async()=>{
  const {server,browser,page,scope}=await freshCookieFixture();
  try{
    await page.evaluate(({scope,url,jar})=>cookieFixture.launch(scope,url,jar),{scope,url:A+'/single',jar:cookiesFromStorageState(seed)});
    await result(page.frameLocator('#page'));
    const before=await page.evaluate(()=>cookieFixture.rawCommitted());
    await page.evaluate(()=>cookieFixture.abortPersistence());
    const write=await page.evaluate(()=>cookieFixture.persistProbe());
    const barrier=await page.evaluate(()=>cookieFixture.flushProbe());
    const failed=await page.evaluate(async()=>({memory:cookieFixture.dump(),disk:JSON.parse(await cookieFixture.rawCommitted())}));
    assert.equal(Object.values(failed.memory).some(c=>c.name==='persistence'),true);
    assert.equal(Object.values(failed.disk).some(c=>c.name==='persistence'),false,'native aborted transaction did not commit');
    assert.equal(write.rejected,true,'the actual controller must not swallow a native transaction abort');
    assert.equal(barrier.rejected,true,'a completed failed persistence must remain visible to export');
    await page.evaluate(()=>cookieFixture.restorePersistence());
    assert.equal((await page.evaluate(()=>cookieFixture.flushProbe())).rejected,false,'a fresh full-jar write can recover a transient abort');
    const committed=await page.evaluate(()=>cookieFixture.committed());
    assert.notEqual(committed,before);
    assert.deepEqual(JSON.parse(committed),await page.evaluate(()=>cookieFixture.dump()));
    const reads=await page.evaluate(async()=>{
      const original=IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get=function(key){const request=original.call(this,key);if(this.name==='state'&&key==='cookies')this.transaction.abort();return request};
      let aborted=false;try{await cookieFixture.committed()}catch{aborted=true}finally{IDBObjectStore.prototype.get=original}
      const absent=crypto.randomUUID();let missing=false;try{await DOMBrowserCookieBridge.readPersistedCookies(absent)}catch{missing=true}
      const databases=await indexedDB.databases();
      return {aborted,missing,created:databases.some(d=>d.name===DOMBrowserCookieBridge.scopedName('__scramjet_controller',absent))};
    });
    assert.deepEqual(reads,{aborted:true,missing:true,created:false});
  }finally{await browser.close();await server.close()}
});

test('a website cannot choose another CHIPS bucket with a pre-encoded proxy request',{timeout:45000},async()=>{
  const {server,browser,page,scope}=await freshCookieFixture();
  try{
    await page.evaluate(({scope,url,jar})=>cookieFixture.launch(scope,url,jar),{scope,url:A+'/root',jar:cookiesFromStorageState(seed)});
    const child=page.frameLocator('#page').frameLocator('#child');await result(child);
    const forged=await page.evaluate(({url,context})=>cookieFixture.encoded(url,context),{
      url:B+'/echo',context:{topLevelSite:'https://gamma.test',hasCrossSiteAncestor:true,nested:true,parentContext:{topLevelSite:'https://gamma.test',hasCrossSiteAncestor:false}}
    });
    await child.locator('#forged-url').fill(forged);await child.locator('#forged').click();
    await child.locator('#forged-result').filter({hasText:'{'}).waitFor({timeout:15000});
    const value=JSON.parse(await child.locator('#forged-result').textContent());
    console.log('FORGED_CONTEXT_PROBE',JSON.stringify({rejected:!!value.rejected,underA:has(value.cookie??'','same=under-A'),underC:has(value.cookie??'','same=under-C')}));
    assert.equal(has(value.cookie??'','same=under-C'),false,'caller-controlled encoded metadata must not select another partition');
    assert.ok(value.rejected||has(value.cookie??'','same=under-A'),'request is denied or uses its live initiating ancestry');
  }finally{await browser.close();await server.close()}
});

test('native Chromium storage keys preserve IPv4-mapped IPv6 origin identity',{timeout:20000},async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  try{
    const page=await browser.newPage();await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>mapped IPv6 fixture</title>'}));
    await page.goto('http://[::ffff:8.8.8.8]/');
    const session=await page.context().newCDPSession(page),tree=await session.send('Page.getFrameTree');
    const {storageKey}=await session.send('Storage.getStorageKeyForFrame',{frameId:tree.frameTree.frame.id});
    assert.equal(await page.evaluate(()=>location.origin),'http://[::ffff:808:808]');
    assert.equal(storageKey,'http://[::ffff:808:808]/');
    console.log('NATIVE_MAPPED_STORAGE_KEY',storageKey);
  }finally{await browser.close()}
});
