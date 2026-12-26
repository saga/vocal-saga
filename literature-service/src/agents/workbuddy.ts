import { REQUEST_TIMEOUT_MS, WORK_DIR } from '../config.ts';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseJsonValue } from '../json.ts';
import { parseTurnUsage, type TurnUsage } from './usage.ts';
import {
  codeBuddyPromptCacheEnv,
  codeBuddyThinkingOption,
  type CodeBuddyPromptCacheRetention,
  type CodeBuddyTaskProfile,
} from './taskProfiles.ts';
import {
  getCodeBuddyContextWindowOption,
  readModelCatalog,
  resolveCodeBuddyContextWindow,
  resolveWorkbuddyModel,
} from './modelCatalog.ts';
import { logInfo, logWarn } from '../log.ts';

const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';
const JSON_MODE_MAX_TURNS = 5;
const CODEBUDDY_STRUCTURED_DATA_KEY = 'data';
const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on']);

/**
 * SDK 0.3.310+ 的 StructuredOutput 工具注册层强制要求 `data` 包裹，但 execute 又用
 * 调用方传入的 schema 直接校验整个参数对象。把目标 schema 嵌进 `data` 可以同时满足
 * 两层校验：guard 看到 data，validator 看到完整目标 schema。
 *
 * hy4flash 等 Provider 偶发把嵌套对象序列化成 JSON 字符串（`{"data":"{\"characters\":...}"}`），
 * 严格 `data: object` 会让 SDK 在到达本服务前就拒收并耗尽重试。因此 `data` 用 anyOf
 * 同时接受目标对象和字符串；字符串由 unwrapStructuredOutputForCodeBuddy 解析并清理。
 */
export function wrapStructuredSchemaForCodeBuddy(schema: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      [CODEBUDDY_STRUCTURED_DATA_KEY]: {
        description: '直接传入符合目标 schema 的 JSON 对象；若只能输出字符串，必须是同一结构的 JSON 文本。',
        anyOf: [schema, { type: 'string' }],
      },
    },
    required: [CODEBUDDY_STRUCTURED_DATA_KEY],
    additionalProperties: false,
  };
}

/** StructuredOutput 捕获到的结果带一层 `data`，业务校验仍需按原始 schema 进行。 */
export function unwrapStructuredOutputForCodeBuddy(
  value: unknown,
  schema: Record<string, unknown>,
  context = '',
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const wrapped = value as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(wrapped, CODEBUDDY_STRUCTURED_DATA_KEY)) return value;
  // 目标 schema 自己就定义了 data 字段时不能误拆。
  const properties = schema.properties;
  const schemaDefinesData = !!properties && typeof properties === 'object' &&
    Object.prototype.hasOwnProperty.call(properties, CODEBUDDY_STRUCTURED_DATA_KEY);
  const schemaRequiresData = Array.isArray(schema.required) && schema.required.includes(CODEBUDDY_STRUCTURED_DATA_KEY);
  if (schemaDefinesData || schemaRequiresData) return value;
  const data = wrapped[CODEBUDDY_STRUCTURED_DATA_KEY];
  if (typeof data !== 'string') return data;
  // Provider 把 data 序列化成字符串时，常带一个多余的尾花括号（`{...}}`）或代码围栏；
  // parseJsonValue 按括号栈截取第一个完整容器，能直接捡回合法对象。
  const parsed = parseJsonValue(data, context);
  if (parsed !== null) {
    logInfo('agent', 'StructuredOutput.data 为 JSON 字符串，已解析为对象' + (context ? ' · ' + context : ''));
    return parsed;
  }
  logWarn('agent', 'StructuredOutput.data 为字符串但不是有效 JSON' + (context ? ' · ' + context : ''));
  return data;
}

/** 与 SDK BooleanUtils.isTruthy 对齐，记录本次调用真正会呈现在网关侧的 cache 档位。 */
function resolveEnvCacheRetention(env: Record<string, unknown> | undefined): CodeBuddyPromptCacheRetention {
  const raw = String(env?.CODEBUDDY_DISABLE_PROMPT_CACHING_1H ?? '').trim().toLowerCase();
  return TRUTHY_ENV_VALUES.has(raw) ? 'short' : 'long';
}

/** workbuddy 通道的调用参数：模型、会话作用域与是否复用会话。 */
export interface WorkbuddyAgent {
  provider: string;
  model: string;
}

