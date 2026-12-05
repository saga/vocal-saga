import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBatches, buildStandaloneReviewContextGraph, buildStandaloneReviewMemory, buildStandaloneReviewVoiceContext, buildUserPrompt, chunkMissingTranslationItems, mergeConfirmedMemoryNameMappings } from '../src/documents/translationAgent.ts';
import { buildCanonicalTermProtections, canonicalMarkerCountsMatch, maskCanonicalTermText, normalizeContextDeltaCanonicalTargets, protectCanonicalReviewSegments, restoreCanonicalMarkersDeep, restoreCanonicalTermMarkers } from '../src/documents/canonicalTermProtection.ts';
import { normalizeDocumentTranslationStrategy } from '../src/documents/documentStrategy.ts';
import { buildProjectVoiceContext } from '../src/documents/voiceContext.ts';
import { LITERARY_TRANSLATION_CONTRACT } from '../src/documents/translationSchema.ts';
import { isLiteraryReviewFindingGrounded } from '../src/literary.ts';

test('literary Project Agent separates preceding context from translatable segments', () => {
  const memory = {
    version: 2,
    entities: [],
    relationships: [],
    styleGuide: { narrativeVoice: '克制的第三人称' },
    chapterSummaries: [
      { chapter: 'Chapter 1', summary: 'Alice arrives at the estate.' },
      { chapter: 'Chapter 2', summary: 'Bob conceals an important letter.' },
      { chapter: 'Chapter 3', summary: 'Alice and Bob agree to speak honestly.' },
      { chapter: 'Chapter 4', summary: 'Alice confronts Bob about the letter.' },
      { chapter: 'Chapter 5', summary: 'A later event that should not leak into Chapter 4.' },
    ],
    recentExamples: [],
    characterVoices: [
      {
        characterId: 'char-alice', canonicalSourceName: 'Alice', targetName: '艾丽丝',
        aliases: [], status: 'confirmed', confidence: 0.95,
        voiceCore: { syntaxRhythm: ['短反问'] }, contrastRules: [],
        evidence: [{
          segmentId: 'ch1-p1', sourceQuote: 'Alice asked Bob',
          dimension: 'discourse', observation: '有明确的说话归属标记', confidence: 0.95,
        }],
        openQuestions: [],
      },
      {
        characterId: 'char-bob', canonicalSourceName: 'Bob', targetName: '鲍勃',
        aliases: [], status: 'confirmed', confidence: 0.8,
        voiceCore: { register: '简短回答' }, contrastRules: [],
        evidence: [{
          segmentId: 'ch1-p2', sourceQuote: 'Bob answered',
          dimension: 'register', observation: '简短回应', confidence: 0.8,
        }],
        openQuestions: [],
      },
    ],
    relationshipVoiceRules: [],
    voiceAnchors: [{
      anchorId: 'alice-cross-chapter', speakerId: 'char-alice', addresseeId: 'char-bob',
      source: 'You never listen to me.', target: '你从来不听我说话。',
      chapter: 'Chapter 1', segmentId: 'ch1-p1', status: 'approved', approvedBy: 'user',
      attributionEvidence: 'Alice asked Bob', attributionConfidence: 0.95, tags: ['reproach'],
    }],
    openQuestions: [],
  };
  const context = {
    project: { title: 'Example Novel', format: 'epub' },
    run: { sourceLang: 'en', targetLang: 'zh', translationMode: 'literary' },
    prompt: { config: { glossary: null }, userPromptTemplate: '' },
    memory,
  };
  const preceding = [{ id: 'previous-1', text: 'Alice asked Bob, “Will you listen?”', contextPath: 'Chapter 4' }];
  const translatable = [{ id: 'current-1', text: 'He looked away.', contextPath: 'Chapter 4' }];
  const prompt = buildUserPrompt('', translatable, context, preceding);
  const payloadStart = prompt.indexOf('{');
  const payload = JSON.parse(prompt.slice(payloadStart));

  assert.deepEqual(payload.segments.map((segment) => segment.id), ['current-1']);
  assert.deepEqual(payload.precedingSegments.map((segment) => segment.id), ['previous-1']);
  assert.equal(payload.voiceContext.scene.segmentIds.includes('previous-1'), false,
    'preceding source provides disambiguation only and must not become a translation output ID');
  assert.deepEqual(payload.voiceContext.characterVoices.map((profile) => profile.characterId), ['char-alice', 'char-bob']);
  assert.deepEqual(payload.voiceContext.voiceAnchors.map((anchor) => anchor.anchorId), ['alice-cross-chapter']);
  assert.deepEqual(
    payload.voiceContext.chapterSummaries.map((item) => item.chapter),
    ['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4'],
    'literary translation receives the current and preceding chapter summaries, but not future chapters',
  );
  assert.equal(payload.voiceContext.policyVersion, 'character-voice-v5-default-adoption');
});


test('literary context matches Latin character names as words, not accidental substrings', () => {
  const profile = (characterId, canonicalSourceName, targetName) => ({
    characterId, canonicalSourceName, targetName, aliases: [], status: 'confirmed', confidence: 0.9,
    voiceCore: { register: 'measured' }, contrastRules: [],
    evidence: [{
      segmentId: 'evidence-1', sourceQuote: canonicalSourceName + ' spoke',
      dimension: 'register', observation: 'observable speech pattern', confidence: 0.9,
    }],
    openQuestions: [],
  });
  const memory = {
    entities: [
      { source: 'Ann', target: '安', kind: 'person', aliases: [] },
      { source: 'Alice', target: '艾丽丝', kind: 'person', aliases: ['A.'] },
    ],
    relationships: [
      { subject: 'Ann', predicate: 'trusts', object: 'Unknown', reviewStatus: 'confirmed' },
    ],
    styleGuide: {},
    chapterSummaries: [
      { chapter: 'Chapter 10', summary: 'A later event.' },
      { chapter: 'Chapter 11', summary: 'Another later event.' },
    ],
    recentExamples: [],
    characterVoices: [
      profile('char-ann', 'Ann', '安'),
      profile('char-alice', 'Alice', '艾丽丝'),
    ],
    relationshipVoiceRules: [],
    voiceAnchors: [],
  };
  const context = buildProjectVoiceContext(
    memory,
    [{ id: 'current', text: 'The annual report says Alice left. Annabelle stayed.' }],
    'Unmapped Chapter',
  );

  assert.deepEqual(context.chapterSummaries, [],
    'do not inject unscoped summaries that could describe unrelated or later chapters');
  assert.deepEqual(context.characterVoices.map((item) => item.characterId), ['char-alice']);
  assert.deepEqual(context.entities.map((item) => item.source), ['Alice']);
  assert.deepEqual(context.relationships, [],
    'relationship memory should not be injected just because an unrelated name is a substring');
});

