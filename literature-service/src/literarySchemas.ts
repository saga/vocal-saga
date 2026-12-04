/**
 * 文学分析与审校的模型侧契约：严格 JSON Schema、内置 Prompt 模板与审校类别白名单。
 * 输出 Schema 描述当前服务实际消费的数据，不替代原文证据、片段覆盖率等业务校验。
 */

type ReviewFocus = 'accuracy' | 'style' | 'combined';

const text = (maxLength: number, minLength = 0) => ({
  type: 'string',
  ...(minLength > 0 ? { minLength } : {}),
  maxLength,
});
const stringArray = (maxItems: number, maxLength: number, minItems = 0) => ({
  type: 'array',
  ...(minItems > 0 ? { minItems } : {}),
  maxItems,
  items: text(maxLength, 1),
});
const objectSchema = (
  properties: Record<string, unknown>,
  required: string[],
) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const literaryEvidenceItem = objectSchema({
  segmentId: text(160, 1),
  sourceQuote: text(240, 2),
}, ['segmentId', 'sourceQuote']);

const literaryEvidenceArray = {
  type: 'array',
  minItems: 1,
  maxItems: 12,
  items: literaryEvidenceItem,
};

const voiceDimension = {
  type: 'string',
  enum: ['register', 'syntax_rhythm', 'lexicon', 'discourse', 'stance', 'humor_irony', 'disfluency', 'relationship', 'role_traits'],
};

const characterVoiceEvidence = objectSchema({
  segmentId: text(160, 1),
  sourceQuote: text(240, 2),
  dimension: voiceDimension,
  observation: text(240, 1),
  confidence: { type: ['number', 'null'], minimum: 0, maximum: 1 },
}, ['segmentId', 'sourceQuote', 'dimension', 'observation', 'confidence']);

const contrastRule = objectSchema({
  otherCharacterId: text(100, 1),
  difference: text(240, 1),
  evidenceSegmentIds: stringArray(8, 160, 1),
}, ['otherCharacterId', 'difference', 'evidenceSegmentIds']);

const voiceCoreSchema = objectSchema({
  register: text(180),
  syntaxRhythm: stringArray(6, 180),
  lexicalPreferences: stringArray(6, 180),
  discourseHabits: stringArray(6, 180),
  stanceModality: stringArray(6, 180),
  humorIrony: text(180),
  disfluency: text(180),
  avoid: stringArray(8, 180),
}, ['register', 'syntaxRhythm', 'lexicalPreferences', 'discourseHabits', 'stanceModality', 'humorIrony', 'disfluency', 'avoid']);

const analysisEntity = objectSchema({
  source: text(120, 1),
  target: text(120, 1),
  kind: { type: 'string', enum: ['person', 'place', 'object', 'organization', 'artifact', 'work', 'concept', 'title', 'other'] },
  aliases: stringArray(12, 100),
  description: text(360),
  significance: text(360),
  evidence: literaryEvidenceArray,
  reviewStatus: { type: 'string', enum: ['suggested'] },
  bookSpecificMeaning: { type: 'boolean' },
}, ['source', 'target', 'kind', 'aliases', 'description', 'evidence', 'reviewStatus']);

const analysisRelationship = objectSchema({
  subject: text(120, 1),
  predicate: text(120, 1),
  object: text(120, 1),
  evidence: literaryEvidenceArray,
  reviewStatus: { type: 'string', enum: ['suggested'] },
}, ['subject', 'predicate', 'object', 'evidence', 'reviewStatus']);

const analysisCharacterVoice = objectSchema({
  characterId: text(100),
  canonicalSourceName: text(120, 1),
  targetName: text(120),
  aliases: stringArray(12, 80),
  status: { type: 'string', enum: ['candidate'] },
  confidence: { type: ['number', 'null'], minimum: 0, maximum: 1 },
  role: text(360),
  traits: stringArray(10, 160),
  voiceCore: voiceCoreSchema,
  contrastRules: { type: 'array', maxItems: 6, items: contrastRule },
  evidence: {
    type: 'array', minItems: 1, maxItems: 12, items: characterVoiceEvidence,
  },
  openQuestions: stringArray(8, 200),
}, ['characterId', 'canonicalSourceName', 'targetName', 'aliases', 'status', 'confidence', 'voiceCore', 'contrastRules', 'evidence', 'openQuestions']);

const relationshipVoiceRule = objectSchema({
  speakerId: text(100, 1),
  addresseeId: text(100, 1),
  baselineRegister: text(180, 1),
  addressTerms: stringArray(12, 100),
  directness: text(180, 1),
  emotionalDistance: text(180, 1),
  sceneDependentShift: text(240, 1),
  evidenceSegmentIds: stringArray(8, 160, 1),
  status: { type: 'string', enum: ['candidate'] },
}, ['speakerId', 'addresseeId', 'baselineRegister', 'addressTerms', 'directness', 'emotionalDistance', 'sceneDependentShift', 'evidenceSegmentIds', 'status']);