/** Provider 报告的模型 ID；请求配置不能冒充实际执行模型。 */
export function extractProviderReportedModels(message: unknown): string[] {
  if (!message || typeof message !== 'object') return [];
  const raw = message as Record<string, any>;
  const candidates = [
    raw.message?.model, raw.message?.model_id,
    raw.model, raw.model_id,
    raw.result?.model, raw.result?.model_id,
  ];
  return [...new Set(candidates
    .filter((value): value is string => typeof value === 'string' && !!value.trim())
    .map((value) => value.trim()))];
}

/**
 * 构造 CodeBuddy SDK 的调用选项：无 schema 时禁用工具、maxTurns=1；有 schema 时启用 StructuredOutput 工具
 * 并通过 json_schema 约束输出。canUseTool 仅允许 StructuredOutput，拒绝其余工具。
 */
export function buildWorkbuddyOptions(
  agent: WorkbuddyAgent,
  schema?: Record<string, unknown>,
  taskProfile?: CodeBuddyTaskProfile,
  workflowSession: { sessionId?: string; persistSession?: boolean } = {},
) {
  const canUseTool = async (toolName: string) => {
    if (schema && toolName === STRUCTURED_OUTPUT_TOOL) return { behavior: 'allow' as const };
    return { behavior: 'deny' as const, message: '本机翻译 Provider 不允许执行工具：' + toolName };
  };
  // SDK 拒绝 fallbackModel 与主模型同名（Fallback model cannot be the same as the main model），
  // 主模型已是 fallback 的调用（如重试切到 fallback 后）不应再下发同名 fallback。
  const fallbackModel = taskProfile?.fallbackModel && taskProfile.fallbackModel !== agent.model
    ? taskProfile.fallbackModel
    : '';
  const base = {
    ...(agent.model ? { model: agent.model } : {}),
    ...(fallbackModel ? { fallbackModel } : {}),
    cwd: WORK_DIR,
    permissionMode: 'default' as const,
    settingSources: [],
    // 档位显式下发，既不依赖宿主进程环境变量，也不让 kill switch 悄悄改变计费口径。
    env: codeBuddyPromptCacheEnv(taskProfile),
    persistSession: workflowSession.persistSession ?? false,
    ...(workflowSession.sessionId ? { resume: workflowSession.sessionId } : {}),
    // 所有 Local Agent 文本/结构化请求都属于文学翻译；无 task profile 的旧调用
    // 沿用初译默认（不思考）。effort 仍为 low，与思考开关相互独立。
    thinking: taskProfile
      ? codeBuddyThinkingOption(taskProfile)
      : { type: 'disabled' as const },
    effort: taskProfile?.effort || 'low' as const,
    canUseTool,
  };
  if (!schema) return { ...base, tools: [], allowedTools: [], maxTurns: 1 };
  // 0.3.310 兼容：注册层要求 data 包裹，执行层按原始 schema 校验整个参数对象。
  // 给 CLI 的 schema 必须同时是「data 包裹」和「目标 schema 本身」。
  const cliSchema = wrapStructuredSchemaForCodeBuddy(schema);
  return {
    ...base,
    tools: [STRUCTURED_OUTPUT_TOOL],
    allowedTools: [STRUCTURED_OUTPUT_TOOL],
    maxTurns: JSON_MODE_MAX_TURNS,
    outputFormat: { type: 'json_schema' as const, schema: cliSchema },
    extraArgs: { 'json-schema': JSON.stringify(cliSchema) },
  };
}

/**
 * Workbuddy query 的阶段耗时摘要。时间戳使用同一进程的 Date.now()，
 * 缺失阶段返回 null，避免把初始化/调用失败伪装成零耗时。
 */
export interface WorkbuddyQueryTimingSummary {
  sdkImportMs: number | null;
  preQuerySetupMs: number | null;
  queryCreateMs: number | null;
  firstMessageAfterQueryMs: number | null;
  firstAssistantAfterQueryMs: number | null;
  resultAfterQueryMs: number | null;
  totalMs: number;
}

