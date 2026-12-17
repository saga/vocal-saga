/**
 * B 方案使用的声明式 Context Graph 工作流。
 *
 * A 是现有的单次结构化输出调用（对照组）。
 * B 跑的是各自独立打检查点的轮次；同一依赖波次里的阶段并行执行，
 * 每个分支保留自己持久的 CodeBuddy 会话（分支依赖父阶段时可以继续父阶段的会话，
 * 所以样本文本不必重发）。
 * 已完成工作的权威来源是 SQLite 检查点，不是模型会话。
 */
export const CONTEXT_GRAPH_WORKFLOW_VERSION = 'context-graph-workflow-v3-attribute-evidence';

/** 实体阶段单次输出上限；放在工作流模块避免与 schema/store 形成循环导入。 */
export const CONTEXT_GRAPH_ENTITIES_MAX_ITEMS = 80;

/** 阶段紧凑重试：结构化输出没捕获到，或没通过字段校验时启用。 */
export const CONTEXT_GRAPH_ENTITIES_RETRY_MAX_ITEMS = 40;

/** 各阶段紧凑重试的集合上限，与 buildCompactStageSchema 保持一致。 */
const COMPACT_RETRY_CAPS: Record<ContextGraphWorkflowStageId, number> = {
  style: 12,
  characters: 80,
  entities: CONTEXT_GRAPH_ENTITIES_RETRY_MAX_ITEMS,
  relationships: CONTEXT_GRAPH_ENTITIES_RETRY_MAX_ITEMS,
  chapters: 60,
};

/**
 * 紧凑重试的增量指令。模型既可能漏掉 StructuredOutput 结果，也可能返回
 * 字段不齐/条目过多的对象；两种失败都要靠更短的列表 + 显式的 required 提醒纠正。
 */
export function buildCompactRetrySuffix(stageId: ContextGraphWorkflowStageId): string {
  const cap = COMPACT_RETRY_CAPS[stageId];
  const coverage = stageId === 'chapters'
    ? 'chapterSummaries 必须覆盖样本中可见的章节，不要返回空数组；样本确实没有可读章节时除外。'
    : stageId === 'style'
      ? 'styleEvidence 至少给出 1 条可核验证据；本阶段文本字段照常返回，证据少不代表字段可以留空。'
      : '不要返回空数组；宁可少列低置信条目，也要保留样本中明确出现的主要对象。';
  return [
    '上次结构化输出没有成功落盘或未通过字段校验，本次启用紧凑重试。',
    '最多输出 ' + cap + ' 个最重要的条目；每条 evidence 最多 2 条，attributeEvidence 最多 2 条。',
    '每个对象必须包含 schema required 中的全部字段：styleEvidence 必须包含 dimension、segmentId、quote、observation，不得只给 dimension/segmentId/quote；人物/实体/关系/章节字段同样不得省略。',
    'evidence 对象只能包含 segmentId 和 quote，不要附加 observation 等字段；openQuestions 的每一项必须是纯字符串，不能是对象。',
    coverage,
    '只压缩每条的论据数量，不要压缩本阶段要求的顶层字段内容；超出上限的重要内容写入 openQuestions（如果本阶段 schema 允许）或 significance。',
  ].join('\n');
}

export const CONTEXT_GRAPH_ENTITIES_RETRY_SUFFIX = buildCompactRetrySuffix('entities');
export const CONTEXT_GRAPH_COMPACT_RETRY_SUFFIX = CONTEXT_GRAPH_ENTITIES_RETRY_SUFFIX;

