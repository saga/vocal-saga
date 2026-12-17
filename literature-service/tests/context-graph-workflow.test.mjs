import test from 'node:test';
import assert from 'node:assert/strict';

const {
  buildCompactEntitiesSchema,
  buildCompactRetrySuffix,
  buildCompactStageSchema,
  buildContextGraphWorkflowPrompt,
  buildContextGraphWorkflowSchema,
  chooseContextGraphStrategy,
  contextGraphStageWave,
  CONTEXT_GRAPH_ENTITIES_RETRY_SUFFIX,
  CONTEXT_GRAPH_STAGE_SESSION_PARENT,
  CONTEXT_GRAPH_STAGE_WAVES,
  CONTEXT_GRAPH_WORKFLOW_STAGES,
  CONTEXT_GRAPH_WORKFLOW_VERSION,
  isCompactRetryableFailure,
  isEntitiesStructuredOutputFailure,
} = await import('../src/documents/contextGraphWorkflow.ts');
const { ANALYSIS_SCHEMA, CONTEXT_GRAPH_ANALYSIS_VERSION } = await import('../src/documents/contextGraph.ts');
const { CONTEXT_GRAPH_ENTITIES_MAX_ITEMS } = await import('../src/documents/contextGraphSchema.ts');
const { isContextGraphReadyForTranslationRun, shouldUseLightweightLiteraryContext } = await import('../src/documents/translationAgent.ts');
const { buildWorkbuddyOptions } = await import('../src/agents/workbuddy.ts');

test('literary style dimensions are optional observations, not translation prerequisites', () => {
  const required = new Set(ANALYSIS_SCHEMA.required);
  for (const field of ['narrativeStyle', 'styleRegister', 'styleRhythm', 'styleDialogue', 'styleDiction', 'styleRules']) {
    assert.ok(required.has(field), field + ' remains part of the structured analysis contract');
  }
  for (const field of ['narrativeStyle', 'styleRegister', 'styleRhythm', 'styleDialogue', 'styleDiction']) {
    assert.equal(ANALYSIS_SCHEMA.properties[field].minLength, undefined, field + ' may be empty when evidence is limited');
  }
  assert.equal(ANALYSIS_SCHEMA.properties.styleRules.minItems, undefined);
  assert.match(CONTEXT_GRAPH_ANALYSIS_VERSION, /context-graph-v11-attribute-evidence/);
});

test('B defines five isolated stages with stage-specific required schemas', () => {
  assert.equal(CONTEXT_GRAPH_WORKFLOW_STAGES.length, 5);
  const expected = {
    style: ['bookSummary', 'narrativeStyle', 'styleRegister', 'styleRhythm', 'styleDialogue', 'styleDiction', 'styleRules', 'styleAvoid', 'styleEvidence'],
    characters: ['characters'],
    entities: ['entities'],
    relationships: ['relationships'],
    chapters: ['chapterSummaries', 'openQuestions'],
  };
  for (const [stageId, fields] of Object.entries(expected)) {
    const schema = buildContextGraphWorkflowSchema(ANALYSIS_SCHEMA, stageId);
    assert.deepEqual(Object.keys(schema.properties), fields);
    assert.deepEqual(schema.required, fields);
  }
  assert.equal(CONTEXT_GRAPH_WORKFLOW_VERSION, 'context-graph-workflow-v3-attribute-evidence');
});

test('strategy defaults to the checkpointed parallel workflow and A stays an explicit opt-in', () => {
  assert.equal(chooseContextGraphStrategy('ab', null), 'B');
  assert.equal(chooseContextGraphStrategy('ab', 'B'), 'B');
  assert.equal(chooseContextGraphStrategy('ab', 'A'), 'B');
  assert.equal(chooseContextGraphStrategy(undefined, null), 'B');
  assert.equal(chooseContextGraphStrategy('b', 'A'), 'B');
  assert.equal(chooseContextGraphStrategy('a', 'B'), 'A');
});

