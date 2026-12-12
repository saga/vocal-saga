import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseJsonl,
  validateBenchmarkDataset,
  summarizeEditorOutput,
  buildBlindReviewPacket,
} from '../scripts/run-chinese-literary-benchmark.mjs';

const rows = [
  {
    id: 'p1',
    source: 'And my body remembered the past.',
    draft: '而我的身体记得过去。',
    genre: 'memoir',
    sourceLang: 'en',
    targetLang: 'zh-CN',
    rights: { basis: 'public-domain', reference: 'Public-domain test fixture' },
  },
  {
    id: 'p2',
    source: 'She did not answer.',
    draft: '她没有回答。',
    genre: 'novel',
    sourceLang: 'en',
    targetLang: 'zh-CN',
    rights: { basis: 'user-owned', reference: 'User-authored test fixture' },
  },
];

test('benchmark JSONL parser and dataset validator enforce rights and stable IDs', () => {
  const parsed = parseJsonl(rows.map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(parsed.length, 2);
  const validated = validateBenchmarkDataset(parsed, { allowSmall: true });
  assert.equal(validated.length, 2);
  assert.equal(validated[0].sourceLang, 'en');
  assert.throws(() => validateBenchmarkDataset([{ ...rows[0], rights: undefined }], { allowSmall: true }), /rights/);
  assert.throws(() => validateBenchmarkDataset([rows[0], rows[0]], { allowSmall: true }), /重复/);
  assert.throws(() => validateBenchmarkDataset([{ ...rows[0], targetLang: 'en' }], { allowSmall: true }), /中文目标语言/);
  assert.throws(() => validateBenchmarkDataset([rows[0], { ...rows[1], sourceLang: 'fr' }], { allowSmall: true }), /混合源语言/);
  assert.throws(() => validateBenchmarkDataset([{ ...rows[0], sourceLang: 'auto' }], { allowSmall: true }), /不支持 auto/);
});

test('benchmark editor summary counts only explicitly reviewed segment IDs', () => {
  const summary = summarizeEditorOutput(rows, {
    translations: { p1: '而我的身体，仍记得过去。', p2: '她没有回答。' },
    reviewedIds: ['p1'],
    findings: [{ editingAspect: 'rhythm' }, { editingAspect: 'diction' }],
  });
  assert.equal(summary.reviewedCount, 1);
  assert.equal(summary.editedCount, 1);
  assert.equal(summary.unchangedCount, 0);
  assert.equal(summary.missingCount, 1);
  assert.deepEqual(summary.missingIds, ['p2']);
  assert.equal(summary.editRatePercent, 100);
  assert.deepEqual(summary.editingAspectCounts, { rhythm: 1, diction: 1 });
});

test('final benchmark edit counts compare against the model initial translation, not the supplied reference draft', () => {
  const summary = summarizeEditorOutput(rows, {
    initialTranslations: {
      p1: '而我的身体，仍记得过去。',
      p2: '她并未回答。',
    },
    translations: {
      p1: '而我的身体，仍记得过去。',
      p2: '她没有回答。',
    },
    reviewedIds: ['p1', 'p2'],
  });
  assert.equal(summary.editedCount, 1);
  assert.equal(summary.unchangedCount, 1);
  assert.equal(summary.editRatePercent, 50);
});

test('final benchmark edit counts compare against the model initial translation, not the supplied reference draft', () => {
  const summary = summarizeEditorOutput(rows, {
    initialTranslations: {
      p1: '而我的身体，仍记得过去。',
      p2: '她并未回答。',
    },
    translations: {
      p1: '而我的身体，仍记得过去。',
      p2: '她没有回答。',
    },
    reviewedIds: ['p1', 'p2'],
  });
  assert.equal(summary.editedCount, 1);
  assert.equal(summary.unchangedCount, 1);
  assert.equal(summary.editRatePercent, 50);
});

test('blind review packet never substitutes the initial draft for a missing model candidate', () => {
  const first = {
    initialTranslations: { p1: '初译甲。' },
    translations: { p1: '候选甲。' }, reviewedIds: ['p1'],
  };
  const second = {
    initialTranslations: { p1: '初译乙。', p2: '初译丙。' },
    translations: { p1: '候选乙。', p2: '她没有回答。' }, reviewedIds: ['p1', 'p2'],
  };
  const result = buildBlindReviewPacket(rows, first, second, false);
  assert.equal(result.packet.version, 3);
  assert.equal(result.packet.items[0].candidateAInitial, '初译甲。');
  assert.equal(result.packet.items[0].candidateA, '候选甲。');
  assert.equal(result.packet.items[0].candidateAStatus, 'reviewed');
  assert.equal(result.packet.items[1].candidateA, null);
  assert.equal(result.packet.items[1].candidateAStatus, 'missing');
  assert.equal(result.packet.items[1].candidateAInitial, null);
  assert.equal(result.packet.items[1].candidateB, '她没有回答。');
  assert.equal(result.packet.items[0].source, rows[0].source);
  assert.doesNotMatch(JSON.stringify(result.packet), /model-a|model-b|workbuddy|opencode/);
});

test('blind mapping swaps candidates without leaking model identities into reviewer packet', () => {
  const first = { initialTranslations: { p1: '初译甲。' }, translations: { p1: '候选甲。', p2: '她并未回答。' }, reviewedIds: ['p1', 'p2'] };
  const second = { initialTranslations: { p1: '初译乙。' }, translations: { p1: '候选乙。', p2: '她没有回答。' }, reviewedIds: ['p1', 'p2'] };
  const result = buildBlindReviewPacket(rows, first, second, true);
  assert.equal(result.mapping.candidateA, 'second');
  assert.equal(result.packet.items[0].candidateA, '候选乙。');
  assert.equal(result.packet.items[0].candidateB, '候选甲。');
});
