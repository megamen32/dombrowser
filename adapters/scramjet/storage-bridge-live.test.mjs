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

async function viewerClient({workerVersion, sessionStorageTransferVersion} = {}) {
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
  const workerURL = workerVersion ? '/sw.js?v=' + workerVersion : '/sw.js';
  await navigator.serviceWorker.register(workerURL, {scope: '/'});
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, {once: true}));
  async function prepare(scope) {
    globalThis.DOMBrowserCookieBridge.configure({scope});
    controller = new $scramjetController.Controller({serviceworker: navigator.serviceWorker.controller, transport});
    await controller.wait();
    bridge.configure(controller, scope, {
      ...(workerVersion ? {infrastructureWorkerURL: workerURL} : {}),
      ...(sessionStorageTransferVersion === undefined ? {} : {sessionStorageTransferVersion})
    });
  }
  function open(url) {
    const element = document.createElement('iframe'); element.id = 'page'; document.body.append(element);
    frame = controller.createFrame(element);
    frame.go(url);
  }
  window.storageFixture = {
    bridge, prepare, open, get controller() { return controller; },
    async launch(scope, url) { await prepare(scope); open(url); },
    detach() {
      frame.element.remove(); controller.frames.splice(0); frame = undefined; controller = undefined;
    }
  };
  localStorage.setItem('unrelated-host-value', 'keep');
  document.body.dataset.ready = 'yes';
}

async function createFixture({workerVersion, sessionStorageTransferVersion} = {}) {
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
    ['/committed-transfer.mjs', ['text/javascript', await readFile(new URL('committed-transfer.mjs', directory))]],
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
      '<!doctype html><script src="/scramjet/scramjet.js"></script><script src="/controller/controller.api.js"></script><script type="module">(' + viewerClient.toString() + ')(' + JSON.stringify({workerVersion, sessionStorageTransferVersion}) + ').catch(error=>{document.body.dataset.failed="yes";document.body.textContent=error.message})</script>');
    if (request.url === '/transport' && request.method === 'POST') {
      let raw = ''; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw Error('Fixture limit'); }
      const input = JSON.parse(raw), url = new URL(input.url);
      if (![upstreamA, upstreamB].includes(url.origin) || input.method !== 'GET') return response.writeHead(403).end();
      if (url.pathname === '/activity-worker.js') return response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({status:200,statusText:'OK',headers:[['content-type','text/javascript']],body:Buffer.from('self.onmessage=()=>{};').toString('base64')}));
      const html = '<!doctype html><meta charset="utf-8"><output id="done"></output>' +
        (url.origin === upstreamA ? '<iframe id="child" src="' + upstreamB + url.pathname + '"></iframe>' : '') +
        '<script>(' + websiteScript.toString() + ')()</script>';
      return response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
        status: 200, statusText: 'OK', headers: [['content-type', 'text/html; charset=utf-8']], body: Buffer.from(html).toString('base64')
      }));
    }
    if (request.url === '/guest-worker.js') return response.writeHead(200, {'Content-Type': 'text/javascript'}).end('self.addEventListener("install",()=>self.skipWaiting());');
    const asset = assets.get(new URL(request.url, 'http://fixture.local').pathname);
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
    ['/storage-bridge.js', await readFile(new URL('storage-bridge.js', directory))],
    ['/committed-transfer.mjs', await readFile(new URL('committed-transfer.mjs', directory))]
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