test('B style prompt records only evidence-backed observations and permits empty dimensions', () => {
  const prompt = buildContextGraphWorkflowPrompt('style', 'SAMPLED SOURCE TEXT', {}, false);
  assert.match(prompt, /允许返回空字符串/);
  assert.match(prompt, /没有就返回空数组/);
  assert.match(prompt, /不要为了填满字段/);
  assert.match(prompt, /styleEvidence 的每一项都必须完整包含 dimension、segmentId、quote、observation/);
  assert.match(prompt, /不能省略/);
  assert.doesNotMatch(prompt, /必须分别填写/);
  assert.doesNotMatch(prompt, /styleRules 至少给出一条/);
});

test('entity preflight preserves fictional clan names instead of replacing historical analogues', () => {
  const prompt = buildContextGraphWorkflowPrompt('entities', 'SAMPLED SOURCE TEXT', {}, false);
  assert.match(prompt, /氏族|家族|宗族/);
  assert.match(prompt, /现实历史原型/);
  assert.match(prompt, /现实原型不是源文别名/);
  assert.match(prompt, /一个 canonical name/);
  assert.match(prompt, /bookSpecificMeaning=true/);
});


test('entity extraction explicitly covers recurring named vessels and resolves variants conservatively', () => {
  const prompt = buildContextGraphWorkflowPrompt('entities', 'SAMPLED SOURCE TEXT', {}, false);
  assert.match(prompt, /具名载具/);
  assert.match(prompt, /船只、飞船、舰艇/);
  assert.match(prompt, /object\/artifact/);
  assert.match(prompt, /早\/中\/晚样本/);
  assert.match(prompt, /不要仅凭词面相似合并/);
  assert.match(prompt, /significance 应用简短、来自原文的身份\/作用描述区分同名对象/);
});

test('entity extraction caps output size so hy4flash can emit valid StructuredOutput arguments', () => {
  const stageSchema = buildContextGraphWorkflowSchema(ANALYSIS_SCHEMA, 'entities');
  const entities = stageSchema.properties.entities;
  assert.equal(entities.maxItems, CONTEXT_GRAPH_ENTITIES_MAX_ITEMS);
  assert.equal(entities.maxItems, 80);
  assert.equal(entities.items.properties.evidence.maxItems, 4);
  assert.equal(entities.items.properties.attributeEvidence.maxItems, 8);

  const prompt = buildContextGraphWorkflowPrompt('entities', 'SAMPLED SOURCE TEXT', {}, false);
  assert.match(prompt, /最多输出 80 个实体/);
  assert.match(prompt, /每条 evidence 最多 4 条/);
});

