import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {transformCookieAsset} from './cookie-compat.mjs';
import {patchScramjetStorageSource} from './storage-bridge.js';
const directory = new URL('.', import.meta.url), upstream = 'https://terminal.example.test', nestedUpstream = 'https://terminal-child.example.net';

function website() {
  document.querySelector('#direct').onclick = () => fetch('/late', {keepalive: true}).catch(() => {});
  document.querySelector('#redirect').onclick = () => fetch('/redirect', {keepalive: true}).catch(() => {});
  document.querySelector('#terminal-fetch').onclick = () => {window.terminalTransport = 'fetch';};
  document.querySelector('#terminal-beacon').onclick = () => {window.terminalTransport = 'beacon';};
  for(const kind of ['image','style','cached-frame'])document.querySelector('button#terminal-'+kind).onclick=()=>{window.terminalTransport=kind;document.body.dataset.terminalKind=kind;};
  window.cachedTerminalFrame=document.createElement('iframe');window.cachedTerminalFrame.src='/late-image';
  addEventListener('pagehide', event => {
    localStorage.setItem('trusted-pagehide', String(event.isTrusted));
    localStorage.setItem('terminal', 'native-LS'); sessionStorage.setItem('terminal', 'native-SS');
    document.cookie = 'terminalScript=retained; Path=/; Secure; SameSite=None';
    if(window.terminalTransport==='fetch')void fetch('/late', {method:'POST',body:'terminal=fetch',keepalive:true}).catch(()=>{});
    if(window.terminalTransport==='beacon')navigator.sendBeacon('/late','terminal=beacon');
    if(window.terminalTransport==='image'){const image=new Image();image.src='/late-image';}
    if(window.terminalTransport==='style')document.styleSheets[0].disabled=true;
    if(window.terminalTransport==='cached-frame')document.body.append(window.cachedTerminalFrame);
  });
  if(location.pathname==='/nested-root'||location.pathname==='/nested-child'){
    const child=document.createElement('iframe');child.id='nested';
    child.src=location.pathname==='/nested-root'?'https://terminal-child.example.net/nested-child':'https://terminal.example.test/nested-leaf';
    document.body.append(child);
  }
  if(location.pathname.startsWith('/nested-')){
    addEventListener('pagehide',event=>{
      localStorage.setItem('nested-path',location.pathname);sessionStorage.setItem('nested-path',location.pathname);
      void fetch('/late',{method:'POST',body:'nested='+location.pathname,keepalive:true}).catch(()=>{});
    });
  }
  document.body.dataset.ready = 'yes';
}

