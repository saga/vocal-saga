import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkLiteraryReviewSegments } from '../src/documents/reviewBatchPolicy.ts';

const segment = (id, source) => ({ id, source, draft: '译文' });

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