test('compact retry is smaller, isolated and covers capture plus schema-validation failures', () => {
  const compact = buildCompactEntitiesSchema(ANALYSIS_SCHEMA);
  assert.equal(compact.properties.entities.maxItems, 40);
  assert.equal(compact.properties.entities.items.properties.evidence.maxItems, 2);
  assert.equal(compact.properties.entities.items.properties.attributeEvidence.maxItems, 2);
  assert.deepEqual(compact.required, ['entities']);
  // 深拷贝：紧凑重试不得改坏全局 ANALYSIS_SCHEMA。
  assert.equal(ANALYSIS_SCHEMA.properties.entities.maxItems, 80);
  assert.match(CONTEXT_GRAPH_ENTITIES_RETRY_SUFFIX, /最多输出 40 个最重要的条目/);

  const relationships = buildCompactStageSchema(ANALYSIS_SCHEMA, 'relationships');
  assert.equal(relationships.properties.relationships.maxItems, 40);
  assert.equal(relationships.properties.relationships.items.properties.evidence.maxItems, 2);
  assert.equal(relationships.properties.relationships.items.properties.attributeEvidence.maxItems, 2);
  assert.equal(ANALYSIS_SCHEMA.properties.relationships.maxItems, 100);

  const styleCompact = buildCompactStageSchema(ANALYSIS_SCHEMA, 'style');
  assert.equal(styleCompact.properties.styleEvidence.maxItems, 12);
  assert.equal(ANALYSIS_SCHEMA.properties.styleEvidence.maxItems, 40);
  const styleSuffix = buildCompactRetrySuffix('style');
  assert.match(styleSuffix, /最多输出 12 个最重要的条目/);
  assert.match(styleSuffix, /styleEvidence 必须包含 dimension、segmentId、quote、observation/);
  assert.match(styleSuffix, /evidence 对象只能包含 segmentId 和 quote/);
  assert.match(styleSuffix, /openQuestions 的每一项必须是纯字符串/);
  const chaptersSuffix = buildCompactRetrySuffix('chapters');
  assert.match(chaptersSuffix, /chapterSummaries 必须覆盖样本中可见的章节，不要返回空数组/);
  assert.doesNotMatch(chaptersSuffix, /宁可少列条目/);
  assert.match(CONTEXT_GRAPH_ENTITIES_RETRY_SUFFIX, /最多输出 40 个最重要的条目/);

  assert.equal(isEntitiesStructuredOutputFailure(new Error('Workbuddy Agent SDK 调用失败：No response received from model')), true);
  assert.equal(isEntitiesStructuredOutputFailure(new Error('Structured output not captured after 4 retries')), true);
  assert.equal(isEntitiesStructuredOutputFailure(new Error('Workbuddy 调用超时（300s 内未返回）')), false);
  assert.equal(isCompactRetryableFailure(new Error('结构化模型输出 不符合 JSON Schema：/styleEvidence must NOT have more than 40 items')), true);
  assert.equal(isCompactRetryableFailure(new Error('结构化模型输出 不符合 JSON Schema：/styleEvidence/0 must have required property \'observation\'')), true);
  assert.equal(isCompactRetryableFailure(new Error('结构化模型输出 不符合 JSON Schema：/evidence/0 must NOT have additional properties')), true);
  // SDK 侧工具参数校验失败（如 data 非对象）同样属于可重试的结构化输出失败。
  assert.equal(isCompactRetryableFailure(new Error('Workbuddy Agent SDK 调用失败：Structured output failed schema validation: /data: must be object')), true);
  assert.equal(isCompactRetryableFailure(new Error('Workbuddy 调用超时（300s 内未返回）')), false);
});

test('Context Graph prompts require independent evidence for every projected attribute', () => {
  const characters = buildContextGraphWorkflowPrompt('characters', 'SAMPLED SOURCE TEXT', {}, false);
  const entities = buildContextGraphWorkflowPrompt('entities', 'SAMPLED SOURCE TEXT', {}, false);
  const relationships = buildContextGraphWorkflowPrompt('relationships', 'SAMPLED SOURCE TEXT', {}, false);
  assert.match(characters, /attributeEvidence/);
  assert.match(characters, /每一项 trait/);
  assert.match(entities, /significance/);
  assert.match(entities, /attributeEvidence/);
  assert.match(relationships, /description、voiceRule/);
  assert.match(relationships, /attributeEvidence/);
  const chapters = buildContextGraphWorkflowPrompt('chapters', 'SAMPLED SOURCE TEXT', {}, false);
  assert.match(chapters, /openQuestions 是纯字符串数组/);
  assert.match(chapters, /每条 evidence 只允许 segmentId 和 quote，最多 8 条/);
  assert.ok(ANALYSIS_SCHEMA.properties.characters.items.properties.attributeEvidence);
  assert.ok(ANALYSIS_SCHEMA.properties.entities.items.properties.attributeEvidence);
  assert.ok(ANALYSIS_SCHEMA.properties.relationships.items.properties.attributeEvidence);
});

test('stage waves cover every stage once and keep dependencies in earlier waves', () => {
  const flat = CONTEXT_GRAPH_STAGE_WAVES.flat();
  assert.equal(flat.length, CONTEXT_GRAPH_WORKFLOW_STAGES.length);
  assert.deepEqual([...flat].sort(), CONTEXT_GRAPH_WORKFLOW_STAGES.map((stage) => stage.id).sort());

  // relationships 依赖 characters + entities；chapters 依赖 style 的 bookSummary。
  const dependencies = {
    relationships: ['characters', 'entities'],
    chapters: ['style'],
  };
  for (const [stageId, required] of Object.entries(dependencies)) {
    for (const dependency of required) {
      assert.ok(
        contextGraphStageWave(dependency) < contextGraphStageWave(stageId),
        stageId + ' 必须在 ' + dependency + ' 之后的波次执行',
      );
    }
  }
  // 首波必须真的并行，否则优化没有意义。
  assert.ok(CONTEXT_GRAPH_STAGE_WAVES[0].length >= 3);
  assert.equal(contextGraphStageWave('unknown-stage'), -1);
});