test('single-letter aliases do not inject a character profile into unrelated prose', () => {
  const context = buildProjectVoiceContext({
    entities: [],
    relationships: [],
    styleGuide: {},
    chapterSummaries: [],
    recentExamples: [],
    characterVoices: [{
      characterId: 'char-alice', canonicalSourceName: 'Alice', targetName: '艾丽丝',
      aliases: ['A.'], status: 'confirmed', confidence: 0.9,
      voiceCore: { register: 'measured' }, contrastRules: [],
      evidence: [{
        segmentId: 'evidence-1', sourceQuote: 'Alice spoke.',
        dimension: 'register', observation: 'measured speech', confidence: 0.9,
      }],
      openQuestions: [],
    }],
    relationshipVoiceRules: [],
    voiceAnchors: [],
  }, [{ id: 'current', text: 'A dog barked near the gate.' }], 'Chapter 1');

  assert.deepEqual(context.characterVoices, [],
    'the article "A" must not be treated as a reliable mention of the alias "A."');
});

test('document batch sessions isolate runs, roles, and batch indices while remaining stable across retries', async () => {
  const { buildDocumentBatchSessionScope } = await import('../src/documents/translationAgent.ts');
  const base = {
    projectId: 'project-a',
    runId: 'run-a',
    promptRevisionId: 'prompt-7',
    role: 'translation',
    translationMode: 'literary',
    batchIndex: 1,
  };
  const firstAttempt = buildDocumentBatchSessionScope(base);
  const retryAttempt = buildDocumentBatchSessionScope(base);
  assert.equal(firstAttempt, retryAttempt, 'a retry of the same batch should reuse its own session');
  assert.notEqual(
    firstAttempt,
    buildDocumentBatchSessionScope({ ...base, batchIndex: 2 }),
    'different batches must not serialize behind one shared session',
  );
  assert.notEqual(
    firstAttempt,
    buildDocumentBatchSessionScope({ ...base, runId: 'run-b' }),
    'different runs must not share implicit conversation history',
  );
  assert.notEqual(
    firstAttempt,
    buildDocumentBatchSessionScope({ ...base, role: 'review', memoryRevisionId: 'memory-3' }),
    'translation and review must use separate session scopes',
  );
});

test('document Agent budgets use six sessions while reserving reviewer capacity for literary runs', async () => {
  const { resolveDocumentRunConcurrencyBudget } = await import('../src/documents/translationAgent.ts');

  assert.deepEqual(resolveDocumentRunConcurrencyBudget(6, true, 6, 2), {
    poolSize: 6, translationConcurrency: 4, reviewConcurrency: 2, detachReviews: true,
  });
  // 生产配置（.env）：pool=8、翻译上限 6、审校上限 2 → 6 翻译 + 2 审校，不留空槽。
  // 若翻译上限仍是 4，pool 提到 8 只会白留两个槽位。
  assert.deepEqual(resolveDocumentRunConcurrencyBudget(8, true, 6, 2), {
    poolSize: 8, translationConcurrency: 6, reviewConcurrency: 2, detachReviews: true,
  });
  assert.deepEqual(resolveDocumentRunConcurrencyBudget(8, true, 4, 2), {
    poolSize: 8, translationConcurrency: 4, reviewConcurrency: 2, detachReviews: true,
  });
  assert.deepEqual(resolveDocumentRunConcurrencyBudget(6, false, 6, 2), {
    poolSize: 6, translationConcurrency: 6, reviewConcurrency: 0, detachReviews: false,
  });
  assert.deepEqual(resolveDocumentRunConcurrencyBudget(4, true, 4, 2), {
    poolSize: 4, translationConcurrency: 2, reviewConcurrency: 2, detachReviews: true,
  });
  assert.deepEqual(resolveDocumentRunConcurrencyBudget(4, false, 4, 2), {
    poolSize: 4, translationConcurrency: 4, reviewConcurrency: 0, detachReviews: false,
  });
  assert.deepEqual(resolveDocumentRunConcurrencyBudget(2, true, 4, 2), {
    poolSize: 2, translationConcurrency: 1, reviewConcurrency: 1, detachReviews: true,
  });
  assert.deepEqual(resolveDocumentRunConcurrencyBudget(1, true, 4, 2), {
    poolSize: 1, translationConcurrency: 1, reviewConcurrency: 1, detachReviews: false,
  });
});

test('document batch scheduler enforces the configured concurrency ceiling', async () => {
  const { runWithConcurrency } = await import('../src/documents/translationAgent.ts');
  let active = 0;
  let maxActive = 0;
  const finished = [];
  await runWithConcurrency(Array.from({ length: 12 }, (_, index) => index), 3, async (item) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5 + (item % 3)));
    finished.push(item);
    active--;
  });
  assert.equal(maxActive, 3);
  assert.equal(finished.length, 12);
  assert.deepEqual([...finished].sort((a, b) => a - b), Array.from({ length: 12 }, (_, index) => index));
});

