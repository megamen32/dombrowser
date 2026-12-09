import test from 'node:test';
import assert from 'node:assert/strict';
import {urlForReport, redactURLDetails, reportJSON} from './load-report.mjs';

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
