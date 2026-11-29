import test from 'node:test';
import assert from 'node:assert/strict';
import { applyChineseEditorialProfileReview } from '../src/documents/chineseEditorialProfile.ts';
import { collectReviewResults } from '../src/literaryReviewRun.ts';
import { buildChineseLiteraryEditingPrompt, buildChineseTargetOnlyVoiceContext, buildLiteraryReviewPrompt, isChineseLiteraryFindingGrounded } from '../src/literary.ts';

const base = {
  body: { target: 'zh-CN', chapterTitle: 'Chapter 1' },
  segments: [{
    id: 'p1',
    source: 'And my body, the side upon which I was lying, loyally preserving from the past an impression.',
    draft: '而我的身体，我躺着的那一侧，忠实地从过去保存着一种印象。',
    kind: 'paragraph',
  }],
  translationBrief: null,
  precedingSegments: [],
  voiceContext: {},
  contextGraph: null,
};

test('bilingual expression review and character-voice review have separate scopes', () => {
  const expression = buildLiteraryReviewPrompt({
    ...base, body: { ...base.body, styleReviewScope: 'expression' }, reviewFocus: 'style',
  }).systemPrompt;
  assert.match(expression, /双语文学表达审校阶段/);
  assert.match(expression, /Chinese Literary Editing/);
  assert.match(expression, /不必要的第一\/第二\/第三人称代词/);
  assert.match(expression, /“的、地、得”/);
  assert.match(expression, /英文语序/);
  assert.match(expression, /chinese_literary_editing/);

  const voice = buildLiteraryReviewPrompt({
    ...base, body: { ...base.body, styleReviewScope: 'voice' }, reviewFocus: 'style',
  }).systemPrompt;
  assert.match(voice, /人物声音与叙述风格审校阶段/);
  assert.doesNotMatch(voice, /Chinese Literary Editing/);
  assert.doesNotMatch(voice, /“的、地、得”/);
});

test('strong non-Chinese style review combines literary expression and voice without Chinese-only instructions', () => {
  const { systemPrompt } = buildLiteraryReviewPrompt({
    ...base, body: { ...base.body, target: 'ja', styleReviewScope: 'full' }, reviewFocus: 'style',
  });
  assert.match(systemPrompt, /完整双语文学审校/);
  assert.match(systemPrompt, /人物声音差异/);
  assert.doesNotMatch(systemPrompt, /Chinese Literary Editing/);
});

test('Chinese literary editing is not injected into non-Chinese style review', () => {
  const { systemPrompt } = buildLiteraryReviewPrompt({
    ...base,
    body: { ...base.body, target: 'ja', styleReviewScope: 'voice' },
    reviewFocus: 'style',
  });
  assert.doesNotMatch(systemPrompt, /Chinese Literary Editing/);
  assert.doesNotMatch(systemPrompt, /“的、地、得”/);
  assert.match(systemPrompt, /人物声音与叙述风格审校阶段/);
});

test('accuracy review does not receive Chinese copyediting instructions', () => {
  const { systemPrompt } = buildLiteraryReviewPrompt({ ...base, reviewFocus: 'accuracy' });
  assert.doesNotMatch(systemPrompt, /Chinese Literary Editing/);
  assert.doesNotMatch(systemPrompt, /“的、地、得”/);
  assert.match(systemPrompt, /准确性与专名审校阶段/);
});


test('Chinese literary editor receives only Chinese draft text and target-language memory', () => {
  const sourceOnly = 'SOURCE_SECRET: And my body, the side upon which I was lying.';
  const draft = '而我的身体，我躺着的那一侧，忠实地保存着一种印象。';
  const voiceContext = {
    styleGuideStatus: 'confirmed',
    styleGuide: { narrativeVoice: '克制、疏离，不主动解释人物心理' },
    entities: [{ source: 'Alice', target: '艾丽丝' }],
    relationships: [{ subject: 'Alice', predicate: 'knows', object: 'Bob' }],
    chapterSummaries: [{ chapter: 'Chapter 1', summary: sourceOnly }],
    characterVoices: [{
      characterId: 'char-alice', canonicalSourceName: 'Alice', targetName: '艾丽丝',
      aliases: ['Al'], status: 'confirmed', role: '叙述者',
      voiceCore: { register: '克制', syntaxRhythm: ['长句'] },
      evidence: [{ sourceQuote: sourceOnly, observation: 'source evidence must not leak' }],
    }],
    voiceAnchors: [{
      speakerId: 'char-alice', source: sourceOnly, target: '我不这么认为。',
      status: 'approved', tags: ['direct'],
    }],
    dialogueParticipants: [{ characterId: 'char-alice', role: 'speaker', confidence: 0.9 }],
    recentExamples: [{ source: sourceOnly, target: draft }],
  };
  const { systemPrompt, prompt } = buildChineseLiteraryEditingPrompt({
    body: { target: 'zh-CN', chapterTitle: 'Chapter 1' },
    segments: [{ id: 'p1', source: sourceOnly, draft, kind: 'paragraph' }],
    voiceContext,
  });
  assert.match(prompt, /而我的身体/);
  assert.match(prompt, /艾丽丝/);
  assert.match(prompt, /克制、疏离/);
  assert.doesNotMatch(prompt, /SOURCE_SECRET/);
  assert.doesNotMatch(prompt, /upon which I was lying/);
  assert.doesNotMatch(prompt, /Chapter 1/, 'source-language chapter labels are not part of the monolingual edit context');
  assert.doesNotMatch(prompt, /Alice/);
  assert.doesNotMatch(prompt, /source evidence must not leak/);
  assert.doesNotMatch(prompt, /最近/);
  assert.match(systemPrompt, /不会收到外文原文/);
  assert.match(systemPrompt, /原稿已经自然、准确/);
  assert.match(systemPrompt, /保守型中文文学编辑/);
  assert.match(systemPrompt, /最小必要修改/);
  assert.match(systemPrompt, /不得为了体现编辑工作而强行修改/);
  assert.match(systemPrompt, /不能明确证明自然度、声音或节奏有所改善/);
});