test('native File lastModifiedDate and lastModified inline keys survive a scoped roundtrip', {timeout: 30000}, async () => {
  await withNativeCodec(async page => {
    const result = await page.evaluate(async () => {
      const request = pending => new Promise((resolve, reject) => {
        pending.onsuccess = () => resolve(pending.result); pending.onerror = () => reject(pending.error);
      });
      const timestamp = 1234567890123;
      const file = new File(['native file key'], 'file.txt', {type: 'text/plain', lastModified: timestamp});
      const opening = indexedDB.open('file-key-source', 1);
      opening.onupgradeneeded = () => {
        for (const keyPath of ['lastModifiedDate', 'lastModified'])
          opening.result.createObjectStore(keyPath, {keyPath}).add(file);
      };
      const original = await request(opening);
      const transaction = original.transaction(['lastModifiedDate', 'lastModified']);
      const nativeKeys = await Promise.all(['lastModifiedDate', 'lastModified'].map(name => request(transaction.objectStore(name).getAllKeys())));
      original.close();
      if (!(nativeKeys[0][0] instanceof Date) || nativeKeys[0][0].getTime() !== timestamp || nativeKeys[1][0] !== timestamp)
        throw Error('Native File key-path baseline differs');
      const state = await fixtureCodec.collectStorage();
      const scope = crypto.randomUUID();
      const transfer = {storageVersion: 2, origins: [{origin: 'https://file.storage.test', localStorage: state.localStorage, indexedDB: state.indexedDB}]};
      await fixtureBridge.restore(scope, transfer);
      const after = await fixtureBridge.collect(scope);
      const physical = (await indexedDB.databases()).find(value => value.name.startsWith('__dombrowser_storage_v2__|' + scope + '|'));
      const restored = await request(indexedDB.open(physical.name));
      const reading = restored.transaction(['lastModifiedDate', 'lastModified']);
      const records = await Promise.all(['lastModifiedDate', 'lastModified'].map((name, i) => request(reading.objectStore(name).get(nativeKeys[i][0]))));
      restored.close();
      const contents = await Promise.all(records.map(value => value.text()));
      await fixtureBridge.clear(scope);
      await request(indexedDB.deleteDatabase('file-key-source'));
      return {nativeDate: nativeKeys[0][0].getTime(), nativeNumber: nativeKeys[1][0], contents, transfer, after};
    });
    assert.equal(result.nativeDate, 1234567890123);
    assert.equal(result.nativeNumber, 1234567890123);
    assert.deepEqual(result.contents, ['native file key', 'native file key']);
    assert.deepEqual(result.after, result.transfer);
  });
});

test('native blocked scope retirement attempts every database and localStorage while restore refuses writes', {timeout: 30000}, async () => {
  await withNativeCodec(async page => {
    const result = await page.evaluate(async () => {
      const request = pending => new Promise((resolve, reject) => {
        pending.onsuccess = () => resolve(pending.result); pending.onerror = () => reject(pending.error);
      });
      const codec = fixtureCodec, {createStorageBridge} = await import('/storage-bridge.js');
      const deletes = [], writes = [];
      const factory = {
        async databases() { return (await indexedDB.databases()).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0); },
        open(...args) { return indexedDB.open(...args); },
        deleteDatabase(name) { deletes.push(name); return indexedDB.deleteDatabase(name); }
      };
      const storage = {
        get length() { return localStorage.length; }, key(index) { return localStorage.key(index); },
        getItem(name) { return localStorage.getItem(name); },
        setItem(name, value) { writes.push(name); localStorage.setItem(name, value); },
        removeItem(name) { localStorage.removeItem(name); }, clear() { localStorage.clear(); }
      };
      const bridge = createStorageBridge(codec, {indexedDB: factory, localStorage: storage});
      const graph = await codec.encodeValue('retained');
      const state = {storageVersion: 2, origins: [{origin: 'https://blocked.storage.test',
        localStorage: [{name: 'sentinel', value: 'old'}], indexedDB: ['a-blocked', 'b-independent'].map(name => ({name, version: 1,
          stores: [{name: 'records', keyPath: null, autoIncrement: false, indexes: [], records: [{keyGraph: {version: 2, root: 1, nodes: []}, valueGraph: graph}]}]}))}]};
      const survivor = crypto.randomUUID(); await bridge.restore(survivor, state);
      const results = [];
      try {
        for (const operation of ['clear', 'restore']) {
          const scope = crypto.randomUUID(), prefix = '__dombrowser_storage_v2__|' + scope + '|';
          await bridge.restore(scope, state);
          const names = (await factory.databases()).filter(db => db.name.startsWith(prefix)).map(db => db.name);
          const held = await request(indexedDB.open(names[0]));
          try {
            deletes.splice(0); writes.splice(0);
            const replacement = structuredClone(state);
            replacement.origins[0].indexedDB[0].name = 'replacement';
            replacement.origins[0].localStorage[0].value = 'new';
            let rejected = false;
            try { await (operation === 'clear' ? bridge.clear(scope) : bridge.restore(scope, replacement)); }
            catch { rejected = true; }
            const remaining = (await indexedDB.databases()).filter(db => db.name.startsWith(prefix)).map(db => db.name);
            const localKeys = Array.from({length: localStorage.length}, (_, i) => localStorage.key(i)).filter(name => name.startsWith(prefix));
            const retained = await request(held.transaction('records').objectStore('records').get(1));
            results.push({operation, rejected, deletedAll: names.every(name => deletes.includes(name)),
              remainingOnlyHeld: remaining.length === 1 && remaining[0] === names[0], localKeys: localKeys.length,
              writes: writes.length, retained, survivorIntact: JSON.stringify(await bridge.collect(survivor)) === JSON.stringify(state)});
          } finally { held.close(); await bridge.clear(scope); }
        }
      } finally { await bridge.clear(survivor); }
      return results;
    });
    for (const value of result) {
      assert.equal(value.rejected, true, value.operation + ': blocked cleanup must remain retryable');
      assert.equal(value.deletedAll, true, value.operation + ': every independent database deletion must be attempted');
      assert.equal(value.remainingOnlyHeld, true, value.operation + ': only the genuinely blocked database may remain');
      assert.equal(value.localKeys, 0, value.operation + ': localStorage must be retired despite blocked IDB');
      assert.equal(value.writes, 0, value.operation + ': a failed clear must never be followed by restore writes');
      assert.equal(value.retained, 'retained');
      assert.equal(value.survivorIntact, true);
    }
  });
});