test('parallel stages only reuse a session from an earlier wave', () => {
  for (const [stageId, parent] of Object.entries(CONTEXT_GRAPH_STAGE_SESSION_PARENT)) {
    assert.ok(contextGraphStageWave(parent) < contextGraphStageWave(stageId),
      stageId + ' 只能续聊更早波次的 ' + parent + ' Session');
    assert.notEqual(contextGraphStageWave(parent), contextGraphStageWave(stageId),
      stageId + ' 与 ' + parent + ' 不能在同一波次共用 Session');
  }
  // 首波三个阶段各自开新 Session（都要带全量样本），不能互相续聊。
  for (const stageId of CONTEXT_GRAPH_STAGE_WAVES[0]) {
    assert.equal(CONTEXT_GRAPH_STAGE_SESSION_PARENT[stageId], undefined);
  }
});

test('CodeBuddy workflow turns can resume a persisted SDK session', () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const options = buildWorkbuddyOptions(
    { provider: 'workbuddy', model: 'test-model' },
    schema,
    undefined,
    { sessionId: 'persisted-session-123', persistSession: true },
  );
  assert.equal(options.persistSession, true);
  assert.equal(options.resume, 'persisted-session-123');
  assert.equal(options.model, 'test-model');
  assert.equal(options.outputFormat.type, 'json_schema');
  assert.deepEqual(options.outputFormat.schema.properties.data.anyOf[0], schema);
  assert.deepEqual(options.outputFormat.schema.properties.data.anyOf[1], { type: 'string' });
  assert.deepEqual(options.outputFormat.schema.required, ['data']);
});


test('Chinese literary edits require explicit bilingual coverage and otherwise fall back to first-pass drafts', async () => {
  const { resolveBilingualVerifiedChineseEdits } = await import('../src/documents/translationAgent.ts');
  const initial = new Map([
    ['verified-unchanged', '初译甲。'],
    ['verified-corrected', '初译乙。'],
    ['missing', '初译丙。'],
    ['retry-failed', '初译丁。'],
    ['malformed', '初译戊。'],
  ]);
  const edits = new Map([
    ['verified-unchanged', '中文编辑甲。'],
    ['verified-corrected', '中文编辑乙。'],
    ['missing', '中文编辑丙。'],
    ['retry-failed', '中文编辑丁。'],
    ['malformed', '中文编辑戊。'],
  ]);
  const result = resolveBilingualVerifiedChineseEdits(initial, edits, {
    reviewedIds: ['verified-unchanged', 'verified-corrected'],
    missingIds: ['missing', 'retry-failed', 'malformed'],
    translations: {
      'verified-unchanged': '中文编辑甲。',
      'verified-corrected': '双语审校修订乙。',
      missing: '中文编辑丙。',
      'retry-failed': '中文编辑丁。',
      malformed: '',
    },
    retryError: 'missing-segment retry failed',
  });
  assert.deepEqual(result.candidates, [
    { segmentId: 'verified-unchanged', text: '中文编辑甲。' },
    { segmentId: 'verified-corrected', text: '双语审校修订乙。' },
  ]);
  assert.deepEqual(result.verified, [
    { segmentId: 'verified-unchanged', text: '中文编辑甲。' },
    { segmentId: 'verified-corrected', text: '双语审校修订乙。' },
  ]);
  assert.deepEqual(result.fallbacks, [
    { segmentId: 'missing', text: '初译丙。' },
    { segmentId: 'retry-failed', text: '初译丁。' },
    { segmentId: 'malformed', text: '初译戊。' },
  ]);

  const revertedByBilingualReview = resolveBilingualVerifiedChineseEdits(
    new Map([['s1', '第一道初译。']]),
    new Map([['s1', '中文单语编辑。']]),
    { reviewedIds: ['s1'], missingIds: [], translations: { s1: '第一道初译。' } },
  );
  assert.deepEqual(revertedByBilingualReview.verified, [
    { segmentId: 's1', text: '第一道初译。' },
  ]);
  assert.deepEqual(revertedByBilingualReview.candidates, [],
    'a bilingual reviewer may reject the Chinese edit by returning the first-pass translation');

  const failed = resolveBilingualVerifiedChineseEdits(initial, edits, {
    reviewedIds: [], missingIds: [...edits.keys()], translations: {},
    retryError: 'bilingual reviewer unavailable',
  });
  assert.deepEqual(failed.candidates, []);
  assert.equal(failed.fallbacks.length, edits.size,
    'a failed bilingual review must restore every provisional Chinese edit to the first-pass draft');
});

