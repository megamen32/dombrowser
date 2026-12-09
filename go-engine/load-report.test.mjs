import test from 'node:test';
import assert from 'node:assert/strict';
import {urlForReport, redactURLDetails, reportJSON, requestFailure, failureForReport} from './load-report.mjs';

test('load report removes sensitive URL components without changing navigation input', () => {
  const target = new URL('https://user:password@example.test/page?token=private-query#private-fragment');
  const original = target.href;
  assert.equal(urlForReport(target), 'https://example.test/page');
  assert.equal(target.href, original);
  const report = {hold: {target: original}, count: 2};
  const output = reportJSON(report);
  assert.deepEqual(JSON.parse(output), {hold: {target: 'https://example.test/page'}, count: 2});
  for (const secret of ['user:', 'password', 'private-query', 'private-fragment']) assert.ok(!output.includes(secret), secret);
  assert.equal(report.hold.target, original);
});

test('failed-load messages and nested diagnostics redact URL details too', () => {
  const first = 'https://example.test/page?token=first-private';
  const second = 'https://other.test/path#second-private';
  const report = {failure: {message: 'navigation failed for ' + first, upstreamErrors: [{url: second}]}};
  const output = reportJSON(report);
  assert.ok(!output.includes('first-private') && !output.includes('second-private'));
  assert.equal(JSON.parse(output).failure.message, 'navigation failed for https://example.test/page');
  assert.equal(redactURLDetails('GET ' + first + '\nnext ' + second), 'GET https://example.test/page\nnext https://other.test/path');
});

test('apostrophes in URL paths do not expose query or fragment details', () => {
  const value = "https://example.test/user's/page?token=private-apostrophe-query#private-apostrophe-fragment";
  const expected = "https://example.test/user's/page";
  assert.equal(redactURLDetails('GET ' + value), 'GET ' + expected);
  const output = reportJSON({failure: {message: 'failed: ' + value}});
  assert.equal(JSON.parse(output).failure.message, 'failed: ' + expected);
  for (const secret of ['private-apostrophe-query', 'private-apostrophe-fragment']) assert.ok(!output.includes(secret), secret);
});

test('structured failures omit untrusted messages, stacks and error fields', () => {
  const secret = 'private-unstructured-query';
  const error = new Error('remote body ' + encodeURIComponent('https://example.test/?token=' + secret));
  error.name = secret;
  error.code = secret;
  error.cause = {message: secret, code: secret};
  assert.deepEqual(failureForReport(error), {type: 'Error'});
  assert.ok(!reportJSON(failureForReport(error)).includes(secret));
  assert.deepEqual(failureForReport(new TypeError('fetch failed ' + secret, {cause: {code: 'ECONNREFUSED'}})), {type: 'TypeError', code: 'ECONNREFUSED'});
});

test('request failures retain operation and status without copying response text', () => {
  assert.deepEqual(failureForReport(requestFailure('/handoff', 503)), {type: 'Error', operation: '/handoff', status: 503, reason: 'http_status'});
  const error = requestFailure('/unknown?token=private-request', 200, 'private-reason');
  const output = reportJSON(failureForReport(error));
  assert.ok(!output.includes('private-'));
  assert.deepEqual(JSON.parse(output), {type: 'Error', operation: 'request', status: 200, reason: 'request_failed'});
});