test('local activity sealing detects supported writes and native transactions before ownership ACK', {timeout: 90000}, async t => {
  let fixture, browser;
  try {
    fixture = await createFixture();
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    const page = await browser.newPage();
    await page.goto(fixture.url); await ready(page);
    const scope = await page.evaluate(() => crypto.randomUUID());
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope, url: upstreamA + '/seed'});
    await result(page); await result(page, true);
    assert.equal(await page.evaluate(() => typeof storageFixture.bridge.activity), 'function');
    const activity = () => page.evaluate(scope => storageFixture.bridge.activity(scope), scope);
    const guarded = () => page.evaluate(async scope => {
      try { await storageFixture.bridge.assertTransferable(scope, storageFixture.controller.frames); return {ok: true}; }
      catch (error) { return {ok: false, code: error.code, reason: error.reason}; }
    }, scope);
    await t.test('parent capture and cookie readback do not change the guest epoch', async () => {
      await page.evaluate(() => DOMBrowserCookieBridge.flush(storageFixture.controller));
      const before = await activity(); assert.equal(before.pending, 0); assert.equal(before.untracked, 0);
      await page.evaluate(async scope => {
        await storageFixture.controller.persistCookies();
        await DOMBrowserCookieBridge.readPersistedCookies(scope);
        await storageFixture.bridge.collect(scope);
      }, scope);
      assert.deepEqual(await activity(), before);
      assert.deepEqual(await guarded(), {ok: true});
    });
    await t.test('accepted document.cookie increments epoch and pending before its RPC can finish', async () => {
      const pair = await page.evaluate(scope => {
        const before = storageFixture.bridge.activity(scope);
        document.querySelector('#page').contentDocument.cookie = 'activity=synthetic; Secure; SameSite=None; Path=/';
        return {before, after: storageFixture.bridge.activity(scope)};
      }, scope);
      assert.ok(pair.after.epoch > pair.before.epoch);
      assert.ok(pair.after.pending > 0, 'cookie RPC is pending in the same JavaScript task');
      await page.evaluate(() => DOMBrowserCookieBridge.flush(storageFixture.controller));
      assert.equal((await activity()).pending, 0);
    });
    await t.test('main-thread timer writes invalidate a stamp across asynchronous collection', async () => {
      const observed = await page.evaluate(async scope => {
        const win = document.querySelector('#page').contentWindow, before = storageFixture.bridge.activity(scope);
        let collecting = true, during = false;
        const timer = new Promise(resolve => win.setTimeout(() => {
          during = collecting; win.localStorage.setItem('late-supported-write', 'retained'); resolve();
        }, 0));
        await storageFixture.bridge.collect(scope); collecting = false; await timer;
        return {before, after: storageFixture.bridge.activity(scope), during,
          retained: win.localStorage.getItem('late-supported-write'), attached: document.querySelector('#page').isConnected};
      }, scope);
      assert.equal(observed.during, true);
      assert.ok(observed.after.epoch > observed.before.epoch);
      assert.equal(observed.after.pending, 0); assert.equal(observed.retained, 'retained'); assert.equal(observed.attached, true);
    });
    await t.test('a native write transaction is pending before callbacks and remains protected until completion', async () => {
      const started = await page.evaluate(async scope => {
        const win = document.querySelector('#page').contentWindow;
        const opening = win.indexedDB.open('db@with|separators', 3);
        const database = await new Promise((resolve, reject) => {
          opening.onsuccess = () => resolve(opening.result); opening.onerror = () => reject(opening.error);
        });
        const before = storageFixture.bridge.activity(scope);
        const tx = database.transaction('records', 'readwrite');
        let callbacks = 0, release = false;
        window.finishActivityWrite = () => { release = true; };
        window.activityWriteDone = new Promise((resolve, reject) => {
          tx.addEventListener('complete', () => { database.close(); resolve(); }, {once: true});
          tx.addEventListener('abort', () => { database.close(); reject(tx.error); }, {once: true});
        });
        const keepAlive = () => {
          const read = tx.objectStore('records').get(7);
          read.onsuccess = () => { callbacks++; if (!release) keepAlive(); };
        };
        tx.objectStore('records').put({id: 4242, value: 'later native commit'});
        keepAlive();
        return {before, started: storageFixture.bridge.activity(scope), callbacks};
      }, scope);
      assert.equal(started.callbacks, 0, 'no transaction request callback ran before the stamp');
      assert.ok(started.started.pending > 0);
      assert.ok(started.started.epoch > started.before.epoch);
      const refused = await guarded();
      assert.equal(refused.code, 'unsupported_runtime_state'); assert.equal(refused.reason, 'pending storage write');
      await page.evaluate(async () => { finishActivityWrite(); await activityWriteDone; });
      const finished = await activity();
      assert.equal(finished.pending, 0); assert.ok(finished.epoch > started.started.epoch);
      assert.deepEqual(await guarded(), {ok: true});
    });
    await t.test('native guest registrations are refused while the infrastructure worker remains allowed', async () => {
      assert.deepEqual(await guarded(), {ok: true});
      const guestApi = await page.evaluate(() => typeof document.querySelector('#page').contentWindow.navigator.serviceWorker);
      assert.equal(guestApi, 'undefined', 'pinned Scramjet disables guest serviceWorker API before website code');
      await page.evaluate(async () => { window.guestRegistration = await navigator.serviceWorker.register('/guest-worker.js', {scope: '/guest/'}); });
      const refused = await guarded();
      assert.equal(refused.code, 'unsupported_runtime_state'); assert.equal(refused.reason, 'background worker');
      assert.equal(await page.evaluate(() => document.querySelector('#page').isConnected), true);
      await page.evaluate(() => guestRegistration.unregister());
      assert.deepEqual(await guarded(), {ok: true});
    });
    await t.test('a worker created by a nested source retains an untracked activity marker', async () => {
      const observed = await page.evaluate(async scope => {
        const parentFrame = document.querySelector('#page'), nested = parentFrame.contentDocument.querySelector('#child');
        const worker = new nested.contentWindow.Worker('https://beta.other.test/activity-worker.js');
        window.activityWorker = worker;
        const stamp = storageFixture.bridge.activity(scope);
        worker.terminate();
        return {stamp, nestedAttached: nested.isConnected, parentAttached: parentFrame.isConnected};
      }, scope);
      assert.ok(observed.stamp.untracked > 0);
      assert.equal(observed.nestedAttached, true); assert.equal(observed.parentAttached, true);
      const refused = await guarded();
      assert.equal(refused.code, 'unsupported_runtime_state'); assert.equal(refused.reason, 'background worker');
    });

    await t.test('shared worker construction is recorded before guest code can run', async () => {
      const pair = await page.evaluate(scope => {
        const win = document.querySelector('#page').contentWindow, before = storageFixture.bridge.activity(scope);
        const worker = new win.SharedWorker('https://alpha.storage.test/activity-worker.js', 'activity-probe');
        worker.port.close();
        return {before, after: storageFixture.bridge.activity(scope)};
      }, scope);
      assert.ok(pair.after.untracked > pair.before.untracked);
    });
    await t.test('popup construction marks source activity outside the tracked frame set', async () => {
      const popupEvent = page.waitForEvent('popup', {timeout: 10000});
      const pair = await page.evaluate(scope => {
        const win = document.querySelector('#page').contentWindow, before = storageFixture.bridge.activity(scope);
        let initializationError;
        try { win.open('about:blank', 'activity-probe'); }
        catch (error) { initializationError = error.message; }
        return {before, after: storageFixture.bridge.activity(scope), initializationError, attached: document.querySelector('#page').isConnected};
      }, scope);
      const popup = await popupEvent;
      await popup.close();
      // Even if upstream initialization of the new blank realm fails, a real
      // native popup was opened and must be represented in source safety.
      if (pair.initializationError) assert.match(pair.initializationError, /Storage partition context is unavailable/);
      assert.ok(pair.after.untracked > pair.before.untracked);
      assert.equal(pair.attached, true);
    });

    await t.test('cache operations are recorded synchronously before their native promises settle', async () => {
      const pairs = await page.evaluate(async scope => {
        const win = document.querySelector('#page').contentWindow, pairs = [];
        const record = (label, operation) => {
          const before = storageFixture.bridge.activity(scope), result = operation();
          pairs.push({label, before, after: storageFixture.bridge.activity(scope)});
          return result;
        };
        const cache = await record('open', () => win.caches.open('activity-cache'));
        await record('put', () => cache.put('https://alpha.storage.test/kept', new win.Response('kept')));
        await record('entry delete', () => cache.delete('https://alpha.storage.test/kept'));
        await record('cache delete', () => win.caches.delete('activity-cache'));
        return pairs;
      }, scope);
      for (const pair of pairs) assert.ok(pair.after.untracked > pair.before.untracked, pair.label);
    });
  } finally { await browser?.close(); await fixture?.close(); }
});


