import { createHash } from 'node:crypto';
import { runOpenCode } from './opencode.ts';
import { runWorkbuddy, runWorkbuddyJson, runWorkbuddyStructured } from './workbuddy.ts';
import { parseJsonValue } from '../json.ts';
import { normalizeToSchema, validateStructuredOutput } from './schemaValidation.ts';
import { logError, logInfo } from '../log.ts';
import { formatTurnUsageLog, type TurnUsage } from './usage.ts';
import { summarizePromptCacheInput } from './promptCacheTelemetry.ts';
import {
  applyCodeBuddyTaskPrompt,
  type CodeBuddyPromptCacheRetention,
  type CodeBuddyTaskProfile,
} from './taskProfiles.ts';

/** 一次调用的目标通道。`model` 为空串表示不显式指定，交给 CLI 运行时默认模型。 */
type AgentSpec = { provider: string; model: string };

/** OpenCode 通过 model variant 表达推理档位；disabled 不附加 variant，避免覆盖模型自身默认行为。 */
function openCodeVariant(profile?: CodeBuddyTaskProfile): string | undefined {
  if (!profile || profile.thinkingMode === 'disabled') return undefined;
  return profile.effort === 'xhigh' ? 'max' : profile.effort;
}

/** 是否属于文档 / 上下文图工作流发起的调用。仅用于日志打标，不改变调用行为。 */
function isWorkflowManaged(sessionScope?: string): boolean {
  return !!sessionScope && (sessionScope.startsWith('document:') || sessionScope.startsWith('context-graph:'));
}

/**
 * 从 requestId 与 sessionScope 反推人可读的任务名，只服务于日志。
 * 顺序敏感：`style-review` 必须先于通用 `-review-` 判定，否则会误标成准确性审校。
 */
function describeTask(requestId: string, sessionScope?: string): string {
  if (requestId.includes('style-review')) return '人物声音/文风审校';
  if (requestId.includes('-review-') || sessionScope?.includes(':review:')) return '准确性/术语审校';
  if (sessionScope?.startsWith('context-graph:') || requestId.startsWith('context-graph:')) return '全书预处理';
  if (sessionScope?.includes(':translation:') || /-b\d+-a\d+$/.test(requestId)) return '文档初译';
  if (requestId.includes('literary')) return '文学分析';
  return '通用模型请求';
}

/**
 * 每次模型调用都要在文件日志里留下「耗时 / 输出量 / token」。
 *
 * 这里曾经对 workflow 调用直接 return，理由是「它们有自己的事件」。但事件在 SQLite 里，
 * 文件日志是排查时第一眼看到的东西：文档初译因此完全没有调用级日志，一次 run 里
 * 每个批次花了多久、产出多少字，只能在 DB 里拼。代价远大于那点日志量。
 */
function logModelStart(
  agent: AgentSpec, prompt: string, systemPrompt: string, requestId: string,
  sessionScope: string | undefined, mode: string,
): void {
  const cacheInput = summarizePromptCacheInput(prompt, systemPrompt);
  const effectivePromptFingerprint = createHash('sha256')
    .update(systemPrompt).update('\0').update(prompt).digest('hex').slice(0, 16);
  logInfo('model', describeTask(requestId, sessionScope) + ' · 开始 · request=' + requestId +
    ' · ' + agent.provider + '/' + (agent.model || '运行时默认模型') +
    ' · 模式=' + mode + ' · effectivePromptFingerprint=' + effectivePromptFingerprint +
    ' · 输入=' + cacheInput.userPromptChars.toLocaleString() +
    ' 字符/' + cacheInput.userPromptBytes.toLocaleString() + ' bytes · 系统指令=' + cacheInput.systemPromptChars.toLocaleString() +
    ' 字符 · systemPromptFingerprint=' + cacheInput.systemPromptFingerprint +
    (isWorkflowManaged(sessionScope) ? ' · 工作流' : ''));
}