test('document batch scheduler stops allocating pending batches after pause or cancellation', async () => {
  const { runWithConcurrency } = await import('../src/documents/translationAgent.ts');
  let stopped = false;
  const started = [];
  await runWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
    started.push(item);
    if (item === 0) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      stopped = true;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }, () => stopped);
  assert.deepEqual(started.sort((a, b) => a - b), [0, 1]);
});

test('detached reviewer limiter never exceeds its own concurrency budget', async () => {
  const { createConcurrencyLimiter } = await import('../src/documents/translationAgent.ts');
  const limit = createConcurrencyLimiter(2);
  let active = 0;
  let maxActive = 0;
  await Promise.all(Array.from({ length: 7 }, (_, index) => limit(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5 + (index % 2)));
    active--;
  })));
  assert.equal(maxActive, 2);
});

test('review limiter expands after translation drains so idle pool slots are not wasted', async () => {
  // 回归：闸门上限曾经冻结在创建那一刻，翻译全部结束后审校仍然是 1 路，
  // 实测 386s 的 run 里有 284s（74%）是翻译做完之后在等串行审校。
  const { createConcurrencyLimiter } = await import('../src/documents/translationAgent.ts');
  const limit = createConcurrencyLimiter(1);
  let active = 0;
  let maxActive = 0;
  const started = [];
  const run = (index) => limit(async () => {
    started.push(index);
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active--;
  });

  const tasks = [0, 1, 2, 3].map(run);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(maxActive, 1, '翻译期间审校只能占 1 个槽位');
  assert.equal(limit.pending(), 4);

  assert.equal(limit.setConcurrency(4), 4);
  assert.equal(limit.getConcurrency(), 4);
  await Promise.all(tasks);
  assert.equal(maxActive, 4, '扩容后排队中的审校应当立即并行');
  assert.equal(started.length, 4);
});

test('review limiter never interrupts running work when the ceiling is lowered', async () => {
  const { createConcurrencyLimiter } = await import('../src/documents/translationAgent.ts');
  const limit = createConcurrencyLimiter(4);
  let active = 0;
  let maxActive = 0;
  const tasks = Array.from({ length: 4 }, () => limit(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
  }));
  limit.setConcurrency(1);
  await Promise.all(tasks);
  assert.equal(maxActive, 4, '已在跑的审校不能被调低上限打断');
  assert.equal(limit.getConcurrency(), 1);
});

test('short tail batches merge only when they fit the documented batch limits', async () => {
  const { mergeShortTailBatch } = await import('../src/documents/translationAgent.ts');
  const strategy = { maxBatchSegments: 16, maxBatchSourceChars: 8000 };
  const seg = (id, chars, chapter = 'Chapter 1') => ({ id, text: 'x'.repeat(chars), contextPath: chapter });

  // 尾批只有 1 段且字符装得下 → 合并，省掉一份完整 brief 与一次审校调用。
  const merged = mergeShortTailBatch([[seg('a', 100), seg('b', 100)], [seg('c', 100)]], strategy, true);
  assert.deepEqual(merged.map((batch) => batch.length), [3]);

  // 合并后会突破 maxBatchSourceChars → 保持原样（该上限是硬约束）。
  const tooLarge = mergeShortTailBatch([[seg('a', 4_100)], [seg('b', 4_100)]], strategy, true);
  assert.deepEqual(tooLarge.map((batch) => batch.length), [1, 1]);

  // 跨章节不合并。
  const crossChapter = mergeShortTailBatch(
    [[seg('a', 100, 'Chapter 1')], [seg('b', 100, 'Chapter 2')]], strategy, true,
  );
  assert.deepEqual(crossChapter.map((batch) => batch.length), [1, 1]);

  // 尾批超过阈值（16/3=5）不合并。
  const longTail = mergeShortTailBatch(
    [[seg('a', 100)], Array.from({ length: 6 }, (_, i) => seg('t' + i, 10))], strategy, true,
  );
  assert.deepEqual(longTail.map((batch) => batch.length), [1, 6]);
});
test('document batch scheduler stops adding queued work after a fatal worker error', async () => {
  const { runWithConcurrency } = await import('../src/documents/translationAgent.ts');
  const started = [];
  await assert.rejects(runWithConcurrency([0, 1, 2, 3, 4], 2, async (item) => {
    started.push(item);
    if (item === 0) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      throw new Error('simulated persistence failure');
    }
    await new Promise((resolve) => setTimeout(resolve, 12));
  }), /simulated persistence failure/);
  assert.deepEqual(started.sort((a, b) => a - b), [0, 1],
    'already-running work may settle, but new queued batches should not start');
});


test('literary translation batches are slightly larger but remain bounded by segment and source-character limits', () => {
  const manyShortSegments = Array.from({ length: 33 }, (_, index) => ({
    id: 'short-' + index,
    text: 'A short sentence.',
    contextPath: 'Chapter 1',
  }));
  assert.deepEqual(buildBatches(manyShortSegments, true).map((batch) => batch.length), [16, 16, 1]);

  const longSegments = Array.from({ length: 5 }, (_, index) => ({
    id: 'long-' + index,
    text: 'x'.repeat(4_100),
    contextPath: 'Chapter 1',
  }));
  assert.deepEqual(buildBatches(longSegments, true).map((batch) => batch.length), [1, 1, 1, 1, 1],
    'two 4,100-character segments must not exceed the 8,000-character aggregate budget');

  const chapterBoundaries = buildBatches([
    { id: 'a', text: 'First chapter.', contextPath: 'Chapter 1' },
    { id: 'b', text: 'Second chapter.', contextPath: 'Chapter 2' },
  ], true);
  assert.deepEqual(chapterBoundaries.map((batch) => batch.map((item) => item.id)), [['a'], ['b']],
    'literary batches must never cross chapter boundaries');
});