test('native source latch survives a viewer reload while its independent popup remains open', {timeout: 90000}, async () => {
  let fixture, browser, popup;
  try {
    fixture = await createFixture({workerVersion: 'a'.repeat(64)});
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    const context = await browser.newContext(), page = await context.newPage();
    await page.goto(fixture.url); await ready(page);
    const scope = await page.evaluate(() => crypto.randomUUID());
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope, url: upstreamA + '/seed'});
    await result(page); await result(page, true);
    assert.equal(await page.evaluate(async scope => {
      await DOMBrowserCookieBridge.flush(storageFixture.controller);
      return storageFixture.bridge.assertTransferable(scope, storageFixture.controller.frames);
    }, scope), true, 'the exact configured versioned infrastructure worker must be accepted');
    const popupEvent = page.waitForEvent('popup', {timeout: 10000});
    await page.evaluate(() => {
      try { document.querySelector('#page').contentWindow.open('about:blank', 'persistent-activity-popup'); }
      catch (error) { if (!/Storage partition context is unavailable/.test(error.message)) throw error; }
    });
    popup = await popupEvent;
    assert.equal(popup.isClosed(), false);
    assert.ok((await page.evaluate(scope => storageFixture.bridge.activity(scope), scope)).untracked > 0);
    await page.reload(); await ready(page);
    assert.equal(popup.isClosed(), false, 'native popup survives destruction of its original owner document');
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope, url: upstreamA + '/read'});
    await result(page); await result(page, true);
    const refused = await page.evaluate(async scope => {
      const stamp = storageFixture.bridge.activity(scope);
      try { await storageFixture.bridge.assertTransferable(scope, storageFixture.controller.frames); return {ok: true, stamp}; }
      catch (error) { return {ok: false, stamp, reason: error.reason, attached: document.querySelector('#page').isConnected}; }
    }, scope);
    assert.equal(refused.ok, false); assert.ok(refused.stamp.untracked > 0);
    assert.equal(refused.reason, 'background worker'); assert.equal(refused.attached, true);
  } finally { await popup?.close(); await browser?.close(); await fixture?.close(); }
});

