import {createHash} from 'node:crypto';
import {sessionStorageTransferOf} from './handoff.mjs';

const scope = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const operation = /^op-[1-9][0-9]{12}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const phases = new Set(['prepared', 'committed', 'final-ready', 'staging', 'final-prepared', 'activation-pending', 'activated', 'acknowledged', 'aborted']);
const immutable = ['transfer_id', 'source_instance', 'storage_scope', 'owner_capability_digest', 'transfer_journal_id', 'commit_token', 'baseline_digest'];
const finalKeys = ['final_operation_id', 'final_payload_digest', 'final_generation'];
const pending = () => Object.assign(Error('Committed browser transfer is pending; retain the exact journal and storage'), {status: 503, code: 'committed_transfer_pending'});
const conflict = () => Object.assign(Error('Committed browser transfer identity changed'), {status: 409, code: 'committed_transfer_binding'});

export function createCommittedBackend({request, adoptFinal = () => {}}) {
  const known = new Map();
  function identity(args, {prepared = true} = {}) {
    const result = {transfer_id: args.transfer_id ?? args.open_operation_id, source_instance: args.source_instance,
      storage_scope: args.storage_scope, owner_capability_digest: args.owner_capability_digest};
    if (!operation.test(result.transfer_id) || !scope.test(result.source_instance) || !scope.test(result.storage_scope) || !digest.test(result.owner_capability_digest)) throw conflict();
    if (prepared) {
      for (const key of ['transfer_journal_id', 'commit_token', 'baseline_digest']) result[key] = args[key];
      if (typeof result.transfer_journal_id !== 'string' || !result.transfer_journal_id || typeof result.commit_token !== 'string' || !result.commit_token || !digest.test(result.baseline_digest)) throw conflict();
    }
    return {...result,committedStorageTransferVersion:1};
  }
  function checked(value, expected, finalExpected) {
    if (value?.committedStorageTransferVersion !== 1 || !phases.has(value.transfer_phase) ||
        !Number.isSafeInteger(value.transfer_revision) || value.transfer_revision < 1 ||
        typeof value.transfer_journal_id !== 'string' || !value.transfer_journal_id || typeof value.commit_token !== 'string' || !value.commit_token || !digest.test(value.baseline_digest)) throw pending();
    if (Object.entries(expected).some(([key, target]) => value[key] !== target)) throw conflict();
    const previous = known.get(expected.transfer_id);
    if (previous && immutable.some(key => previous[key] !== value[key])) throw conflict();
    if (previous && value.transfer_revision < previous.transfer_revision) throw conflict();
    const hasFinal = value.final_operation_id !== undefined;
    if (hasFinal && (!operation.test(value.final_operation_id) || !digest.test(value.final_payload_digest) || !Number.isSafeInteger(value.final_generation) || value.final_generation < 1)) throw pending();
    if (previous?.final_operation_id && finalKeys.some(key => previous[key] !== value[key])) throw conflict();
    if (finalExpected && Object.entries(finalExpected).some(([key, target]) => value[key] !== target)) throw conflict();
    known.set(expected.transfer_id, Object.fromEntries([...immutable, ...finalKeys, 'transfer_revision'].filter(key=>value[key]!==undefined).map(key=>[key,value[key]])));
    if (['final-prepared', 'activation-pending', 'activated', 'acknowledged'].includes(value.transfer_phase)) {
      if (typeof value.session_id !== 'string' || !value.session_id || typeof value.activation_token !== 'string' || !value.activation_token || !hasFinal) throw pending();
      adoptFinal(value);
    }
    return value;
  }
  async function status(args, finalExpected) {
    const expected = identity(args);
    return checked(await request('transfer-status', expected), expected, finalExpected);
  }
  async function attempt(action, payload, expected, {raw, finalExpected} = {}) {
    let result;
    try { result = await request(action, payload, 30000, raw); }
    catch (error) {
      if (error.code === 'open_operation_conflict' || error.code === 'committed_transfer_binding') throw error;
      result = await request('transfer-status', expected);
    }
    return checked(result, expected, finalExpected);
  }
  return Object.freeze({
    async open(args, storageState, mode, environment, tabState) {
      const expected = identity(args, {prepared: false}), transfer = sessionStorageTransferOf(tabState);
      if (!transfer || transfer.sessionStorageTransferVersion !== 1) throw conflict();
      const payload = {url: args.url, pageState:args.pageState, storageState, mode, environment, storageTransferVersion: 2,
        deferredActivationVersion: 1, committedStorageTransferVersion: 1,
        open_operation_id: expected.transfer_id, source_instance: expected.source_instance,
        storage_scope: expected.storage_scope, owner_capability_digest: expected.owner_capability_digest, ...transfer};
      const raw = Buffer.from(JSON.stringify(payload)), baseline_digest = createHash('sha256').update(raw).digest('hex');
      const previous = known.get(expected.transfer_id);
      if (previous && previous.baseline_digest !== baseline_digest) throw conflict();
      let result;
      if (args.recover_only === true) {
        // Adapter capability admission is gone after a process restart. Read
        // only an already admitted exact baseline; absence must never allocate.
        result = await request('transfer-status', {...expected, baseline_digest});
      } else {
        try { result = await request('open', payload, 30000, raw); }
        catch (error) {
          if (error.code === 'open_operation_conflict') throw error;
          // The baseline token itself may be in the lost response. Retry only
          // the immutable same-operation open, never a generic activation route.
          result = await request('open', payload, 30000, raw);
        }
      }
      if (result?.transfer_phase !== 'prepared' || result.deferredActivationVersion !== 1 || result.activation_state !== 'prepared' || result.storage_verified !== true ||
          result.open_operation_id !== expected.transfer_id || result.open_payload_digest !== baseline_digest ||
          typeof result.session_id !== 'string' || !result.session_id || typeof result.activation_token !== 'string' || !result.activation_token ||
          JSON.stringify(sessionStorageTransferOf(result)) !== JSON.stringify(transfer)) throw pending();
      return checked(result, {...expected, baseline_digest});
    },
    status,
    async commit(args) {
      const expected = identity(args);
      return attempt('commit-transfer', {...expected, committedStorageTransferVersion: 1}, expected);
    },
    async finalize(args, storageState, mode, environment, tabState) {
      const expected = identity(args), transfer = sessionStorageTransferOf(tabState);
      if (args.source_retired !== true || !operation.test(args.final_operation_id) || args.final_operation_id === expected.transfer_id || transfer?.sessionStorageTransferVersion !== 1) throw conflict();
      const payload = {...expected, committedStorageTransferVersion: 1, deferredActivationVersion: 1, final_operation_id: args.final_operation_id, source_retired: true,
        url: args.url, pageState:args.pageState, storageState, mode, environment, storageTransferVersion: 2, ...transfer};
      const raw = Buffer.from(JSON.stringify(payload)), final_payload_digest = createHash('sha256').update(raw).digest('hex');
      const finalExpected = {final_operation_id: args.final_operation_id, final_payload_digest};
      return attempt('finalize-transfer', payload, expected, {raw, finalExpected});
    },
    async activate(args) {
      const expected = identity(args);
      if (!operation.test(args.final_operation_id) || !digest.test(args.final_payload_digest) || !Number.isSafeInteger(args.final_generation) || args.final_generation < 1) throw conflict();
      const finalExpected = Object.fromEntries(finalKeys.map(key => [key, args[key]]));
      // Reconcile current native ownership on every call, even if a cached
      // activated receipt previously said alive=true.
      const current = await status(expected, finalExpected);
      const result = await attempt('activate-transfer', {...expected, ...finalExpected,
        session_id: current.session_id, activation_token: current.activation_token}, expected, {finalExpected});
      if (!['activated', 'acknowledged'].includes(result.transfer_phase) || result.activation_state !== 'activated' || result.alive !== true ||
          typeof result.destination_document_id !== 'string' || !result.destination_document_id) throw pending();
      return result;
    },
    async abort(args) {
      const expected = identity(args);
      const result = await attempt('abort-transfer', expected, expected);
      if (result.transfer_phase !== 'aborted' || result.closed !== true) throw pending();
      return result;
    },
    async acknowledge(args) {
      const expected = identity(args), finalExpected = Object.fromEntries(finalKeys.map(key => [key, args[key]]));
      const current = await status(expected, finalExpected), proof = args.destination_proof;
      if (!proof || proof.alive !== true || proof.final_payload_digest !== current.final_payload_digest ||
          proof.storage_scope !== expected.storage_scope || proof.source_instance !== expected.source_instance ||
          typeof proof.document_id !== 'string' || !proof.document_id) throw conflict();
      const result=await attempt('ack-transfer', {...expected, ...finalExpected, destination_proof: proof}, expected, {finalExpected});
      if(result.transfer_phase!=='acknowledged'||result.alive!==true||result.destination_document_id!==proof.document_id)throw pending();
      return result;
    }
  });
}