test('document translation strategy is configurable but server-side bounds cannot be bypassed', () => {
  const strategy = normalizeDocumentTranslationStrategy({
    maxBatchSegments: 20,
    maxBatchSourceChars: 10000,
    translationConcurrency: 5,
    reviewConcurrency: 3,
    reviewStrength: 'medium',
    precedingContextSegments: 6,
    contextBudgetChars: 12000,
    maxModelAttempts: 1,
  });
  assert.deepEqual(strategy, {
    maxBatchSegments: 20,
    maxBatchSourceChars: 10000,
    translationConcurrency: 5,
    reviewConcurrency: 3,
    reviewStrength: 'medium',
    precedingContextSegments: 6,
    contextBudgetChars: 12000,
    maxModelAttempts: 1,
  });

  const bounded = normalizeDocumentTranslationStrategy({
    maxBatchSegments: 999,
    maxBatchSourceChars: 99999,
    translationConcurrency: 0,
    reviewConcurrency: 999,
    precedingContextSegments: -1,
    contextBudgetChars: 99999,
    maxModelAttempts: 9,
  });
  assert.equal(bounded.maxBatchSegments, 24);
  assert.equal(bounded.maxBatchSourceChars, 12000);
  assert.equal(bounded.translationConcurrency, 1);
  assert.equal(bounded.reviewConcurrency, 4);
  assert.equal(bounded.precedingContextSegments, 0);
  assert.equal(bounded.contextBudgetChars, 18000);
  assert.equal(bounded.maxModelAttempts, 2);
});

test('batch planner honors per-run chunk sizing preferences', () => {
  const segments = Array.from({ length: 17 }, (_, index) => ({
    id: 'configured-' + index,
    text: 'Short source segment.',
    contextPath: 'Chapter 1',
  }));
  assert.deepEqual(
    buildBatches(segments, true, { maxBatchSegments: 8, maxBatchSourceChars: 8000 }).map((batch) => batch.length),
    [8, 8, 1],
  );
});


test('evidence-backed automatic name mappings protect and restore canonical terms deterministically', () => {
  const items = [
    { id: 'p1', text: 'Timsen had been taken up by the King.' },
    { id: 'p2', text: 'But Timsen would not allow the King to see through him.' },
  ];
  const graph = {
    nameMappings: [{
      source: 'the King',
      target: '国王',
      aliases: ['King'], kind: 'person',
      sourceStatus: 'auto',
    }],
  };
  const protections = buildCanonicalTermProtections(items, graph);
  assert.ok(protections.length >= 1);
  const masked = maskCanonicalTermText(items[0].text, protections);
  assert.match(masked, /__VSA_TERM_000__/);
  assert.equal(
    restoreCanonicalTermMarkers(masked, protections),
    'Timsen had been taken up by 国王.',
  );
  assert.equal(
    maskCanonicalTermText('The Kingfisher sat near the camp.', protections),
    'The Kingfisher sat near the camp.',
    'Latin name mappings must not match inside longer words',
  );
});

test('candidate-only or conflicting name mappings are not forced into translation output', () => {
  const items = [{ id: 'p1', text: 'The King arrived.' }];
  const candidate = buildCanonicalTermProtections(items, {
    nameMappings: [{ source: 'the King', target: '国王', aliases: [], sourceStatus: 'candidate' }],
  });
  assert.deepEqual(candidate, [], 'unactivated candidate mappings remain advisory');
  const conflict = buildCanonicalTermProtections(items, {
    nameMappings: [
      { source: 'the King', target: '国王', aliases: [], sourceStatus: 'auto' },
      { source: 'the King', target: '大王', aliases: [], sourceStatus: 'auto' },
    ],
  });
  assert.deepEqual(conflict, [], 'conflicting targets must not be selected arbitrarily');
});

test('run-canonical preflight mappings protect the first occurrence without confirming project memory', () => {
  const source = 'The Minowara Shoguns dominated the realm.';
  const protections = buildCanonicalTermProtections([{ id: 'minowara-1', text: source }], {
    nameMappings: [{ source: 'Minowara', target: '蓑原', aliases: [], kind: 'organization', sourceStatus: 'run-canonical' }],
  });
  assert.equal(protections.length, 1);
  const masked = maskCanonicalTermText(source, protections);
  assert.match(masked, /__VSA_TERM_000__/);
  assert.equal(restoreCanonicalTermMarkers(masked, protections), 'The 蓑原 Shoguns dominated the realm.');

  const confirmedWins = buildCanonicalTermProtections([{ id: 'minowara-1', text: source }], {
    nameMappings: [
      { source: 'Minowara', target: '米诺原', aliases: [], kind: 'organization', sourceStatus: 'run-canonical' },
      { source: 'Minowara', target: '蓑原', aliases: [], kind: 'organization', sourceStatus: 'confirmed-memory', confirmationSource: 'user-confirmed' },
    ],
  });
  assert.deepEqual(confirmedWins.map((item) => item.target), ['蓑原'],
    'an explicitly confirmed project mapping must override the run-scoped preflight choice');

  const corroboratedWins = buildCanonicalTermProtections([{ id: 'minowara-1', text: source }], {
    nameMappings: [
      { source: 'Minowara', target: '米诺原', aliases: [], kind: 'organization', sourceStatus: 'run-canonical' },
      { source: 'Minowara', target: '蓑原', aliases: [], kind: 'organization', sourceStatus: 'auto' },
    ],
  });
  assert.deepEqual(corroboratedWins.map((item) => item.target), ['蓑原'],
    'a corroborated accepted translation should outrank a fresh run-only suggestion');
});

test('context-delta entity targets follow the effective canonical name mapping', () => {
  const protections = buildCanonicalTermProtections([{ id: 'minowara', text: 'The Minowara Shoguns ruled the realm.' }], {
    nameMappings: [{ source: 'Minowara', target: '蓑原', aliases: [], kind: 'organization', sourceStatus: 'run-canonical' }],
  });
  const delta = {
    entityCandidates: [
      { canonicalSource: 'Minowara', targetProposal: '源氏', reason: '根据历史语境推断' },
      { canonicalSource: 'Takashima', targetProposal: '高岛', reason: '已有稳定译名' },
    ],
  };

  const normalized = normalizeContextDeltaCanonicalTargets(delta, protections);

  assert.equal(normalized, 1);
  assert.equal(delta.entityCandidates[0].targetProposal, '蓑原',
    'a metadata candidate must not reintroduce a different translation after the source name was protected');
  assert.equal(delta.entityCandidates[1].targetProposal, '高岛',
    'unmapped candidates remain unchanged rather than being invented by the normalizer');
});