export function summarizeWorkbuddyQueryTiming(input: {
  startedAt: number;
  sdkReadyAt?: number;
  queryCreateStartedAt?: number;
  queryCreatedAt?: number;
  firstMessageAt?: number;
  firstAssistantAt?: number;
  resultAt?: number;
  finishedAt: number;
}): WorkbuddyQueryTimingSummary {
  const elapsed = (start: number | undefined, end: number | undefined): number | null =>
    Number.isFinite(start) && Number.isFinite(end) && Number(end) >= Number(start)
      ? Number(end) - Number(start)
      : null;
  const sdkImportMs = elapsed(input.startedAt, input.sdkReadyAt);
  const preQuerySetupMs = sdkImportMs === null
    ? null
    : elapsed(input.sdkReadyAt, input.queryCreateStartedAt);
  const queryCreateMs = preQuerySetupMs === null
    ? null
    : elapsed(input.queryCreateStartedAt, input.queryCreatedAt);
  const queryClockValid = queryCreateMs !== null;
  return {
    sdkImportMs,
    preQuerySetupMs,
    queryCreateMs,
    firstMessageAfterQueryMs: queryClockValid ? elapsed(input.queryCreatedAt, input.firstMessageAt) : null,
    firstAssistantAfterQueryMs: queryClockValid ? elapsed(input.queryCreatedAt, input.firstAssistantAt) : null,
    resultAfterQueryMs: queryClockValid ? elapsed(input.queryCreatedAt, input.resultAt) : null,
    totalMs: Math.max(0, input.finishedAt - input.startedAt),
  };
}

/**
 * 底层 Workbuddy 调用：动态导入 SDK，发起 query，流式消费消息，提取文本/structuredOutput/usage/sessionId。
 * 稳定契约通过 SDK 原生 systemPrompt 进入 system 角色，动态任务负载只放在 user prompt，
 * 以匹配 Hy4 flash 等 Provider 的严格前缀缓存要求。
 * 带超时、心跳日志、中断与临时 context window 工作区清理；contextWindow 指定时校验模型档位并创建临时 cwd。
 * 额外记录 SDK 加载、query 创建、首个事件与模型结果到达耗时；不记录 Prompt/正文。
 */
