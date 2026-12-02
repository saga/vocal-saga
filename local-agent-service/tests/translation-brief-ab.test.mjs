import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMatchedBlindPacket, summarizeBriefRun, validateComparableRuns, validateComparableBriefSnapshots } from '../scripts/run-translation-brief-ab.mjs';

test('TranslationBrief A/B packet pairs identical source segments and keeps mapping separate', () => {
  const before = [
    { id: 's1', source: 'Alice entered.', sourceHash: 'h1', translation: '爱丽丝走了进来。', contextPath: 'Chapter I' },
    { id: 's2', source: 'Bob waited.', sourceHash: 'h2', translation: '鲍勃在等候。', contextPath: 'Chapter I' },
  ];
  const after = [
    { id: 's1', source: 'Alice entered.', sourceHash: 'h1', translation: '爱丽丝走进房间。', contextPath: 'Chapter I' },
    { id: 's2', source: 'Bob waited.', sourceHash: 'h2', translation: '鲍勃等在那里。', contextPath: 'Chapter I' },
  ];
  const first = buildMatchedBlindPacket(before, after, 'fixed-seed');
  const second = buildMatchedBlindPacket(before, after, 'fixed-seed');
  assert.deepEqual(first, second);
  assert.equal(first.packet.items.length, 2);
  assert.equal(first.packet.items[0].source, 'Alice entered.');
  assert.equal(first.mapping.candidateA === 'before' || first.mapping.candidateA === 'after', true);
  assert.equal(Object.hasOwn(first.packet.items[0], 'sourceHash'), false);
  assert.equal(Object.hasOwn(first.packet.items[0], 'candidateBefore'), false);
});

test('TranslationBrief comparison rejects non-matched runs and incomplete candidates', () => {
  const beforeRun = { translationMode: 'literary', sourceRevisionId: 'src', sourceLang: 'en', targetLang: 'zh', provider: 'workbuddy', model: 'm', promptRevisionId: 'p1', literaryMemoryRevisionId: 'm1', reviewEnabled: true };
  const afterRun = { ...beforeRun };
  assert.throws(() => validateComparableRuns(beforeRun, { ...afterRun, model: 'other' }, [], []), /Provider and model/u);
  assert.throws(() => validateComparableRuns(beforeRun, afterRun,
    [{ id: 's1', translation: 'x' }], []), /exactly the same source segment IDs/u);
  assert.throws(() => validateComparableRuns(beforeRun, afterRun,
    [{ id: 's1', translation: '' }], [{ id: 's1', translation: 'x' }]), /complete candidate translations/u);
});

test('TranslationBrief Run metrics only count translation-stage prompt and token events', () => {
  const run = { runId: 'r1', status: 'completed', provider: 'workbuddy', model: 'm', sourceRevisionId: 'src', promptRevisionId: 'p', counts: { total: 1 } };
  const events = [
    { type: 'batch.prompt.ready', payload: { stage: 'translate', systemPromptChars: 100, userPromptChars: 300, translationBriefChars: 80 } },
    { type: 'batch.prompt.ready', payload: { stage: 'accuracyReview', systemPromptChars: 50, userPromptChars: 50 } },
    { type: 'model.usage', payload: { stage: 'translate', inputTokens: 1000, totalInputTokens: 1000, outputTokens: 250, cacheReadTokens: 100, cacheCreationTokens: 200 } },
    { type: 'model.usage', payload: { stage: 'accuracyReview', inputTokens: 500, outputTokens: 100 } },
  ];
  const rows = [{ id: 's1', source: 'hello', translation: '你好' }];
  const summary = summarizeBriefRun(run, events, [{ contextChars: 80 }], rows);
  assert.equal(summary.prompt.userPromptChars, 300);
  assert.equal(summary.usage.calls, 1);
  assert.equal(summary.usage.inputTokens, 1000);
  assert.equal(summary.usage.outputTokens, 250);
});

test('TranslationBrief A/B requires identical Prompt/Memory/review settings and actually different Brief hashes', () => {
  const base = {
    translationMode: 'literary', sourceRevisionId: 'src', sourceLang: 'en', targetLang: 'zh',
    provider: 'workbuddy', model: 'm', promptRevisionId: 'prompt-1',
    literaryMemoryRevisionId: 'memory-1', reviewEnabled: true,
  };
  const rows = [{ id: 's1', translation: 'x' }];
  assert.throws(() => validateComparableRuns(base, { ...base, promptRevisionId: 'prompt-2' }, rows, rows), /Prompt revisions must be identical/u);
  assert.throws(() => validateComparableRuns(base, { ...base, literaryMemoryRevisionId: 'memory-2' }, rows, rows), /LiteraryMemory revisions must be identical/u);
  assert.throws(() => validateComparableRuns(base, { ...base, reviewEnabled: false }, rows, rows), /Review settings must be identical/u);
  const before = [{ batchIndex: 0, sourceSegmentIds: ['s1'], contextHash: 'brief-old' }];
  const after = [{ batchIndex: 0, sourceSegmentIds: ['s1'], contextHash: 'brief-new' }];
  assert.deepEqual(validateComparableBriefSnapshots(before, after), { batchCount: 1, changedBatchCount: 1 });
  assert.throws(() => validateComparableBriefSnapshots(before, before), /fingerprints are identical/u);
  assert.throws(() => validateComparableBriefSnapshots(before, [{ ...after[0], sourceSegmentIds: ['s2'] }]), /batch membership must be identical/u);
});