/** 分阶段分析的阶段定义（id、展示名、说明）。数组顺序即波次内的默认执行顺序。 */
export const CONTEXT_GRAPH_WORKFLOW_STAGES = [
  {
    id: 'style',
    label: '文风基准',
    phase: 'workflow-style',
    fields: [
      'bookSummary', 'narrativeStyle', 'styleRegister', 'styleRhythm', 'styleDialogue',
      'styleDiction', 'styleRules', 'styleAvoid', 'styleEvidence',
    ],
  },
  { id: 'characters', label: '人物与角色声音', phase: 'workflow-characters', fields: ['characters'] },
  { id: 'entities', label: '实体与规范译名', phase: 'workflow-entities', fields: ['entities'] },
  { id: 'relationships', label: '人物/实体关系', phase: 'workflow-relationships', fields: ['relationships'] },
  { id: 'chapters', label: '章节摘要与待确认问题', phase: 'workflow-chapters', fields: ['chapterSummaries', 'openQuestions'] },
] as const;

/** 阶段 id 的联合类型，由阶段表推导，新增阶段不必再改这里。 */
export type ContextGraphWorkflowStageId = typeof CONTEXT_GRAPH_WORKFLOW_STAGES[number]['id'];
/**
 * 全书分析策略：`A` 整本一次单发（小书，一次请求完成）；
 * `B` 按阶段分波次执行，支持检查点恢复与阶段会话续聊（大书）。
 */
export type ContextGraphAnalysisStrategy = 'A' | 'B';

/**
 * 阶段依赖波次：同一波次内互不依赖，可以并行；波次之间必须串行。
 *
 * - style / characters / entities 只依赖样本原文与扫描线索，互不引用彼此的输出。
 * - relationships 需要 characters + entities 的规范名称（见 compactPriorOutputs）。
 * - chapters 需要 style 的 bookSummary（见 compactPriorOutputs）。
 *
 * 实测（同一本书 6196 段）：串行 218s → 两波并行 170s。
 * 并发会让单次调用变慢约 1.9x（同一个模型端点争用），所以收益只有 1.28x，不是理论上的 2x。
 */
export const CONTEXT_GRAPH_STAGE_WAVES = [
  ['style', 'characters', 'entities'],
  ['relationships', 'chapters'],
] as const satisfies readonly (readonly ContextGraphWorkflowStageId[])[];

/**
 * 并行阶段续聊哪个已完成阶段的持久化 Session。
 *
 * 并行本身会破坏"单一 Session 顺序续聊"的假设：如果每个阶段都开新 Session，
 * 每个阶段都要重发一遍全书样本。chapters 依赖 style、relationships 依赖 characters，
 * 所以这两条链路可以复用父阶段的 Session，只发增量指令。
 */
export const CONTEXT_GRAPH_STAGE_SESSION_PARENT: Partial<Record<ContextGraphWorkflowStageId, ContextGraphWorkflowStageId>> = {
  chapters: 'style',
  relationships: 'characters',
};

/**
 * 返回给定阶段所在的波次索引（0-based），用于调度并行/串行顺序。
 * 同一波次内的阶段互不依赖；未知阶段返回 -1，调用方据此拒绝该阶段。
 */
export function contextGraphStageWave(stageId: string): number {
  for (let index = 0; index < CONTEXT_GRAPH_STAGE_WAVES.length; index++) {
    if ((CONTEXT_GRAPH_STAGE_WAVES[index] as readonly string[]).includes(stageId)) return index;
  }
  return -1;
}