async function queryWorkbuddyRaw(
  agent: WorkbuddyAgent,
  prompt: string,
  systemPrompt: string,
  options: Record<string, any>,
  _requestId = 'unknown',
  timeoutMs = REQUEST_TIMEOUT_MS,
  onSessionId?: (sessionId: string) => void,
  contextWindow?: number,
  signal?: AbortSignal,
): Promise<{ text: string; structuredOutput: unknown; usage: TurnUsage | null; sessionId?: string; cacheRetention: CodeBuddyPromptCacheRetention; providerReportedModels: string[] }> {
  const startedAt = Date.now();
  const cacheRetention = resolveEnvCacheRetention(options.env);
  let effectiveOptions = options;
  let contextWorkspace: { cwd: string; cleanup: () => void } | undefined;
  let query: (AsyncIterable<unknown> & { interrupt?: () => unknown }) | undefined;
  let timedOut = false;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let rejectExternal!: (error: Error) => void;
  // 与模型流式消费竞速的外部拒绝 Promise：超时或外部 AbortSignal 触发时都立即结束宿主等待。
  const timeoutPromise = new Promise<never>((_resolve, reject) => { rejectExternal = reject; });
  const requestInterrupt = (): void => {
    if (!query) return;
    try { Promise.resolve(query.interrupt?.()).catch(() => {}); } catch { /* 外部截止时间/取消始终生效 */ }
  };
  const timeoutError = () => new Error('Workbuddy 调用超时（' + (timeoutMs / 1000).toFixed(0) + 's 内未返回）');
  const abortError = () => new Error('模型调用已取消（任务被取消或客户端已断开）');
  const onAbort = (): void => {
    if (aborted || timedOut) return;
    aborted = true;
    requestInterrupt();
    rejectExternal(abortError());
  };
  timer = setTimeout(() => {
    timedOut = true;
    logWarn('agent', '一次性调用超时 · ' + (timeoutMs / 1000).toFixed(0) + 's · request=' + String(_requestId).slice(0, 40)
      + ' · 上限可用 LOCAL_AGENT_TIMEOUT_MS（普通调用）/ LOCAL_AGENT_REVIEW_TIMEOUT_MS（审校）/ LOCAL_AGENT_ANALYSIS_TIMEOUT_MS（全书预处理）调整');
    requestInterrupt();
    rejectExternal(timeoutError());
  }, timeoutMs);
  timer.unref?.();
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  let text = '';
  let structuredOutput: unknown;
  let usage: TurnUsage | null = null;
  let sessionId: string | undefined;
  const providerReportedModels: string[] = [];
  let messageCount = 0;
  let sdkReadyAt = 0;
  let queryCreateStartedAt = 0;
  let queryCreatedAt = 0;
  let firstMessageAt = 0;
  let firstAssistantAt = 0;
  let resultAt = 0;
  let iterator: AsyncIterator<unknown> | undefined;

  try {
    // 先开始计时，再动态导入 SDK：这样初始化卡住也能显式失败。
    const sdk = await Promise.race([import('@tencent-ai/agent-sdk'), timeoutPromise]);
    sdkReadyAt = Date.now();
    if (contextWindow !== undefined) {
      const catalog = readModelCatalog({ projectRoot: WORK_DIR });
      const effectiveModel = resolveWorkbuddyModel(agent.model, catalog) || agent.model;
      const model = catalog.find((item) => item.id === effectiveModel);
      const validTier = resolveCodeBuddyContextWindow(model, contextWindow);
      const option = getCodeBuddyContextWindowOption(model, contextWindow);
      if (validTier === undefined || !option?.options.some((item) => item.value === String(contextWindow))) {
        throw new Error('当前 Workbuddy 模型不支持指定的 context window 档位；请刷新配置选项后重试');
      }
      contextWorkspace = createCodeBuddyContextWindowWorkspace(validTier);
      effectiveOptions = {
        ...options,
        cwd: contextWorkspace.cwd,
        // 只加载临时的项目级种子配置。宿主的设置、Skills、MCP 全部保持关闭。
        settingSources: ['project'],
      };
    }

    // 用 SDK 原生 systemPrompt 承载稳定前缀；append 保留 CLI 默认 system 指令，
    // 避免整段替换掉工具/输出契约。动态 JSON 负载仍然只在 user prompt 中。
    effectiveOptions = {
      ...effectiveOptions,
      systemPrompt: { append: systemPrompt },
    };
    queryCreateStartedAt = Date.now();
    query = sdk.query({ prompt, options: effectiveOptions });
    queryCreatedAt = Date.now();
    if (timedOut || aborted) requestInterrupt();

    iterator = query[Symbol.asyncIterator]();
    const consume = (async () => {
      try {
        for (;;) {
          // 光靠 Interrupt 未必能让 stream() 结束；这个竞速让请求截止时间说了算。
          const next = await Promise.race([iterator!.next(), timeoutPromise]);
          if (next.done) break;
          const message = next.value;
          const raw: any = message && typeof message === 'object' ? message : {};
          for (const reportedModel of extractProviderReportedModels(raw)) {
            if (!providerReportedModels.includes(reportedModel)) providerReportedModels.push(reportedModel);
          }
          messageCount += 1;
          if (!firstMessageAt) firstMessageAt = Date.now();
          // SDK 的 init 事件带着持久的 session_id，后续工作流阶段要靠它续聊。
          const observedSessionId = [raw.session_id, raw.sessionId, raw.session?.id, raw.message?.session_id]
            .find((value) => typeof value === 'string' && value.trim());
          if (typeof observedSessionId === 'string' && observedSessionId !== sessionId) {
            sessionId = observedSessionId;
            onSessionId?.(sessionId);
          }
          if (raw.type === 'assistant' && raw.message && Array.isArray(raw.message.content)) {
            if (!firstAssistantAt) firstAssistantAt = Date.now();
            for (const part of raw.message.content) {
              if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
                text += (text ? '\n' : '') + part.text;
              }
            }
          }
          if (raw.type === 'result') {
            resultAt = Date.now();
            if (raw.subtype && raw.subtype !== 'success') {
              throw new Error('Workbuddy 执行失败：' + String(raw.error?.message || raw.error || raw.subtype));
            }
            if (raw.structured_output !== undefined) structuredOutput = raw.structured_output;
            usage = parseTurnUsage(raw);
          }
        }
      } finally {
        // 超时之后停止本地消费；迟到的消息不得再改动宿主 Run。
        if ((timedOut || aborted) && iterator?.return) {
          void Promise.resolve(iterator.return()).catch(() => {});
        }
      }
    })();

    // 长任务可能几分钟没动静；心跳是遥测，不构成进度承诺。
    if (timeoutMs > 60_000) {
      heartbeat = setInterval(() => {
        logInfo('agent', '调用仍在进行 · 已等待 ' + ((Date.now() - startedAt) / 1000).toFixed(0) + 's'
          + ' · 事件 ' + messageCount + ' 条 · 已收文本 ' + text.length + ' 字 · request=' + String(_requestId).slice(0, 40));
      }, 30_000);
      heartbeat.unref?.();
    }

    await Promise.race([consume, timeoutPromise]);
    if (timedOut) throw timeoutError();
    if (aborted) throw abortError();
    return { text: text.trim(), structuredOutput, usage, cacheRetention, providerReportedModels, ...(sessionId ? { sessionId } : {}) };
  } catch (error) {
    if (timedOut) throw timeoutError();
    if (aborted) throw abortError();
    if (query) {
      requestInterrupt();
      if (iterator?.return) void Promise.resolve(iterator.return()).catch(() => {});
      throw new Error('Workbuddy Agent SDK 调用失败：' + (error instanceof Error ? error.message : String(error)));
    }
    // 一个 SDK query 都没建起来时，配置或入参校验错误也要保持可读。
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (timer) clearTimeout(timer);
    if (heartbeat) clearInterval(heartbeat);
    contextWorkspace?.cleanup();
    const timing = summarizeWorkbuddyQueryTiming({
      startedAt,
      sdkReadyAt: sdkReadyAt || undefined,
      queryCreateStartedAt: queryCreateStartedAt || undefined,
      queryCreatedAt: queryCreatedAt || undefined,
      firstMessageAt: firstMessageAt || undefined,
      firstAssistantAt: firstAssistantAt || undefined,
      resultAt: resultAt || undefined,
      finishedAt: Date.now(),
    });
    const ms = (value: number | null) => value == null ? 'n/a' : String(value);
    logInfo('agent', 'Workbuddy query 阶段耗时 · request=' + String(_requestId).slice(0, 40) +
      ' · sdkImport=' + ms(timing.sdkImportMs) + 'ms' +
      ' · preQuerySetup=' + ms(timing.preQuerySetupMs) + 'ms' +
      ' · queryCreate=' + ms(timing.queryCreateMs) + 'ms' +
      ' · firstMessage=' + ms(timing.firstMessageAfterQueryMs) + 'ms' +
      ' · firstAssistant=' + ms(timing.firstAssistantAfterQueryMs) + 'ms' +
      ' · result=' + ms(timing.resultAfterQueryMs) + 'ms' +
      ' · total=' + timing.totalMs + 'ms' +
      ' · cache=' + cacheRetention +
      ' · session=' + (sessionId || 'n/a'));
  }
}