const voiceAnchor = objectSchema({
  anchorId: text(120),
  speakerId: text(100, 1),
  addresseeId: text(100),
  source: text(400, 1),
  target: text(500, 1),
  chapter: text(160),
  segmentId: text(160, 1),
  attributionEvidence: text(240, 1),
  attributionConfidence: { type: 'number', minimum: 0, maximum: 1 },
  status: { type: 'string', enum: ['candidate'] },
  tags: stringArray(8, 80),
}, ['anchorId', 'speakerId', 'source', 'target', 'chapter', 'segmentId', 'attributionEvidence', 'attributionConfidence', 'status', 'tags']);

const reviewFindingProperties: Record<string, unknown> = {
  category: { type: 'string', enum: ['accuracy', 'terminology', 'style'] },
  priority: { type: 'string', enum: ['must_fix', 'optional'] },
  reason: text(400, 1),
  suggestion: text(400, 1),
  dimension: {
    type: 'string',
    enum: ['character_voice', 'register', 'narrative_style', 'pacing', 'chinese_literary_editing'],
  },
  editingAspect: {
    type: 'string',
    enum: ['pronoun', 'particle', 'syntax', 'translationese', 'redundancy', 'diction', 'rhythm', 'register'],
  },
  characterId: text(100),
  relatedCharacterId: text(100),
  evidenceSegmentIds: stringArray(8, 160),
};

function reviewFindingSchema(categories: string[], chineseMonolingualEdit: boolean) {
  const properties: Record<string, unknown> = {
    ...reviewFindingProperties,
    category: { type: 'string', enum: categories },
    ...(chineseMonolingualEdit
      ? { targetExcerpt: text(240, 2) }
      : { sourceExcerpt: text(240, 2), draftExcerpt: text(240, 2), revisedExcerpt: text(240, 2) }),
  };
  const required = [
    'category', 'priority', 'reason', 'suggestion',
    ...(chineseMonolingualEdit ? ['targetExcerpt'] : ['sourceExcerpt', 'draftExcerpt']),
  ];
  return objectSchema(properties, required);
}

/** 文学分析结构化输出：完整描述服务端真正读取的实体、关系、人物声音和证据字段。 */
export const LITERARY_ANALYSIS_SCHEMA: Record<string, unknown> = objectSchema({
  entities: { type: 'array', maxItems: 120, items: analysisEntity },
  relationships: { type: 'array', maxItems: 160, items: analysisRelationship },
  styleGuide: objectSchema({
    narrativeVoice: text(1000),
    register: text(1000),
    rhythm: text(1000),
    dialogue: text(1000),
    diction: text(1000),
    avoid: stringArray(16, 240),
  }, []),
  chapterSummary: text(420),
  characterVoices: { type: 'array', maxItems: 80, items: analysisCharacterVoice },
  relationshipVoiceRules: { type: 'array', maxItems: 160, items: relationshipVoiceRule },
  voiceAnchors: { type: 'array', maxItems: 240, items: voiceAnchor },
  openQuestions: stringArray(40, 200),
}, [
  'entities', 'relationships', 'styleGuide', 'chapterSummary',
  'characterVoices', 'relationshipVoiceRules', 'voiceAnchors', 'openQuestions',
]);

/**
 * 根据当前审校职责生成 Schema。
 * 中文单语编辑只有目标语言草稿，没有源文，因此必须使用 targetExcerpt，而不是双语证据字段。
 */
export function buildLiteraryReviewSchema(
  reviewFocus: ReviewFocus,
  chineseMonolingualEdit = false,
): Record<string, unknown> {
  const categories = chineseMonolingualEdit
    ? ['style']
    : reviewFocus === 'accuracy'
      ? ['accuracy', 'terminology']
      : reviewFocus === 'style'
        ? ['style']
        : ['accuracy', 'terminology', 'style'];
  const resultTranslationField = chineseMonolingualEdit ? 'editedText' : 'finalTranslation';
  const resultItem = objectSchema({
    id: text(160, 1),
    [resultTranslationField]: text(5000, 1),
    findings: {
      type: 'array',
      maxItems: 12,
      items: reviewFindingSchema(categories, chineseMonolingualEdit),
    },
  }, ['id', resultTranslationField, 'findings']);
  return objectSchema({
    results: { type: 'array', maxItems: 32, items: resultItem },
  }, ['results']);
}

