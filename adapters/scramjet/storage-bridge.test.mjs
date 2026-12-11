import test from 'node:test';
import assert from 'node:assert/strict';
import * as codec from '../../engine/storage-transfer.js';
import {createStorageBridge} from './storage-bridge.js';

test('shared binary views validate their encoded buffer with bounded scanning', () => {
  const data = Buffer.alloc(96 * 1024, 17).toString('base64');
  const count = 256, bufferID = count + 1;
  const graph = {version: 2, root: {r: 0}, nodes: [
    {t: 'Array', length: count, properties: Array.from({length: count}, (_, i) => [String(i), {r: i + 1}])},
    ...Array.from({length: count}, (_, i) => ({t: 'Uint8Array', buffer: {r: bufferID}, byteOffset: i, length: 16})),
    {t: 'ArrayBuffer', data}
  ]};
  const original = RegExp.prototype.test;
  let scannedBytes = 0, decoded;
  try {
    RegExp.prototype.test = function (value) {
      if (value === data) scannedBytes += value.length;
      return Reflect.apply(original, this, [value]);
    };
    decoded = codec.decodeValue(graph);
  } finally { RegExp.prototype.test = original; }
  assert.equal(decoded.length, count);
  for (const value of decoded) {
    assert.equal(value.buffer, decoded[0].buffer);
    assert.equal(value[0], 17);
  }
  assert.ok(scannedBytes <= data.length * 2,
    `one shared payload must have bounded validation cost, scanned ${scannedBytes / data.length} copies`);
  const invalid = structuredClone(graph);
  invalid.nodes[bufferID].data = '?' + data.slice(1);
  assert.throws(() => codec.decodeValue(invalid), /Invalid storage transfer/);
  const outside = structuredClone(graph);
  outside.nodes[1].byteOffset = 96 * 1024;
  assert.throws(() => codec.decodeValue(outside), /Invalid storage transfer/);
});

test('scoped localStorage collection performs a bounded number of native key scans', async () => {
  const values = new Map(), keys = [];
  let keyReads = 0;
  const storage = {
    get length() { return keys.length; },
    key(index) { keyReads++; return keys[index] ?? null; },
    getItem(name) { return values.get(name) ?? null; },
    setItem(name, value) { if (!values.has(name)) keys.push(name); values.set(name, value); },
    removeItem(name) { if (values.delete(name)) keys.splice(keys.indexOf(name), 1); },
    clear() { values.clear(); keys.splice(0); }
  };
  const indexedDB = {async databases() { return []; }};
  const bridge = createStorageBridge(codec, {indexedDB, localStorage: storage});
  const scope = '4c9f0521-e11d-4c38-834a-a708336dd4e6';
  const localStorage = ['length', 'key', '__proto__', 'localStorageKeys', ...Array.from({length: 1024}, (_, i) => 'key-' + String(i).padStart(4, '0'))]
    .map(name => ({name, value: 'value:' + name})).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const expected = {storageVersion: 2, origins: [{origin: 'https://storage.example', localStorage, indexedDB: []}]};
  storage.setItem('unrelated-native-key', 'keep');
  await bridge.restore(scope, expected);
  keyReads = 0;
  const actual = await bridge.collect(scope);
  assert.deepEqual(actual, expected);
  assert.equal(storage.getItem('unrelated-native-key'), 'keep');
  assert.ok(keyReads <= storage.length * 4,
    `scoped collection must scan native keys a bounded number of times, used ${keyReads} calls for ${storage.length} keys`);
});


function nativeStorageFixture() {
  const values = new Map();
  return {
    values, get length() { return values.size; }, key(index) { return [...values.keys()][index] ?? null; },
    getItem(name) { return values.get(name) ?? null; }, setItem(name, value) { values.set(name, String(value)); },
    removeItem(name) { values.delete(name); }
  };
}