test('native latch write failure stops popup and cache work before they can escape the source', {timeout: 90000}, async () => {
  let fixture, browser;
  try {
    fixture = await createFixture();
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    const context = await browser.newContext(), page = await context.newPage();
    await page.goto(fixture.url); await ready(page);
    const scope = await page.evaluate(() => crypto.randomUUID());
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope, url: upstreamA + '/seed'});
    await result(page); await result(page, true);
    const beforePages = context.pages().length;
    const failures = await page.evaluate(scope => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === '__dombrowser_storage_v2__|' + scope + '|$untracked') throw new DOMException('synthetic native quota', 'QuotaExceededError');
        return Reflect.apply(original, this, [key, value]);
      };
      try {
        const win = document.querySelector('#page').contentWindow, failures = [];
        for (const [label, operation] of [
          ['popup', () => win.open('about:blank', 'must-not-open')],
          ['cache', () => win.caches.open('must-not-open')]
        ]) {
          try { operation(); failures.push({label, started: true}); }
          catch (error) { failures.push({label, started: false, name: error.name}); }
        }
        return failures;
      } finally { Storage.prototype.setItem = original; }
    }, scope);
    assert.deepEqual(failures, [
      {label: 'popup', started: false, name: 'QuotaExceededError'},
      {label: 'cache', started: false, name: 'QuotaExceededError'}
    ]);
    assert.equal(context.pages().length, beforePages);
    assert.equal(await page.evaluate(async () => (await caches.keys()).some(key => key.includes('must-not-open'))), false);
    assert.equal(await page.evaluate(() => document.querySelector('#page').isConnected), true);
  } finally { await browser?.close(); await fixture?.close(); }
});