test('confirmed project-memory names are protected by Reviewer even when graph mapping is absent', () => {
  const merged = mergeConfirmedMemoryNameMappings(
    { nameMappings: [] },
    { entities: [
      { source: 'Yabu', target: '薮', kind: 'person', aliases: [], reviewStatus: 'confirmed', confirmationSource: 'user-confirmed' },
      { source: 'Omi', target: '近江', kind: 'person', aliases: [], reviewStatus: 'candidate' },
    ] },
  );
  const result = protectCanonicalReviewSegments([{
    id: 'yabu-1',
    source: 'Yabu lay in the hot bath.',
    draft: '薮泡在热汤里。',
  }], merged);
  assert.ok(result.protections.some((item) => item.sourceForm === 'Yabu' && item.target === '薮'));
  assert.equal(result.protections.some((item) => item.sourceForm === 'Omi'), false,
    'candidate memory entries must not become forced canonical mappings');
  assert.match(result.segments[0].source, /__VSA_TERM_000__/);
  assert.match(result.segments[0].draft, /__VSA_TERM_000__/);
  assert.equal(restoreCanonicalTermMarkers(result.segments[0].draft, result.protections), '薮泡在热汤里。');
});

test('confirmed character voice name is protected even when LiteraryMemory.entities is absent', () => {
  const merged = mergeConfirmedMemoryNameMappings(
    { nameMappings: [] },
    { entities: [], characterVoices: [
      { canonicalSourceName: 'Yabu', targetName: '薮', aliases: ['Yabu-san'], status: 'confirmed', confirmationSource: 'user-confirmed' },
      { canonicalSourceName: 'Omi', targetName: '近江', aliases: [], status: 'candidate' },
      { canonicalSourceName: 'Zukimoto', targetName: '柿本', aliases: [], status: 'confirmed', useForTranslation: false },
    ] },
  );
  const result = protectCanonicalReviewSegments([{
    id: 'yabu-profile-only',
    source: 'Yabu and Omi arrived. Zukimoto waited outside.',
    draft: '矢部和近江到了。柿本在外面等候。',
  }], merged);
  assert.ok(result.protections.some((item) => item.sourceForm === 'Yabu' && item.target === '薮'));
  assert.equal(result.protections.some((item) => item.sourceForm === 'Omi'), false,
    'candidate character profiles remain non-authoritative');
  assert.equal(result.protections.some((item) => item.sourceForm === 'Zukimoto'), false,
    'a confirmed character explicitly disabled for translation is not enforced');
});

test('generic titles and aliases that point to another character are not protected as names', () => {
  const graph = {
    nameMappings: [{
      source: 'Blackthorne', target: '布莱克索恩', kind: 'person',
      aliases: ["Lord Toranaga's", 'General'], sourceStatus: 'confirmed-memory', confirmationSource: 'user-confirmed',
    }, {
      source: 'Yabu', target: '薮', kind: 'person', aliases: ['Lord'], sourceStatus: 'confirmed-memory', confirmationSource: 'user-confirmed',
    }],
  };
  const protections = buildCanonicalTermProtections([{
    id: 'p1', text: "Lord Toranaga's general saw Yabu before sunset.",
  }], graph);
  assert.deepEqual(protections.map((item) => item.sourceForm), ['Yabu']);
});

test('missing-only retries split a large failed range into small ordered groups', () => {
  const groups = chunkMissingTranslationItems(Array.from({ length: 13 }, (_, index) => 'segment-' + index), 4);
  assert.deepEqual(groups.map((group) => group.length), [4, 4, 4, 1]);
  assert.deepEqual(groups.flat(), Array.from({ length: 13 }, (_, index) => 'segment-' + index));
});

test('buildUserPrompt masks automatically active entity names in source segments', () => {
  const context = {
    project: { title: 'Novel', format: 'epub' },
    run: { sourceLang: 'en', targetLang: 'zh', translationMode: 'literary' },
    prompt: { config: {}, userPromptTemplate: '' },
    memory: {},
  };
  const graph = {
    nameMappings: [{ source: 'the King', target: '国王', aliases: [], kind: 'person', sourceStatus: 'auto' }],
  };
  const prompt = buildUserPrompt('', [{ id: 'p1', text: 'The King took him away.' }], context, [], graph);
  const payload = JSON.parse(prompt.slice(prompt.indexOf('{')));
  assert.match(payload.segments[0].text, /__VSA_TERM_000__/);
  assert.equal(payload.contextGraph.nameMappings[0].target, '国王');
});


test('literary Reviewers receive protected canonical names in both source and draft', () => {
  const graph = {
    nameMappings: [{
      source: 'the King',
      target: '国王',
      aliases: ['King'],
      kind: 'person', sourceStatus: 'auto',
    }],
  };
  const input = [{
    id: 'p1',
    source: 'But Timsen was much too clever to allow the King to see through him.',
    draft: '可廷森精得很，绝不会让国王看穿他。',
  }];
  const result = protectCanonicalReviewSegments(input, graph);
  assert.ok(result.protections.length > 0);
  assert.match(result.segments[0].source, /__VSA_TERM_000__/);
  assert.match(result.segments[0].draft, /__VSA_TERM_000__/);
  assert.equal(result.segments[0].source.includes('the King'), false);
  assert.equal(result.segments[0].draft.includes('国王'), false);
  assert.equal(
    restoreCanonicalTermMarkers(result.segments[0].draft, result.protections),
    '可廷森精得很，绝不会让国王看穿他。',
  );
});