/** 默认兼容导出；实际 Reviewer 调用必须按本次 reviewFocus 生成专属 Schema。 */
export const LITERARY_REVIEW_SCHEMA: Record<string, unknown> = buildLiteraryReviewSchema('combined');

/** 文学分析用户 Prompt 模板；占位符为 {{TARGET_LANGUAGE}} 等，单次替换避免源文中的占位符文本被误解释。 */
export const DEFAULT_LITERARY_ANALYSIS_USER_PROMPT_TEMPLATE = [
  '目标语言：{{TARGET_LANGUAGE}}',
  '章节：{{CHAPTER_TITLE}}',
  '当前书籍记忆（只读参考；模型条目不能当作人工确认）：',
  '{{BOOK_MEMORY_JSON}}',
  '本章原文片段：',
  '{{CHAPTER_SEGMENTS_JSON}}',
].join('\n\n');

/** 文学分析系统 Prompt：定义书籍记忆分析器的职责、字段与输出约束。 */
export const DEFAULT_LITERARY_ANALYSIS_SYSTEM_PROMPT = [
  '你是文学作品的书籍记忆分析器，不是翻译器。',
  '只根据给定原文提取记忆，不猜测未出现的事实。新建实体与关系均是建议项，reviewStatus 必须是 suggested；模型不能声称任何条目已经过人工确认。',
  '已有实体的 source→target 规范译名必须沿用，不能擅自更改；人物/事物关系只记录原文支持的明确事实。',
  '实体字段：source、target、kind（person/place/object/artifact/organization/work/concept/title/other）、aliases、description、evidence、reviewStatus=suggested。evidence 必须是数组，每项包含 segmentId 与 sourceQuote；sourceQuote 必须是当前输入片段中的连续原文，并包含该实体名称。',
  '同一人物的全名、简称、昵称、不同拼写/音译和可确认的称呼形式，优先归入一个实体的 aliases，只生成一个规范 target；Lady、Lord、-san 是称谓，不应并入人名。证据不足时不要推断两个人是同一人。',
  '关系字段只记录剧情事实：subject、predicate、object、evidence、reviewStatus=suggested；evidence 每项包含 segmentId 与 sourceQuote，且至少一条同一片段引文必须同时出现 subject 与 object。人物之间如何说话必须另放 relationshipVoiceRules。',
  '人物声音不是性格形容词。对本章有充分证据的主要人物，输出 characterVoices：characterId（优先沿用已有记忆 ID；否则用 char_ + 同一规范原文名的稳定 ID）、canonicalSourceName、targetName、aliases、status=candidate、confidence、voiceCore、contrastRules、evidence、openQuestions。只挑 3–6 个可以在语言中观察到的特征，涉及语域/句法节奏/词汇/对话策略/情态立场/幽默反讽/口语特征；不能凭性别、年龄、职业或刻板印象推断，不强加口头禅或方言。画像与每条 evidence 都要包含 confidence：有依据时给 0–1 分数，无法可靠评估时返回 null，绝不为了填字段编造置信度。每条 evidence 还必须包含输入中的 segmentId、短原文 sourceQuote、dimension 和 observation。',
  'relationshipVoiceRules 是有方向的 speakerId → addresseeId，描述 baselineRegister、addressTerms、directness、emotionalDistance、sceneDependentShift 和 evidenceSegmentIds。关系事实与关系语言规则不能混用。',
  'voiceAnchors 只能取有充分归属证据的短对白，包含 anchorId、speakerId、可选 addresseeId、source、target、chapter、segmentId、attributionEvidence、attributionConfidence、tags，status 必须为 candidate。attributionEvidence 必须是同一个 segmentId 内能逐字定位的原文证据（例如“X said/asked”等明确归属文本），attributionConfidence 必须在 0–1；低于 0.7 或没有明确归属证据时不生成锚点，而写入 openQuestions。不能把说话人猜测写成事实。已存在的 confirmed 画像不能被本次分析静默覆盖，冲突写入 openQuestions。',
  '新人物声音、关系语言规则、声音锚点全部输出 candidate，不能伪称人工审核。只返回 JSON 对象：{ "entities": [], "relationships": [], "styleGuide": {}, "chapterSummary": "", "characterVoices": [], "relationshipVoiceRules": [], "voiceAnchors": [], "openQuestions": [] }。styleGuide 可包含 narrativeVoice、register、rhythm、dialogue、diction、avoid。',
].join('\n');

/** 每个审校阶段只接受它自己负责的 finding 类别；合并阶段同时收准确性、术语和文学表达问题。 */
export const REVIEW_FOCUS_CATEGORIES: Record<'accuracy' | 'style' | 'combined', string[]> = {
  accuracy: ['accuracy', 'terminology'],
  style: ['style'],
  combined: ['accuracy', 'terminology', 'style'],
};
