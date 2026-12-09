import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {patchScramjetStorageSource} from './storage-bridge.js';

const directory = new URL('.', import.meta.url);
const upstreamA = 'https://alpha.storage.test';
const upstreamB = 'https://beta.other.test';

function websiteScript() {
  const request = value => new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
  const completion = transaction => new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = transaction.onabort = () => reject(transaction.error || Error('Transaction aborted'));
  });
  async function run() {
    const seed = location.pathname.startsWith('/seed');
    const opening = indexedDB.open('db@with|separators', 3);
    if (seed) opening.onupgradeneeded = () => {
      const database = opening.result;
      const store = database.createObjectStore('records', {keyPath: 'id', autoIncrement: true});
      store.createIndex('by-tag', 'tags', {multiEntry: true});
      database.createObjectStore('empty-after-high', {autoIncrement: true});
      database.createObjectStore('exhausted', {autoIncrement: true});
    };
    const database = await request(opening);
    const summary = {origin: location.origin, databaseName: database.name, version: database.version};
    if (seed) {
      const buffer = new ArrayBuffer(16);
      new Uint8Array(buffer).set([0, 1, 2, 255, 17, 33]);
      const resizable = new ArrayBuffer(8, {maxByteLength: 16});
      const value = {
        id: 7, tags: ['red', 'green'], buffer,
        view: new Uint16Array(buffer, 2, 3), dataView: new DataView(buffer, 1, 8),
        resizable, tracking: new Uint8Array(resizable), fixed: new Uint8Array(resizable, 0, 8),
        blob: new Blob([new Uint8Array([0, 255, 7])], {type: 'application/octet-stream'}),
        file: new File(['native file'], 'name.txt', {type: 'text/plain', lastModified: 12345}),
        date: new Date('2020-01-02T03:04:05.000Z'), regexp: /native/gi,
        bigint: 9007199254740995n, map: new Map(), set: new Set(),
        negativeZero: -0, nan: NaN, infinity: Infinity, missing: undefined
      };
      value.self = value;
      value.map.set(value, 'cycle');
      value.set.add(value);
      Object.defineProperty(value, '__proto__', {value: {safe: true}, enumerable: true});
      const transaction = database.transaction(['records', 'empty-after-high', 'exhausted'], 'readwrite');
      const done = completion(transaction);
      transaction.objectStore('records').put(value);
      transaction.objectStore('records').put({id: 100000, retired: true});
      transaction.objectStore('records').delete(100000);
      transaction.objectStore('empty-after-high').put('retired', 9000);
      transaction.objectStore('empty-after-high').clear();
      transaction.objectStore('exhausted').put('retired', 9007199254740992);
      transaction.objectStore('exhausted').clear();
      await done;
      localStorage.setItem('origin', location.origin);
      localStorage.setItem('', 'empty key');
      localStorage.setItem('__proto__', 'literal proto key');
      localStorage.setItem('strange@|key', 'synthetic');
    } else {
      // These reads run in the first website script, before any application
      // writes. Restoration must already have completed when navigation begins.
      const transaction = database.transaction(['records', 'empty-after-high'], 'readwrite');
      const done = completion(transaction);
      const value = await request(transaction.objectStore('records').get(7));
      summary.nextKey = await request(transaction.objectStore('records').add({new: true}));
      summary.emptyNextKey = await request(transaction.objectStore('empty-after-high').add('new'));
      await done;
      summary.rich = {
        self: value.self === value, map: value.map.get(value), set: value.set.has(value),
        sharedView: value.view.buffer === value.buffer, sharedDataView: value.dataView.buffer === value.buffer,
        viewOffset: value.view.byteOffset, viewLength: value.view.length,
        dataViewOffset: value.dataView.byteOffset, dataViewLength: value.dataView.byteLength,
        bytes: [...new Uint8Array(value.buffer)], blob: [...new Uint8Array(await value.blob.arrayBuffer())],
        blobType: value.blob.type, file: await value.file.text(), fileName: value.file.name,
        fileModified: value.file.lastModified, date: value.date.toISOString(),
        regexp: value.regexp.source + '/' + value.regexp.flags, bigint: String(value.bigint),
        negativeZero: Object.is(value.negativeZero, -0), nan: Number.isNaN(value.nan),
        infinity: value.infinity === Infinity, ownMissing: Object.hasOwn(value, 'missing'),
        literalProto: Object.hasOwn(value, '__proto__') && value.__proto__.safe === true,
        ordinaryPrototype: Object.getPrototypeOf(value) === Object.prototype
      };
      value.resizable.resize(12);
      summary.rich.trackingLength = value.tracking.length;
      summary.rich.fixedLength = value.fixed.length;
      const exhausted = database.transaction('exhausted', 'readwrite');
      const exhaustedDone = completion(exhausted).catch(() => undefined);
      try { await request(exhausted.objectStore('exhausted').add('must fail')); summary.exhausted = false; }
      catch (error) { summary.exhausted = error.name === 'ConstraintError'; }
      await exhaustedDone;
      summary.storage = [...Array(localStorage.length)].map((_, index) => {
        const key = localStorage.key(index); return [key, localStorage.getItem(key)];
      }).sort(([a], [b]) => a.localeCompare(b));
    }
    const temporary = await request(indexedDB.open('temporary@db'));
    temporary.close();
    await request(indexedDB.deleteDatabase('temporary@db'));
    summary.databases = (await indexedDB.databases()).map(value => value.name).sort();
    database.close();
    document.querySelector('#done').textContent = JSON.stringify(summary);
    document.body.dataset.ready = 'yes';
  }
  run().catch(error => {
    document.querySelector('#done').textContent = error.name + ': ' + error.message;
    document.body.dataset.failed = 'yes';
  });
}