async function viewer() {
  const {createCommittedNetworkOwner,createCommittedDOMFence} = await import('/committed-network.mjs');
  const {createStorageBridge} = await import('/storage-bridge.js');
  const codec = await import('/storage-transfer.js');
  let controller, frame, owner, storage, domFence, releaseResponse, releasePersistence, heldResponse, heldPersistence;
  const transport = {
    ready: true, async init() {}, connect() { throw Error('Fixture has no sockets'); },
    async request(url, method, body, headers) {
      const bytes=body==null?null:new Uint8Array(await new Response(body).arrayBuffer());
      const encoded=bytes===null?null:btoa(Array.from(bytes,value=>String.fromCharCode(value)).join(''));
      const response = await fetch('/transport', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({url: url.href, method, headers, body:encoded})});
      if (!response.ok) throw Error('Fixture upstream failed');
      const value = await response.json();
      if (url.pathname === '/late') { window.committedFixture.responseHeld = true; await heldResponse; }
      return {...value, body: Uint8Array.from(atob(value.body), c => c.charCodeAt(0)).buffer};
    }
  };
  await navigator.serviceWorker.register('/sw.js', {scope: '/'}); await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, {once: true}));
  window.committedFixture = {
    async launch(scope, url) {
      DOMBrowserCookieBridge.configure({scope});
      controller = new $scramjetController.Controller({serviceworker: navigator.serviceWorker.controller, transport});
      await controller.wait(); controller.cookieJar.clear(); await controller.persistCookies();
      owner = createCommittedNetworkOwner({scope, prefix: new URL(controller.prefix, location.href).href,
        applyCookies(payload) {
          if (payload.options?.cookieScope !== scope) throw Error('Cookie scope mismatch');
          controller.applyCookieSyncEntries(payload.cookies);
          const persisted = controller.persistCookies();
          void controller.propagateCookieSync(payload.cookies, payload.options).catch(() => {});
          return persisted;
        }});
      DOMBrowserCookieBridge.installCommittedOwner(scope, owner);
      storage = createStorageBridge(codec);
      storage.configure(controller, scope, {sessionStorageTransferVersion: 1, committedStorageTransferVersion: 1});
      const element = document.createElement('iframe'); element.id = 'page'; document.body.append(element);
      frame = controller.createFrame(element); frame.go(url);
    },
    async preflight(){return storage.assertTransferable(controller.cookieScope,controller.frames,{committedStorageTransferVersion:1});},
    arm() {
      heldResponse = new Promise(resolve => { releaseResponse = resolve; });
      heldPersistence = new Promise(resolve => { releasePersistence = resolve; });
      const persist = controller.persistCookies.bind(controller);
      controller.persistCookies = async () => {
        if (Object.values(JSON.parse(controller.cookieJar.dump())).some(cookie => cookie.name === 'late') && !this.persistenceReleased) {
          this.persistenceHeld = true; await heldPersistence;
        }
        return persist();
      };
      owner.beginTerminal();domFence=createCommittedDOMFence({frames:[frame],owner});
    },
    retire() {
      const element = frame.element;
      element.remove();
      if (element.isConnected) throw Error('Source iframe is still connected');
      domFence.settle();owner.retire(true); this.retired = true;
      this.finalTask = (async () => {
        await owner.drain({timeoutMs: 20000});
        await controller.persistCookies();
        const state = await storage.collectCommitted(controller.cookieScope, [element]);
        const cookies = JSON.parse(await DOMBrowserCookieBridge.readPersistedCookies(controller.cookieScope));
        this.finalDone = true; return {state, cookies, admissions: owner.snapshot()};
      })();
      this.finalTask.catch(error => { this.finalError = error.message; });
    },
    releaseResponse() { releaseResponse(); },
    releasePersistence() { this.persistenceReleased = true; releasePersistence(); },
    final() { return this.finalTask; },
    state() { return owner.snapshot(); },
    persisted() { return DOMBrowserCookieBridge.readPersistedCookies(controller.cookieScope); }
  };
  document.body.dataset.ready = 'yes';
}

