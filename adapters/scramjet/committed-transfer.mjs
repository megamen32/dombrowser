// CST1 moves supported storage after a durable commit. It never recreates a
// retired JavaScript realm and never replays storage or network intentions.
const scopePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const operationPattern = /^op-\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const copy = value => structuredClone(value);
function pending(message = 'Committed storage transfer is still pending') {
  return Object.assign(new Error(message), {code: 'committed_transfer_pending'});
}
function bindingError() {
  return Object.assign(new Error('Committed storage transfer binding does not match'), {code: 'committed_transfer_binding'});
}
function metadata(values, prefix) {
  const found = new Map();
  for (const value of values) {
    if (typeof value?.name !== 'string' || !value.name.startsWith(prefix)) continue;
    if (!Number.isSafeInteger(value.version) || value.version < 1 || found.has(value.name)) throw pending('Database inventory is not authoritative');
    found.set(value.name, {name: value.name, version: value.version});
  }
  if (found.size > 4096) throw pending('Database inventory exceeds the transfer budget');
  return [...found.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

const phases = new Map([
  ['preparing', new Set(['prepared'])], ['prepared', new Set(['commit-pending'])],
  ['commit-pending', new Set(['committed'])], ['committed', new Set(['retiring'])],
  ['retiring', new Set(['retired'])], ['retired', new Set(['finalizing'])],
  ['finalizing', new Set(['finalized'])], ['finalized', new Set(['activated'])], ['activated', new Set(['acknowledged'])], ['acknowledged', new Set()]
]);

export function createCommittedJournal(factory, {name = '__dombrowser_committed_transfers_v1', timeoutMs = 10000} = {}) {
  let connection;
  async function database() {
    if (!connection) connection = new Promise((resolve, reject) => {
      let done = false;
      const request = factory.open(name, 1);
      const timer = setTimeout(() => fail(pending('Local transfer journal is unavailable')), timeoutMs);
      const fail = error => {
        if (done) return; done = true; clearTimeout(timer);
        try { request.transaction?.abort(); } catch {}
        reject(error);
      };
      request.onblocked = request.onerror = () => fail(pending('Local transfer journal is unavailable'));
      request.onupgradeneeded = () => {
        try { request.result.createObjectStore('transfers', {keyPath: 'operationId'}); }
        catch { fail(pending('Local transfer journal schema is unavailable')); }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (done) { db.close(); return; }
        done = true; clearTimeout(timer);
        db.onversionchange = () => { db.close(); connection = undefined; };
        resolve(db);
      };
    }).catch(error => { connection = undefined; throw error; });
    return connection;
  }
  async function transaction(mode, action) {
    const db = await database();
    return new Promise((resolve, reject) => {
      let done = false, result, failure;
      // The durability hint is implemented by the supported Chrome runtime.
      // A platform which cannot honor it fails closed instead of downgrading.
      let tx;
      try { tx = db.transaction(['transfers'], mode, {durability: 'strict'}); }
      catch { reject(pending('Durable local transfer journal transactions are unavailable')); return; }
      if (tx.durability !== 'strict') {
        try { tx.abort(); } catch {}
        reject(pending('Strict local transfer journal durability was not confirmed')); return;
      }
      const finish = error => {
        if (done) return; done = true; clearTimeout(timer);
        error ? reject(error) : resolve(result === undefined ? null : copy(result));
      };
      const timer = setTimeout(() => {
        failure = pending('Local transfer journal acknowledgement is unresolved');
        try { tx.abort(); } catch {}
        finish(failure);
      }, timeoutMs);
      tx.oncomplete = () => finish(failure);
      tx.onabort = tx.onerror = () => finish(failure || pending('Local transfer journal transaction failed'));
      try {
        action(tx.objectStore('transfers'), value => { result = value; }, error => {
          failure = error; try { tx.abort(); } catch { finish(error); }
        });
      } catch (error) { failure = error; try { tx.abort(); } catch { finish(error); } }
    });
  }
  return Object.freeze({
    read(operationId) {
      if (!operationPattern.test(operationId)) return Promise.reject(bindingError());
      return transaction('readonly', (store, accept) => {
        const request = store.get(operationId);
        request.onsuccess = () => accept(request.result);
      });
    },
    write(record) {
      if (record?.version !== 1 || !operationPattern.test(record.operationId) || !scopePattern.test(record.owner) ||
          !scopePattern.test(record.scope) || !phases.has(record.phase)) return Promise.reject(bindingError());
      return transaction('readwrite', (store, accept, fail) => {
        const request = store.get(record.operationId);
        request.onsuccess = () => {
          const previous = request.result;
          if (!previous) {
            if (record.phase !== 'preparing' || record.journalRevision !== undefined) { fail(bindingError()); return; }
          } else if (previous.owner !== record.owner || previous.scope !== record.scope || previous.version !== record.version ||
              previous.journalRevision !== record.journalRevision || JSON.stringify(previous.baseline) !== JSON.stringify(record.baseline) ||
              previous.finalOperationId && previous.finalOperationId !== record.finalOperationId ||
              previous.finalBody && JSON.stringify(previous.finalBody) !== JSON.stringify(record.finalBody) ||
              record.phase !== previous.phase && !phases.get(previous.phase)?.has(record.phase)) {
            fail(bindingError()); return;
          }
          const next = {...copy(record), journalRevision: (previous?.journalRevision || 0) + 1};
          store.put(next); accept(next);
        };
      });
    },
    remove(operationId, expected) {
      return transaction('readwrite', (store, accept, fail) => {
        const request=store.get(operationId);
        request.onsuccess=()=>{
          const record=request.result;
          if(!record||record.phase!=='acknowledged'||record.owner!==expected.owner||record.scope!==expected.scope||
            record.receipt?.finalPayloadDigest!==expected.receipt?.finalPayloadDigest||record.receipt?.finalGeneration!==expected.receipt?.finalGeneration){fail(bindingError());return;}
          store.delete(operationId);accept(true);
        };
      });
    },
    async close() { const db = await connection; db?.close(); connection = undefined; }
  });
}

// IDB events belong to the parent execution context. A dead guest's missing
// complete/abort events cannot either release or permanently pin this barrier.
// Every admitted open/delete name must have been published synchronously to
// the parent before its native operation; current inventory alone is not enough.
export async function settleRetiredDatabases(factory, {scope, names, sourceRetired, timeoutMs = 10000}) {
  if (!scopePattern.test(scope) || !Array.isArray(names) || typeof sourceRetired !== 'function') throw new TypeError('Invalid native storage settlement');
  if (!sourceRetired()) throw pending('Source execution contexts have not retired');
  const prefix = '__dombrowser_storage_v2__|' + scope + '|';
  const first = metadata(await factory.databases(), prefix);
  const inventory = new Set(first.map(value => value.name));
  for (const name of names) {
    if (typeof name !== 'string' || !name.startsWith(prefix) || name.length > 131072) throw bindingError();
    inventory.add(name);
  }
  if (inventory.size > 4096) throw pending('Database inventory exceeds the transfer budget');
  const deadline = Date.now() + timeoutMs;
  for (const name of [...inventory].sort()) {
    if (!sourceRetired()) throw pending('Source execution contexts have not retired');
    await new Promise((resolve, reject) => {
      let settled = false, provisional = false, database;
      const finish = error => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        try { database?.close(); } catch {}
        error ? reject(error) : resolve();
      };
      const timer = setTimeout(() => finish(pending('Native database settlement is unresolved')), Math.max(0, deadline - Date.now()));
      let request;
      try { request = factory.open(name); }
      catch { finish(pending('Native database settlement is unresolved')); return; }
      request.onblocked = () => finish(pending('Native database settlement is blocked'));
      request.onupgradeneeded = event => {
        // Opening an absent name would create it. Abort that transaction, and
        // recognize absence only from the resulting native AbortError.
        provisional = event.oldVersion === 0;
        try { request.transaction.abort(); }
        catch { finish(pending('Native database absence could not be verified')); }
      };
      request.onerror = event => {
        event?.preventDefault?.();
        finish(provisional && request.error?.name === 'AbortError' ? undefined : pending('Native database settlement failed'));
      };
      request.onsuccess = () => {
        database = request.result;
        if (settled) { try { database.close(); } catch {} return; }
        database.onversionchange = () => finish(pending('Database inventory changed during settlement'));
        if (!sourceRetired()) { finish(pending('Source execution contexts have not retired')); return; }
        const stores = [...database.objectStoreNames];
        if (!stores.length) { finish(); return; }
        let transaction;
        try { transaction = database.transaction(stores, 'readwrite'); }
        catch { finish(pending('Native database barrier could not start')); return; }
        transaction.oncomplete = () => finish();
        transaction.onabort = transaction.onerror = () => finish(pending('Native database barrier failed'));
      };
    });
  }
  if (!sourceRetired()) throw pending('Source execution contexts have not retired');
  const settled = metadata(await factory.databases(), prefix);
  if (settled.some(value => !inventory.has(value.name))) throw pending('An unaccounted database appeared after retirement');
  return settled;
}

// The journal adapter must resolve write only after its native durable
// transaction completes. The coordinator deliberately has no delete/cleanup
// operation: its caller retains both copies through verified live activation.
export function createCommittedTransfer({journal, api, source, captureFinal, operationId, owner, scope, tabWitness,
  newOperationId = () => `op-${Date.now()}-${crypto.randomUUID()}`}) {
  if (!operationPattern.test(operationId) || !scopePattern.test(owner) || !scopePattern.test(scope)) throw bindingError();
  let busy = false;
  const exclusive = action => async (...args) => {
    if (busy) throw pending('A committed transfer operation is already running');
    busy = true;
    try { return await action(...args); } finally { busy = false; }
  };
  async function load() {
    const record = await journal.read(operationId);
    if (!record || record.version !== 1 || record.operationId !== operationId || record.owner !== owner || record.scope !== scope) throw bindingError();
    return record;
  }
  async function save(record) { return await journal.write(copy(record)) || record; }
  function check(receipt, record, phases, {final = false} = {}) {
    if (receipt?.committedStorageTransferVersion !== 1 || receipt.openOperationId !== operationId || receipt.handoffOwner !== owner ||
        receipt.storageScope !== scope || !phases.includes(receipt.transferPhase) || typeof receipt.nativeJournalId !== 'string' || !receipt.nativeJournalId ||
        typeof receipt.commitToken !== 'string' || !receipt.commitToken || !digestPattern.test(receipt.baselineDigest) ||
        !Number.isSafeInteger(receipt.transferRevision) || receipt.transferRevision < 1) throw bindingError();
    if (record.receipt && ['nativeJournalId', 'commitToken', 'baselineDigest'].some(key => receipt[key] !== record.receipt[key])) throw bindingError();
    if (record.receipt && receipt.transferRevision < record.receipt.transferRevision) throw bindingError();
    if (final && (receipt.finalOperationId !== record.finalBody?.finalOperationId || !digestPattern.test(receipt.finalPayloadDigest) ||
        record.receipt?.finalPayloadDigest && receipt.finalPayloadDigest !== record.receipt.finalPayloadDigest ||
        !Number.isSafeInteger(receipt.finalGeneration)||receipt.finalGeneration<1||record.receipt?.finalGeneration&&receipt.finalGeneration!==record.receipt.finalGeneration)) throw bindingError();
    return copy(receipt);
  }
  function identity(record) {
    const receipt = record.receipt;
    if (!receipt) throw bindingError();
    return {committedStorageTransferVersion: 1, openOperationId: operationId, storageScope: scope,
      nativeJournalId: receipt.nativeJournalId, commitToken: receipt.commitToken, baselineDigest: receipt.baselineDigest,
      transferRevision: receipt.transferRevision};
  }
  return Object.freeze({
    prepare: exclusive(async baseline => {
      let record = await journal.read(operationId);
      if (record) {
        record = await load();
        if (record.phase !== 'preparing') throw pending('The baseline operation already exists; recover its exact journal');
        if (baseline !== undefined && JSON.stringify(record.baseline) !== JSON.stringify(baseline)) throw bindingError();
      } else {
        if (!baseline || typeof baseline !== 'object') throw bindingError();
        record = await save({version: 1, operationId, owner, scope, phase: 'preparing', ...(tabWitness?{tabWitness}:{}), baseline: copy(baseline)});
      }
      // Unknown prepare acknowledgement retries the exact durable bytes under
      // the original operation, including after this controller was reloaded.
      const receipt = check(await api('/handoff', {...copy(record.baseline), committedStorageTransferVersion: 1, openOperationId: operationId, storageScope: scope}), record, ['prepared']);
      return copy((await save({...record, phase: 'prepared', receipt})).receipt);
    }),
    commitAndRetire: exclusive(async () => {
      let record = await load();
      if (['prepared', 'commit-pending'].includes(record.phase)) {
        record = await save({...record, phase: 'commit-pending'});
        const receipt = check(await api('/commit-handoff', identity(record)), record, ['committed']);
        // Both stores now acknowledge the same commit before any realm removal.
        record = await save({...record, phase: 'committed', receipt});
      }
      if (!['committed', 'retiring', 'retired'].includes(record.phase)) throw pending();
      if (record.phase === 'retired') {
        if (!source.retired()) throw pending('Source retirement proof changed');
        return copy(record.receipt);
      }
      record = await save({...record, phase: 'retiring'});
      if (!source.retired()) source.retire();
      if (!source.retired()) throw pending('Source execution contexts have not retired');
      return copy((await save({...record, phase: 'retired'})).receipt);
    }),
    finalize: exclusive(async () => {
      let record = await load();
      if (!source.retired() || !['retired', 'finalizing', 'finalized'].includes(record.phase)) throw pending('Source retirement is not confirmed');
      if (record.phase === 'finalized') return copy(record.receipt);
      if (record.phase === 'retired') {
        // A failure here retains the baseline and native storage. It never
        // creates a "best effort" final snapshot from unresolved intentions.
        const final = await captureFinal();
        if (!source.retired()) throw pending('Source retirement proof changed');
        const finalOperationId = newOperationId();
        if (!operationPattern.test(finalOperationId) || finalOperationId === operationId) throw bindingError();
        const finalBody = {...copy(final), ...identity(record), finalOperationId, sourceRetired: true};
        record = await save({...record, phase: 'finalizing', finalBody});
      }
      const receipt = check(await api('/finalize-handoff', copy(record.finalBody)), record, ['final-ready','staging','final-prepared'], {final: true});
      if(receipt.transferPhase!=='final-prepared')throw pending('Final supported storage is durable but native staging is still pending');
      return copy((await save({...record, phase: 'finalized', receipt})).receipt);
    }),
    activate: exclusive(async () => {
      let record = await load();
      if (!source.retired() || !['finalized', 'activated','acknowledged'].includes(record.phase)) throw pending('Final supported storage has not been acknowledged');
      // An old alive=true receipt is not evidence that the final process is
      // alive now. Reconcile this exact final lineage on every retry/reload.
      const receipt = check(await api('/activate-handoff', {...identity(record), sourceRetired: true,
        finalOperationId: record.finalBody.finalOperationId, finalPayloadDigest: record.receipt.finalPayloadDigest,finalGeneration:record.receipt.finalGeneration}), record, ['activated','acknowledged'], {final: true});
      if (receipt.handoffActivationState !== 'activated' || receipt.alive !== true || typeof receipt.viewer_url !== 'string' || !receipt.viewer_url || typeof receipt.destinationDocumentId!=='string'||!receipt.destinationDocumentId) throw pending('Destination activation is not confirmed alive');
      return copy((await save({...record, phase: record.phase==='acknowledged'?'acknowledged':'activated', receipt})).receipt);
    }),
    acknowledgeAndRelease: exclusive(async release => {
      let record=await load();
      if(!source.retired()||!['activated','acknowledged'].includes(record.phase)||typeof release!=='function')throw pending('Destination activation is not confirmed');
      const previous=record.receipt;
      const receipt=check(await api('/ack-transfer',{...identity(record),finalOperationId:record.finalBody.finalOperationId,
        finalPayloadDigest:previous.finalPayloadDigest,finalGeneration:previous.finalGeneration,
        destinationProof:{alive:true,final_payload_digest:previous.finalPayloadDigest,storage_scope:scope,source_instance:owner,document_id:previous.destinationDocumentId}}),
        record,['acknowledged'],{final:true});
      if(receipt.alive!==true||receipt.destinationDocumentId!==previous.destinationDocumentId)throw pending('Destination cleanup acknowledgement is not currently live');
      record=await save({...record,phase:'acknowledged',receipt});
      await release();
      await journal.remove(operationId,record);
      return copy(receipt);
    }),
    read: load
  });
}
