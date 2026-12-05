import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeToSchema, pruneExtraProperties, validateStructuredOutput } from '../src/agents/schemaValidation.ts';
import {
  LITERARY_ANALYSIS_SCHEMA,
  buildLiteraryReviewSchema,
} from '../src/literarySchemas.ts';
import { normalizeAnalyzedEntities, normalizeAnalyzedRelationships } from '../src/literaryAnalysis.ts';
import { ANALYSIS_SCHEMA } from '../src/documents/contextGraphSchema.ts';
import { buildCompactStageSchema, buildContextGraphWorkflowSchema } from '../src/documents/contextGraphWorkflow.ts';
import { TRANSLATION_SCHEMA } from '../src/documents/translationSchema.ts';

test('translation schema preserves dynamic IDs while constraining each result and context delta', () => {
  const result = validateStructuredOutput({
    translations: [{ id: 'segment-dynamic-17', translated_text: '有效译文。' }],
    context_delta: {
      entity_candidates: [{
        local_id: 'king',
        canonical_source: 'The King',
        aliases: ['King'],
        kind: 'person',
        target_proposal: '国王',
        evidence: [{ segment_id: 'segment-dynamic-17', quote: 'The King' }],
        book_specific_meaning: true,
      }],
    },
  }, TRANSLATION_SCHEMA, 'translation');

  assert.equal(result.translations[0].id, 'segment-dynamic-17');
  assert.throws(() => validateStructuredOutput({
    translations: [{ id: 'segment-dynamic-17', translated_text: '有效译文。', debug: true }],
  }, TRANSLATION_SCHEMA, 'translation'));
  assert.throws(() => validateStructuredOutput({
    translations: [{ id: '', translated_text: '有效译文。' }],
  }, TRANSLATION_SCHEMA, 'translation'));
});

test('review schemas are task-specific and distinguish bilingual review from Chinese-only editing', () => {
  const accuracySchema = buildLiteraryReviewSchema('accuracy');
  const styleSchema = buildLiteraryReviewSchema('style');
  const combinedSchema = buildLiteraryReviewSchema('combined');
  const chineseSchema = buildLiteraryReviewSchema('style', true);

  const accuracyResult = {
    results: [{
      id: 'segment-1',
      finalTranslation: '愿上帝保佑你。',
      findings: [{
        category: 'accuracy',
        priority: 'must_fix',
        sourceExcerpt: 'God help you',
        draftExcerpt: '上帝帮助你',
        reason: '语义关系不正确。',
        suggestion: '按语境重译。',
      }],
    }],
  };
  validateStructuredOutput(accuracyResult, accuracySchema, 'accuracy review');
  validateStructuredOutput({
    results: [{ id: 'segment-1', finalTranslation: '她缓缓关上门。', findings: [] }],
  }, styleSchema, 'style review');
  validateStructuredOutput({
    results: [{ id: 'segment-1', finalTranslation: '愿上帝保佑你。', findings: [] }],
  }, combinedSchema, 'combined review');

  assert.throws(() => validateStructuredOutput({
    results: [{
      id: 'segment-1',
      finalTranslation: '愿上帝保佑你。',
      findings: [{
        category: 'style',
        priority: 'optional',
        sourceExcerpt: 'God help you',
        draftExcerpt: '上帝帮助你',
        reason: '不自然。',
        suggestion: '调整表达。',
      }],
    }],
  }, accuracySchema, 'accuracy review'));

  validateStructuredOutput({
    results: [{
      id: 'segment-1',
      editedText: '而她缓缓关上门。',
      findings: [{
        category: 'style',
        priority: 'optional',
        targetExcerpt: '她关上门',
        reason: '节奏略显平直。',
        suggestion: '保留动作但调整语序。',
      }],
    }],
  }, chineseSchema, 'Chinese editorial');

  assert.throws(() => validateStructuredOutput({
    results: [{
      id: 'segment-1',
      finalTranslation: '不能用双语结果字段冒充中文编辑结果。',
      findings: [],
    }],
  }, chineseSchema, 'Chinese editorial'));
  assert.throws(() => validateStructuredOutput({
    results: [{
      id: 'segment-1',
      finalTranslation: '愿上帝保佑你。',
      findings: [{
        category: 'accuracy',
        priority: 'must_fix',
        sourceExcerpt: 'God help you',
        reason: '缺少初译证据。',
        suggestion: '重译。',
      }],
    }],
  }, accuracySchema, 'accuracy review'));
});