test('Reviewer findings require excerpts grounded in the actual source and draft', () => {
  assert.equal(
    isLiteraryReviewFindingGrounded(
      'The King entered the storehouse.',
      '大王走进了仓库。',
      'The King entered',
      '大王走进了仓库',
    ),
    true,
  );
  assert.equal(
    isLiteraryReviewFindingGrounded(
      'The King entered the storehouse.',
      '大王走进了仓库。',
      'The Queen entered',
      '大王走进了仓库',
    ),
    false,
    'a fabricated source excerpt must not authorize an automatic rewrite',
  );
  assert.equal(
    isLiteraryReviewFindingGrounded(
      'The King entered the storehouse.',
      '大王走进了仓库。',
      'The King entered',
      '国王走进了宫殿',
    ),
    false,
    'a draft excerpt absent from the submitted translation must not authorize an automatic rewrite',
  );
  assert.equal(
    isLiteraryReviewFindingGrounded('The King entered.', '国王进来了。', '', '国王进来了。'),
    false,
    'findings without source evidence remain non-actionable',
  );
});


test('standalone re-review receives explicit canonical mappings without future-only aliases', () => {
  const input = {
    segments: [{
      id: 'current',
      source: 'But Timsen was much too clever to allow the King to see through him. Mara Voss watched nearby.',
      draft: '可廷森精得很，绝不会让大王看穿他。玛拉·沃斯在旁边看着。',
    }],
    precedingSegments: [{ id: 'prior', text: 'The King was known around the camp.', contextPath: 'Chapter 1' }],
    memory: {
      entities: [
        {
          source: 'the King', target: '国王', aliases: ['King'],
          reviewStatus: 'confirmed', kind: 'person',
        },
        {
          source: 'Mara Voss', target: '灰后', aliases: ['Mara', 'Pirate Queen'],
          reviewStatus: 'confirmed', kind: 'person',
        },
      ],
    },
  };
  const graph = buildStandaloneReviewContextGraph(input);
  const mapping = graph.nameMappings.find((item) => item.source === 'the King');
  assert.equal(mapping?.target, '国王');
  assert.ok(mapping?.aliases.includes('King'));
  assert.deepEqual(mapping?.aliases, ['King']);
  assert.ok(!graph.nameMappings.some((item) => item.target === '灰后'),
    'a future-only identity alias must invalidate the associated canonical mapping, not just drop the alias');
  const protections = buildCanonicalTermProtections(input.segments.map((item) => ({ id: item.id, text: item.source })), graph);
  assert.ok(protections.some((item) => item.target === '国王'),
    'standalone re-review must use the same deterministic canonical-name protection as Project Runs');
  assert.ok(!protections.some((item) => item.target === '灰后'));
});


test('canonical term output validation checks repeated occurrences, not just marker presence', () => {
  const protections = buildCanonicalTermProtections(
    [{ id: 'p1', text: 'The King spoke to the King before King arrived.' }],
    { nameMappings: [{ source: 'the King', target: '国王', aliases: ['King'], kind: 'person', sourceStatus: 'auto' }] },
  );
  const maskedSource = maskCanonicalTermText('The King spoke to the King before King arrived.', protections);
  const marker = protections.find((item) => item.sourceForm.toLowerCase() === 'the king')?.marker;
  const aliasMarker = protections.find((item) => item.sourceForm.toLowerCase() === 'king')?.marker;
  assert.ok(marker);
  assert.ok(aliasMarker);
  assert.equal((maskedSource.match(new RegExp(marker, 'g')) || []).length, 2);
  assert.equal((maskedSource.match(new RegExp(aliasMarker, 'g')) || []).length, 1);
  assert.equal(
    canonicalMarkerCountsMatch(maskedSource, marker + ' spoke to ' + marker + ' before King arrived.', protections),
    true,
    'Chinese may omit repeated names naturally without triggering a retry',
  );
  assert.equal(
    canonicalMarkerCountsMatch(maskedSource, marker + ' spoke to ' + marker + ' before ' + aliasMarker + ' arrived.', protections),
    true,
  );
  assert.equal(
    canonicalMarkerCountsMatch(maskedSource, marker + ' spoke to ' + marker + ' before ' + marker + ' arrived.', protections),
    false,
    'inventing an extra protected name occurrence must still be rejected',
  );

});


test('Reviewer restoration keeps source excerpts in source language and drafts in target language', () => {
  const protections = buildCanonicalTermProtections(
    [{ id: 'p1', text: 'The King entered the hall.' }],
    { nameMappings: [{ source: 'the King', target: '国王', aliases: [], kind: 'person', sourceStatus: 'confirmed-memory', confirmationSource: 'user-confirmed' }] },
  );
  const marker = protections[0]?.marker;
  assert.ok(marker);
  const restored = restoreCanonicalMarkersDeep({
    translations: { p1: marker + '走进大厅。' },
    findings: [{ sourceExcerpt: marker + ' entered', draftExcerpt: marker + '走进大厅。' }],
  }, protections);
  assert.equal(restored.translations.p1, '国王走进大厅。');
  assert.equal(restored.findings[0].sourceExcerpt, 'the King entered');
  assert.equal(restored.findings[0].draftExcerpt, '国王走进大厅。');
});