test('CST1 final collection reads physical terminal LS and SS after exact source retirement despite dead guest counters', async () => {
  const scope = '38d367d3-83fd-4552-bb26-a21a78cfe66f';
  const localStorage = nativeStorageFixture(), sessionStorage = nativeStorageFixture();
  const cookieBridge = {activity: () => ({epoch: 5, pending: 2, untracked: 0}), knownStorageDatabases: () => []};
  const bridge = createStorageBridge(codec, {localStorage, sessionStorage, indexedDB: {async databases() { return []; }}, cookieBridge, location: {href: 'https://proxy.test/'}});
  bridge.configure({frames: [], scramjetConfig: {}}, scope, {sessionStorageTransferVersion: 1, committedStorageTransferVersion: 1});
  const before = {storageVersion: 2, origins: [{origin: 'https://example.test', localStorage: [{name: 'terminal', value: 'before'}], indexedDB: []}],
    sessionStorageTransferVersion: 1, sessionStorage: {version: 1, origins: [{origin: 'https://example.test', entries: [{name: 'terminal', value: 'before'}]}]}};
  await bridge.restore(scope, before);
  const element = {isConnected: true};
  await assert.rejects(bridge.collectCommitted(scope, [element]), {code: 'committed_transfer_pending'});
  for (const key of localStorage.values.keys()) if (key.endsWith('|terminal')) localStorage.setItem(key, 'terminal-LS');
  for (const key of sessionStorage.values.keys()) if (key.endsWith('|terminal')) sessionStorage.setItem(key, 'terminal-SS');
  element.isConnected = false;
  const final = await bridge.collectCommitted(scope, [element]);
  assert.equal(final.origins[0].localStorage[0].value, 'terminal-LS');
  assert.equal(final.sessionStorage.origins[0].entries[0].value, 'terminal-SS');
  assert.equal(cookieBridge.activity().pending, 2, 'CST1 never resets or invents guest event completion');
});

test('CST1 collection is unavailable to unnegotiated clients and preserves unsupported executor refusal', async () => {
  const scope = '38d367d3-83fd-4552-bb26-a21a78cfe66f';
  const localStorage = nativeStorageFixture(), sessionStorage = nativeStorageFixture();
  const bridge = createStorageBridge(codec, {localStorage, sessionStorage, indexedDB: {async databases() { return []; }},
    cookieBridge: {activity: () => ({epoch: 0, pending: 0, untracked: 1}), knownStorageDatabases: () => []}, location: {href: 'https://proxy.test/'}});
  await assert.rejects(bridge.collectCommitted(scope, [{isConnected: false}]), /not negotiated/);
  bridge.configure({frames: [], scramjetConfig: {}}, scope, {sessionStorageTransferVersion: 1, committedStorageTransferVersion: 1});
  await assert.rejects(bridge.collectCommitted(scope, [{isConnected: false}]), {code: 'unsupported_runtime_state', reason: 'background worker'});
});

test('ordinary scope cleanup cannot erase a persistent executor latch before proven retirement', async () => {
  const localStorage = nativeStorageFixture(), indexedDB = {async databases() { return []; }};
  const bridge = createStorageBridge(codec, {localStorage, indexedDB});
  const scope = '38d367d3-83fd-4552-bb26-a21a78cfe66f', key = '__dombrowser_storage_v2__|' + scope + '|$untracked';
  localStorage.setItem(key, '1');
  await bridge.clear(scope);
  assert.equal(localStorage.getItem(key), '1');
  await bridge.restore(scope, {storageVersion: 2, origins: []});
  assert.equal(localStorage.getItem(key), '1', 'restoration must not authorize disposing a surviving executor');
  await bridge.clear(scope, {retired: true});
  assert.equal(localStorage.getItem(key), null);
});

test('transfer guard accepts only the configured versioned infrastructure worker', async () => {
  const scope = '38d367d3-83fd-4552-bb26-a21a78cfe66f', base = 'https://proxy.example.test';
  const current = base + '/sw.js?v=' + 'a'.repeat(64), stale = base + '/sw.js?v=' + 'b'.repeat(64);
  let registrations = [{scope: base + '/', active: {scriptURL: current}}];
  const localStorage = nativeStorageFixture(), sessionStorage = nativeStorageFixture();
  const bridge = createStorageBridge(codec, {
    localStorage, sessionStorage, indexedDB: {async databases() { return []; }},
    caches: {async keys() { return []; }}, location: {href: base + '/client'},
    serviceWorker: {async getRegistrations() { return registrations; }}
  });
  const controller = () => ({frames: [], scramjetConfig: {}});
  bridge.configure(controller(), scope, {infrastructureWorkerURL: current});
  assert.equal(await bridge.assertTransferable(scope, []), true);
  registrations[0].active.scriptURL = stale;
  await assert.rejects(bridge.assertTransferable(scope, []), error => error.reason === 'background worker');
  registrations[0].active.scriptURL = base + '/sw.js';
  await assert.rejects(bridge.assertTransferable(scope, []), error => error.reason === 'background worker');
  for (const invalid of [base + '/sw.js', current + '&extra=1', current + '#ignored', current.replace(base, 'https://foreign.test'), current.replace('/sw.js', '/other.js')]) {
    assert.throws(() => bridge.configure(controller(), scope, {infrastructureWorkerURL: invalid}), /infrastructure worker/);
  }
  bridge.configure(controller(), scope);
  assert.equal(await bridge.assertTransferable(scope, []), true, 'queryless fixture fallback is explicit by omission');
});