test('native rejected cookie RPC retains the accepted guest value and refuses later capture', {timeout: 90000}, async () => {
  let fixture, browser;
  try {
    fixture = await createFixture();
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    const page = await browser.newPage();
    await page.goto(fixture.url); await ready(page);
    const scope = await page.evaluate(() => crypto.randomUUID());
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope, url: upstreamA + '/seed'});
    await result(page); await result(page, true);
    await page.evaluate(() => {
      storageFixture.controller.loadSavedCookies = async () => { throw new Error('forced pre-controller cookie RPC failure'); };
      document.querySelector('#page').contentDocument.cookie = 'not-committed=only-in-guest; Path=/; Secure';
    });
    await page.waitForFunction(scope => {
      const activity = storageFixture.bridge.activity(scope);
      return activity.pending === 0 && activity.untracked > 0;
    }, scope);
    const state = await page.evaluate(async scope => {
      let refusal;
      try { await storageFixture.bridge.assertTransferable(scope, storageFixture.controller.frames); }
      catch (error) { refusal = {code: error.code, reason: error.reason}; }
      return {refusal, guest: document.querySelector('#page').contentDocument.cookie,
        controller: storageFixture.controller.cookieJar.dump(), attached: document.querySelector('#page').isConnected};
    }, scope);
    assert.equal(state.refusal?.code, 'unsupported_runtime_state');
    assert.match(state.guest, /not-committed=only-in-guest/);
    assert.equal(state.controller.includes('only-in-guest'), false, 'the forced RPC failure actually preceded controller application');
    assert.equal(state.attached, true);
  } finally { await browser?.close(); await fixture?.close(); }
});


test('native teardown handlers refuse transfer without suppressing their callbacks', {timeout: 90000}, async () => {
  let fixture, browser;
  try {
    fixture = await createFixture();
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    const page = await browser.newPage();
    await page.goto(fixture.url); await ready(page);
    const scope = await page.evaluate(() => crypto.randomUUID());
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope, url: upstreamA + '/seed'});
    await result(page); await result(page, true);
    const guarded = () => page.evaluate(async scope => {
      try { await storageFixture.bridge.assertTransferable(scope, storageFixture.controller.frames); return {ok: true}; }
      catch (error) { return {ok: false, code: error.code, reason: error.reason}; }
    }, scope);
    assert.deepEqual(await guarded(), {ok: true});
    const visibility = await page.evaluate(scope => {
      const win = document.querySelector('#page').contentWindow, bridge = win.DOMBrowserCookieBridge;
      const before = bridge.lifecycleState(scope), nativeHidden = before.nativeHidden;
      Object.defineProperty(win.document, 'hidden', {get: () => !nativeHidden, configurable: true});
      try { return {before, spoofedProperty: win.document.hidden, after: bridge.lifecycleState(scope)}; }
      finally { delete win.document.hidden; }
    }, scope);
    assert.deepEqual(visibility.before.types, []);
    assert.equal(typeof visibility.before.nativeHidden, 'boolean');
    assert.equal(visibility.spoofedProperty, !visibility.before.nativeHidden);
    assert.deepEqual(visibility.after, visibility.before, 'website shadowing cannot forge native visibility metadata');
    for (const type of ['pagehide', 'unload', 'beforeunload', 'visibilitychange']) {
      await page.evaluate(type => {
        const win = document.querySelector('#page').contentWindow;
        win.__teardownSave = () => win.localStorage.setItem('saved-by-' + type, 'kept');
        win.addEventListener(type, win.__teardownSave);
      }, type);
      assert.deepEqual(await guarded(), {ok: false, code: 'unsupported_runtime_state', reason: 'lifecycle handler'}, type);
      const metadata = await page.evaluate(scope => document.querySelector('#page').contentWindow.DOMBrowserCookieBridge.lifecycleState(scope), scope);
      assert.deepEqual(metadata.types, [type]); assert.deepEqual(metadata.window, [type]); assert.deepEqual(metadata.document, []);
      await page.evaluate(type => {
        const win = document.querySelector('#page').contentWindow;
        win.dispatchEvent(new win.Event(type));
        if (win.localStorage.getItem('saved-by-' + type) !== 'kept') throw Error('Source handler was suppressed');
        win.removeEventListener(type, win.__teardownSave);
      }, type);
      assert.deepEqual(await guarded(), {ok: true}, 'explicit removal retires only that document callback');
    }
    for (const property of ['onpagehide', 'onunload', 'onbeforeunload']) {
      await page.evaluate(property => { document.querySelector('#page').contentWindow[property] = () => {}; }, property);
      assert.equal((await guarded()).reason, 'lifecycle handler', property);
      await page.evaluate(property => { document.querySelector('#page').contentWindow[property] = null; }, property);
      assert.deepEqual(await guarded(), {ok: true});
    }
    await page.evaluate(() => {
      const win = document.querySelector('#page').contentWindow;
      win.__teardownObject = {handleEvent() { win.localStorage.setItem('object-handler', 'kept'); }};
      win.addEventListener('pagehide', win.__teardownObject, true);
    });
    assert.equal((await guarded()).reason, 'lifecycle handler');
    await page.evaluate(() => {
      const win = document.querySelector('#page').contentWindow;
      win.dispatchEvent(new win.Event('pagehide'));
      if (win.localStorage.getItem('object-handler') !== 'kept') throw Error('Object listener was suppressed');
      win.removeEventListener('pagehide', win.__teardownObject, true);
    });
    assert.deepEqual(await guarded(), {ok: true});
    for (const mode of ['once', 'signal']) {
      await page.evaluate(mode => {
        const win = document.querySelector('#page').contentWindow;
        win.__lifecycleAbort = new win.AbortController();
        win.__onceCalls = 0;
        win.addEventListener('pagehide', () => { win.__onceCalls++; }, mode === 'once' ? {once: true} : {signal: win.__lifecycleAbort.signal});
      }, mode);
      assert.equal((await guarded()).reason, 'lifecycle handler');
      await page.evaluate(mode => {
        const win = document.querySelector('#page').contentWindow;
        if (mode === 'once') win.dispatchEvent(new win.Event('pagehide'));
        else win.__lifecycleAbort.abort();
      }, mode);
      assert.deepEqual(await guarded(), {ok: true}, mode + ' listeners stop blocking when their native registration is gone');
    }
  } finally { await browser?.close(); await fixture?.close(); }
});

