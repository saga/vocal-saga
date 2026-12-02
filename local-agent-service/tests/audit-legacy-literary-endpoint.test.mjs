import test from 'node:test';
import assert from 'node:assert/strict';
import { LEGACY_ENDPOINT, summarizeLegacyEndpointHistory } from '../scripts/audit-legacy-literary-endpoint.mjs';

test('legacy endpoint audit reports call counts and provider/model without request content', () => {
  const report = summarizeLegacyEndpointHistory([
    { created_at: '2026-12-01T10:00:00.000Z', status: 'success', provider: 'workbuddy', model: 'model-a', duration_ms: 1200, input_chars: 500, output_chars: 300 },
    { created_at: '2026-12-02T10:00:00.000Z', status: 'failed', provider: 'opencode', model: 'model-b', duration_ms: 700, input_chars: 400, output_chars: 0 },
  ], 100, 500, null, {
    firstRetainedAt: '2026-11-28T09:00:00.000Z',
    lastRetainedAt: '2026-12-02T12:00:00.000Z',
  });
  assert.equal(report.endpoint, 'POST ' + LEGACY_ENDPOINT);
  assert.equal(report.matchingCalls.count, 2);
  assert.equal(report.matchingCalls.byStatus.success, 1);
  assert.equal(report.matchingCalls.byStatus.failed, 1);
  assert.equal(report.matchingCalls.byProviderModel['workbuddy/model-a'], 1);
  assert.equal(report.matchingCalls.firstCallAt, '2026-12-01T10:00:00.000Z');
  assert.equal(report.matchingCalls.lastCallAt, '2026-12-02T10:00:00.000Z');
  assert.equal(report.retainedHistory.firstRetainedAt, '2026-11-28T09:00:00.000Z');
  assert.equal(report.retainedHistory.lastRetainedAt, '2026-12-02T12:00:00.000Z');
  assert.match(report.interpretation, /Calls exist/u);
  assert.equal(Object.hasOwn(report.matchingCalls.latestCalls[0], 'request_json'), false);
});

test('zero calls at history limit does not mean no historical use', () => {
  const report = summarizeLegacyEndpointHistory([], 500, 500);
  assert.equal(report.matchingCalls.count, 0);
  assert.equal(report.retainedHistory.atRetentionLimit, true);
  assert.match(report.interpretation, /older calls may have been evicted/u);
});

test('zero calls below history limit remains local-instance evidence', () => {
  const report = summarizeLegacyEndpointHistory([], 50, 500, '2026-11-01');
  assert.match(report.interpretation, /local-instance evidence only/u);
  assert.equal(report.filter.since, '2026-11-01');
});
