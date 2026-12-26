/**
 * 翻译与书籍分析任务使用的 CodeBuddy 执行档案。
 * 只下发 SDK 支持过的设置；已弃用的 maxThinkingTokens
 * 与未文档化的 effort CLI 参数，刻意都不用。
 */
export type CodeBuddyTaskKey =
  | 'translation'
  | 'accuracyReview'
  | 'styleReview'
  | 'chineseEditorial'
  | 'literaryAnalysis'
  | 'contextGraph';

/**
 * 思考模式：`disabled` 完全关闭；`adaptive` 由运行时自行决定是否思考、不看预算；
 * `enabled` 强制开启；推理量由模型与运行时自行控制，不设置 token 预算。
 */
export type CodeBuddyThinkingMode = 'disabled' | 'adaptive' | 'enabled';
/** 推理强度档位，粗略对应「想多深」，与思考模式相互独立。 */
export type CodeBuddyEffort = 'low' | 'medium' | 'high' | 'xhigh';
/**
 * Provider prompt cache 档位。`long` 是 SDK 默认（1 小时），`short` 是短 TTL；
 * 未配置时显式下发 `0`，避免继承外部进程里遗留的 kill switch。
 */
export type CodeBuddyPromptCacheRetention = 'short' | 'long';

/** 一个任务的执行档案：模型、思考设置与提示词覆盖。字段语义见行内注释。 */
export interface CodeBuddyTaskProfile {
  /** 可选：为该任务覆盖 SDK 模型 ID。 */
  model: string;
  /** 可选的上下文窗口档位（token 数）；不填则沿用模型的 defaultLength。 */
  contextWindow?: number;
  /** 可选：首选模型不可用时使用的 SDK fallbackModel。 */
  fallbackModel: string;
  thinkingMode: CodeBuddyThinkingMode;
  effort: CodeBuddyEffort;
  /** 可选：显式指定 Provider prompt cache TTL；未提供时按 long 处理。 */
  promptCacheRetention?: CodeBuddyPromptCacheRetention;
  /** 加在内置与强制指令之前，因此宿主契约仍排在提示词靠后位置。 */
  systemPromptAppendix: string;
  /** 用 {{CONTENT}} 包裹服务端生成的任务输入；不填则使用内置输入。 */
  userPromptTemplate: string;
}

/** 按任务键索引的完整档案表；每个任务都必须有值，缺项由默认表补齐。 */
export type CodeBuddyTaskProfiles = Record<CodeBuddyTaskKey, CodeBuddyTaskProfile>;

const common = {
  // 默认不覆盖项目/请求指定的主模型（空串表示沿用 agent.model 或运行时默认），
  // 避免硬编码模型悄悄顶掉用户选择；只有 taskProfiles.<task>.model 显式配置时才覆盖。
  model: '',
  // 默认不自动切到未显式选择的回退模型；需要回退时必须显式配置 fallbackModel。
  fallbackModel: '',
  systemPromptAppendix: '',
  userPromptTemplate: '',
};

/**
 * 各任务的默认档案。小说文学初译默认关闭思考（不思考），推理强度保留 low；
 * 准确性审校中等、文风审校高（需要判断语气与人物一致性）；
 * 文学分析与全书预处理给高推理强度。模型与回退模型默认继承 Run/项目配置（空串），
 * 由 normalizeCodeBuddyTaskProfile 统一输出，确保常量表与实际生效默认值完全一致。
 */
export const DEFAULT_CODEBUDDY_TASK_PROFILES: CodeBuddyTaskProfiles = {
  translation: {
    ...common,
    thinkingMode: 'disabled',
    effort: 'low',
  },
  accuracyReview: {
    ...common,
    thinkingMode: 'adaptive',
    effort: 'medium',
  },
  styleReview: {
    ...common,
    thinkingMode: 'adaptive',
    effort: 'high',
  },
  chineseEditorial: {
    ...common,
    thinkingMode: 'adaptive',
    effort: 'high',
  },
  literaryAnalysis: {
    ...common,
    thinkingMode: 'adaptive',
    effort: 'high',
  },
  contextGraph: {
    ...common,
    thinkingMode: 'adaptive',
    effort: 'high',
  },
};

const validThinkingModes = new Set<CodeBuddyThinkingMode>(['disabled', 'adaptive', 'enabled']);
const validEfforts = new Set<CodeBuddyEffort>(['low', 'medium', 'high', 'xhigh']);
const validPromptCacheRetentions = new Set<CodeBuddyPromptCacheRetention>(['short', 'long']);