test('source-grounded style review revisions become automatic Run candidates', async () => {
  const { selectVerifiedStyleReviewCandidates } = await import('../src/documents/translationAgent.ts');
  const drafts = new Map([['s1', '她推开了旧门。'], ['s2', '他走进房间。']]);
  const review = {
    translations: { s1: '她轻轻推开那扇旧门。', s2: '他走进房间。' },
    findings: [{ id: 's1', category: 'style', proposedTranslation: '她轻轻推开那扇旧门。' }],
  };
  assert.deepEqual(selectVerifiedStyleReviewCandidates(review, drafts, ['s1', 's2']), [
    { segmentId: 's1', text: '她轻轻推开那扇旧门。' },
  ]);
  assert.deepEqual(selectVerifiedStyleReviewCandidates({
    ...review,
    findings: [],
  }, drafts, ['s1', 's2']), [], 'a rewrite without a matching grounded style finding must not be applied');
  assert.deepEqual(selectVerifiedStyleReviewCandidates({
    ...review,
    editorialMode: 'chinese-monolingual',
  }, drafts, ['s1', 's2']), [], 'Chinese monolingual edits must wait for bilingual verification');
});

test('standalone review keeps model-default mappings weak and excludes rejected mappings', async () => {
  const { buildStandaloneReviewContextGraph } = await import('../src/documents/translationAgent.ts');
  const context = buildStandaloneReviewContextGraph({
    segments: [{ id: 'standalone-1', source: 'Alice met Bob and Carol. Dave watched them.' }],
    precedingSegments: [],
    memory: {
      entities: [
        { source: 'Alice', target: '艾丽丝', kind: 'person', aliases: [], reviewStatus: 'confirmed', confirmationSource: 'model-default', targetConfidence: 'candidate' },
        { source: 'Bob', target: '鲍勃', kind: 'person', aliases: [], reviewStatus: 'confirmed', confirmationSource: 'user-confirmed', targetConfidence: 'confirmed' },
        { source: 'Carol', target: '卡罗尔', kind: 'person', aliases: [], reviewStatus: 'confirmed', confirmationSource: 'model-default', targetConfidence: 'corroborated' },
        { source: 'Dave', target: '戴夫', kind: 'person', aliases: [], reviewStatus: 'rejected', confirmationSource: 'user-rejected' },
      ],
    },
  });
  const mappings = new Map(context.nameMappings.map((item) => [item.source, item]));
  assert.equal(mappings.get('Alice').sourceStatus, 'candidate');
  assert.equal(mappings.get('Alice').targetConfidence, 'candidate');
  assert.equal(mappings.get('Carol').sourceStatus, 'candidate',
    'standalone review has no immutable target-evidence ledger, so model-default cannot become a protected mapping');
  assert.equal(mappings.get('Bob').sourceStatus, 'confirmed-memory');
  assert.equal(mappings.has('Dave'), false);
});