function sessionNamespace(scope, origin, partition) {
  return '__dombrowser_storage_v2__|' + scope + '|' + encodeURIComponent(JSON.stringify([origin, partition || null])) + '|';
}
function sessionFixture() {
  const localStorage = nativeStorageFixture(), sessionStorage = nativeStorageFixture();
  const native = {localStorage, sessionStorage, indexedDB: {async databases() { return []; }},
    location: {href: 'https://proxy.example.test/client'}, caches: {async keys() { return []; }}};
  const bridge = createStorageBridge(codec, native);
  const scope = '38d367d3-83fd-4552-bb26-a21a78cfe66f', other = '67d6ed83-aa65-4419-98d9-834b8091bac0';
  const configure = (target = scope, options = {sessionStorageTransferVersion: 1}) =>
    bridge.configure({frames: [], scramjetConfig: {}}, target, options);
  return {...native, bridge, scope, other, configure};
}

test('negotiated sessionStorage collects historical and partitioned native scopes with exact UTF-16', async () => {
  const {bridge, localStorage, sessionStorage, scope, other, configure} = sessionFixture();
  const origin = 'https://alpha.storage.test', historical = 'https://retired.other.test';
  const partition = {topLevelSite: origin, hasCrossSiteAncestor: true};
  const first = sessionNamespace(scope, origin), removed = sessionNamespace(scope, historical, partition);
  const nativeEntries = [
    {name: '\ud801', value: 'second lone surrogate'}, {name: '\ud800', value: 'first lone surrogate'},
    {name: '\ue000', value: 'BMP'}, {name: '😀', value: '\0\ud800'}, {name: '__proto__', value: 'literal'}
  ];
  for (const {name, value} of nativeEntries) sessionStorage.setItem(first + name, value);
  sessionStorage.setItem(removed + 'after-frame-removal', 'retained');
  sessionStorage.setItem(sessionNamespace(other, origin) + 'private-other-tab-scope', 'untouched');
  sessionStorage.setItem('dombrowser:control', 'viewer recovery');
  const expected = codec.canonicalSessionStorageTransfer({version: 1, origins: [
    {origin, entries: nativeEntries},
    {origin: historical, partition, entries: [{name: 'after-frame-removal', value: 'retained'}]}
  ]});
  assert.deepEqual(bridge.collectSessionStorage(scope), expected, 'read-only same-tab observer needs no fake controller');
  assert.equal(localStorage.length, 0, 'ephemeral collection does not create persistent origin records');
  assert.throws(() => bridge.assertTransferableNow(scope, []), error => error.reason === 'sessionStorage');
  await assert.rejects(bridge.collect(scope), error => error.reason === 'sessionStorage');
  configure();
  assert.equal(bridge.assertTransferableNow(scope, []), true);
  assert.deepEqual(await bridge.collect(scope), {storageVersion: 2, origins: [],
    sessionStorageTransferVersion: 1, sessionStorage: expected});
  assert.equal(sessionStorage.getItem('dombrowser:control'), 'viewer recovery');
});

test('sessionStorage restore verifies native readback before resolving and retirement is scope-specific', async () => {
  const {bridge, localStorage, sessionStorage, scope, other, configure} = sessionFixture();
  configure(); configure(other);
  const origin = 'https://alpha.storage.test';
  const state = {storageVersion: 2, origins: [], sessionStorageTransferVersion: 1,
    sessionStorage: {version: 1, origins: [{origin, entries: [{name: 'length', value: 'not metadata'}, {name: '\ud800', value: '\ud801'}]}]}};
  sessionStorage.setItem(sessionNamespace(other, origin) + 'source', 'untouched');
  sessionStorage.setItem('dombrowser:control', 'viewer recovery');
  await bridge.restore(scope, state);
  assert.deepEqual(await bridge.collect(scope), {...state, sessionStorage: codec.canonicalSessionStorageTransfer(state.sessionStorage)});
  assert.equal(localStorage.length, 0, 'session state is not persisted into an origin registry');
  await bridge.clear(scope);
  assert.deepEqual(bridge.collectSessionStorage(scope), codec.canonicalSessionStorageTransfer(state.sessionStorage));
  await bridge.clear(scope, {retired: true});
  assert.deepEqual(bridge.collectSessionStorage(scope), {version: 1, origins: []});
  assert.equal(sessionStorage.getItem(sessionNamespace(other, origin) + 'source'), 'untouched');
  assert.equal(sessionStorage.getItem('dombrowser:control'), 'viewer recovery');
});