async function fixture() {
  const seen = [], bodies = [], assets = new Map([
    ['/scramjet/scramjet.wasm', ['application/wasm', await readFile(new URL('node_modules/@mercuryworkshop/scramjet/dist/scramjet.wasm', directory))]],
    ['/sw.js', ['text/javascript', await readFile(new URL('sw.js', directory))]],
    ['/storage-transfer.js', ['text/javascript', await readFile(new URL('../../engine/storage-transfer.js', directory))]],
  ]);
  for (const name of ['committed-network.mjs', 'committed-transfer.mjs', 'storage-bridge.js']) assets.set('/' + name, ['text/javascript', await readFile(new URL(name, directory))]);
  for (const path of ['/scramjet/scramjet.js', ...['api', 'inject', 'sw'].map(kind => '/controller/controller.' + kind + '.js')]) {
    const file = path.startsWith('/scramjet/') ? 'node_modules/@mercuryworkshop/scramjet/dist/scramjet.js' : 'node_modules/@mercuryworkshop/scramjet-controller/dist/' + path.split('/').pop();
    let source = transformCookieAsset(path, await readFile(new URL(file, directory), 'utf8'));
    if (path === '/scramjet/scramjet.js') source = patchScramjetStorageSource(source);
    assets.set(path, ['text/javascript', source]);
  }
  const server = http.createServer((request, response) => void (async () => {
    if (request.url === '/') return response.writeHead(200, {'Content-Type': 'text/html'}).end('<!doctype html><script src="/scramjet/scramjet.js"></script><script src="/controller/controller.api.js"></script><script type="module">(' + viewer.toString() + ')().catch(error=>{document.body.dataset.failed="yes";document.body.textContent=error.message})</script>');
    if (request.url === '/transport' && request.method === 'POST') {
      let raw = ''; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw Error('Fixture budget'); }
      const input = JSON.parse(raw), url = new URL(input.url); seen.push(url.href); bodies.push({url:url.href,method:input.method,body:input.body==null?null:Buffer.from(input.body,'base64').toString('utf8')});
      if (![upstream,nestedUpstream].includes(url.origin) || !['GET','POST'].includes(input.method) || input.method==='POST'&&url.pathname!=='/late' || url.searchParams.has('$dba')) throw Error('Private admission escaped to upstream');
      let body, status = 200, headers = [['content-type', 'text/html; charset=utf-8']];
      if (url.pathname === '/redirect') { status = 302; body = ''; headers.push(['location', upstream + '/late']); }
      else if (url.pathname === '/late') { body = 'completed'; headers = [['content-type', 'text/plain'], ['set-cookie', 'late=retained; Secure; HttpOnly; SameSite=None; Path=/']]; }
      else if(url.pathname==='/late-image'){body='native-resource';headers=[['content-type','text/plain']];}
      else body = '<!doctype html><style id=fixture-sheet>body{color:rgb(1,2,3)}</style><button id="direct">direct</button><button id="redirect">redirect</button><button id="terminal-fetch">terminal fetch</button><button id="terminal-beacon">terminal beacon</button><button id="terminal-image">terminal image</button><button id="terminal-style">terminal style</button><button id="terminal-cached-frame">terminal cached frame</button><script>(' + website.toString() + ')()</script>';
      return response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({status, statusText: status === 302 ? 'Found' : 'OK', headers, body: Buffer.from(body).toString('base64')}));
    }
    if (request.url === '/favicon.ico') return response.writeHead(204).end();
    const asset = assets.get(request.url); if (asset) return response.writeHead(200, {'Content-Type': asset[0]}).end(asset[1]);
    response.writeHead(404).end();
  })().catch(error => { if (!response.headersSent) response.writeHead(500); response.end('Fixture failed: ' + error.message); }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return {url: 'http://127.0.0.1:' + server.address().port, seen, bodies, async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }};
}