/**
 * 归一化用户填写的可选文本字段：非字符串按空处理，超长截断，
 * 并把 `auto` 视同「未填写」——界面上选「自动」时不应把字面量 auto 当模型名发下去。
 */
function text(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const normalized = value.trim().slice(0, maxLength);
  return normalized.toLowerCase() === 'auto' ? '' : normalized;
}

/** 把不完整或旧版存储的设置，与任务的显式默认值和硬边界合并。 */
export function normalizeCodeBuddyTaskProfile(
  input: unknown,
  task: CodeBuddyTaskKey,
): CodeBuddyTaskProfile {
  const defaults = DEFAULT_CODEBUDDY_TASK_PROFILES[task];
  const raw = input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  // 所有文档任务都接受显式思考方式；只有缺失或非法值才回落到任务默认值。
  // 初译默认已改为 disabled / low，但用户可以显式选择 adaptive 或 enabled。
  const thinkingMode = typeof raw.thinkingMode === 'string' && validThinkingModes.has(raw.thinkingMode as CodeBuddyThinkingMode)
    ? raw.thinkingMode as CodeBuddyThinkingMode
    : defaults.thinkingMode;
  const effort = typeof raw.effort === 'string' && validEfforts.has(raw.effort as CodeBuddyEffort)
    ? raw.effort as CodeBuddyEffort
    : defaults.effort;
  const contextWindowRaw = raw.contextWindow;
  const contextWindowValue = typeof contextWindowRaw === 'number'
    ? contextWindowRaw
    : typeof contextWindowRaw === 'string' && /^\d+$/.test(contextWindowRaw.trim())
      ? Number(contextWindowRaw.trim())
      : Number.NaN;
  const contextWindow = Number.isSafeInteger(contextWindowValue) && contextWindowValue > 0
    ? contextWindowValue
    : undefined;
  const promptCacheRetention = typeof raw.promptCacheRetention === 'string'
    && validPromptCacheRetentions.has(raw.promptCacheRetention as CodeBuddyPromptCacheRetention)
    ? raw.promptCacheRetention as CodeBuddyPromptCacheRetention
    : 'long';
  // Prompt 模板/补充指令是自由文本：保留首尾 trim 归一，但不把字面量 "auto" 当成模型名清空。
  const freeText = (value: unknown, maxLength: number): string =>
    typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
  return {
    model: text(raw.model, 200) || defaults.model,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    fallbackModel: text(raw.fallbackModel, 200) || defaults.fallbackModel,
    thinkingMode,
    effort,
    promptCacheRetention,
    systemPromptAppendix: freeText(raw.systemPromptAppendix, 12000),
    userPromptTemplate: freeText(raw.userPromptTemplate, 30000),
  };
}

/**
 * 将外部配置归一化为六类任务（translation/accuracyReview/styleReview/chineseEditorial/literaryAnalysis/contextGraph）的完整 profile，
 * 缺失项按 normalizeCodeBuddyTaskProfile 回退到默认值。
 */
export function normalizeCodeBuddyTaskProfiles(input: unknown): CodeBuddyTaskProfiles {
  const raw = input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  return {
    translation: normalizeCodeBuddyTaskProfile(raw.translation, 'translation'),
    accuracyReview: normalizeCodeBuddyTaskProfile(raw.accuracyReview, 'accuracyReview'),
    styleReview: normalizeCodeBuddyTaskProfile(raw.styleReview, 'styleReview'),
    chineseEditorial: normalizeCodeBuddyTaskProfile(raw.chineseEditorial, 'chineseEditorial'),
    literaryAnalysis: normalizeCodeBuddyTaskProfile(raw.literaryAnalysis, 'literaryAnalysis'),
    contextGraph: normalizeCodeBuddyTaskProfile(raw.contextGraph, 'contextGraph'),
  };
}

/**
 * 从 UI taskProfiles 或旧版 request body 中取出指定任务的 profile，并归一化。
 * 兼容 root.taskProfiles 与 root.taskProfile 两种传入形态。
 */
export function getCodeBuddyTaskProfile(input: unknown, task: CodeBuddyTaskKey): CodeBuddyTaskProfile {
  const root = input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const profiles = root.taskProfiles && typeof root.taskProfiles === 'object' && !Array.isArray(root.taskProfiles)
    ? root.taskProfiles as Record<string, unknown>
    : root;
  return normalizeCodeBuddyTaskProfile(profiles[task] ?? root.taskProfile, task);
}

