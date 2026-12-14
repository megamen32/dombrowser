import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCommittedBackend} from './committed-backend.mjs';

const owner = {transfer_id: 'op-1796900000000-897e95fe-4bfc-43ba-bf63-f8d9f9e1534e', source_instance: '5ddc8094-c0bf-4632-8b95-74d66cde7624',
  storage_scope: '38d367d3-83fd-4552-bb26-a21a78cfe66f', owner_capability_digest: 'c'.repeat(64)};
const finalID = 'op-1796900000001-41192c5f-87d1-4667-9173-781e72157861';
const tab = {sessionStorageTransferVersion: 1, sessionStorage: {version: 1, origins: []}};
const state = {storageVersion: 2, cookies: [], origins: []};
function fixture() {
  const calls = [], adopted = []; let receipt, lose, mutate;
  const backend = createCommittedBackend({adoptFinal: value => adopted.push(structuredClone(value)), request: async (action, payload, _timeout, raw) => {
    calls.push({action, payload: structuredClone(payload), raw: raw?.toString('utf8')});
    assert.equal(payload.committedStorageTransferVersion,1,'every private CST route must negotiate its protocol explicitly');
    if (action === 'open') receipt = {committedStorageTransferVersion: 1, ...owner, transfer_journal_id: 'journal-native', commit_token: 'token-native',
      baseline_digest: createHash('sha256').update(raw).digest('hex'), transfer_phase: 'prepared', transfer_revision: 1,
      deferredActivationVersion: 1, activation_state: 'prepared', storage_verified: true, session_id: 'baseline-session', activation_token: 'baseline-token',
      open_operation_id: owner.transfer_id, open_payload_digest: createHash('sha256').update(raw).digest('hex'), ...tab};
    if (action === 'commit-transfer') receipt = {...receipt, transfer_phase: 'committed', transfer_revision: 2};
    if (action === 'finalize-transfer') receipt = {...receipt, transfer_phase: 'final-prepared', transfer_revision: 3,
      final_operation_id: payload.final_operation_id, final_payload_digest: createHash('sha256').update(raw).digest('hex'), final_generation: 1,
      session_id: 'final-session', activation_token: 'final-token'};
    if (action === 'activate-transfer') receipt = {...receipt, transfer_phase: 'activated', transfer_revision: 4, activation_state: 'activated', alive: true, destination_document_id: 'native-real-document'};
    if (action === 'abort-transfer') receipt = {...receipt, transfer_phase: 'aborted', transfer_revision: 2, closed: true};
    if (mutate) mutate(receipt, action);
    if (action === lose) throw new Error('lost acknowledgement');
    return structuredClone(receipt);
  }});
  return {backend, calls, adopted, get receipt() { return receipt; }, lose(action) {lose = action;}, mutate(fn) {mutate = fn;},
    async prepare() {return backend.open({...owner, url: 'https://example.test/'}, state, 'dom', {language: 'en'}, tab);},
    binding() {const {transfer_journal_id, commit_token, baseline_digest} = receipt; return {...owner, transfer_journal_id, commit_token, baseline_digest};}
  };
}

test('CST baseline open retries identical private bytes and refuses an activated or unverified baseline', async () => {
  const f = fixture(); f.lose('open');
  await assert.rejects(f.prepare(), /lost acknowledgement/);
  assert.equal(f.calls.length, 2); assert.equal(f.calls[0].raw, f.calls[1].raw);
  f.lose(''); f.mutate(value => {value.storage_verified = false;});
  await assert.rejects(f.prepare(), {code: 'committed_transfer_pending'});
  f.mutate(value => {value.activation_state = 'activated';});
  await assert.rejects(f.prepare(), {code: 'committed_transfer_pending'});
});

test('CST finalization hashes exact native envelope and recovers only the accepted immutable final operation', async () => {
  const f = fixture(); await f.prepare(); const binding = f.binding();
  await f.backend.commit(binding); f.lose('finalize-transfer');
  const result = await f.backend.finalize({...binding, final_operation_id: finalID, source_retired: true, url: 'https://example.test/final'}, state, 'dom', {language: 'en'}, tab);
  assert.equal(result.transfer_phase, 'final-prepared');
  const sent = f.calls.find(call => call.action === 'finalize-transfer');
  assert.equal(result.final_payload_digest, createHash('sha256').update(sent.raw).digest('hex'));
  assert.equal(sent.payload.deferredActivationVersion, 1);
  assert.equal(f.calls.at(-1).action, 'transfer-status');
  assert.equal(f.adopted.at(-1).session_id, 'final-session');
  f.lose('');
  await assert.rejects(f.backend.finalize({...binding, final_operation_id: finalID, source_retired: true, url: 'https://example.test/changed'}, state, 'dom', {}, tab), {code: 'committed_transfer_binding'});
});

test('CST activation always probes exact native lineage and refuses dead or substituted final sessions', async () => {
  const f = fixture(); await f.prepare(); const binding = f.binding(); await f.backend.commit(binding);
  const final = await f.backend.finalize({...binding, final_operation_id: finalID, source_retired: true, url: 'https://example.test/final'}, state, 'dom', {}, tab);
  const args = {...binding, final_operation_id: finalID, final_payload_digest: final.final_payload_digest, final_generation: 1};
  await f.backend.activate(args);
  f.mutate((value, action) => {if (action === 'activate-transfer') value.alive = false;});
  await assert.rejects(f.backend.activate(args), {code: 'committed_transfer_pending'});
  assert.equal(f.calls.filter(call => call.action === 'transfer-status').length, 2);
  f.mutate((value, action) => {if (action === 'transfer-status') value.commit_token = 'different';});
  await assert.rejects(f.backend.activate(args), {code: 'committed_transfer_binding'});
});

test('CST precommit cancellation uses its journal CAS endpoint and never generic native abort', async () => {
  const f = fixture(); await f.prepare(); const result = await f.backend.abort(f.binding());
  assert.equal(result.closed, true); assert.equal(result.transfer_phase, 'aborted');
  assert.equal(f.calls.at(-1).action, 'abort-transfer');
  assert.equal(f.calls.some(call => ['abort-open', 'abort-prepared'].includes(call.action)), false);
});


test('lost initial prepared receipt recovers from native read-only status without allocating under an unknown adapter capability', async () => {
  const f = fixture(); await f.prepare(); const before = f.calls.length;
  const result = await f.backend.open({...owner, url: 'https://example.test/', recover_only: true}, state, 'dom', {language: 'en'}, tab);
  assert.equal(result.transfer_phase, 'prepared');
  assert.equal(f.calls[before].action, 'transfer-status');
  assert.match(f.calls[before].payload.baseline_digest, /^[a-f0-9]{64}$/);
  await assert.rejects(f.backend.open({...owner, url: 'https://different.test/', recover_only: true}, state, 'dom', {language: 'en'}, tab), {code: 'committed_transfer_binding'});
  assert.equal(f.calls.slice(before).some(call => call.action === 'open'), false);
});