for (const route of ['direct', 'redirect', 'terminal-fetch', 'terminal-beacon']) test('CST1 actual Local ' + route + ' response and terminal cookie survive iframe retirement', {timeout: 60000}, async () => {
  let server, browser, page; const diagnostics = [];
  try {
    server = await fixture();
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    page = await browser.newPage(); page.on('pageerror', error => diagnostics.push(error.message));
    await page.goto(server.url); await page.waitForFunction(() => document.body?.dataset.ready || document.body?.dataset.failed);
    assert.equal(await page.locator('body').getAttribute('data-failed'), null, await page.locator('body').textContent());
    await page.evaluate(url => committedFixture.launch(crypto.randomUUID(), url), upstream + '/root');
    const source = page.frameLocator('#page'); await source.locator('body[data-ready=yes]').waitFor();
    await page.evaluate(() => committedFixture.arm()); await source.locator('#' + route).click();
    if(!route.startsWith('terminal-'))await page.waitForFunction(() => committedFixture.responseHeld === true);
    await page.evaluate(() => committedFixture.retire());
    if(route.startsWith('terminal-'))await page.waitForFunction(() => committedFixture.responseHeld === true || committedFixture.finalError);
    assert.equal(await page.evaluate(() => committedFixture.finalError || ''), '', diagnostics.join('\n'));
    assert.equal(await page.locator('#page').count(), 0);
    assert.equal(await page.evaluate(() => committedFixture.finalDone === true), false);
    assert.equal(Object.values(JSON.parse(await page.evaluate(() => committedFixture.persisted()))).some(cookie => cookie.name === 'late'), false);
    await page.evaluate(() => committedFixture.releaseResponse()); await page.waitForFunction(() => committedFixture.persistenceHeld === true || committedFixture.finalError);
    assert.equal(await page.evaluate(() => committedFixture.finalError || ''), '', diagnostics.join('\n'));
    assert.equal(await page.evaluate(() => committedFixture.finalDone === true), false, 'parent must wait for actual durable cookie persistence');
    await page.evaluate(() => committedFixture.releasePersistence()); const final = await page.evaluate(() => committedFixture.final());
    const cookies = Object.values(final.cookies), late = cookies.find(cookie => cookie.name === 'late');
    assert.equal(late?.value, 'retained'); assert.equal(late?.httpOnly, true); assert.equal(late?.secure, true);
    assert.equal(cookies.find(cookie => cookie.name === 'terminalScript')?.value, 'retained');
    assert.equal(final.state.origins.find(value => value.origin === upstream)?.localStorage.find(value => value.name === 'terminal')?.value, 'native-LS');
    assert.equal(final.state.origins.find(value => value.origin === upstream)?.localStorage.find(value => value.name === 'trusted-pagehide')?.value, 'true', 'the actual native lifecycle event must authorize the terminal fixture');
    assert.equal(final.state.sessionStorage.origins.find(value => value.origin === upstream)?.entries.find(value => value.name === 'terminal')?.value, 'native-SS');
    assert.equal(final.admissions.uncovered.length, 0, JSON.stringify(final.admissions));
    assert.equal(server.seen.filter(value => new URL(value).pathname === '/late').length, 1, 'no replay of the held native request');
    assert.equal(server.seen.some(value => value.includes('$dba') || value.includes('%24dba')), false);
    if(route.startsWith('terminal-'))assert.deepEqual(server.bodies.filter(value=>new URL(value.url).pathname==='/late').map(({method,body})=>({method,body})),[{method:'POST',body:'terminal='+route.slice('terminal-'.length)}]);
    console.log(JSON.stringify({route, retired: true, cookieHttpOnly: late.httpOnly, terminalCookie: true, upstream: server.seen, admissions: final.admissions.admissions}));
  } catch (error) {
    if (page) diagnostics.push(JSON.stringify(await page.evaluate(() => ({state: globalThis.committedFixture?.state?.(), finalError: globalThis.committedFixture?.finalError})).catch(() => null)));
    error.message += '\n' + diagnostics.join('\n'); throw error;
  } finally { await browser?.close(); await server?.close(); }
});