const STAGE_INSTRUCTIONS: Record<ContextGraphWorkflowStageId, string> = {
  style: [
    '只完成本阶段：bookSummary、narrativeStyle、styleRegister、styleRhythm、styleDialogue、styleDiction、styleRules、styleAvoid、styleEvidence。',
    '叙述声音、语域、节奏与句法、对白特征、措辞与词汇分别评估，但只填写样本中确实观察到、且对翻译有帮助的特征。某个维度证据不足、样本不具代表性或只能给出泛化描述时，允许返回空字符串；不要为了填满字段而推断作者意图、虚构风格标签或编造规则。',
    '每个非空文风观察都应尽可能引用本次样本中可核验的 segmentId 和连续短引文。styleEvidence 的每一项都必须完整包含 dimension、segmentId、quote、observation 四个字段；observation 是该项证据支持的具体文风观察，不能省略，也不能只给引文。优先输出最能支撑结论的证据，最多 20 条。',
    '只有发现可复用、可执行且有原文证据支持的翻译规律时才输出 styleRules；没有就返回空数组。styleAvoid 同样允许为空，不得为了完整性臆造问题。',
    '不要在本阶段生成人物、实体、关系或章节摘要。只返回本阶段 Schema 中定义的 JSON 字段。',
  ].join('\n'),
  characters: [
    '只完成人物识别。交叉核对 scan hints 的高频名称、跨章节出现情况、早中晚段样本和对白线索；不要仅凭统计线索造成人物。',
    '人物需要稳定 name、aliases、目标语言 suggestedTranslation、role、traits、voice 和可核验 evidence。另用 attributeEvidence 为 role、每一项 trait、每一项 voice 分别提供 {attribute,value,evidence}；evidence 必须逐条引用本次样本中直接支持该属性的原文。不得用人物整体 evidence 代替属性证据；没有独立证据的属性不提供 attributeEvidence。',
    'voice 应描述可观察的措辞、句法、礼貌、语气和表达习惯，不要用人物身份刻板印象替代文本证据。每项 role/trait/voice 的 attributeEvidence.value 必须与对应字段值完全一致；数组字段逐项提供。只返回 characters 字段。',
  ].join('\n'),
  entities: [
    '只完成非人物、且确有跨章一致性价值的命名实体识别，例如虚构氏族/王朝/派系、专有组织、人物相关组织、作品、特殊物件和有专属含义的术语。最多输出 ' + CONTEXT_GRAPH_ENTITIES_MAX_ITEMS + ' 个实体，优先保留高置信、跨章复现的名称；每条 evidence 最多 4 条，attributeEvidence 最多 8 条。不要把普通名词、通用头衔、常见国名/语言名/民族称谓、度量单位或词汇例句塞进全书实体表；这些由普通翻译处理。',
    '具名载具必须纳入检查范围：船只、飞船、舰艇、飞行器、车辆等只要在作品中以专名反复出现，或承担明确情节/身份作用，就按 object/artifact 建模；不要因为它不是人物或只由单个专名构成而漏掉。名称前的 ship/vessel/craft 等类别词不是别名，只有原文确实用来指称同一对象的其他名称才放入 aliases。',
    '对高频或跨章节反复出现的非人物名称，比较早/中/晚样本中的称呼、上下文和类别词，判断是同一实体的表面变体、别名，还是不同实体；有歧义时保留独立节点并写入 openQuestions，不要仅凭词面相似合并。',
    '一条 entity 只能有一个 canonical name 和一个 target。不得把同一语义场中的多个词、国家或语言名称合成一个实体。不要输出斜杠清单、逗号清单或括号注释形式的目标译名。若名称的作品专属意义不清楚，宁可不输出实体，也不要把常见词永久化。',
    '必须覆盖重要虚构专名，包括虚构家族/宗族/氏族/王朝/派系。虚构专名不得被归化成其现实历史原型或相似名称；现实原型不是源文别名，不能写入 aliases。suggestedTranslation 是本书本次运行的预选规范译名，不是已获用户确认的全局事实。',
    '实体需要稳定 name、aliases、规范 kind、significance、suggestedTranslation 和可核验 evidence。significance 应用简短、来自原文的身份/作用描述区分同名对象，并说明它与剧情、人物或组织的关系；不要写成百科式猜测。目标译名必须是目标语言中完整、自然的单一名称；中文人名不得出现不合理的拉丁字母/汉字混排（如 achi子），不得保留源词片段、清单分隔符或解释性括注。默认不把单次普通词汇登记为概念；只有在原文证据支持其跨章节具有作品专属含义时，才可附 bookSpecificMeaning=true，并在 significance 中具体说明；常见国名、语言名、普通宗教通名不得仅靠该标记绕过反复出现和意义证据要求。证据不足时 target 留空，不得猜测。用 attributeEvidence 为 kind、significance 分别提供 {attribute,value,evidence}；每条证据必须直接支持该属性，value 必须与字段值完全一致。不得复用实体整体 evidence 代替属性证据。只返回 entities 字段。',
  ].join('\n'),
  relationships: [
    '只识别由样本文本直接支持的人物/实体关系。优先复用之前阶段已经识别的规范 name；from/to 必须能在人物或实体清单中精确对应。',
    '每条关系都必须给出可核验 evidence。区分亲属、上下级、所属、拥有、地点关联等类型；不要基于常识推断关系，不要输出自环或只有猜测的关系。用 attributeEvidence 为 kind、description、voiceRule 分别提供 {attribute,value,evidence}；value 必须与对应字段完全一致，证据必须直接支持该关系属性。只返回 relationships 字段。',
  ].join('\n'),
  chapters: [
    '只完成章节摘要和 openQuestions。chapter 必须与本次原文样本对应的章节标题完全匹配；摘要只概括可见证据，不得推测结局或使用未出现的后文信息。',
    '章节摘要需要可核验的 evidence，且证据必须属于摘要对应章节；每条 evidence 只允许 segmentId 和 quote，最多 8 条。openQuestions 是纯字符串数组，每一项只能是一句问题描述，不能是对象；记录样本中的歧义、候选未能纳入的高频名称及需要人工确认的事项。只返回 chapterSummaries、openQuestions。',
  ].join('\n'),
};

