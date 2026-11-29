import test from 'node:test';
import assert from 'node:assert/strict';

process.env.LOCAL_AGENT_REVIEW_CHINESE_EDITORIAL_TIMEOUT_MS = '210000';
process.env.LOCAL_AGENT_REVIEW_STYLE_TIMEOUT_MS = '270000';
process.env.LOCAL_AGENT_REVIEW_ACCURACY_TIMEOUT_MS = '330000';

const {
  ACCURACY_REVIEW_TIMEOUT_MS,
  CHINESE_EDITORIAL_TIMEOUT_MS,
  STYLE_REVIEW_TIMEOUT_MS,
  REVIEW_BATCH_MAX_SEGMENTS,
  REVIEW_BATCH_MAX_SOURCE_CHARS,
  getReviewTimeoutMs,
} = await import('../src/config.ts');

test('literary review task timeouts are independently configurable', () => {
  assert.equal(CHINESE_EDITORIAL_TIMEOUT_MS, 210000);
  assert.equal(STYLE_REVIEW_TIMEOUT_MS, 270000);
  assert.equal(ACCURACY_REVIEW_TIMEOUT_MS, 330000);
  assert.equal(getReviewTimeoutMs('chineseEditorial'), 210000);
  assert.equal(getReviewTimeoutMs('styleReview'), 270000);
  assert.equal(getReviewTimeoutMs('accuracyReview'), 330000);
});

test('review chunk limits default to four segments and three thousand source characters', () => {
  assert.equal(REVIEW_BATCH_MAX_SEGMENTS, 4);
  assert.equal(REVIEW_BATCH_MAX_SOURCE_CHARS, 3000);
});