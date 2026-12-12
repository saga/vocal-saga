import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLiteraryReviewAcceptance, readPersistedLiteraryReviewEvidence } from '../src/documents/translationReviewAcceptance.ts';

const candidateId = (batchIndex) => 'candidate-' + batchIndex;
const batchStarted = (batchIndex) => ({
  type: 'batch.started',
  payload: { batchIndex, segmentIds: [candidateId(batchIndex)] },
});
const translationCompleted = (batchIndex, overrides = {}) => ({
  type: 'batch.translation.completed',
  payload: {
    batchIndex, candidateCount: 1, candidateSegmentIds: [candidateId(batchIndex)],
    reviewScheduled: true, ...overrides,
  },
});
const batchCompleted = (batchIndex, payload = {}) => ({
  type: 'batch.completed',
  payload: {
    batchIndex, candidateCount: 1,
    reviewCompleted: true, reviewStatus: 'completed',
    reviewDisposition: 'reviewed', qualityAccepted: true,
    unresolvedMustFixCount: 0, unresolvedMustFixIds: [],
    reviewMissingIds: [],
    reviewStages: [{ task: 'accuracyReview', status: 'completed', reviewedCount: 1, reviewedIds: [candidateId(batchIndex)], missingIds: [] }],
    ...payload,
  },
});
const candidateOptions = (...ids) => ({
  translationMode: 'literary', reviewEnabled: true, candidateSegmentIds: ids,
  candidateIntegrityErrors: [], unresolvedMustFixSegmentIds: [],
});

test('persisted candidate evidence rejects a result pointer to a different segment', () => {
  const responses = [
    [{
      segment_id: 's1',
      candidate_result_id: 'result-1',
      source_hash: 'source-hash',
      persisted_result_id: 'result-1',
      result_run_id: 'run-1',
      result_segment_id: 's2',
      accepted: 0,
      translation_text: 'candidate text',
      result_source_hash: 'source-hash',
    }],
    [],
  ];
  const db = {
    prepare() {
      return { all() { return responses.shift() || []; } };
    },
  };
  const evidence = readPersistedLiteraryReviewEvidence(db, 'run-1');
  assert.deepEqual(evidence.candidateSegmentIds, ['s1']);
  assert.deepEqual(evidence.candidateIntegrityErrors, ['s1:candidate-segment-mismatch']);
  assert.deepEqual(evidence.unresolvedMustFixSegmentIds, []);
});

test('automatic acceptance is allowed only when every persisted candidate has complete passing review evidence', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1), translationCompleted(1), batchCompleted(1),
    batchStarted(2), translationCompleted(2), batchCompleted(2),
  ], candidateOptions(candidateId(1), candidateId(2)));
  assert.deepEqual(decision, { allowed: true, blockedBatches: [] });
});

test('partial coverage, failure and timeout each block automatic acceptance', () => {
  for (const payload of [
    { reviewStatus: 'partial', reviewCompleted: false, reviewDisposition: 'needs_review', qualityAccepted: false },
    { reviewStatus: 'failed', reviewCompleted: false, reviewDisposition: 'needs_review', qualityAccepted: false },
    { reviewStatus: 'timeout', reviewCompleted: false, reviewDisposition: 'needs_review', qualityAccepted: false },
  ]) {
    const decision = evaluateLiteraryReviewAcceptance([
      batchStarted(1), translationCompleted(1), batchCompleted(1, payload),
    ], candidateOptions(candidateId(1)));
    assert.equal(decision.allowed, false);
    assert.equal(decision.blockedBatches[0].batchIndex, 1);
  }
});

test('a completed review with unresolved must-fix findings blocks automatic acceptance', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1), translationCompleted(1),
    batchCompleted(1, {
      reviewDisposition: 'needs_review',
      qualityAccepted: false,
      unresolvedMustFixCount: 1,
      unresolvedMustFixIds: ['p1'],
    }),
  ], candidateOptions(candidateId(1)));
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'review-disposition-not-accepted'));
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'quality-not-accepted'));
});

test('missing review completion fails closed for persisted candidates', () => {
  const decision = evaluateLiteraryReviewAcceptance(
    [batchStarted(1), translationCompleted(1)],
    candidateOptions(candidateId(1)),
  );
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'review-completion-event-missing'));
});