test('standalone Reviewer rebuilds memory from visible source evidence and ignores supplied future context', () => {
  const input = {
    segments: [{
      id: 'current',
      source: 'The King entered the storehouse.',
      draft: '大王走进了仓库。',
      contextPath: 'Chapter 1',
    }],
    precedingSegments: [{
      id: 'prior',
      text: 'The King was known around the camp.',
      contextPath: 'Chapter 1',
    }],
    // These properties may exist on an old extension payload, but are not authority.
    translationBrief: {
      contextGraph: {
        nameMappings: [{ source: 'The King', target: '灰后', aliases: ['Queen Ash'], sourceStatus: 'confirmed' }],
        entities: [{ name: 'Queen Ash', significance: 'secret future identity' }],
      },
      voiceContext: {
        chapterSummaries: [{ chapter: 'Chapter 9', summary: 'The King is Queen Ash.' }],
        recentExamples: [{ source: 'The King was Queen Ash.', target: '国王其实是灰后。' }],
      },
    },
    voiceContext: {
      chapterSummaries: [{ chapter: 'Chapter 9', summary: 'The King is Queen Ash.' }],
    },
    memory: {
      entities: [
        {
          source: 'The King', target: '国王', aliases: ['King'],
          evidence: 'The King was known around the camp.',
          reviewStatus: 'confirmed', kind: 'person',
        },
        {
          source: 'Queen Ash', target: '灰后', aliases: [],
          evidence: 'The King was known around the camp.',
          reviewStatus: 'confirmed', kind: 'person',
        },
      ],
      relationships: [],
      chapterSummaries: [{ chapter: 'Chapter 9', summary: 'The King is Queen Ash.' }],
      recentExamples: [{ source: 'The King was Queen Ash.', target: '国王其实是灰后。', chapter: 'Chapter 9' }],
      characterVoices: [],
      relationshipVoiceRules: [],
      voiceAnchors: [],
    },
  };
  const safeMemory = buildStandaloneReviewMemory(input);
  assert.deepEqual(safeMemory.entities.map((item) => item.target), ['国王']);
  assert.deepEqual(safeMemory.chapterSummaries, []);
  assert.deepEqual(safeMemory.recentExamples, []);

  const safeInput = { ...input, memory: safeMemory };
  const graph = buildStandaloneReviewContextGraph(safeInput);
  assert.deepEqual(graph.nameMappings.map((item) => item.target), ['国王']);
  assert.ok(!JSON.stringify(graph).includes('Queen Ash'));
  assert.ok(!JSON.stringify(buildStandaloneReviewVoiceContext(safeInput)).includes('Queen Ash'));
  assert.ok(!JSON.stringify(buildStandaloneReviewVoiceContext(safeInput)).includes('Chapter 9'));
});


test('reviewer canonical mappings are scoped to reviewed source and confirmed targets outrank stale auto mappings', () => {
  const merged = mergeConfirmedMemoryNameMappings({
    nameMappings: [
      { source: 'Yabu', target: '矢部', aliases: ['Lord'], sourceStatus: 'auto' },
      { source: 'Blackthorne', target: '布莱克索恩', aliases: [], kind: 'person', sourceStatus: 'confirmed-memory', confirmationSource: 'user-confirmed' },
    ],
  }, {
    entities: [],
    characterVoices: [
      { canonicalSourceName: 'Yabu', targetName: '薮', aliases: ['Yabu-san', 'Lord', "Lord Toranaga's"], status: 'confirmed', confirmationSource: 'user-confirmed' },
      { canonicalSourceName: 'Omi', targetName: '近江', aliases: [], status: 'confirmed', confirmationSource: 'user-confirmed' },
    ],
  }, [{ id: 'review-yabu', source: 'Yabu returned before sunset.' }]);
  assert.deepEqual(merged.nameMappings.map((item) => [item.source, item.target]), [['Yabu', '薮']]);
  assert.deepEqual(merged.nameMappings[0].aliases, [],
    'aliases must both be identity-compatible and visible in the source being reviewed');
  assert.equal(merged.canonicalNameMappingConflicts, undefined,
    'a stale auto mapping is superseded by the confirmed target instead of creating a false conflict');
});


test('literary translation contract treats 信达雅 as simultaneous quality goals', async () => {
  const { LITERARY_TRANSLATION_CONTRACT, MANDATORY_TRANSLATION_CONTRACT } = await import('../src/documents/translationSchema.ts');
  const { buildLiteraryReviewPrompt } = await import('../src/literaryPrompts.ts');
  assert.match(LITERARY_TRANSLATION_CONTRACT, /信、达、雅必须同时成立/);
  assert.doesNotMatch(LITERARY_TRANSLATION_CONTRACT, /原文含义\/事实\/叙事视角\s*>/);
  assert.match(LITERARY_TRANSLATION_CONTRACT, /信、达、雅是同一质量目标/);
  assert.match(LITERARY_TRANSLATION_CONTRACT, /__VSA_TERM_数字__/);
  assert.match(LITERARY_TRANSLATION_CONTRACT, /每个输入 ID 恰好出现一次/);
  assert.match(LITERARY_TRANSLATION_CONTRACT, /context_delta 是可选的辅助记忆观察/);
  assert.doesNotMatch(LITERARY_TRANSLATION_CONTRACT, /准确性优先，文风其次/);
  assert.match(MANDATORY_TRANSLATION_CONTRACT, /不得无故漏掉源文/);
  assert.doesNotMatch(MANDATORY_TRANSLATION_CONTRACT, /不得原样保留源语言单词/);

  const prompt = buildLiteraryReviewPrompt({
    body: { target: 'zh', chapterTitle: 'Chapter 1' },
    segments: [{ id: 's1', source: 'He said nothing.', draft: '他什么也没说。' }],
    reviewFocus: 'combined',
    translationBrief: null,
    precedingSegments: [],
    voiceContext: {},
    contextGraph: null,
  });
  assert.match(prompt.systemPrompt, /必须同时检查准确性与文学表达/);
  assert.match(prompt.systemPrompt, /人物声音与叙述视角/);
  assert.match(prompt.systemPrompt, /检查说话人\/听话人归属/);
  assert.doesNotMatch(prompt.systemPrompt, /准确性优先，文风其次/);

  assert.match(LITERARY_TRANSLATION_CONTRACT, /人称及单复数、指代对象、动作施事者和受事者/);
  assert.match(LITERARY_TRANSLATION_CONTRACT, /具体语义类型、攻击对象、文化指涉和语气力度/);

  const accuracyPrompt = buildLiteraryReviewPrompt({
    body: { target: 'zh', chapterTitle: 'Chapter 1' },
    segments: [{ id: 's1', source: 'Who did he stab?', draft: '他捅了谁？' }],
    reviewFocus: 'accuracy',
    translationBrief: null,
    precedingSegments: [],
    voiceContext: {},
    contextGraph: null,
  });
  assert.match(accuracyPrompt.systemPrompt, /尤其英语 you 在当前语境中的指向/);
  assert.match(accuracyPrompt.systemPrompt, /动作施事者与受事者/);
  assert.match(accuracyPrompt.systemPrompt, /地域、族群和历史文化表达的指涉/);

  const stylePrompt = buildLiteraryReviewPrompt({
    body: { target: 'zh', chapterTitle: 'Chapter 1' },
    segments: [{ id: 's1', source: 'Who did he stab?', draft: '他捅了谁？' }],
    reviewFocus: 'style',
    translationBrief: null,
    precedingSegments: [],
    voiceContext: {},
    contextGraph: null,
  });
  assert.doesNotMatch(stylePrompt.systemPrompt, /尤其英语 you 在当前语境中的指向/,
    'style-only review should not be overloaded with the bilingual accuracy checklist');
});