test('CST1 nested cross-site A-B-A Local terminal storage and native requests remain accounted', {timeout:60000}, async()=>{
 let server,browser,page;const diagnostics=[];
 try{
  server=await fixture();browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  page=await browser.newPage();page.on('pageerror',error=>diagnostics.push(error.message));
  await page.goto(server.url);await page.waitForFunction(()=>document.body?.dataset.ready||document.body?.dataset.failed);
  assert.equal(await page.locator('body').getAttribute('data-failed'),null,await page.locator('body').textContent());
  await page.evaluate(url=>committedFixture.launch(crypto.randomUUID(),url),upstream+'/nested-root');
  const root=page.frameLocator('#page'),child=root.frameLocator('#nested'),leaf=child.frameLocator('#nested');
  await Promise.all([root.locator('body[data-ready=yes]').waitFor(),child.locator('body[data-ready=yes]').waitFor(),leaf.locator('body[data-ready=yes]').waitFor()]);
  assert.equal(await page.evaluate(()=>committedFixture.preflight()),true);
  await page.evaluate(()=>{committedFixture.arm();committedFixture.retire();});
  await page.waitForFunction(()=>committedFixture.state().admissions.filter(value=>value.kind==='fetch').length===3||committedFixture.finalError);
  assert.equal(await page.evaluate(()=>committedFixture.finalError||''),'',diagnostics.join('\n'));
  assert.equal(await page.evaluate(()=>committedFixture.finalDone===true),false);
  await page.evaluate(()=>committedFixture.releaseResponse());
  await page.waitForFunction(()=>committedFixture.persistenceHeld===true||committedFixture.finalError);
  assert.equal(await page.evaluate(()=>committedFixture.finalDone===true),false);
  await page.evaluate(()=>committedFixture.releasePersistence());
  const final=await page.evaluate(()=>committedFixture.final());
  const local=final.state.origins.map(value=>({origin:value.origin,partition:value.partition,path:value.localStorage.find(entry=>entry.name==='nested-path')?.value,trusted:value.localStorage.find(entry=>entry.name==='trusted-pagehide')?.value})).filter(value=>value.path);
  const session=final.state.sessionStorage.origins.map(value=>({origin:value.origin,partition:value.partition,path:value.entries.find(entry=>entry.name==='nested-path')?.value})).filter(value=>value.path);
  assert.deepEqual(local.map(value=>value.path).sort(),['/nested-child','/nested-leaf','/nested-root']);
  assert.deepEqual(session.map(value=>value.path).sort(),['/nested-child','/nested-leaf','/nested-root']);
  assert.ok(local.every(value=>value.trusted==='true'));
  assert.equal(local.find(value=>value.path==='/nested-root').partition,undefined);
  for(const path of ['/nested-child','/nested-leaf'])assert.deepEqual(local.find(value=>value.path===path).partition,{topLevelSite:'https://example.test',hasCrossSiteAncestor:true});
  assert.deepEqual(server.bodies.filter(value=>new URL(value.url).pathname==='/late').map(({method,body})=>({method,body})).sort((a,b)=>a.body.localeCompare(b.body)),['/nested-child','/nested-leaf','/nested-root'].map(path=>({method:'POST',body:'nested='+path})));
  assert.equal(final.admissions.uncovered.length,0,JSON.stringify(final.admissions));
  assert.ok(Object.values(final.cookies).some(cookie=>cookie.name==='late'&&cookie.httpOnly&&cookie.secure));
  console.log(JSON.stringify({route:'nested-A-B-A',retired:true,local,session,requests:server.bodies,admissions:final.admissions.admissions}));
 }catch(error){if(page)diagnostics.push(JSON.stringify(await page.evaluate(()=>({state:globalThis.committedFixture?.state?.(),finalError:globalThis.committedFixture?.finalError})).catch(()=>null)));error.message+='\n'+diagnostics.join('\n');throw error;}
 finally{await browser?.close();await server?.close();}
});


for(const kind of ['image','style','cached-frame'])test('CST1 terminal native '+kind+' producer synchronously retains pending state without relying on SW arrival', {timeout:60000},async()=>{
 let server,browser,page;const diagnostics=[];
 try{
  server=await fixture();browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,chromiumSandbox:true});
  page=await browser.newPage();page.on('pageerror',error=>diagnostics.push(error.message));
  await page.goto(server.url);await page.waitForFunction(()=>document.body?.dataset.ready||document.body?.dataset.failed);
  assert.equal(await page.locator('body').getAttribute('data-failed'),null,await page.locator('body').textContent());
  await page.evaluate(url=>committedFixture.launch(crypto.randomUUID(),url),upstream+'/root');
  const source=page.frameLocator('#page');await source.locator('body[data-ready=yes]').waitFor();
  await page.evaluate(()=>committedFixture.preflight());await source.locator('button#terminal-'+kind).click();
  assert.equal(await source.locator('body').getAttribute('data-terminal-kind'),kind,'the actual source handler must select the tested terminal producer');
  const state=await page.evaluate(()=>{committedFixture.arm();committedFixture.retire();return committedFixture.state();});
  assert.equal(state.retired,true);assert.ok(state.uncovered.length>0,JSON.stringify(state));
  await page.waitForFunction(()=>Boolean(committedFixture.finalError));
  assert.equal(await page.evaluate(()=>committedFixture.finalDone===true),false);
  assert.match(await page.evaluate(()=>committedFixture.finalError),/unresolved terminal outcome/);
  assert.equal(await page.locator('#page').count(),0);
  console.log(JSON.stringify({kind,pending:true,uncovered:state.uncovered,observedRequests:server.seen}));
 }catch(error){error.message+='\n'+diagnostics.join('\n');throw error;}
 finally{await browser?.close();await server?.close();}
});