/**
 * 为后续阶段压缩前序输出：relationships 阶段仅保留 characters/entities 的名称/别名/译名，
 * chapters 阶段仅保留 bookSummary，避免重发大量字段。
 */
function compactPriorOutputs(stageId: ContextGraphWorkflowStageId, prior: Record<string, any>): Record<string, unknown> {
  const compact: Record<string, unknown> = {};
  if (stageId === 'relationships' || stageId === 'chapters') {
    if (Array.isArray(prior.characters)) compact.characters = prior.characters.map((item: any) => ({
      name: item?.name, aliases: item?.aliases, suggestedTranslation: item?.suggestedTranslation, role: item?.role,
    }));
    if (stageId === 'relationships' && Array.isArray(prior.entities)) compact.entities = prior.entities.map((item: any) => ({
      name: item?.name, aliases: item?.aliases, kind: item?.kind, significance: item?.significance, suggestedTranslation: item?.suggestedTranslation,
    }));
  }
  if (stageId === 'chapters' && typeof prior.bookSummary === 'string') compact.bookSummary = prior.bookSummary;
  return compact;
}

/**
 * 构造阶段限定的 Prompt：持久化 session 时复用已有样本 payload，仅发送增量指令与前序压缩结果。
 */
export function buildContextGraphWorkflowPrompt(
  stageId: ContextGraphWorkflowStageId,
  basePrompt: string,
  priorOutputs: Record<string, any>,
  hasPersistentSession: boolean,
): string {
  const stage = CONTEXT_GRAPH_WORKFLOW_STAGES.find((item) => item.id === stageId);
  if (!stage) throw new Error('未知 Context Graph 工作流阶段：' + stageId);
  const parts = [
    hasPersistentSession
      ? '继续同一个 Context Graph 分析 Session。源文样本和扫描线索已在前序轮次中给出，请严格基于那些原文证据继续本阶段。'
      : basePrompt,
    '【持久化工作流阶段】' + stage.label + ' (' + stageId + ')',
    STAGE_INSTRUCTIONS[stageId],
  ];
  const previous = compactPriorOutputs(stageId, priorOutputs);
  if (Object.keys(previous).length) {
    parts.push('之前阶段已保存的结果（仅作为名称与术语参照；不要复制无关字段）：' + JSON.stringify(previous));
  }
  return parts.filter(Boolean).join('\n\n');
}

/**
 * 从完整分析 schema 中裁剪出当前阶段所需的字段子 schema，所有字段 required。
 */
