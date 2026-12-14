import test from 'node:test';
import assert from 'node:assert/strict';
import {settleRetiredDatabases, createCommittedTransfer, createCommittedJournal} from './committed-transfer.mjs';

const scope = '38d367d3-83fd-4552-bb26-a21a78cfe66f';
const owner = '5ddc8094-c0bf-4632-8b95-74d66cde7624';
const operationId = 'op-1796900000000-897e95fe-4bfc-43ba-bf63-f8d9f9e1534e';
const finalOperationId = 'op-1796900000001-41192c5f-87d1-4667-9173-781e72157861';
const prefix = '__dombrowser_storage_v2__|' + scope + '|';
const physical = name => prefix + encodeURIComponent(JSON.stringify(['https://example.test', null])) + '|' + name;

function journalFactory({durability = 'strict'} = {}) {
  const records = new Map(), commits = [];
  let hold = false;
  const db = {
    close() {},
    transaction(names, mode, options) {
      assert.deepEqual(names, ['transfers']);
      assert.equal(options.durability, 'strict');
      let next, removed, aborted = false;
      const tx = {
        durability,
        abort() { aborted = true; queueMicrotask(() => tx.onabort?.()); },
        objectStore() { return {
          get(key) {
            const request = {};
            queueMicrotask(() => {
              request.result = records.has(key) ? structuredClone(records.get(key)) : undefined;
              request.onsuccess?.();
              if (!aborted) {
                const commit = () => { if (!aborted) { if (next) records.set(next.operationId, next); if (removed) records.delete(removed); tx.oncomplete?.(); } };
                if (hold && mode === 'readwrite') commits.push(commit); else queueMicrotask(commit);
              }
            });
            return request;
          },
          put(value) { next = structuredClone(value); }, delete(key) {removed=key;}
        }; }
      };
      return tx;
    }
  };
  return {
    records,
    factory: {open() {const request = {}; queueMicrotask(() => { request.result = db; request.onsuccess?.(); }); return request;}},
    hold() { hold = true; }, release() { hold = false; for (const commit of commits.splice(0)) commit(); }
  };
}