test('inherited blank frames install scoped storage before their first website API call', {timeout: 90000}, async () => {
  let fixture, browser;
  try {
    fixture = await createFixture();
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    const page = await browser.newPage();
    await page.goto(fixture.url); await ready(page);
    const scope = await page.evaluate(() => crypto.randomUUID());
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope, url: upstreamA + '/seed'});
    await result(page); await result(page, true);
    const observed = await page.evaluate(scope => {
      const win = document.querySelector('#page').contentWindow, child = win.document.createElement('iframe');
      child.id = 'inherited-blank'; win.document.body.append(child);
      try {
        const inherited = child.contentWindow;
        inherited.localStorage.setItem('blank-first-write', 'retained');
        return {scope: inherited.DOMBrowserCookieBridge?.scope, tracked: inherited.DOMBrowserCookieBridge?.hasStorageActivity?.(scope), value: inherited.localStorage.getItem('blank-first-write')};
      } catch (error) { return {error: error.message}; }
    }, scope);
    assert.equal(observed.error, undefined); assert.equal(observed.scope, scope);
    assert.equal(observed.tracked, true); assert.equal(observed.value, 'retained');
    const state = await page.evaluate(scope => storageFixture.bridge.collect(scope), scope);
    assert.equal(state.origins.find(entry => entry.origin === upstreamA && !entry.partition).localStorage.find(entry => entry.name === 'blank-first-write')?.value, 'retained');
    assert.equal(await page.evaluate(() => localStorage.getItem('blank-first-write')), null);
    const navigated = await page.evaluate(async ({scope,url}) => {
      const doc = document.querySelector('#page').contentDocument, child = doc.createElement('iframe');
      child.src = url;
      const loaded = new Promise(resolve => { child.onload = resolve; });
      doc.body.append(child);
      child.contentWindow.localStorage.getItem('blank-first-write');
      await loaded;
      const win = child.contentWindow, bridge = win.DOMBrowserCookieBridge;
      win.localStorage.setItem('after-navigation', 'child');
      return {tracked: bridge.hasStorageActivity(scope), inherited: win.localStorage.getItem('blank-first-write'),
        lifecycle: bridge.lifecycleState(scope).types};
    }, {scope,url:upstreamB+'/seed'});
    assert.deepEqual(navigated, {tracked:true,inherited:null,lifecycle:[]});
    const after = await page.evaluate(scope => storageFixture.bridge.collect(scope), scope);
    assert.deepEqual(after.origins.filter(o => o.localStorage.some(v => v.name === 'after-navigation')).map(o => o.origin), [upstreamB]);
  } finally { await browser?.close(); await fixture?.close(); }
});


