import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLiteraryReviewAcceptance } from '../src/documents/translationReviewAcceptance.ts';

const translationCompleted = (batchIndex) => ({
  type: 'batch.translation.completed',
  payload: { batchIndex, reviewScheduled: true },
});
const batchCompleted = (batchIndex, payload = {}) => ({
  type: 'batch.completed',
  payload: { batchIndex, reviewCompleted: true, reviewStatus: 'completed', ...payload },
});

test('automatic acceptance is allowed only when every reviewed literary batch passed', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    translationCompleted(1), batchCompleted(1),
    translationCompleted(2), batchCompleted(2),
  ], { translationMode: 'literary', reviewEnabled: true });
  assert.deepEqual(decision, { allowed: true, blockedBatches: [] });
});

test('partial coverage, failure and timeout each block automatic acceptance', () => {
  for (const payload of [
    { reviewStatus: 'partial', reviewCompleted: false, reviewDisposition: 'needs_review' },
    { reviewStatus: 'failed', reviewCompleted: false, reviewDisposition: 'needs_review' },
    { reviewStatus: 'timeout', reviewCompleted: false, reviewDisposition: 'needs_review' },
  ]) {
    const decision = evaluateLiteraryReviewAcceptance([
      translationCompleted(1), batchCompleted(1, payload),
    ], { translationMode: 'literary', reviewEnabled: true });
    assert.equal(decision.allowed, false);
    assert.equal(decision.blockedBatches[0].batchIndex, 1);
  }
});

test('a completed review with unresolved must-fix findings still blocks automatic acceptance', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    translationCompleted(1),
    batchCompleted(1, {
      reviewCompleted: true,
      reviewStatus: 'completed',
      reviewDisposition: 'needs_review',
      qualityAccepted: false,
      unresolvedMustFixCount: 1,
      unresolvedMustFixIds: ['p1'],
    }),
  ], { translationMode: 'literary', reviewEnabled: true });
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.blockedBatches, [{ batchIndex: 1, reason: 'completed' }],
    'the review finished, but its unresolved quality disposition still blocks acceptance');
});

test('a missing batch review completion fails closed', () => {
  const decision = evaluateLiteraryReviewAcceptance(
    [translationCompleted(1)],
    { translationMode: 'literary', reviewEnabled: true },
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.blockedBatches[0].reason, 'review-completion-event-missing');
});

test('non-literary or explicitly disabled review keeps the existing automatic acceptance path', () => {
  assert.equal(evaluateLiteraryReviewAcceptance(
    [translationCompleted(1)], { translationMode: 'technical', reviewEnabled: true },
  ).allowed, true);
  assert.equal(evaluateLiteraryReviewAcceptance(
    [translationCompleted(1)], { translationMode: 'literary', reviewEnabled: false },
  ).allowed, true);
});
test('a candidate-producing batch without review-scheduling evidence fails closed', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchCompleted(1, { candidateCount: 2, reviewCompleted: true, reviewStatus: 'completed' }),
  ], { translationMode: 'literary', reviewEnabled: true });
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.blockedBatches, [
    { batchIndex: 1, reason: 'review-schedule-event-missing' },
  ]);
});