export function buildContextGraphWorkflowSchema(
  analysisSchema: Record<string, any>,
  stageId: ContextGraphWorkflowStageId,
): Record<string, unknown> {
  const stage = CONTEXT_GRAPH_WORKFLOW_STAGES.find((item) => item.id === stageId);
  if (!stage) throw new Error('未知 Context Graph 工作流阶段：' + stageId);
  const properties = analysisSchema?.properties || {};
  const missing = stage.fields.filter((field) => !Object.prototype.hasOwnProperty.call(properties, field));
  if (missing.length) throw new Error('Context Graph Schema 缺少阶段字段：' + missing.join(', '));
  return {
    type: 'object',
    properties: Object.fromEntries(stage.fields.map((field) => [field, properties[field]])),
    required: [...stage.fields],
    additionalProperties: false,
  };
}

/**
 * 阶段紧凑重试 Schema：只缩小集合上限，不改字段名与 required，
 * 因此重试结果仍能走同一套持久化与校验逻辑。深拷贝避免污染全局 ANALYSIS_SCHEMA。
 */
export function buildCompactStageSchema(
  analysisSchema: Record<string, any>,
  stageId: ContextGraphWorkflowStageId,
): Record<string, unknown> {
  const schema = JSON.parse(JSON.stringify(buildContextGraphWorkflowSchema(analysisSchema, stageId)));
  const properties = schema.properties || {};
  const cap = (field: string, maxItems: number) => {
    const value = properties[field];
    if (value?.type === 'array') value.maxItems = Math.min(Number(value.maxItems || maxItems), maxItems);
  };
  const capEvidence = (field: string) => {
    const item = properties[field]?.items;
    if (item?.properties?.evidence?.type === 'array') item.properties.evidence.maxItems = 2;
    if (item?.properties?.attributeEvidence?.type === 'array') item.properties.attributeEvidence.maxItems = 2;
  };
  if (stageId === 'entities') {
    cap('entities', CONTEXT_GRAPH_ENTITIES_RETRY_MAX_ITEMS);
    capEvidence('entities');
  } else if (stageId === 'characters') {
    cap('characters', 80);
    capEvidence('characters');
  } else if (stageId === 'relationships') {
    cap('relationships', CONTEXT_GRAPH_ENTITIES_RETRY_MAX_ITEMS);
    capEvidence('relationships');
  } else if (stageId === 'chapters') {
    cap('chapterSummaries', 60);
    cap('openQuestions', 40);
    capEvidence('chapterSummaries');
  } else if (stageId === 'style') {
    cap('styleEvidence', 12);
    cap('styleRules', 12);
    cap('styleAvoid', 8);
  }
  return schema;
}

/** 兼容旧调用名：实体阶段的紧凑 Schema 就是通用构建器的一个特例。 */
export function buildCompactEntitiesSchema(analysisSchema: Record<string, any>): Record<string, unknown> {
  return buildCompactStageSchema(analysisSchema, 'entities');
}

/** 识别「CLI 没捕获到 StructuredOutput」这一类失败。 */
export function isStructuredOutputCaptureFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /No response received from model|structured output not captured|StructuredOutput/i.test(message);
}

/**
 * 两类失败都值得用紧凑 Schema 重试一次：
 * 1. CLI 没捕获到 StructuredOutput；
 * 2. 捕获到了但字段校验不过（条目超限、required 字段缺失等）。
 * 超时/网络错误不走重试，避免翻倍等待。
 */
export function isCompactRetryableFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return isStructuredOutputCaptureFailure(error) ||
    /Structured output failed schema validation|不符合 JSON Schema|must have required property|must NOT have (?:more than|additional properties)/i.test(message);
}

/** 兼容旧调用名。 */
export const isEntitiesStructuredOutputFailure = isStructuredOutputCaptureFailure;

/**
 * 策略选择：mode 显式为 'a' 时用单体 A，否则默认 B（分阶段并行+checkpoint）。
 */
export function chooseContextGraphStrategy(
  mode: unknown,
  _lastStrategy: ContextGraphAnalysisStrategy | null,
): ContextGraphAnalysisStrategy {
  return String(mode ?? 'b').trim().toLowerCase() === 'a' ? 'A' : 'B';
}
