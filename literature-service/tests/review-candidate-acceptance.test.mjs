import test from 'node:test';
import assert from 'node:assert/strict';
import { collectReviewResults } from '../src/literaryReviewRun.ts';

const segment = {
  id: 'p1',
  source: 'He whispered, "Come back soon."',
  draft: '他低声说：“很快回来。”',
};

function review({ category = 'accuracy', priority = 'must_fix', finalTranslation, revisedExcerpt, styleReviewScope = 'expression' }) {
  const finding = {
    category,
    priority,
    sourceExcerpt: 'Come back soon.',
    draftExcerpt: '很快回来',
    reason: '当前译文存在需要修复的问题。',
    suggestion: '给出有证据的修订。',
    ...(revisedExcerpt ? { revisedExcerpt } : {}),
    ...(category === 'style' ? { dimension: 'register' } : {}),
  };
  return collectReviewResults(
    { results: [{ id: 'p1', finalTranslation, findings: [finding] }] },
    [segment],
    category === 'style' ? 'style' : 'accuracy',
    false,
    styleReviewScope,
  );
}

test('does not adopt a complete candidate when a must-fix excerpt remains unrepaired', () => {
  const result = review({
    finalTranslation: '他轻声说：“很快回来。”',
  });
  assert.equal(result.translations.p1, segment.draft);
  assert.equal(result.findings[0].priority, 'must_fix');
  assert.equal(result.findings[0].applicationStatus, 'pending');
  assert.deepEqual(result.reviewedIds, ['p1']);
});

test('adopts a must-fix candidate only after the quoted defect is actually removed', () => {
  const result = review({
    finalTranslation: '他轻声说：“尽快回来。”',
  });
  assert.equal(result.translations.p1, '他轻声说：“尽快回来。”');
  assert.equal(result.findings[0].applicationStatus, 'applied');
});

test('optional style preferences do not automatically replace the initial translation', () => {
  const result = review({
    category: 'style',
    priority: 'optional',
    finalTranslation: '他轻轻地说道：“尽快回来。”',
  });
  assert.equal(result.translations.p1, segment.draft);
  assert.equal(result.findings[0].priority, 'optional');
  assert.equal(result.findings[0].applicationStatus, 'pending');
});

test('objective style repairs can be adopted only when their evidence is repaired', () => {
  const result = review({
    category: 'style',
    priority: 'must_fix',
    finalTranslation: '他轻声说：“尽快回来。”',
  });
  assert.equal(result.translations.p1, '他轻声说：“尽快回来。”');
  assert.equal(result.findings[0].priority, 'must_fix');
  assert.equal(result.findings[0].applicationStatus, 'applied');
});

test('voice-only findings remain advisory even if a model labels them must-fix', () => {
  const result = review({
    category: 'style',
    priority: 'must_fix',
    finalTranslation: '他轻声说：“尽快回来。”',
    styleReviewScope: 'voice',
  });
  assert.equal(result.translations.p1, segment.draft);
  assert.equal(result.findings[0].priority, 'optional');
  assert.equal(result.findings[0].applicationStatus, 'pending');
});