async function viewerClient() {
  const codec = await import('/storage-transfer.js');
  const {createStorageBridge} = await import('/storage-bridge.js');
  const bridge = createStorageBridge(codec);
  let controller, frame;
  const transport = {
    ready: true, async init() {},
    connect(_url, _protocols, _headers, _open, _message, _close, error) {
      queueMicrotask(() => error('WebSockets are not used in storage fixture')); return [() => {}, () => {}];
    },
    async request(url, method, _body, headers) {
      const response = await fetch('/transport', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({url: url.href, method, headers})
      });
      if (!response.ok) throw Error('Fixture transport failed');
      const value = await response.json();
      return {...value, body: Uint8Array.from(atob(value.body), character => character.charCodeAt(0)).buffer};
    }
  };
  await navigator.serviceWorker.register('/sw.js', {scope: '/'});
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, {once: true}));
  window.storageFixture = {
    bridge,
    async launch(scope, url) {
      globalThis.DOMBrowserCookieBridge.configure({scope});
      controller = new $scramjetController.Controller({serviceworker: navigator.serviceWorker.controller, transport});
      await controller.wait();
      bridge.configure(controller, scope);
      const element = document.createElement('iframe'); element.id = 'page'; document.body.append(element);
      frame = controller.createFrame(element);
      frame.go(url);
    },
    detach() {
      frame.element.remove(); controller.frames.splice(0); frame = undefined; controller = undefined;
    }
  };
  localStorage.setItem('unrelated-host-value', 'keep');
  document.body.dataset.ready = 'yes';
}