test('local journal acknowledges native transaction completion and enforces immutable baseline with revision CAS', async () => {
  const native = journalFactory(), journal = createCommittedJournal(native.factory);
  const initial = {version: 1, operationId, owner, scope, phase: 'preparing', baseline: {url: 'https://example.test/'}};
  native.hold(); let acknowledged = false;
  const writing = journal.write(initial).then(value => { acknowledged = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(acknowledged, false);
  assert.equal(native.records.size, 0, 'request success must not be mistaken for durable commit');
  native.release();
  const first = await writing;
  assert.equal(first.journalRevision, 1);
  const second = await journal.write({...first, phase: 'prepared'});
  assert.equal(second.journalRevision, 2);
  await assert.rejects(journal.write({...first, phase: 'prepared'}), {code: 'committed_transfer_binding'});
  await assert.rejects(journal.write({...second, phase: 'commit-pending', baseline: {url: 'https://other.test/'}}), {code: 'committed_transfer_binding'});
  assert.deepEqual(await journal.read(operationId), second);
  await journal.close();
});

test('local journal forbids lifecycle phase skips and final snapshot replacement', async () => {
  const native = journalFactory(), journal = createCommittedJournal(native.factory);
  let record = await journal.write({version: 1, operationId, owner, scope, phase: 'preparing', baseline: {url: 'https://example.test/'}});
  await assert.rejects(journal.write({...record, phase: 'retired'}), {code: 'committed_transfer_binding'});
  for (const phase of ['prepared', 'commit-pending', 'committed', 'retiring', 'retired']) record = await journal.write({...record, phase});
  record = await journal.write({...record, phase: 'finalizing', finalBody: {url: 'https://example.test/final', finalOperationId}});
  await assert.rejects(journal.write({...record, phase: 'finalized', finalBody: {url: 'https://other.test/'}}), {code: 'committed_transfer_binding'});
  assert.deepEqual((await journal.read(operationId)).finalBody, record.finalBody);
});

test('local journal refuses a browser which silently ignores strict durability options', async () => {
  const native = journalFactory({durability: 'default'}), journal = createCommittedJournal(native.factory);
  await assert.rejects(journal.write({version: 1, operationId, owner, scope, phase: 'preparing', baseline: {url: 'https://example.test/'}}), {code: 'committed_transfer_pending'});
  assert.equal(native.records.size, 0);
});

function nativeFactory(specification = {}) {
  const databases = new Map(Object.entries(specification).map(([name, value]) => [physical(name), {...value}]));
  const log = [], pending = [];
  const factory = {
    databases: async () => [...databases].map(([name, value]) => ({name, version: value.version ?? 1})),
    open(name, version) {
      assert.equal(version, undefined, 'settlement must open the latest committed version');
      log.push(['open', name]);
      const request = {};
      queueMicrotask(() => {
        const value = databases.get(name);
        if (!value) {
          request.transaction = {abort() {
            log.push(['abort-provisional-create', name]);
            request.error = Object.assign(new Error('aborted'), {name: 'AbortError'});
            queueMicrotask(() => request.onerror?.({preventDefault() {}}));
          }};
          request.onupgradeneeded?.({oldVersion: 0});
          return;
        }
        const db = request.result = {
          name, version: value.version ?? 1, objectStoreNames: value.stores ?? ['records'],
          close() { log.push(['close', name]); },
          transaction(stores, mode) {
            log.push(['transaction', name, [...stores], mode]);
            const transaction = {};
            const finish = () => transaction.oncomplete?.();
            if (value.held) pending.push(finish); else queueMicrotask(finish);
            return transaction;
          }
        };
        request.onsuccess?.();
      });
      return request;
    }
  };
  return {factory, log, databases, release() { for (const finish of pending.splice(0)) finish(); }};
}

test('retired collection orders parent readwrite barriers across every existing store', async () => {
  const native = nativeFactory({db: {version: 3, stores: ['a', 'b'], held: true}});
  let finished = false;
  const result = settleRetiredDatabases(native.factory, {scope, names: [], sourceRetired: () => true}).then(value => {finished = true; return value;});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false, 'guest event counters cannot release the parent native barrier');
  assert.deepEqual(native.log.find(entry => entry[0] === 'transaction'), ['transaction', physical('db'), ['a', 'b'], 'readwrite']);
  native.release();
  assert.deepEqual(await result, [{name: physical('db'), version: 3}]);
});

test('retired collection includes a synchronously admitted new database absent from the first inventory', async () => {
  const native = nativeFactory({newdb: {version: 2}});
  let first = true;
  const inventory = native.factory.databases;
  native.factory.databases = () => first ? (first = false, Promise.resolve([])) : inventory();
  assert.deepEqual(await settleRetiredDatabases(native.factory, {scope, names: [physical('newdb')], sourceRetired: () => true}), [{name: physical('newdb'), version: 2}]);
});

test('retired collection never recreates a database deleted during terminal callbacks', async () => {
  const native = nativeFactory();
  assert.deepEqual(await settleRetiredDatabases(native.factory, {scope, names: [physical('deleted')], sourceRetired: () => true}), []);
  assert.deepEqual(native.log, [['open', physical('deleted')], ['abort-provisional-create', physical('deleted')]]);
  assert.equal(native.databases.size, 0);
});

test('retired collection refuses a live source and an unaccounted new database', async () => {
  const native = nativeFactory();
  await assert.rejects(settleRetiredDatabases(native.factory, {scope, names: [], sourceRetired: () => false}), {code: 'committed_transfer_pending'});
  assert.equal(native.log.length, 0);
  let calls = 0;
  native.factory.databases = async () => ++calls === 1 ? [] : [{name: physical('unknown'), version: 1}];
  await assert.rejects(settleRetiredDatabases(native.factory, {scope, names: [], sourceRetired: () => true}), {code: 'committed_transfer_pending'});
});

function harness({failWrite, failAPI, failCapture, alive = true} = {}) {
  let saved = null, connected = true, removed = 0, calls = [], writes = [], captured = 0;
  const journal = {
    async read() { return saved && structuredClone(saved); },
    async write(record) {
      if (failWrite?.(record)) throw new Error('durability unavailable');
      saved = structuredClone(record); writes.push(structuredClone(record));
    },
    async remove(id,record){assert.equal(id,operationId);assert.equal(record.phase,'acknowledged');saved=null;}
  };
  const receipt = (phase, extra = {}) => ({
    committedStorageTransferVersion: 1, openOperationId: operationId, handoffOwner: owner,
    storageScope: scope, nativeJournalId: 'native-journal', commitToken: 'commit-token',
    baselineDigest: 'a'.repeat(64), transferPhase: phase, transferRevision: 1, ...extra
  });
  const responses = {
    '/operation-id': {operationId: finalOperationId},
    '/handoff': receipt('prepared'),
    '/commit-handoff': receipt('committed'),
    '/finalize-handoff': receipt('final-prepared', {finalOperationId, finalPayloadDigest: 'b'.repeat(64),finalGeneration:1, handoffActivationState: 'prepared'}),
    '/activate-handoff': receipt('activated', {finalOperationId, finalPayloadDigest: 'b'.repeat(64),finalGeneration:1, handoffActivationState: 'activated', alive,destinationDocumentId:'native-document', viewer_url: '/view#confirmed'}),
    '/ack-transfer': receipt('acknowledged',{finalOperationId,finalPayloadDigest:'b'.repeat(64),finalGeneration:1,alive,destinationDocumentId:'native-document',viewer_url:'/view#confirmed'}),
  };
  const make = () => createCommittedTransfer({
    journal, operationId, owner, scope,
    api: async (path, body) => { calls.push({path, body: structuredClone(body)}); if (failAPI?.(path, body)) throw new Error('ack lost'); return structuredClone(responses[path]); },
    source: {retired: () => !connected, retire() { removed++; connected = false; }},
    captureFinal: async () => { captured++; if (failCapture) throw new Error('tail unresolved'); return {storageVersion: 2, cookies: [], origins: [], sessionStorageTransferVersion: 1, sessionStorage: {version: 1, origins: []}, url: 'https://example.test/final'}; }
  });
  return {make, responses, receipt, calls, writes, get saved() { return saved; }, get removed() { return removed; }, get captured() { return captured; }, get connected() { return connected; }};
}

test('commit requires durable local and exact native receipt before physical source retirement', async () => {
  const h = harness({failWrite: record => record.phase === 'committed'}), transfer = h.make();
  await transfer.prepare({url: 'https://example.test/', storageVersion: 2, origins: [], cookies: []});
  await assert.rejects(transfer.commitAndRetire(), /durability/);
  assert.equal(h.removed, 0);
  assert.equal(h.connected, true);
  assert.equal(h.saved.phase, 'commit-pending');
  assert.equal(h.calls.some(call => call.path === '/activate-handoff'), false);
});

test('a mismatched committed receipt never authorizes retirement', async () => {
  const h = harness(), transfer = h.make();
  await transfer.prepare({url: 'https://example.test/'});
  h.responses['/commit-handoff'].baselineDigest = 'c'.repeat(64);
  await assert.rejects(transfer.commitAndRetire(), {code: 'committed_transfer_binding'});
  assert.equal(h.removed, 0);
});

test('lost baseline and commit acknowledgements recover only their original immutable operation', async () => {
  let lostPath = '/handoff';
  const h = harness({failAPI: path => path === lostPath});
  const baseline = {url: 'https://example.test/'};
  await assert.rejects(h.make().prepare(baseline), /ack lost/);
  assert.equal(h.saved.phase, 'preparing');
  await assert.rejects(h.make().prepare({url: 'https://different.test/'}), {code: 'committed_transfer_binding'});
  lostPath = '/commit-handoff';
  await h.make().prepare();
  const preparations = h.calls.filter(call => call.path === '/handoff');
  assert.equal(preparations.length, 2);
  assert.deepEqual(preparations[0].body, preparations[1].body);
  await assert.rejects(h.make().commitAndRetire(), /ack lost/);
  assert.equal(h.saved.phase, 'commit-pending');
  assert.equal(h.removed, 0);
  lostPath = '';
  await h.make().commitAndRetire();
  assert.equal(h.removed, 1);
  const commits = h.calls.filter(call => call.path === '/commit-handoff');
  assert.deepEqual(commits[0].body, commits[1].body);
});

test('baseline is never activated and final immutable body is persisted before dispatch', async () => {
  const h = harness(), transfer = h.make();
  await transfer.prepare({url: 'https://example.test/baseline'});
  await assert.rejects(transfer.activate(), {code: 'committed_transfer_pending'});
  await transfer.commitAndRetire();
  assert.equal(h.removed, 1);
  await transfer.finalize();
  const dispatched = h.calls.find(call => call.path === '/finalize-handoff');
  const durable = h.writes.find(record => record.phase === 'finalizing');
  assert.deepEqual(dispatched.body, durable.finalBody);
  assert.equal(dispatched.body.finalOperationId, finalOperationId);
  assert.equal(dispatched.body.openOperationId, operationId);
  assert.equal(dispatched.body.sourceRetired, true);
  assert.equal(dispatched.body.url, 'https://example.test/final');
  assert.equal(h.calls.some(call => call.path === '/activate-handoff'), false);
  const active = await transfer.activate();
  assert.equal(active.viewer_url, '/view#confirmed');
  assert.equal(h.saved.phase, 'activated');
  assert.ok(h.saved.baseline, 'the journal retains the baseline until the caller verifies live destination and cleans up');
});

test('unknown final ACK retries the exact durable body without replaying capture or terminal work', async () => {
  let lose = true;
  const h = harness({failAPI: path => path === '/finalize-handoff' && lose}), transfer = h.make();
  await transfer.prepare({url: 'https://example.test/'});
  await transfer.commitAndRetire();
  await assert.rejects(transfer.finalize(), /ack lost/);
  assert.equal(h.saved.phase, 'finalizing');
  const first = h.calls.at(-1).body;
  lose = false;
  await h.make().finalize();
  assert.deepEqual(h.calls.at(-1).body, first);
  assert.equal(h.removed, 1);
  assert.equal(h.captured, 1);
});

test('unknown storage/network tail stays pending after retirement and never activates baseline', async () => {
  const h = harness({failCapture: true}), transfer = h.make();
  await transfer.prepare({url: 'https://example.test/'});
  await transfer.commitAndRetire();
  await assert.rejects(transfer.finalize(), /tail unresolved/);
  assert.equal(h.saved.phase, 'retired');
  assert.equal(h.saved.baseline.url, 'https://example.test/');
  assert.equal(h.calls.some(call => ['/finalize-handoff', '/activate-handoff'].includes(call.path)), false);
});

test('an activated receipt without exact live confirmation retains journal and source backup', async () => {
  const h = harness({alive: false}), transfer = h.make();
  await transfer.prepare({url: 'https://example.test/'});
  await transfer.commitAndRetire();
  await transfer.finalize();
  await assert.rejects(transfer.activate(), {code: 'committed_transfer_pending'});
  assert.equal(h.saved.phase, 'finalized');
  assert.ok(h.saved.finalBody);
  assert.ok(h.saved.baseline);
});

test('reloading an activated transfer probes current native liveness instead of trusting cached alive', async () => {
  const h = harness(), transfer = h.make();
  await transfer.prepare({url: 'https://example.test/'});
  await transfer.commitAndRetire();
  await transfer.finalize();
  await transfer.activate();
  assert.equal(h.saved.receipt.alive, true);
  h.responses['/activate-handoff'].alive = false;
  await assert.rejects(h.make().activate(), {code: 'committed_transfer_pending'});
  assert.equal(h.calls.filter(call => call.path === '/activate-handoff').length, 2);
  assert.ok(h.saved.finalBody);
  assert.ok(h.saved.baseline);
});

test('only a new live native cleanup ACK releases the source backup and durable local journal',async()=>{
  const h=harness(),transfer=h.make();let released=0;
  await transfer.prepare({url:'https://example.test/'});await transfer.commitAndRetire();await transfer.finalize();await transfer.activate();
  h.responses['/ack-transfer'].alive=false;
  await assert.rejects(transfer.acknowledgeAndRelease(async()=>{released++;}),{code:'committed_transfer_pending'});
  assert.equal(released,0);assert.ok(h.saved.baseline);assert.ok(h.saved.finalBody);
  h.responses['/ack-transfer'].alive=true;
  await transfer.acknowledgeAndRelease(async()=>{released++;});
  assert.equal(released,1);assert.equal(h.saved,null);
});


test('native local journal deletion requires acknowledged exact final generation and durable completion',async()=>{
 const native=journalFactory(),journal=createCommittedJournal(native.factory);
 let record=await journal.write({version:1,operationId,owner,scope,phase:'preparing',baseline:{url:'https://example.test/'}});
 await assert.rejects(journal.remove(operationId,record),{code:'committed_transfer_binding'});
 for(const phase of ['prepared','commit-pending','committed','retiring','retired','finalizing','finalized','activated','acknowledged'])record=await journal.write({...record,phase,receipt:{finalPayloadDigest:'a'.repeat(64),finalGeneration:1}});
 await assert.rejects(journal.remove(operationId,{...record,receipt:{...record.receipt,finalGeneration:2}}),{code:'committed_transfer_binding'});
 native.hold();let done=false;const removing=journal.remove(operationId,record).then(()=>{done=true});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(done,false);assert.equal(native.records.has(operationId),true);
 native.release();await removing;assert.equal(await journal.read(operationId),null);
});