test('literary analysis schema describes every consumed nested collection', () => {
  const emptyAnalysis = {
    entities: [],
    relationships: [],
    styleGuide: {},
    chapterSummary: '',
    characterVoices: [],
    relationshipVoiceRules: [],
    voiceAnchors: [],
    openQuestions: [],
  };
  validateStructuredOutput(emptyAnalysis, LITERARY_ANALYSIS_SCHEMA, 'literary analysis');
  validateStructuredOutput({
    ...emptyAnalysis,
    entities: [{
      source: 'Alice', target: '艾丽丝', kind: 'person', aliases: [],
      description: '在本章出现的人物。',
      evidence: [{ segmentId: 's1', sourceQuote: 'Alice opened the door.' }],
      reviewStatus: 'suggested',
    }],
    relationships: [{
      subject: 'Alice', predicate: 'speaks to', object: 'Bob',
      evidence: [{ segmentId: 's1', sourceQuote: 'Alice spoke to Bob.' }],
      reviewStatus: 'suggested',
    }],
    styleGuide: { narrativeVoice: '克制', register: '现代书面语', avoid: [] },
    chapterSummary: 'Alice 与 Bob 交谈。',
    characterVoices: [{
      characterId: 'char-alice',
      canonicalSourceName: 'Alice',
      targetName: '艾丽丝',
      aliases: ['Al'],
      status: 'candidate',
      confidence: null,
      voiceCore: {
        register: '克制',
        syntaxRhythm: ['短句'],
        lexicalPreferences: [],
        discourseHabits: [],
        stanceModality: [],
        humorIrony: '',
        disfluency: '',
        avoid: [],
      },
      contrastRules: [],
      evidence: [{
        segmentId: 's1',
        sourceQuote: 'Alice opened the door.',
        dimension: 'register',
        observation: '表达克制。',
        confidence: null,
      }],
      openQuestions: [],
    }],
    relationshipVoiceRules: [{
      speakerId: 'char-alice',
      addresseeId: 'char-bob',
      baselineRegister: '礼貌',
      addressTerms: [],
      directness: '直接',
      emotionalDistance: '疏离',
      sceneDependentShift: '冲突时更简短',
      evidenceSegmentIds: ['s1'],
      status: 'candidate',
    }],
    voiceAnchors: [{
      anchorId: 'anchor-1',
      speakerId: 'char-alice',
      source: 'I will go.',
      target: '我会去。',
      chapter: 'Chapter 1',
      segmentId: 's1',
      attributionEvidence: 'Alice said',
      attributionConfidence: 0.9,
      status: 'candidate',
      tags: ['dialogue'],
    }],
    openQuestions: ['Bob 是否为 Alice 的同伴？'],
  }, LITERARY_ANALYSIS_SCHEMA, 'nested literary analysis');

  assert.throws(() => validateStructuredOutput({
    ...emptyAnalysis,
    entities: [{ source: 'Alice', target: '艾丽丝', kind: 'person' }],
  }, LITERARY_ANALYSIS_SCHEMA, 'literary analysis'));
  assert.throws(() => validateStructuredOutput({
    ...emptyAnalysis,
    unconsumedField: true,
  }, LITERARY_ANALYSIS_SCHEMA, 'literary analysis'));
});