async function createFixture() {
  // Cookie owner supplies the same production ancestry transform. No fake
  // IndexedDB or synthetic Storage facade stands in for the browser here.
  const {transformCookieAsset: transformCookie} = await import('./cookie-compat.mjs');
  assert.equal(typeof transformCookie, 'function', 'production cookie asset transform must be available');
  const core = await readFile(new URL('node_modules/@mercuryworkshop/scramjet/dist/scramjet.js', directory), 'utf8');
  const patchedCore = process.env.DOM_STORAGE_UNPATCHED === '1' ? core : patchScramjetStorageSource(core);
  const assets = new Map([
    ['/scramjet/scramjet.js', ['text/javascript', await transformCookie('/scramjet/scramjet.js', patchedCore)]],
    ['/scramjet/scramjet.wasm', ['application/wasm', await readFile(new URL('node_modules/@mercuryworkshop/scramjet/dist/scramjet.wasm', directory))]],
    ['/storage-bridge.js', ['text/javascript', await readFile(new URL('storage-bridge.js', directory))]],
    ['/storage-transfer.js', ['text/javascript', await readFile(new URL('../../engine/storage-transfer.js', directory))]],
    ['/sw.js', ['text/javascript', await readFile(new URL('sw.js', directory))]]
  ]);
  for (const kind of ['api', 'sw', 'inject']) {
    const route = '/controller/controller.' + kind + '.js';
    const source = await readFile(new URL('node_modules/@mercuryworkshop/scramjet-controller/dist/controller.' + kind + '.js', directory), 'utf8');
    assets.set(route, ['text/javascript', await transformCookie(route, source)]);
  }
  const server = http.createServer((request, response) => void (async () => {
    if (request.url === '/') return response.writeHead(200, {'Content-Type': 'text/html'}).end(
      '<!doctype html><script src="/scramjet/scramjet.js"></script><script src="/controller/controller.api.js"></script><script type="module">(' + viewerClient.toString() + ')().catch(error=>{document.body.dataset.failed="yes";document.body.textContent=error.message})</script>');
    if (request.url === '/transport' && request.method === 'POST') {
      let raw = ''; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw Error('Fixture limit'); }
      const input = JSON.parse(raw), url = new URL(input.url);
      if (![upstreamA, upstreamB].includes(url.origin) || input.method !== 'GET') return response.writeHead(403).end();
      const html = '<!doctype html><meta charset="utf-8"><output id="done"></output>' +
        (url.origin === upstreamA ? '<iframe id="child" src="' + upstreamB + url.pathname + '"></iframe>' : '') +
        '<script>(' + websiteScript.toString() + ')()</script>';
      return response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
        status: 200, statusText: 'OK', headers: [['content-type', 'text/html; charset=utf-8']], body: Buffer.from(html).toString('base64')
      }));
    }
    const asset = assets.get(request.url);
    if (asset) return response.writeHead(200, {'Content-Type': asset[0]}).end(asset[1]);
    response.writeHead(404).end();
  })().catch(error => { if (!response.headersSent) response.writeHead(500); response.end('Fixture failed'); console.error(error); }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return {url: 'http://127.0.0.1:' + server.address().port, close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }};
}

async function ready(page) {
  await page.waitForFunction(() => document.body?.dataset.ready === 'yes' || document.body?.dataset.failed === 'yes');
  assert.equal(await page.locator('body').getAttribute('data-failed'), null, await page.locator('body').textContent());
}
async function result(page, child = false) {
  const frame = child ? page.frameLocator('#page').frameLocator('#child') : page.frameLocator('#page');
  await frame.locator('body[data-ready=yes],body[data-failed=yes]').waitFor({timeout: 20000});
  const value = await frame.locator('#done').textContent();
  assert.equal(await frame.locator('body').getAttribute('data-failed'), null, value);
  return JSON.parse(value);
}