test('native negotiated sessionStorage survives historical frames and is restored before a destination page opens', {timeout: 90000}, async () => {
  let fixture, browser;
  try {
    fixture = await createFixture({sessionStorageTransferVersion: 1});
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, chromiumSandbox: true});
    const context = await browser.newContext(), page = await context.newPage();
    await page.goto(fixture.url); await ready(page);
    const scope = await page.evaluate(() => crypto.randomUUID());
    await page.evaluate(({scope, url}) => storageFixture.launch(scope, url), {scope, url: upstreamA + '/seed'});
    await result(page); await result(page, true);
    await page.evaluate(() => {
      const win = document.querySelector('#page').contentWindow;
      win.sessionStorage.setItem('\ud800', '\ud801\0');
      win.sessionStorage.setItem('__proto__', 'literal');
      win.frames[0].sessionStorage.setItem('historical-subframe', 'partitioned value');
      win.document.querySelector('iframe').remove();
    });
    const captured = await page.evaluate(async scope => {
      await storageFixture.bridge.assertTransferable(scope, storageFixture.controller.frames);
      return storageFixture.bridge.collect(scope);
    }, scope);
    assert.equal(captured.sessionStorageTransferVersion, 1);
    assert.deepEqual(captured.sessionStorage, {version: 1, origins: [
      {origin: upstreamA, entries: [{name: '__proto__', value: 'literal'}, {name: '\ud800', value: '\ud801\0'}]},
      {origin: upstreamB, partition: {topLevelSite: 'https://storage.test', hasCrossSiteAncestor: true},
        entries: [{name: 'historical-subframe', value: 'partitioned value'}]}
    ]});
    const destination = await page.evaluate(() => crypto.randomUUID());
    const restored = await page.evaluate(async ({destination, state}) => {
      storageFixture.detach();
      await storageFixture.prepare(destination);
      await storageFixture.bridge.restore(destination, state);
      const codec = await import('/storage-transfer.js');
      const {createStorageBridge} = await import('/storage-bridge.js');
      return {pageOpened: !!document.querySelector('#page'),
        sessionStorage: createStorageBridge(codec).collectSessionStorage(destination)};
    }, {destination, state: captured});
    assert.equal(restored.pageOpened, false);
    assert.deepEqual(restored.sessionStorage, captured.sessionStorage);

    const otherTab = await context.newPage();
    await otherTab.goto(fixture.url); await ready(otherTab);
    assert.deepEqual(await otherTab.evaluate(scope => storageFixture.bridge.collectSessionStorage(scope), destination),
      {version: 1, origins: []}, 'another tab cannot validate this tab sessionStorage restoration');
    await otherTab.close();

    await page.evaluate(url => storageFixture.open(url), upstreamA + '/read');
    await result(page); await result(page, true);
    assert.deepEqual(await page.evaluate(() => {
      const win = document.querySelector('#page').contentWindow;
      return {top: win.sessionStorage.getItem('\ud800'), literal: win.sessionStorage.getItem('__proto__'),
        historical: win.frames[0].sessionStorage.getItem('historical-subframe'),
        isolated: win.sessionStorage.getItem('historical-subframe')};
    }), {top: '\ud801\0', literal: 'literal', historical: 'partitioned value', isolated: null});
    assert.deepEqual(await page.evaluate(scope => storageFixture.bridge.collectSessionStorage(scope), scope), captured.sessionStorage,
      'restoring another scope does not retire the original');
    await page.evaluate(scope => storageFixture.bridge.clear(scope, {retired: true}), scope);
    assert.deepEqual(await page.evaluate(scope => storageFixture.bridge.collectSessionStorage(scope), scope), {version: 1, origins: []});
    assert.deepEqual(await page.evaluate(scope => storageFixture.bridge.collectSessionStorage(scope), destination), captured.sessionStorage);
  } finally { await browser?.close(); await fixture?.close(); }
});
