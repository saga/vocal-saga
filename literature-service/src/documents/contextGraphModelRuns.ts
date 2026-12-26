/**
 * A 方案的整本单发分析与文风字段定向补全。
 *
 * 两者都是一次结构化调用加一次进度落地；区别是补全只针对空掉的文风字段，
 * 补完仍为空就整轮失败，不拿空文风冒充完成。
 */

import { type DatabaseSync } from 'node:sqlite';
import { ANALYSIS_TIMEOUT_MS } from '../config.ts';
import { type parseAgentModel } from '../json.ts';
import { getCodeBuddyTaskProfile } from '../agents/taskProfiles.ts';
import { runAgentStructured } from '../agents/runner.ts';
import { formatTurnUsageLog, summarizeTurnUsage } from '../agents/usage.ts';
import { getDocumentProjectStore } from './projectStore.ts';
import { logInfo, logWarn } from '../log.ts';
import {
  ANALYSIS_SCHEMA,
  DEFAULT_CONTEXT_GRAPH_SYSTEM_PROMPT,
  type Segment,
} from './contextGraphSchema.ts';
import {
  patchRunProgress,
  persistWorkflowStageCheckpoint,
  safeText,
  saveMeta,
  uniqueStrings,
  workflowSessionKey,
} from './contextGraphStore.ts';
import {
  buildContextGraphWorkflowPrompt,
  buildContextGraphWorkflowSchema,
  CONTEXT_GRAPH_WORKFLOW_STAGES,
  CONTEXT_GRAPH_WORKFLOW_VERSION,
  type ContextGraphAnalysisStrategy,
} from './contextGraphWorkflow.ts';

/**
 * Context Graph 模型调用的统一审计账本与用量事件（ADR-0002）：
 * 每次真实模型调用都落盘输入快照、原始结构化输出/失败错误，以及 model.usage token 计量，
 * 不再只把 token 打印到文件日志里导致预处理费用在账本中缺失。
 */
async function runAuditedContextGraphCall(input: {
  projectId: string;
  runId: string;
  stage: string;
  requestId: string;
  systemPrompt: string;
  userPrompt: string;
  schema: Record<string, unknown>;
  agent: ReturnType<typeof parseAgentModel>;
  taskProfile: ReturnType<typeof getCodeBuddyTaskProfile>;
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    persistSession?: boolean;
    sessionId?: string;
    onSessionId?: (sessionId: string) => void;
  };
}): Promise<Awaited<ReturnType<typeof runAgentStructured>>> {
  const store = getDocumentProjectStore();
  const { projectId, runId, stage, requestId, systemPrompt, userPrompt, schema, agent, taskProfile, options } = input;
  const eventStage = 'context-graph:' + stage;
  store.appendEvent(projectId, runId, 'context-graph.audit.input', {
    stage: eventStage, requestId, provider: agent.provider, model: agent.model || '<runtime-default>',
    timeoutMs: options.timeoutMs,
    audit: { systemPrompt, userPrompt, schema },
  });
  const startedAt = Date.now();
  try {
    const result = await runAgentStructured(
      { provider: agent.provider, model: agent.model },
      userPrompt, systemPrompt, schema, requestId,
      'context-graph:' + projectId + ':' + runId + ':' + stage,
      taskProfile,
      options,
    );
    store.appendEvent(projectId, runId, 'context-graph.audit.output', {
      stage: eventStage, requestId, durationMs: Date.now() - startedAt,
      audit: { response: result.result },
    });
    const usageSummary = summarizeTurnUsage(result.usage);
    if (usageSummary) {
      store.appendEvent(projectId, runId, 'model.usage', {
        stage: eventStage, task: 'contextGraph', batchIndex: 0, requestId,
        provider: agent.provider,
        model: result.providerReportedModels?.[result.providerReportedModels.length - 1] || agent.model || '<runtime-default>',
        thinkingMode: taskProfile.thinkingMode, effort: taskProfile.effort,
        ...usageSummary,
      });
    }
    return result;
  } catch (error) {
    store.appendEvent(projectId, runId, 'context-graph.audit.failed', {
      stage: eventStage, requestId, durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      audit: { userPrompt },
    });
    throw error;
  }
}

/** A 方案：一次结构化调用产出整本图谱；失败即整体失败，不做部分采纳。 */
export async function runSingleShotAnalysis(input: {
  db: DatabaseSync;
  projectId: string;
  revisionId: string;
  runId: string;
  prompt: string;
  agent: ReturnType<typeof parseAgentModel>;
  taskProfile: ReturnType<typeof getCodeBuddyTaskProfile>;
  modelAnalysisStartedAt: number;
  signal?: AbortSignal;
}): Promise<Record<string, any>> {
  const { db, projectId, runId, prompt, agent, taskProfile, modelAnalysisStartedAt } = input;
  const analysisRun = await runAuditedContextGraphCall({
    projectId, runId, stage: 'single-shot', requestId: runId,
    systemPrompt: DEFAULT_CONTEXT_GRAPH_SYSTEM_PROMPT, userPrompt: prompt, schema: ANALYSIS_SCHEMA,
    agent, taskProfile,
    options: { timeoutMs: ANALYSIS_TIMEOUT_MS, signal: input.signal },
  });
  if (analysisRun.usage) logInfo('context-graph', formatTurnUsageLog(analysisRun.usage));
  const output = analysisRun.result;
  if (!output || Array.isArray(output)) throw new Error('Context Graph 分析返回了非对象结果。');
  const data = output as Record<string, any>;
  patchRunProgress(db, runId, {
    strategy: 'A', workflowVersion: CONTEXT_GRAPH_WORKFLOW_VERSION,
    currentStage: null, workflowElapsedMs: Date.now() - modelAnalysisStartedAt,
  });
  return data;
}