test('real Scramjet storage restores rich IDB, counters and cross-origin scopes before first website script', {timeout: 90000}, async () => {
  let fixture, browser;
  try {
    fixture = await createFixture();
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    const page = await browser.newPage();
    await page.goto(fixture.url); await ready(page);
    const scopes = await page.evaluate(() => [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]);
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope: scopes[0], url: upstreamA + '/seed'});
    const initial = [await result(page), await result(page, true)];
    for (const value of initial) {
      assert.equal(value.databaseName, 'db@with|separators');
      assert.deepEqual(value.databases, ['db@with|separators'], 'website must not enumerate other sessions or controller DBs');
    }
    await page.evaluate(() => storageFixture.detach());
    const state = await page.evaluate(scope => storageFixture.bridge.collect(scope), scopes[0]);
    assert.equal(state.storageVersion, 2);
    assert.equal(state.origins.length, 2, 'active and participating cross-origin storage must both transfer');
    assert.deepEqual(state.origins.map(value => value.origin).sort(), [upstreamA, upstreamB]);
    assert.equal(state.origins.find(value => value.origin === upstreamA).partition, undefined);
    assert.deepEqual(state.origins.find(value => value.origin === upstreamB).partition, {topLevelSite: 'https://storage.test', hasCrossSiteAncestor: true});
    await page.evaluate(({scope, state}) => storageFixture.bridge.restore(scope, state), {scope: scopes[1], state});
    const restored = await page.evaluate(scope => storageFixture.bridge.collect(scope), scopes[1]);
    assert.deepEqual(restored, state, 'native graph and next-key readback must match before source closure');
    // Corrupt input must fail validation before it can clear an existing scope.
    await page.evaluate(async ({scope, state}) => {
      const invalid = structuredClone(state); invalid.origins[0].indexedDB[0].version = -1;
      let failed = false; try { await storageFixture.bridge.restore(scope, invalid); } catch { failed = true; }
      if (!failed) throw Error('Invalid payload accepted');
    }, {scope: scopes[0], state});
    assert.deepEqual(await page.evaluate(scope => storageFixture.bridge.collect(scope), scopes[0]), state);
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope: scopes[1], url: upstreamA + '/read'});
    const after = [await result(page), await result(page, true)];
    for (const value of after) {
      assert.equal(value.nextKey, 100001); assert.equal(value.emptyNextKey, 9001); assert.equal(value.exhausted, true);
      assert.deepEqual(value.databases, ['db@with|separators']);
      assert.deepEqual(value.rich, {
        self: true, map: 'cycle', set: true, sharedView: true, sharedDataView: true,
        viewOffset: 2, viewLength: 3, dataViewOffset: 1, dataViewLength: 8,
        bytes: [0, 1, 2, 255, 17, 33, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        blob: [0, 255, 7], blobType: 'application/octet-stream', file: 'native file', fileName: 'name.txt', fileModified: 12345,
        date: '2020-01-02T03:04:05.000Z', regexp: 'native/gi', bigint: '9007199254740995',
        negativeZero: true, nan: true, infinity: true, ownMissing: true, literalProto: true, ordinaryPrototype: true,
        trackingLength: 12, fixedLength: 8
      });
      assert.deepEqual(Object.fromEntries(value.storage), Object.fromEntries([['', 'empty key'], ['__proto__', 'literal proto key'], ['origin', value.origin], ['strange@|key', 'synthetic']]));
    }
    await page.evaluate(() => storageFixture.detach());
    await page.evaluate(scope => storageFixture.bridge.clear(scope), scopes[1]);
    assert.deepEqual(await page.evaluate(scope => storageFixture.bridge.collect(scope), scopes[1]), {storageVersion: 2, origins: []});
    assert.deepEqual(await page.evaluate(scope => storageFixture.bridge.collect(scope), scopes[0]), state, 'clearing returned scope cannot change the prior local session');
    assert.equal(await page.evaluate(() => localStorage.getItem('unrelated-host-value')), 'keep');
    await page.evaluate(scope => storageFixture.bridge.clear(scope), scopes[0]);
  } finally { await browser?.close(); await fixture?.close(); }
});

test('Scramjet storage transform is guarded against repeat and unknown assets', async () => {
  const source = await readFile(new URL('node_modules/@mercuryworkshop/scramjet/dist/scramjet.js', directory), 'utf8');
  const patched = patchScramjetStorageSource(source);
  assert.throws(() => patchScramjetStorageSource(patched), /already patched/);
  assert.throws(() => patchScramjetStorageSource('unrelated source'), /Unsupported/);
});