test('literary analysis memory only accepts entity and relationship claims grounded in current source evidence', () => {
  const segments = [
    { id: 's1', text: 'Alice spoke with Bob during the dinner.' },
    { id: 's2', text: 'Alice returned home before dawn.' },
  ];
  const entities = normalizeAnalyzedEntities([
    {
      source: 'Alice', target: '艾丽丝', kind: 'person', aliases: [],
      description: '当前片段中的人物。',
      evidence: [{ segmentId: 's1', sourceQuote: 'Alice spoke with Bob' }],
    },
    {
      source: 'Invented Name', target: '虚构名称', kind: 'person', aliases: [],
      description: '没有证据的名称。',
      evidence: [{ segmentId: 's2', sourceQuote: 'Alice returned home' }],
    },
  ], 'zh', segments);
  assert.equal(entities.length, 1);
  assert.equal(entities[0].source, 'Alice');
  assert.equal(entities[0].reviewStatus, 'suggested');

  const relationships = normalizeAnalyzedRelationships([
    {
      subject: 'Alice', predicate: 'spoke with', object: 'Bob',
      evidence: [{ segmentId: 's1', sourceQuote: 'Alice spoke with Bob during the dinner.' }],
    },
    {
      subject: 'Alice', predicate: 'knows', object: 'Bob',
      evidence: [
        { segmentId: 's2', sourceQuote: 'Alice returned home before dawn.' },
        { segmentId: 's1', sourceQuote: 'Bob waited outside.' },
      ],
    },
  ], segments);
  assert.equal(relationships.length, 1);
  assert.equal(relationships[0].reviewStatus, 'suggested');
});

test('Context Graph full and staged schemas reject undeclared nested fields', () => {
  const emptyGraph = {
    bookSummary: '',
    narrativeStyle: '',
    styleRegister: '',
    styleRhythm: '',
    styleDialogue: '',
    styleDiction: '',
    styleRules: [],
    styleAvoid: [],
    styleEvidence: [],
    characters: [],
    entities: [],
    relationships: [],
    chapterSummaries: [],
    openQuestions: [],
  };
  validateStructuredOutput(emptyGraph, ANALYSIS_SCHEMA, 'Context Graph');
  const styleSchema = buildContextGraphWorkflowSchema(ANALYSIS_SCHEMA, 'style');
  validateStructuredOutput({
    bookSummary: '',
    narrativeStyle: '',
    styleRegister: '',
    styleRhythm: '',
    styleDialogue: '',
    styleDiction: '',
    styleRules: [],
    styleAvoid: [],
    styleEvidence: [],
  }, styleSchema, 'Context Graph style stage');

  assert.throws(() => validateStructuredOutput({
    ...emptyGraph,
    characters: [{ name: 'Alice', unexpected: 'not in schema' }],
  }, ANALYSIS_SCHEMA, 'Context Graph'));
  assert.throws(() => validateStructuredOutput({
    ...emptyGraph,
    debug: true,
  }, ANALYSIS_SCHEMA, 'Context Graph'));
});

test('opt-in sanitizer drops provider-added nested keys but keeps required-field validation', () => {
  const schema = buildContextGraphWorkflowSchema(ANALYSIS_SCHEMA, 'chapters');
  const raw = {
    chapterSummaries: [{
      chapter: '第一章',
      summary: '摘要',
      evidence: [{ segmentId: 's1', quote: '原文', observation: '多余的键' }],
    }],
    openQuestions: ['待确认'],
  };

  const pruned = pruneExtraProperties(raw, schema);
  assert.deepEqual(pruned.chapterSummaries[0].evidence[0], { segmentId: 's1', quote: '原文' });
  assert.deepEqual(pruned.openQuestions, ['待确认']);
  assert.doesNotThrow(() => validateStructuredOutput(pruned, schema, 'Context Graph chapters'));

  // 仍然拒绝真正缺字段的输出；sanitizer 只删多余键，不补 required 字段。
  const missing = pruneExtraProperties({
    chapterSummaries: [{ chapter: '第一章', summary: '摘要', evidence: [{ segmentId: 's1' }] }],
    openQuestions: [],
  }, schema);
  assert.throws(() => validateStructuredOutput(missing, schema, 'Context Graph chapters'));
});

