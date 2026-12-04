import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkLiteraryReviewSegments, planAdaptiveReviewChunks } from '../src/documents/reviewBatchPolicy.ts';

const segment = (id, source, draft = '译文') => ({ id, source, draft });

test('review batches stop at four segments', () => {
  const items = Array.from({ length: 9 }, (_, index) => segment('p' + index, '短句'));
  const groups = chunkLiteraryReviewSegments(items, 4, 3000);
  assert.deepEqual(groups.map((group) => group.length), [4, 4, 1]);
  assert.deepEqual(groups.flat().map((item) => item.id), items.map((item) => item.id));
});

test('review batches split at the source-character budget', () => {
  const items = [
    segment('p1', 'a'.repeat(1400)),
    segment('p2', 'b'.repeat(1400)),
    segment('p3', 'c'.repeat(400)),
    segment('p4', 'd'.repeat(1600)),
  ];
  const groups = chunkLiteraryReviewSegments(items, 4, 3000);
  assert.deepEqual(groups.map((group) => group.map((item) => item.id)), [['p1', 'p2'], ['p3', 'p4']]);
  assert.ok(groups.every((group) => group.reduce((sum, item) => sum + item.source.length, 0) <= 3000));
});

test('a single overlong paragraph remains whole and isolated', () => {
  const items = [
    segment('p1', 'a'.repeat(400)),
    segment('long', 'b'.repeat(3800)),
    segment('p3', 'c'.repeat(500)),
  ];
  const groups = chunkLiteraryReviewSegments(items, 4, 3000);
  assert.deepEqual(groups.map((group) => group.map((item) => item.id)), [['p1'], ['long'], ['p3']]);
  assert.equal(groups[1][0].source.length, 3800);
});

test('empty review input produces no artificial batches', () => {
  assert.deepEqual(chunkLiteraryReviewSegments([], 4, 3000), []);
});

test('adaptive review keeps short dialogue turns together and shrinks when context or history requires it', () => {
  const shortDialogue = Array.from({ length: 10 }, (_, index) =>
    segment('d' + index, '"Line ' + index + '," he said.', '“第' + index + '句，”他说。'));
  const keptWhole = planAdaptiveReviewChunks(shortDialogue, {
    reviewFocus: 'combined',
    contextChars: 4000,
  });
  assert.equal(keptWhole.groups.length, 1, '10 short dialogue lines should be reviewed in one continuous window');
  assert.equal(keptWhole.diagnostics.shrunkByHistory, false);

  const longDrafts = Array.from({ length: 8 }, (_, index) =>
    segment('l' + index, 's'.repeat(600), '译'.repeat(1500)));
  const splitByCombinedChars = planAdaptiveReviewChunks(longDrafts, {
    reviewFocus: 'combined',
    contextChars: 14000,
  });
  assert.ok(splitByCombinedChars.groups.length > 1,
    'heavy source+draft combined chars plus large context must split the review window');

  const shrunkOnHistory = planAdaptiveReviewChunks(shortDialogue, {
    reviewFocus: 'combined',
    contextChars: 4000,
    historicalMissingRate: 0.25,
    historicalFailureCount: 1,
  });
  assert.equal(shrunkOnHistory.diagnostics.shrunkByHistory, true);
  assert.ok(shrunkOnHistory.diagnostics.effectiveMaxSegments < keptWhole.diagnostics.effectiveMaxSegments);
});

test('adaptive review honors a configured one-segment limit and small character caps', () => {
  const items = [
    segment('a', 'a'.repeat(400), '译'.repeat(100)),
    segment('b', 'b'.repeat(400), '译'.repeat(100)),
    segment('c', 'c'.repeat(400), '译'.repeat(100)),
  ];
  const plan = planAdaptiveReviewChunks(items, {
    maxSegments: 1,
    maxSourceChars: 500,
    maxCombinedChars: 1_000,
    maxTotalInputChars: 4_000,
    contextChars: 2_800,
    reviewFocus: 'accuracy',
  });
  assert.deepEqual(plan.groups.map((group) => group.map((item) => item.id)), [['a'], ['b'], ['c']]);
  assert.equal(plan.diagnostics.effectiveMaxSegments, 1);
  assert.equal(plan.diagnostics.effectiveMaxSourceChars, 500);
  assert.equal(plan.diagnostics.effectiveMaxCombinedChars, 1_000);
});

test('adaptive review never expands the segment budget beyond the configured total input cap', () => {
  const items = [segment('a', 's'.repeat(700), '译'.repeat(500))];
  const plan = planAdaptiveReviewChunks(items, {
    maxSegments: 12,
    maxSourceChars: 6_000,
    maxCombinedChars: 12_000,
    maxTotalInputChars: 4_000,
    contextChars: 2_800,
    reviewFocus: 'accuracy',
  });
  assert.equal(plan.diagnostics.effectiveMaxCombinedChars, 1_200);
  assert.ok(plan.diagnostics.contextChars + plan.diagnostics.effectiveMaxCombinedChars <= 4_000);
});