/** 把模型输出压成一行摘要：只报已知结果数组的长度，认不出的对象退回字段名列表。 */
function compactOutputSummary(value: unknown): string {
  if (typeof value === 'string') return '文本 ' + value.length + ' 字符';
  if (Array.isArray(value)) return '数组 ' + value.length + ' 项';
  if (!value || typeof value !== 'object') return typeof value;
  const row = value as Record<string, unknown>;
  const counts: string[] = [];
  for (const key of ['translations', 'findings', 'characters', 'entities', 'relationships', 'chapterSummaries', 'openQuestions']) {
    if (Array.isArray(row[key])) counts.push(key + '=' + (row[key] as unknown[]).length);
  }
  return counts.length ? counts.join(' ') : 'JSON 字段 ' + Object.keys(row).slice(0, 8).join(', ');
}

/** 调用成功日志：任务名、耗时、输出摘要、token 用量。 */
function logModelSuccess(
  agent: AgentSpec, output: unknown, requestId: string, sessionScope: string | undefined,
  startedAt: number, mode: string, usage: TurnUsage | null = null,
  cacheRetention?: CodeBuddyPromptCacheRetention,
  providerReportedModels?: string[],
): void {
  logInfo('model', describeTask(requestId, sessionScope) + ' · 完成 · request=' + requestId +
    ' · ' + agent.provider + '/' + (agent.model || '运行时默认模型') +
    ' · 耗时=' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's · 输出=' + compactOutputSummary(output) +
    ' · ' + formatTurnUsageLog(usage) + ' · 模式=' + mode +
    (cacheRetention ? ' · cache=' + cacheRetention : '') +
    ' · providerModel=' + (providerReportedModels?.length ? providerReportedModels.join(',') : '未回报') +
    (isWorkflowManaged(sessionScope) ? ' · 工作流' : ''));
}

/** 调用失败日志：与成功同一套字段，失败时附错误摘要；栈只在 debug 级别打出。 */
function logModelFailure(
  agent: AgentSpec, error: unknown, requestId: string, sessionScope: string | undefined,
  startedAt: number, mode: string,
): void {
  const message = error instanceof Error ? error.message : String(error);
  const duration = ((Date.now() - startedAt) / 1000).toFixed(1) + 's';
  logError('model', describeTask(requestId, sessionScope) + ' · 失败 · request=' + requestId +
    ' · ' + agent.provider + '/' + (agent.model || '运行时默认模型') + ' · 耗时=' + duration + ' · ' + message +
    (isWorkflowManaged(sessionScope) ? ' · 工作流' : ''));
  if (process.env.LOCAL_AGENT_LOG_LEVEL === 'debug' && error instanceof Error && error.stack) {
    logError('model', error.stack);
  }
}

/** 一次模型调用的结果，`usage` 在 CLI 未回报用量时为 null。 */
export interface AgentRunResult<T> {
  result: T;
  usage: TurnUsage | null;
  /** 可续跑的工作流所用的持久 CodeBuddy query() 会话存在时才有。 */
  sessionId?: string;
  /** Workbuddy 调用实际使用的 Provider prompt cache 档位。 */
  cacheRetention?: CodeBuddyPromptCacheRetention;
  /** Provider 在消息元数据中报告的模型 ID；为空表示 SDK 没有提供可验证信息。 */
  providerReportedModels?: string[];
}

/**
 * 统一的文本模型调用入口：按 provider 分派到 Workbuddy/OpenCode，应用 taskProfile 的 Prompt/模型覆盖，
 * 记录开始/完成/失败日志，返回文本与 usage。
 */