test('strong review stages have non-overlapping Chinese editing, voice and bilingual accuracy scopes', async () => {
  const { buildLiteraryReviewPrompt, buildChineseLiteraryEditingPrompt } = await import('../src/literaryPrompts.ts');
  const segments = [{ id: 's1', source: 'He said nothing.', draft: '他什么也没说。' }];

  const chineseEditorial = buildChineseLiteraryEditingPrompt({
    body: { target: 'zh' },
    segments,
    voiceContext: { chineseEditorialProfile: { profile: { register: '克制' } }, characterVoices: [] },
  });
  assert.match(chineseEditorial.systemPrompt, /不是翻译器，也不是双语审校者/);
  assert.match(chineseEditorial.systemPrompt, /不会收到外文原文/);
  assert.doesNotMatch(chineseEditorial.prompt, /He said nothing/,
    'Chinese-only editing must not receive source text or make fidelity decisions');
  assert.match(chineseEditorial.systemPrompt, /翻译腔/);
  assert.match(chineseEditorial.systemPrompt, /语序|句子停顿/);

  const voice = buildLiteraryReviewPrompt({
    body: { target: 'zh', styleReviewScope: 'voice' },
    segments,
    reviewFocus: 'style',
    translationBrief: null,
    precedingSegments: [],
    voiceContext: {},
    contextGraph: null,
  });
  assert.match(voice.systemPrompt, /独立的人物声音与叙述风格审校阶段/);
  assert.match(voice.systemPrompt, /说话人\/听话人归属/);
  assert.doesNotMatch(voice.systemPrompt, /中文文学编辑（Chinese Literary Editing）/);
  assert.match(voice.systemPrompt, /不要进行一般性的中文润色、翻译腔清理/);

  const accuracy = buildLiteraryReviewPrompt({
    body: { target: 'zh' },
    segments,
    reviewFocus: 'accuracy',
    translationBrief: null,
    precedingSegments: [],
    voiceContext: {},
    contextGraph: null,
  });
  assert.match(accuracy.systemPrompt, /只输出 accuracy 或 terminology findings/);
  assert.doesNotMatch(accuracy.systemPrompt, /中文文学编辑（Chinese Literary Editing）/);
  assert.doesNotMatch(accuracy.systemPrompt, /只检查人物声音与叙述风格/);
});

test('medium and strong literary review include short lines, dialogue and title-like segments', async () => {
  const { selectModelReviewTargets } = await import('../src/documents/translationAgent.ts');
  const items = [
    { id: 'short', text: 'No.' },
    { id: 'dialogue', text: 'Go!' },
    { id: 'quiet', text: 'A pale light.' },
  ];
  assert.deepEqual(selectModelReviewTargets(items, 'medium'), items);
  assert.deepEqual(selectModelReviewTargets(items, 'strong'), items);
  assert.deepEqual(selectModelReviewTargets(items, 'weak'), []);
  assert.deepEqual(selectModelReviewTargets(items, 'off'), []);
});

test('literary translation preserves uncertain invented slang instead of guessing from word shape', () => {
  assert.match(LITERARY_TRANSLATION_CONTRACT, /混合语、造词、黑话/);
  assert.match(LITERARY_TRANSLATION_CONTRACT, /证据不足时保留原词或采用稳定音译/);
  assert.match(LITERARY_TRANSLATION_CONTRACT, /不要为了消除外语残留而把未知黑话强行解释/);
});

test('translation prompt cache telemetry separates stable context from batch-varying payload without retaining text', () => {
  const context = {
    project: { title: '中文小说', format: 'epub' },
    run: { sourceLang: 'en', targetLang: 'zh', translationMode: 'standard' },
    prompt: { config: { glossary: { document_terms: [{ source: 'house', target: '宅邸' }] } } },
    memory: {},
  };
  const first = {};
  const second = {};
  buildUserPrompt('', [{ id: 'a', text: 'A short source sentence.' }], context, [], null, undefined,
    (sections) => Object.assign(first, sections));
  buildUserPrompt('', [{ id: 'b', text: 'A much longer source sentence with more details.' }], context,
    [{ id: 'prior', text: 'An earlier paragraph.' }], null, undefined,
    (sections) => Object.assign(second, sections));

  assert.equal(first.stableContextFingerprint, second.stableContextFingerprint,
    'stable run context fingerprint should not change when only batch source/preceding text changes');
  assert.equal(first.stableContextChars, second.stableContextChars);
  assert.notEqual(first.batchSegmentsChars, second.batchSegmentsChars,
    'batch-specific segment payload size must be measured separately');
  assert.notEqual(first.precedingSegmentsChars, second.precedingSegmentsChars,
    'preceding context size must be measured separately');
  assert.ok(first.stableContextBytes > first.stableContextChars,
    'UTF-8 bytes should account for non-ASCII context');
  assert.equal(JSON.stringify(first).includes('source sentence'), false,
    'telemetry must never retain prompt or source text');
});