test('minimax-style object arrays and scalar arrays are coerced before validation', () => {
  const styleSchema = buildContextGraphWorkflowSchema(ANALYSIS_SCHEMA, 'style');
  const raw = {
    bookSummary: '摘要',
    narrativeStyle: '叙述',
    styleRegister: '语域',
    styleRhythm: '节奏',
    styleDialogue: '对白',
    styleDiction: '措辞',
    styleRules: [
      { rule: '保留法语借词', rationale: '保留社会阶层标记' },
    ],
    styleAvoid: [
      { risk: '压成长句流水账', mitigation: '保留顿挫短句' },
    ],
    styleEvidence: Array.from({ length: 20 }, (_, index) => ({
      dimension: 'narrativeStyle', segmentId: 's' + index, quote: '原文引文片段 ' + index, observation: '观察',
    })),
  };

  const normalized = normalizeToSchema(raw, styleSchema);
  assert.equal(normalized.styleRules[0], '保留法语借词（依据：保留社会阶层标记）');
  assert.equal(normalized.styleAvoid[0], '压成长句流水账（建议：保留顿挫短句）');
  assert.equal(normalized.styleEvidence.length, 20);
  assert.doesNotThrow(() => validateStructuredOutput(normalized, styleSchema, 'Context Graph style'));

  // 紧凑重试 schema 的 12 条上限也必须生效，避免再次因数组过长整轮失败。
  const compact = normalizeToSchema(raw, buildCompactStageSchema(ANALYSIS_SCHEMA, 'style'));
  assert.equal(compact.styleEvidence.length, 12);
  assert.doesNotThrow(() => validateStructuredOutput(compact, buildCompactStageSchema(ANALYSIS_SCHEMA, 'style'), 'compact style'));
});

test('scalar-in-array and object-in-array drift is repaired for entities', () => {
  const schema = buildContextGraphWorkflowSchema(ANALYSIS_SCHEMA, 'entities');
  const raw = {
    entities: [{
      name: 'Balbec',
      aliases: '',
      kind: 'place',
      significance: '海滨城镇',
      suggestedTranslation: '巴尔贝克',
      evidence: [{ segmentId: 's1', quote: 'Balbec' }],
      attributeEvidence: [{
        attribute: 'kind', value: 'place',
        evidence: { segmentId: 's2', quote: 'in Balbec' },
      }],
    }],
  };

  const normalized = normalizeToSchema(raw, schema);
  assert.deepEqual(normalized.entities[0].aliases, []);
  assert.deepEqual(normalized.entities[0].attributeEvidence[0].evidence, [{ segmentId: 's2', quote: 'in Balbec' }]);
  assert.doesNotThrow(() => validateStructuredOutput(normalized, schema, 'Context Graph entities'));

  // 整字段漏写 aliases 要补空数组；schema 外的 kind 归入 other 保住实体。
  const drifted = normalizeToSchema({
    entities: [{
      name: 'Dreyfus Affair', kind: 'event', significance: '历史事件',
      suggestedTranslation: '德雷福斯事件', evidence: [{ segmentId: 's3', quote: 'Dreyfus Affair' }],
    }],
  }, schema);
  assert.deepEqual(drifted.entities[0].aliases, []);
  assert.equal(drifted.entities[0].kind, 'other');
  assert.doesNotThrow(() => validateStructuredOutput(drifted, schema, 'Context Graph entities'));

  // 缺少 required 字段不能被 sanitizer 补出来。
  const missing = normalizeToSchema({ entities: [{ name: 'X', aliases: '', kind: 'place', significance: '', suggestedTranslation: '' }] }, schema);
  assert.throws(() => validateStructuredOutput(missing, schema, 'Context Graph entities'));
});

test('openQuestions objects become strings instead of failing validation', () => {
  const schema = buildContextGraphWorkflowSchema(ANALYSIS_SCHEMA, 'chapters');
  const raw = {
    chapterSummaries: [{ chapter: '第一章', summary: '摘要', evidence: [{ segmentId: 's1', quote: '原文' }] }],
    openQuestions: [{ question: '某名称是否指同一人？' }],
  };
  const normalized = normalizeToSchema(raw, schema);
  assert.equal(normalized.openQuestions[0], '某名称是否指同一人？');
  assert.doesNotThrow(() => validateStructuredOutput(normalized, schema, 'Context Graph chapters'));
});