test('target-only voice projection removes source identity, quotations, summaries and relationships', () => {
  const projected = buildChineseTargetOnlyVoiceContext({
    styleGuideStatus: 'candidate',
    styleGuide: { narrativeVoice: 'must not be included' },
    entities: [{ source: 'Alice', target: '艾丽丝' }],
    relationships: [{ subject: 'Alice', object: 'Bob' }],
    chapterSummaries: [{ summary: 'source-derived plot summary' }],
    characterVoices: [{
      characterId: 'char-a', canonicalSourceName: 'Alice', targetName: '艾丽丝',
      aliases: ['Al'], status: 'confirmed', voiceCore: { register: '克制' },
      evidence: [{ sourceQuote: 'secret source quote' }],
    }],
    voiceAnchors: [{
      speakerId: 'char-a', source: 'secret source dialogue', target: '中文对白',
      status: 'approved',
    }],
    recentExamples: [{ source: 'secret source example', target: '已采纳的中文例句。', origin: 'manual' }],
  });
  const serialized = JSON.stringify(projected);
  assert.match(serialized, /艾丽丝/);
  assert.match(serialized, /中文对白/);
  assert.match(serialized, /已采纳的中文例句/);
  assert.doesNotMatch(serialized, /Alice|secret source|source-derived|must not be included/);
});

test('Chinese literary editing findings require a quoted target excerpt and do not permit source-based evidence', () => {
  const draft = '而我的身体，我躺着的那一侧，忠实地从过去保存着一种印象。';
  const targetExcerpt = '忠实地从过去保存着一种印象';
  assert.equal(isChineseLiteraryFindingGrounded(draft, targetExcerpt), true);
  assert.equal(isChineseLiteraryFindingGrounded(draft, 'This is an invented English source quote.'), false);
  assert.equal(isChineseLiteraryFindingGrounded(draft, 'x'), false);
  assert.equal(isChineseLiteraryFindingGrounded(draft, ''), false);
});


test('target-only editor preserves explicitly user-edited style guidance', () => {
  const projected = buildChineseTargetOnlyVoiceContext({
    styleGuideStatus: 'candidate',
    styleGuideOrigin: 'user-edited',
    styleGuide: { narrativeVoice: '用户明确要求保持克制。' },
  });
  assert.deepEqual(projected.styleGuide, { narrativeVoice: '用户明确要求保持克制。' });
});


test('confirmed book-level Chinese editorial profile is included without source-side material', () => {
  const projected = buildChineseTargetOnlyVoiceContext({
    chineseEditorialProfile: {
      narrativeVoice: '叙述克制，避免替人物解释心理。',
      register: '现代书面语，不使用网络口语。',
      rules: ['保留有意的重复和长句节奏。'],
      avoid: ['不要把所有句子改短。'],
    },
    recentExamples: [{ source: 'SOURCE_SECRET', target: '我仍记得那一天。' }],
  });
  const serialized = JSON.stringify(projected);
  assert.match(serialized, /叙述克制/);
  assert.match(serialized, /保留有意的重复/);
  assert.match(serialized, /我仍记得那一天/);
  assert.doesNotMatch(serialized, /SOURCE_SECRET/);
});


test('Chinese editorial profiles are default-adopted and can be explicitly rejected without an approval gate', () => {
  const base = {
    status: 'confirmed',
    confirmationSource: 'model-default',
    profileVersion: 2,
    sourceRevisionId: 'revision-1',
    sampleFingerprint: 'active-fingerprint',
    profile: { narrativeVoice: '自动启用的叙述声音。' },
    evidenceRefs: [],
  };
  const rejected = applyChineseEditorialProfileReview(base, 'reject', 'revision-1', '2026-10-31T01:00:00.000Z');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.confirmationSource, undefined);

  const rejectedWithoutEvidence = applyChineseEditorialProfileReview({
    ...base, evidenceRefs: [],
  }, 'reject', 'revision-1');
  assert.equal(rejectedWithoutEvidence.status, 'rejected');
});


test('independent Chinese editorial prompt preview is generated without source text', () => {
  const { systemPrompt, prompt } = buildChineseLiteraryEditingPrompt({
    body: { target: 'zh' },
    segments: [{ id: 'p1', draft: '只输入译文。', source: 'SOURCE_SECRET' }],
    voiceContext: {},
  });
  assert.match(systemPrompt, /不会收到外文原文/);
  assert.match(prompt, /只输入译文/);
  assert.doesNotMatch(prompt, /SOURCE_SECRET/);
});


test('review coverage requires a usable complete translation, not merely a returned segment ID', () => {
  const segments = [{ id: 'p1', source: 'He said nothing.', draft: '他什么也没说。' }];
  const invalid = collectReviewResults({
    results: [{ id: 'p1', findings: [] }],
  }, segments, 'accuracy', false);
  assert.deepEqual(invalid.reviewedIds, []);
  assert.equal(invalid.translations.p1, '他什么也没说。');

  const validUnchanged = collectReviewResults({
    results: [{ id: 'p1', finalTranslation: '他什么也没说。', findings: [] }],
  }, segments, 'accuracy', false);
  assert.deepEqual(validUnchanged.reviewedIds, ['p1']);
});