test('an entirely missing event history cannot make a persisted candidate auto-acceptable', () => {
  const decision = evaluateLiteraryReviewAcceptance([], candidateOptions('candidate-with-no-events'));
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'candidate-review-evidence-missing'));
  assert.ok(decision.blockedBatches.some((item) => item.reason.startsWith('candidate-batch-start-evidence-missing:')));
});

test('event-only candidate records cannot exceed or replace the persisted SQLite candidate set', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1), translationCompleted(1), batchCompleted(1),
  ], candidateOptions());
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'event-candidate-not-persisted:candidate-1'));
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'database-event-candidate-count-mismatch'));
});

test('qualityAccepted=false blocks even when disposition and review status claim success', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1), translationCompleted(1),
    batchCompleted(1, { qualityAccepted: false }),
  ], candidateOptions(candidateId(1)));
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'quality-not-accepted'));
});

test('unresolved must-fix findings read from SQLite independently block acceptance', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1), translationCompleted(1), batchCompleted(1),
  ], {
    ...candidateOptions(candidateId(1)),
    unresolvedMustFixSegmentIds: [candidateId(1)],
  });
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'database-unresolved-must-fix:candidate-1'));
});

test('candidate integrity errors block acceptance even when all review events claim success', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1), translationCompleted(1), batchCompleted(1),
  ], {
    ...candidateOptions(candidateId(1)),
    candidateIntegrityErrors: ['candidate-1:candidate-result-missing'],
  });
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'candidate-integrity-failed:candidate-1:candidate-result-missing'));
});

test('a candidate-producing batch without explicit review scheduling is blocked', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1),
    translationCompleted(1, { reviewScheduled: false }),
    batchCompleted(1),
  ], candidateOptions(candidateId(1)));
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'literary-review-not-scheduled'));
});

test('missing, partial or incomplete review-stage evidence blocks candidate acceptance', () => {
  for (const payload of [
    { reviewStages: undefined },
    { reviewStages: [{ task: 'accuracyReview', status: 'partial', missingIds: [] }] },
    { reviewStages: [{ task: 'accuracyReview', status: 'completed', missingIds: [candidateId(1)] }] },
  ]) {
    const decision = evaluateLiteraryReviewAcceptance([
      batchStarted(1), translationCompleted(1), batchCompleted(1, payload),
    ], candidateOptions(candidateId(1)));
    assert.equal(decision.allowed, false);
  }
});

test('completed review stages must each cover every persisted candidate', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1), translationCompleted(1), batchCompleted(1, {
      reviewStages: [
        { task: 'deterministic', status: 'completed', reviewedCount: 1, reviewedIds: [candidateId(1)], missingIds: [] },
        { task: 'accuracyReview', status: 'completed', reviewedCount: 0, reviewedIds: [], missingIds: [] },
      ],
    }),
  ], candidateOptions(candidateId(1)));
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'review-stage-coverage-mismatch:accuracyReview'));
});

test('a review stage cannot pass with the right count but the wrong reviewed segment ID', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1), translationCompleted(1),
    batchCompleted(1, {
      reviewStages: [{
        task: 'accuracyReview',
        status: 'completed',
        reviewedCount: 1,
        reviewedIds: ['different-segment'],
        missingIds: [],
      }],
    }),
  ], candidateOptions(candidateId(1)));
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'review-stage-coverage-mismatch:accuracyReview'));
});

test('any batch-reported review gap blocks acceptance even when a candidate ID is omitted from the missing list', () => {
  const decision = evaluateLiteraryReviewAcceptance([
    batchStarted(1), translationCompleted(1),
    batchCompleted(1, {
      reviewMissingIds: ['some-other-id'],
      reviewStages: [{ task: 'accuracyReview', status: 'completed', reviewedCount: 1, reviewedIds: [candidateId(1)], missingIds: [] }],
    }),
  ], candidateOptions(candidateId(1)));
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBatches.some((item) => item.reason === 'review-reports-missing-segments:1'));
});

test('non-literary or explicitly disabled review keeps the existing automatic acceptance path', () => {
  assert.equal(evaluateLiteraryReviewAcceptance(
    [], { translationMode: 'technical', reviewEnabled: true, candidateSegmentIds: ['candidate'] },
  ).allowed, true);
  assert.equal(evaluateLiteraryReviewAcceptance(
    [], { translationMode: 'literary', reviewEnabled: false, candidateSegmentIds: ['candidate'] },
  ).allowed, true);
});