test('sessionStorage negotiation and validation fail before touching existing target data', async () => {
  const {bridge, localStorage, sessionStorage, scope, configure} = sessionFixture();
  const prefix = sessionNamespace(scope, 'https://alpha.storage.test');
  localStorage.setItem('unrelated-native', 'retained');
  sessionStorage.setItem(prefix + 'existing', 'retained');
  const empty = {storageVersion: 2, origins: [], sessionStorageTransferVersion: 1,
    sessionStorage: {version: 1, origins: []}};
  await assert.rejects(bridge.restore(scope, empty), /sessionStorage/i, 'an unnegotiated destination cannot accept a newer envelope');
  configure();
  for (const malformed of [
    {storageVersion: 2, origins: []},
    {...empty, sessionStorageTransferVersion: 2},
    {...empty, sessionStorage: {version: 1, origins: [
      {origin: 'https://alpha.storage.test', entries: [{name: 'same', value: 'one'}, {name: 'same', value: 'two'}]}
    ]}}
  ]) {
    await assert.rejects(bridge.restore(scope, malformed), /sessionStorage|storage transfer/i);
    assert.equal(sessionStorage.getItem(prefix + 'existing'), 'retained');
    assert.equal(localStorage.getItem('unrelated-native'), 'retained');
  }
  sessionStorage.setItem('__dombrowser_storage_v2__|' + scope + '|invalid', 'retained');
  assert.throws(() => bridge.collectSessionStorage(scope), /namespace/);
  assert.throws(() => bridge.assertTransferableNow(scope, []), error => error.reason === 'unreadable storage');
});

test('failed sessionStorage destination readback keeps the original scope intact', async () => {
  const {bridge, sessionStorage, scope, other, configure} = sessionFixture();
  configure();
  const origin = 'https://alpha.storage.test', sourceKey = sessionNamespace(other, origin) + 'source';
  sessionStorage.setItem(sourceKey, 'original');
  const setItem = sessionStorage.setItem;
  sessionStorage.setItem = function (key, value) {
    if (key.startsWith(sessionNamespace(scope, origin))) return; // Realistic silent adapter/storage failure.
    setItem.call(this, key, value);
  };
  await assert.rejects(bridge.restore(scope, {storageVersion: 2, origins: [],
    sessionStorageTransferVersion: 1, sessionStorage: {version: 1, origins: [
      {origin, entries: [{name: 'destination', value: 'must be verified'}]}
    ]}}), /sessionStorage.*readback/i);
  assert.equal(sessionStorage.getItem(sourceKey), 'original');
  assert.deepEqual(bridge.collectSessionStorage(scope), {version: 1, origins: []});
});


test('unconfigured read-only collection requires an explicit sessionStorage observer version', async () => {
  const {bridge, sessionStorage, scope} = sessionFixture();
  const origin = 'https://alpha.storage.test';
  sessionStorage.setItem(sessionNamespace(scope, origin) + 'private-tab-value', 'retained');
  const expected = {storageVersion: 2, origins: [], sessionStorageTransferVersion: 1,
    sessionStorage: {version: 1, origins: [{origin, entries: [{name: 'private-tab-value', value: 'retained'}]}]}};
  assert.deepEqual(await bridge.collect(scope, {sessionStorageTransferVersion: 1}), expected);
  await assert.rejects(bridge.collect(scope), error => error.reason === 'sessionStorage');
  assert.throws(() => bridge.assertTransferableNow(scope, []), error => error.reason === 'sessionStorage',
    'read-only collection never negotiates or changes the live controller');
  for (const options of [{}, {sessionStorageTransferVersion: 0}, {sessionStorageTransferVersion: 2},
    {sessionStorageTransferVersion: 1, origins: []}, Object.create({sessionStorageTransferVersion: 1}),
    {sessionStorageTransferVersion: 1, [Symbol('unknown')]: true}]) {
    await assert.rejects(bridge.collect(scope, options), /sessionStorage.*collection.*options/i);
  }
  assert.equal(sessionStorage.getItem(sessionNamespace(scope, origin) + 'private-tab-value'), 'retained');
  const empty = sessionFixture();
  assert.deepEqual(await empty.bridge.collect(empty.scope, [origin]), {
    storageVersion: 2, origins: [{origin, localStorage: [], indexedDB: []}]
  }, 'the original explicit origin-array API is preserved');
});
