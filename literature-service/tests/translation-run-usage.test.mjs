import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { resolveRetryModel } from '../src/agents/taskProfiles.ts';

import {
  recordRunModelCall,
  takeRunCallStats,
  recordReviewAdaptiveOutcome,
  getReviewAdaptiveFeedback,
} from '../src/documents/translationRunUsage.ts';

test('run call ledger counts every real translation and review call, including retries and failures', () => {
  const runId = 'call-ledger-regression';
  recordRunModelCall(runId, {
    role: 'translation', stage: 'translate', durationMs: 120,
  });
  recordRunModelCall(runId, {
    role: 'translation', stage: 'translate', retry: true, failed: true, timedOut: true, durationMs: 300,
  });
  recordRunModelCall(runId, {
    role: 'review', stage: 'combined-review', durationMs: 240,
  });
  recordRunModelCall(runId, {
    role: 'review', stage: 'combined-review', retry: true, failed: true, durationMs: 80,
  });

  const stats = takeRunCallStats(runId);
  assert.ok(stats);
  assert.equal(stats.translationCalls, 2);
  assert.equal(stats.translationRetries, 1);
  assert.equal(stats.translationFailures, 1);
  assert.equal(stats.translationTimeouts, 1);
  assert.equal(stats.reviewCalls, 2);
  assert.equal(stats.reviewRetries, 1);
  assert.equal(stats.reviewFailures, 1);
  assert.equal(stats.byStage.translate.calls, 2);
  assert.equal(stats.byStage.translate.durationMs, 420);
  assert.equal(stats.byStage['combined-review'].calls, 2);
  assert.equal(stats.byStage['combined-review'].durationMs, 320);
  assert.equal(takeRunCallStats(runId), null, 'settling a Run clears its in-memory call ledger');
});

test('review adaptive feedback is isolated per Run and cleared with final call stats', () => {
  const runId = 'adaptive-ledger-regression';
  recordReviewAdaptiveOutcome(runId, { requestedSegments: 8, missingSegments: 2 });
  recordReviewAdaptiveOutcome(runId, { requestedSegments: 4, missingSegments: 0, failed: true });
  assert.deepEqual(getReviewAdaptiveFeedback(runId), {
    historicalMissingRate: 2 / 12,
    historicalFailureCount: 1,
  });
  takeRunCallStats(runId);
  assert.deepEqual(getReviewAdaptiveFeedback(runId), {
    historicalMissingRate: 0,
    historicalFailureCount: 0,
  });
});

test('plan.ready reports planned base calls while run.finished reports actual call statistics', () => {
  const source = readFileSync(new URL('../src/documents/translationRun.ts', import.meta.url), 'utf8');
  const planBlock = source.slice(source.indexOf("'plan.ready'"), source.indexOf("'run.context.ready'"));
  const finishBlock = source.slice(source.indexOf("'run.finished'"), source.indexOf('const finishedLine'));
  assert.match(planBlock, /plannedBaseModelCalls/);
  assert.match(planBlock, /plannedReviewStagesPerBatch/);
  assert.match(finishBlock, /callStats/);
  assert.match(source, /const callStats = takeRunCallStats\(runId\)/);
});


test('a failed structured-output attempt switches the next translation call to the configured fallback model', () => {
  const fallback = 'hy4flash-free';
  assert.equal(resolveRetryModel(fallback, 0), '');
  assert.equal(resolveRetryModel(fallback, 1), fallback);
  assert.equal(resolveRetryModel('auto', 1), '');

  const batchSource = readFileSync(new URL('../src/documents/translationRunBatch.ts', import.meta.url), 'utf8');
  assert.ok(batchSource.includes('resolveRetryModel(fallbackModel, attempt)'));
  assert.ok(batchSource.includes('translationBrief, retryModel'),
    'the selected retry model must be passed into the translation call');
});