test('literary translation reuses a completed current graph even when some style fields are absent', () => {
  const run = {
    sourceRevisionId: 'source-1',
    sourceLang: 'en',
    targetLang: 'zh',
  };
  const ready = {
    status: 'completed',
    styleGuideReady: true,
    sourceRevisionId: 'source-1',
    progress: {
      strategy: 'B',
      sampleCount: 80,
      analysisVersion: CONTEXT_GRAPH_ANALYSIS_VERSION,
      sourceLang: 'en',
      targetLang: 'zh',
      completedStages: ['style', 'characters', 'entities', 'relationships', 'chapters'],
    },
  };
  assert.equal(isContextGraphReadyForTranslationRun(ready, run), true);
  assert.equal(isContextGraphReadyForTranslationRun({ ...ready, styleGuideReady: false }, run), true,
    'style-guide completeness is useful context, not a translation prerequisite');
  assert.equal(isContextGraphReadyForTranslationRun({
    ...ready,
    progress: { ...ready.progress, strategy: undefined },
  }, run), false);
  assert.equal(isContextGraphReadyForTranslationRun({
    ...ready,
    progress: { ...ready.progress, completedStages: ['style', 'characters', 'entities', 'relationships'] },
  }, run), false);
  assert.equal(isContextGraphReadyForTranslationRun({
    ...ready,
    sourceRevisionId: 'source-2',
  }, run), false);
  assert.equal(isContextGraphReadyForTranslationRun({
    ...ready,
    progress: { ...ready.progress, analysisVersion: 'old-version' },
  }, run), false);
  assert.equal(isContextGraphReadyForTranslationRun({
    ...ready,
    progress: { ...ready.progress, sampleCount: 0 },
  }, run), false);
});


test('small literary selections can use lightweight local context without a full-book graph', async () => {
  assert.equal(shouldUseLightweightLiteraryContext([
    { text: 'A short opening.' }, { text: 'A quiet reply.' },
  ], 'ids'), true);
  assert.equal(shouldUseLightweightLiteraryContext(Array.from({ length: 13 }, () => ({ text: 'x' })), 'ids'), false,
    'more than one small batch should retain full-book context preparation');
  assert.equal(shouldUseLightweightLiteraryContext([{ text: 'x'.repeat(6001) }], 'ids'), false);
  assert.equal(shouldUseLightweightLiteraryContext([{ text: '   ' }], 'ids'), false);
  assert.equal(shouldUseLightweightLiteraryContext([], 'ids'), false);
  assert.equal(shouldUseLightweightLiteraryContext([{ text: 'short' }], 'all'), false,
    'an all-scope run must never qualify based only on its remaining pending segment count');
});

test('auto source language reuses a graph recorded with a concrete detected language', () => {
  const run = { sourceRevisionId: 'source-1', sourceLang: 'en', targetLang: 'zh' };
  const ready = {
    status: 'completed',
    styleGuideReady: true,
    sourceRevisionId: 'source-1',
    progress: {
      strategy: 'B',
      sampleCount: 80,
      analysisVersion: CONTEXT_GRAPH_ANALYSIS_VERSION,
      // 预处理记录里写的是分析当时使用的语言，客户端默认发 auto。
      sourceLang: 'en',
      targetLang: 'zh',
      completedStages: ['style', 'characters', 'entities', 'relationships', 'chapters'],
    },
  };
  assert.equal(isContextGraphReadyForTranslationRun(ready, { ...run, sourceLang: 'auto' }), true);
  assert.equal(isContextGraphReadyForTranslationRun(ready, { ...run, sourceLang: 'EN' }), true);
  // 记录侧是 auto 时不构成冲突，也不会被误判为语言不一致。
  assert.equal(isContextGraphReadyForTranslationRun({
    ...ready,
    progress: { ...ready.progress, sourceLang: 'auto' },
  }, run), true);
  // 目标语言是显式值，换了就必须重新分析。
  assert.equal(isContextGraphReadyForTranslationRun(ready, { ...run, targetLang: 'ja' }), false);
});

test('auto source language is described to the model as a decision, not a language code', async () => {
  const { sourceLanguagePromptLabel } = await import('../src/documents/languageMatch.ts');
  assert.match(sourceLanguagePromptLabel('auto'), /自动判断/);
  assert.match(sourceLanguagePromptLabel(''), /自动判断/);
  assert.equal(sourceLanguagePromptLabel('en'), 'en');
});