/**
 * 为指定 context window 档位创建临时工作目录：复制 models.json（mode 0o600）并写入 settings.json，
 * 调用结束后由 cleanup 删除。失败时清理目录并抛错。
 */
function createCodeBuddyContextWindowWorkspace(contextWindow: number): { cwd: string; cleanup: () => void } {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocal-saga-codebuddy-context-window-'));
  try {
    const configDir = path.join(cwd, '.codebuddy');
    mkdirSync(configDir, { recursive: true });
    // 只保留项目级的模型定义。这个文件可能含 API key，
    // 所以临时副本仅属主可读，并随工作区一起删除。
    const sourceModels = path.join(WORK_DIR, '.codebuddy', 'models.json');
    if (existsSync(sourceModels)) {
      writeFileSync(path.join(configDir, 'models.json'), readFileSync(sourceModels), { mode: 0o600 });
    }
    writeFileSync(
      path.join(configDir, 'settings.json'),
      JSON.stringify({ contextWindow }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );
  } catch (error) {
    rmSync(cwd, { recursive: true, force: true });
    throw error;
  }
  return { cwd, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

/**
 * 文本模式 Workbuddy 调用。
 *
 * 所有翻译调用统一使用 query()，因为 CodeBuddy 的 V2 SessionOptions 不支持 thinking/effort；
 * 继续走共享 Session 池会让思考配置失效。无 taskProfile 的旧调用沿用初译默认：
 * 不思考 + low effort；显式 taskProfile 则使用对应任务的独立设置。
 */
export async function runWorkbuddy(
  agent: WorkbuddyAgent,
  prompt: string,
  systemPrompt: string,
  requestId = 'unknown',
  taskProfile?: CodeBuddyTaskProfile,
  signal?: AbortSignal,
): Promise<{ text: string; usage: TurnUsage | null; providerReportedModels: string[] }> {
  const result = await queryWorkbuddyRaw(
    agent, prompt, systemPrompt, buildWorkbuddyOptions(agent, undefined, taskProfile), requestId,
    REQUEST_TIMEOUT_MS, undefined, taskProfile?.contextWindow, signal,
  );
  if (!result.text) throw new Error('Workbuddy 已结束，但没有返回译文');
  return { text: result.text, usage: result.usage, providerReportedModels: result.providerReportedModels };
}

/**
 * 优先使用 SDK 返回的 structuredOutput；否则从文本中解析 JSON（含数组）。解析失败抛错。
 */
export function resolveWorkbuddyStructured(structuredOutput: unknown, text: string, context = ''): Record<string, any> | any[] {
  if (structuredOutput && typeof structuredOutput === 'object') {
    return structuredOutput as Record<string, any> | any[];
  }
  const parsed = parseJsonValue(text, context);
  if (parsed !== null) return parsed;
  throw new Error('Workbuddy 返回内容不是有效 JSON');
}

/**
 * 在 resolveWorkbuddyStructured 基础上要求结果为 JSON 对象（非数组）。
 */
export function resolveWorkbuddyJson(structuredOutput: unknown, text: string, context = ''): Record<string, any> {
  const parsed = resolveWorkbuddyStructured(structuredOutput, text, context);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, any>;
  }
  throw new Error('Workbuddy 返回内容不是预期 JSON 对象');
}

/**
 * 结构化 Workbuddy 翻译调用：统一走 query()，支持 task profile、超时与显式 session 恢复。
 * 返回 parsed + usage + sessionId。
 */
export async function runWorkbuddyStructured(
  agent: WorkbuddyAgent,
  prompt: string,
  systemPrompt: string,
  schema: Record<string, unknown>,
  requestId = 'unknown',
  taskProfile?: CodeBuddyTaskProfile,
  options: {
    timeoutMs?: number;
    sessionId?: string;
    persistSession?: boolean;
    onSessionId?: (sessionId: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<{ parsed: Record<string, any> | any[]; usage: TurnUsage | null; sessionId?: string; cacheRetention: CodeBuddyPromptCacheRetention; providerReportedModels: string[] }> {
  let result: { text: string; structuredOutput: unknown; usage: TurnUsage | null; sessionId?: string; cacheRetention: CodeBuddyPromptCacheRetention; providerReportedModels: string[] };
  // 长任务（全书预处理）显式放宽上限；普通翻译批次沿用 REQUEST_TIMEOUT_MS。
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  // StructuredOutput 是格式约束，不改变思考开关。旧调用缺少 taskProfile 时，
  // buildWorkbuddyOptions 使用 disabled + low；显式 workflow session 仍按原参数续接。
  result = await queryWorkbuddyRaw(
    agent, prompt, systemPrompt,
    buildWorkbuddyOptions(agent, schema, taskProfile, options),
    requestId, timeoutMs, options.onSessionId, taskProfile?.contextWindow, options.signal,
  );
  const context = 'request=' + String(requestId).slice(0, 40);
  const structured = unwrapStructuredOutputForCodeBuddy(result.structuredOutput, schema, context);
  // 工具没捕获到结构化结果时走文本回退；文本里若也带 data 包裹，同样要拆掉再交给业务校验。
  const parsedValue = structured !== undefined
    ? structured
    : unwrapStructuredOutputForCodeBuddy(parseJsonValue(result.text, context), schema, context);
  return {
    parsed: resolveWorkbuddyStructured(parsedValue, result.text, context),
    usage: result.usage,
    cacheRetention: result.cacheRetention,
    providerReportedModels: result.providerReportedModels,
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
  };
}

/**
 * 在 runWorkbuddyStructured 基础上要求结果为 JSON 对象。
 */
export async function runWorkbuddyJson(
  agent: WorkbuddyAgent,
  prompt: string,
  systemPrompt: string,
  schema: Record<string, unknown>,
  requestId = 'unknown',
  taskProfile?: CodeBuddyTaskProfile,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ parsed: Record<string, any>; usage: TurnUsage | null; providerReportedModels: string[] }> {
  const result = await runWorkbuddyStructured(agent, prompt, systemPrompt, schema, requestId, taskProfile, options);
  if (!result.parsed || typeof result.parsed !== 'object' || Array.isArray(result.parsed)) {
    throw new Error('Workbuddy 返回内容不是预期 JSON 对象');
  }
  return { parsed: result.parsed as Record<string, any>, usage: result.usage, providerReportedModels: result.providerReportedModels };
}