/**
 * 文风字段的定向补全：有些 provider 把 schema 当形状提示，仍会返回空字符串。
 * 只补这几个字段，补完仍为空则整轮失败——不拿空文风冒充完成。
 */
export async function completeStyleGuide(input: {
  db: DatabaseSync;
  projectId: string;
  revisionId: string;
  runId: string;
  prompt: string;
  data: Record<string, any>;
  strategy: ContextGraphAnalysisStrategy;
  agent: ReturnType<typeof parseAgentModel>;
  taskProfile: ReturnType<typeof getCodeBuddyTaskProfile>;
  modelAnalysisStartedAt: number;
  sampleIds: Set<string>;
  samples: Segment[];
  workflowSessionId?: string;
  signal?: AbortSignal;
}): Promise<{
  styleRepairUsed: boolean;
  styleFieldCoverage: Record<string, boolean>;
  styleRuleCount: number;
  styleAvoidCount: number;
  styleEvidenceCount: number;
}> {
  const { db, projectId, revisionId, runId, prompt, data, strategy, agent, taskProfile, modelAnalysisStartedAt, sampleIds, samples } = input;
  let workflowSessionId = input.workflowSessionId || '';
  const styleDimensions = ['narrativeStyle', 'styleRegister', 'styleRhythm', 'styleDialogue', 'styleDiction'];
  const findMissingStyleFields = (value: Record<string, any>) => [
    ...styleDimensions.filter((field) => !safeText(value[field], 1000)),
    ...(!Array.isArray(value.styleRules) || uniqueStrings(value.styleRules, 24, 240).length === 0 ? ['styleRules'] : []),
  ];
  let missingStyleDimensions = findMissingStyleFields(data);
  let styleRepairUsed = false;
  if (missingStyleDimensions.length) {
    styleRepairUsed = true;
    // 有些提供方把 JSON schema 当成形状建议，仍然会输出空串。
    // 只补这些字段，而不是拿一份空文风指南假装这轮完成了。
    logWarn('context-graph', '文风字段为空，启动定向补全 · strategy=' + strategy + ' · fields=' + missingStyleDimensions.join(','));
    const repairStartedAt = Date.now();
    const repairPrompt = buildContextGraphWorkflowPrompt(
      'style', prompt, data, strategy === 'B' && agent.provider === 'workbuddy' && !!workflowSessionId,
    ) + '\n\n上次结构化响应中的以下字段为空：' + missingStyleDimensions.join('、') +
      '。请重新分析并全部填写这些字段；不能返回空字符串或空规则数组。保持其他字段的证据边界，不要编造原文证据。';
    const repairRun = await runAuditedContextGraphCall({
      projectId, runId, stage: 'style-repair', requestId: runId + ':style-repair',
      systemPrompt: DEFAULT_CONTEXT_GRAPH_SYSTEM_PROMPT, userPrompt: repairPrompt,
      schema: buildContextGraphWorkflowSchema(ANALYSIS_SCHEMA, 'style'),
      agent, taskProfile,
      options: {
        timeoutMs: Math.min(ANALYSIS_TIMEOUT_MS, 5 * 60 * 1000),
        signal: input.signal,
        ...(strategy === 'B' && agent.provider === 'workbuddy' ? {
          persistSession: true,
          ...(workflowSessionId ? { sessionId: workflowSessionId } : {}),
          onSessionId: (sessionId: string) => {
            workflowSessionId = sessionId;
            saveMeta(db, revisionId, workflowSessionKey(runId), sessionId);
          },
        } : {}),
      },
    });
    if (!repairRun.result || Array.isArray(repairRun.result)) throw new Error('Context Graph 文风补全返回了非对象结果。');
    const repairedStyle = repairRun.result as Record<string, any>;
    Object.assign(data, repairedStyle);
    missingStyleDimensions = findMissingStyleFields(data);
    if (missingStyleDimensions.length) {
      throw new Error('Context Graph 文风补全后仍缺少有效字段（' + missingStyleDimensions.join('、') +
        '）。本轮未标记为完成；B 方案已保存的其他阶段结果会在重试时复用。');
    }
    if (strategy === 'B') {
      persistWorkflowStageCheckpoint(
        db, revisionId, runId, 'style',
        Object.fromEntries(CONTEXT_GRAPH_WORKFLOW_STAGES[0].fields.map((field) => [field, data[field]])),
        Date.now() - repairStartedAt, sampleIds, samples,
      );
    }
  }
  const styleFieldCoverage = Object.fromEntries(
    styleDimensions.map((field) => [field, !!safeText(data[field], 1000)]),
  ) as Record<string, boolean>;
  const styleRuleCount = uniqueStrings(data.styleRules, 24, 240).length;
  const styleAvoidCount = uniqueStrings(data.styleAvoid, 16, 240).length;
  const styleEvidenceCount = Array.isArray(data.styleEvidence) ? data.styleEvidence.length : 0;
  patchRunProgress(db, runId, {
    workflowElapsedMs: Date.now() - modelAnalysisStartedAt,
    styleRepairUsed, styleFieldCoverage, styleRuleCount, styleAvoidCount, styleEvidenceCount,
  });
  return { styleRepairUsed, styleFieldCoverage, styleRuleCount, styleAvoidCount, styleEvidenceCount };
}