export async function runAgent(
  agent: AgentSpec,
  prompt: string,
  systemPrompt: string,
  requestId = 'unknown',
  sessionScope?: string,
  taskProfile?: CodeBuddyTaskProfile,
  signal?: AbortSignal,
): Promise<AgentRunResult<string>> {
  if (signal?.aborted) throw new Error('模型调用已取消');
  const startedAt = Date.now();
  const effective = taskProfile ? applyCodeBuddyTaskPrompt(prompt, systemPrompt, taskProfile) : { prompt, systemPrompt };
  const effectiveAgent = agent.provider === 'workbuddy' && taskProfile?.model && taskProfile.model.toLowerCase() !== 'auto'
    ? { ...agent, model: taskProfile.model }
    : agent;
  logModelStart(effectiveAgent, effective.prompt, effective.systemPrompt, requestId, sessionScope, '文本');
  try {
    let output: string;
    let usage: TurnUsage | null = null;
    let providerReportedModels: string[] = [];
    if (effectiveAgent.provider === 'workbuddy') {
      const r = await runWorkbuddy(effectiveAgent, effective.prompt, effective.systemPrompt, requestId, taskProfile, signal);
      output = r.text;
      usage = r.usage;
      providerReportedModels = r.providerReportedModels;
    } else if (effectiveAgent.provider === 'opencode') {
      output = await runOpenCode(effectiveAgent, effective.prompt, effective.systemPrompt, undefined, openCodeVariant(taskProfile), signal);
    } else {
      throw new Error('不支持的本机 Agent：' + effectiveAgent.provider);
    }
    logModelSuccess(effectiveAgent, output, requestId, sessionScope, startedAt, '文本', usage, undefined, providerReportedModels);
    return { result: output, usage, ...(providerReportedModels.length ? { providerReportedModels } : {}) };
  } catch (error) {
    logModelFailure(effectiveAgent, error, requestId, sessionScope, startedAt, '文本');
    throw error;
  }
}

/**
 * 统一的 JSON 对象模型调用入口：要求返回 JSON 对象（数组视为失败），应用 taskProfile，记录日志。
 */