async function withNativeCodec(run) {
  const assets = new Map([
    ['/storage-transfer.js', await readFile(new URL('../../engine/storage-transfer.js', directory))],
    ['/storage-bridge.js', await readFile(new URL('storage-bridge.js', directory))]
  ]);
  const server = http.createServer((request, response) => {
    if (request.url === '/') return response.writeHead(200, {'Content-Type': 'text/html'}).end('<!doctype html><title>Native storage fixture</title>');
    const asset = assets.get(request.url);
    if (asset) return response.writeHead(200, {'Content-Type': 'text/javascript'}).end(asset);
    response.writeHead(404).end();
  });
  let browser;
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.evaluate(async () => {
      globalThis.fixtureCodec = await import('/storage-transfer.js');
      globalThis.fixtureBridge = (await import('/storage-bridge.js')).createStorageBridge(fixtureCodec);
    });
    await run(page);
  } finally {
    await browser?.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
}

async function rejectInvalidNativeImport(kind) {
  await withNativeCodec(async page => {
    const result = await page.evaluate(async kind => {
      const request = pending => new Promise((resolve, reject) => {
        pending.onsuccess = () => resolve(pending.result); pending.onerror = () => reject(pending.error);
      });
      const opening = indexedDB.open('inline-source', 1);
      opening.onupgradeneeded = () => {
        const store = opening.result.createObjectStore('records', {keyPath: 'id'});
        store.createIndex('by-retained', 'retained');
        store.add({id: 1, retained: 'yes'});
      };
      const database = await request(opening); database.close();
      localStorage.setItem('sentinel', 'unchanged');
      const state = await fixtureCodec.collectStorage();
      const scope = crypto.randomUUID();
      const transfer = {storageVersion: 2, origins: [{origin: 'https://storage.example', localStorage: state.localStorage, indexedDB: state.indexedDB}]};
      await fixtureBridge.restore(scope, transfer);
      const before = await fixtureBridge.collect(scope);
      const invalid = structuredClone(transfer);
      const store = invalid.origins[0].indexedDB[0].stores[0];
      if (kind === 'compound') store.indexes[0].keyPath = [];
      else store.records[0].keyGraph = await fixtureCodec.encodeValue(2);
      invalid.origins[0].localStorage[0].value = 'would overwrite the destination';
      let validationRejected = false, restoreRejected = false;
      try { fixtureCodec.validateStorage({storageVersion: 2, ...invalid.origins[0]}); } catch { validationRejected = true; }
      try { await fixtureBridge.restore(scope, invalid); } catch { restoreRejected = true; }
      const after = await fixtureBridge.collect(scope);
      await fixtureBridge.clear(scope);
      return {validationRejected, restoreRejected, before, after};
    }, kind);
    const message = (kind === 'compound' ? 'native-invalid empty compound keyPath' : 'inline keyGraph/valueGraph mismatch') +
      ' must fail pure prevalidation; ' + JSON.stringify({validationRejected: result.validationRejected, restoreRejected: result.restoreRejected, destinationUnchanged: JSON.stringify(result.before) === JSON.stringify(result.after)});
    assert.equal(result.validationRejected, true, message);
    assert.equal(result.restoreRejected, true, 'invalid native storage state must fail before destination clearing');
    assert.deepEqual(result.after, result.before, 'failed prevalidation must retain every original destination record and localStorage value');
  });
}

test('native invalid compound key path is rejected before clearing the existing destination scope', {timeout: 30000}, async () => {
  await rejectInvalidNativeImport('compound');
});

test('native inline-key mismatch is rejected before clearing the existing destination scope', {timeout: 30000}, async () => {
  await rejectInvalidNativeImport('inline');
});