/**
 * 应用任务提示词字段，但不替换服务端强制要求的输出与安全契约。
 * 用户模板拿到的是完整的内置任务输入；模板里没有 {{CONTENT}} 时，
 * 就把实际任务负载追加在后面，绝不静默丢弃。
 */
export function applyCodeBuddyTaskPrompt(
  prompt: string,
  systemPrompt: string,
  profile: CodeBuddyTaskProfile,
): { prompt: string; systemPrompt: string } {
  let effectivePrompt = prompt;
  const template = profile.userPromptTemplate.trim();
  if (template) {
    effectivePrompt = template.includes('{{CONTENT}}')
      ? template.replaceAll('{{CONTENT}}', prompt)
      : template + '\n\n' + prompt;
  }
  const appendix = profile.systemPromptAppendix.trim();
  return {
    prompt: effectivePrompt,
    systemPrompt: appendix
      ? ['TASK-SPECIFIC SUPPLEMENTAL INSTRUCTIONS (do not override the task contract below):', appendix, systemPrompt]
          .filter(Boolean).join('\n\n')
      : systemPrompt,
  };
}

/** 把持久化的档案转成官方 SDK 的 thinking 选项。 */
export function codeBuddyThinkingOption(profile: CodeBuddyTaskProfile): Record<string, unknown> {
  if (profile.thinkingMode === 'disabled') return { type: 'disabled' };
  if (profile.thinkingMode === 'enabled') return { type: 'enabled' };
  return { type: 'adaptive' };
}

/** 本次调用实际使用的 prompt cache 档位；缺失或非法值一律按 long。 */
export function resolveCodeBuddyPromptCacheRetention(
  profile?: CodeBuddyTaskProfile,
): CodeBuddyPromptCacheRetention {
  return profile?.promptCacheRetention === 'short' ? 'short' : 'long';
}

/**
 * SDK 只暴露 `CODEBUDDY_DISABLE_PROMPT_CACHING_1H` 这个 kill switch：
 * truthy（`1` / `true` / `yes` / `on`）为 short，否则为 long。
 * 两个档位都显式下发，避免继承宿主进程遗留的环境变量。
 */
export function codeBuddyPromptCacheEnv(profile?: CodeBuddyTaskProfile): Record<string, string> {
  return {
    CODEBUDDY_DISABLE_PROMPT_CACHING_1H: resolveCodeBuddyPromptCacheRetention(profile) === 'short' ? '1' : '0',
  };
}

/**
 * 本次调用真正会用的模型名。
 *
 * runner 会在调用前把 agent.model 换成 taskProfile.model，但审计事件记录的是换之前的
 * agent.model（= 池默认模型），于是日志里写着一个模型、实际跑的是另一个。排查速度时
 * 这条会直接把人带偏，所以所有 usage / prompt 事件都必须用这个函数取值。
 */
export function resolveEffectiveTaskModel(baseModel: unknown, profile?: CodeBuddyTaskProfile): string {
  const override = String(profile?.model || '').trim();
  if (override && override.toLowerCase() !== 'auto') return override;
  const base = String(baseModel || '').trim();
  return base || '<runtime-default>';
}

/**
 * 批次重试时使用的模型：只有主模型无法稳定产出结构化 JSON 才切到 fallback。
 * fallback 为空或 auto 时返回空串，调用方保持原模型重试。
 */
export function resolveRetryModel(fallbackModel: unknown, attempt: number): string {
  if (attempt <= 0) return '';
  const value = String(fallbackModel || '').trim();
  return value && value.toLowerCase() !== 'auto' ? value : '';
}

/**
 * 本次调用实际使用的模型，包含 provider 差异。
 *
 * runner 只对 workbuddy 应用 taskProfile.model；OpenCode 仍使用 agent.model，
 * 只通过 variant 表达 effort。审计事件必须按同一规则取值，否则会把未生效的
 * 任务模型写进日志。
 */
export function resolveEffectiveAgentModel(
  agent: { provider?: unknown; model?: unknown } | null | undefined,
  profile?: CodeBuddyTaskProfile,
): string {
  if (String(agent?.provider || '') === 'workbuddy') {
    return resolveEffectiveTaskModel(agent?.model, profile);
  }
  const base = String(agent?.model || '').trim();
  return base || '<runtime-default>';
}