export async function runAgentJson(
  agent: AgentSpec,
  prompt: string,
  systemPrompt: string,
  schema: Record<string, unknown>,
  requestId = 'unknown',
  sessionScope?: string,
  taskProfile?: CodeBuddyTaskProfile,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<AgentRunResult<Record<string, any>>> {
  if (options.signal?.aborted) throw new Error('模型调用已取消');
  const startedAt = Date.now();
  const effective = taskProfile ? applyCodeBuddyTaskPrompt(prompt, systemPrompt, taskProfile) : { prompt, systemPrompt };
  const effectiveAgent = agent.provider === 'workbuddy' && taskProfile?.model && taskProfile.model.toLowerCase() !== 'auto'
    ? { ...agent, model: taskProfile.model }
    : agent;
  logModelStart(effectiveAgent, effective.prompt, effective.systemPrompt, requestId, sessionScope, 'JSON 对象');
  try {
    let parsed: Record<string, any>;
    let usage: TurnUsage | null = null;
    let providerReportedModels: string[] = [];
    if (effectiveAgent.provider === 'workbuddy') {
      const r = await runWorkbuddyJson(effectiveAgent, effective.prompt, effective.systemPrompt, schema, requestId, taskProfile, options);
      parsed = r.parsed;
      usage = r.usage;
      providerReportedModels = r.providerReportedModels;
    } else if (effectiveAgent.provider === 'opencode') {
      const output = await runOpenCode(effectiveAgent, effective.prompt, effective.systemPrompt, options.timeoutMs, openCodeVariant(taskProfile), options.signal);
      const value = parseJsonValue(output, 'request=' + String(requestId).slice(0, 40));
      if (!value || Array.isArray(value)) throw new Error('OpenCode 返回内容不是预期 JSON 对象');
      parsed = value as Record<string, any>;
    } else {
      throw new Error('不支持的本机 Agent：' + effectiveAgent.provider);
    }
    validateStructuredOutput(parsed, schema, 'JSON 对象模型输出');
    logModelSuccess(effectiveAgent, parsed, requestId, sessionScope, startedAt, 'JSON 对象', usage, undefined, providerReportedModels);
    return { result: parsed, usage, ...(providerReportedModels.length ? { providerReportedModels } : {}) };
  } catch (error) {
    logModelFailure(effectiveAgent, error, requestId, sessionScope, startedAt, 'JSON 对象');
    throw error;
  }
}

/**
 * 统一的结构化 JSON 模型调用入口：允许返回对象或数组，支持持久化 session 与超时覆盖，记录日志。
 */
export async function runAgentStructured(
  agent: AgentSpec,
  prompt: string,
  systemPrompt: string,
  schema: Record<string, unknown>,
  requestId = 'unknown',
  sessionScope?: string,
  taskProfile?: CodeBuddyTaskProfile,
  options: {
    timeoutMs?: number;
    sessionId?: string;
    persistSession?: boolean;
    onSessionId?: (sessionId: string) => void;
    /** Caller already assembled and fingerprinted the exact final prompt sent to the provider. */
    promptIsFinal?: boolean;
    /** Coerce provider shape drift and drop undeclared keys before validation. */
    sanitizeExtras?: boolean;
    /** 外部取消信号（HTTP 客户端断开或任务取消）。 */
    signal?: AbortSignal;
  } = {},
): Promise<AgentRunResult<Record<string, any> | any[]>> {
  if (options.signal?.aborted) throw new Error('模型调用已取消');
  const startedAt = Date.now();
  const effective = taskProfile && !options.promptIsFinal
    ? applyCodeBuddyTaskPrompt(prompt, systemPrompt, taskProfile)
    : { prompt, systemPrompt };
  const effectiveAgent = agent.provider === 'workbuddy' && taskProfile?.model && taskProfile.model.toLowerCase() !== 'auto'
    ? { ...agent, model: taskProfile.model }
    : agent;
  logModelStart(effectiveAgent, effective.prompt, effective.systemPrompt, requestId, sessionScope, '结构化 JSON');
  try {
    let result: Record<string, any> | any[];
    let usage: TurnUsage | null = null;
    let sessionId: string | undefined;
    let cacheRetention: CodeBuddyPromptCacheRetention | undefined;
    let providerReportedModels: string[] = [];
    if (effectiveAgent.provider === 'workbuddy') {
      const r = await runWorkbuddyStructured(effectiveAgent, effective.prompt, effective.systemPrompt, schema, requestId, taskProfile, options);
      result = r.parsed;
      usage = r.usage;
      sessionId = r.sessionId;
      cacheRetention = r.cacheRetention;
      providerReportedModels = r.providerReportedModels;
    } else if (effectiveAgent.provider === 'opencode') {
      const output = await runOpenCode(effectiveAgent, effective.prompt, effective.systemPrompt, options.timeoutMs, openCodeVariant(taskProfile), options.signal);
      const value = parseJsonValue(output, 'request=' + String(requestId).slice(0, 40));
      if (value === null) throw new Error('OpenCode 返回内容不是有效 JSON');
      result = value;
    } else {
      throw new Error('不支持的本机 Agent：' + effectiveAgent.provider);
    }
    const validatedResult = options.sanitizeExtras ? normalizeToSchema(result, schema) : result;
    if (options.sanitizeExtras && JSON.stringify(validatedResult) !== JSON.stringify(result)) {
      logInfo('agent', '结构化输出已按 Schema 纠正形状 · request=' + String(requestId).slice(0, 40));
    }
    validateStructuredOutput(validatedResult, schema, '结构化模型输出');
    logModelSuccess(effectiveAgent, validatedResult, requestId, sessionScope, startedAt, '结构化 JSON', usage, cacheRetention, providerReportedModels);
    return {
      result: validatedResult, usage,
      ...(cacheRetention ? { cacheRetention } : {}),
      ...(providerReportedModels.length ? { providerReportedModels } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  } catch (error) {
    logModelFailure(effectiveAgent, error, requestId, sessionScope, startedAt, '结构化 JSON');
    throw error;
  }
}
