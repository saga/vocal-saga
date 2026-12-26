/**
 * B 方案：按波次执行分阶段工作流。
 *
 * 命中检查点的阶段直接恢复（把检查点原样写进本 Run），同波次阶段并发执行且互不依赖；
 * 任一阶段失败即整体失败，已落库的检查点留给下次恢复。阶段之间只通过 aggregate 传递结果。
 */

import { type DatabaseSync } from 'node:sqlite';
import { ANALYSIS_TIMEOUT_MS } from '../config.ts';
import { type parseAgentModel } from '../json.ts';
import { getCodeBuddyTaskProfile } from '../agents/taskProfiles.ts';
import { runAgentStructured } from '../agents/runner.ts';
import { formatTurnUsageLog, summarizeTurnUsage } from '../agents/usage.ts';
import { logInfo, logWarn } from '../log.ts';
import {
  DEFAULT_CONTEXT_GRAPH_SYSTEM_PROMPT,
  ANALYSIS_SCHEMA,
  type Segment,
} from './contextGraphSchema.ts';
import {
  getMeta,
  patchRunProgress,
  persistWorkflowStageCheckpoint,
  readRunProgress,
  safeText,
  saveMeta,
  workflowCheckpointKey,
  workflowSessionKey,
  type ContextGraphRunProgress,
} from './contextGraphStore.ts';
import {
  buildCompactRetrySuffix,
  buildCompactStageSchema,
  buildContextGraphWorkflowPrompt,
  buildContextGraphWorkflowSchema,
  CONTEXT_GRAPH_STAGE_WAVES,
  CONTEXT_GRAPH_WORKFLOW_STAGES,
  CONTEXT_GRAPH_WORKFLOW_VERSION,
  isCompactRetryableFailure,
  isStructuredOutputCaptureFailure,
  type ContextGraphWorkflowStageId,
} from './contextGraphWorkflow.ts';
import { getDocumentProjectStore } from './projectStore.ts';

/** 分阶段工作流的一个阶段：id、展示名、phase 字段名与必需的结构化字段。 */
type WorkflowStage = { id: ContextGraphWorkflowStageId; label: string; phase: string; fields: readonly string[] };

/**
 * 波次执行期间的状态。每波内的阶段共享同一份 aggregate 与会话槽位，
 * 且 style 阶段会更新 run 级 session，因此统一挂在可变容器里传递。
 */
type StagedWorkflowState = {
  store: ReturnType<typeof getDocumentProjectStore>;
  db: DatabaseSync;
  revisionId: string;
  projectId: string;
  runId: string;
  prompt: string;
  agent: ReturnType<typeof parseAgentModel>;
  taskProfile: ReturnType<typeof getCodeBuddyTaskProfile>;
  sampleIds: Set<string>;
  samples: Segment[];
  stageTimeoutMs: number;
  stageSessionIds: Map<ContextGraphWorkflowStageId, string>;
  completedBefore: Set<string>;
  checkpointSourceRunId: string;
  aggregate: Record<string, any>;
  /** style 阶段沿用 run 级 session key，恢复时一并回传调用方。 */
  workflowSessionId: string;
  signal?: AbortSignal;
};

/**
 * B 方案：按波次执行分阶段工作流。命中检查点的阶段直接恢复，同波次阶段并发执行，
 * 任一阶段失败即整体失败，已落库的检查点留给下次恢复。
 */
export async function runStagedWorkflow(input: {
  store: ReturnType<typeof getDocumentProjectStore>;
  db: DatabaseSync;
  revisionId: string;
  projectId: string;
  runId: string;
  prompt: string;
  initialProgress: ContextGraphRunProgress;
  agent: ReturnType<typeof parseAgentModel>;
  taskProfile: ReturnType<typeof getCodeBuddyTaskProfile>;
  sampleIds: Set<string>;
  samples: Segment[];
  modelAnalysisStartedAt: number;
  workflowSessionId: string;
  signal?: AbortSignal;
}): Promise<{ data: Record<string, any>; workflowSessionId: string }> {
  const { db, runId, initialProgress, modelAnalysisStartedAt } = input;
  const stageTimeoutConfigured = Number(process.env.LOCAL_AGENT_CONTEXT_GRAPH_STAGE_TIMEOUT_MS);
  const state: StagedWorkflowState = {
    store: input.store, db, revisionId: input.revisionId, projectId: input.projectId, runId,
    prompt: input.prompt, agent: input.agent, taskProfile: input.taskProfile,
    sampleIds: input.sampleIds, samples: input.samples,
    // 阶段调用直接用全书预处理的总预算。慢模型（如 minimax-m3.1-flash）在
    // 40 人物/80k 字符样本上会超过固定的 5 分钟；再设小上限只会把整轮判死。
    stageTimeoutMs: Number.isFinite(stageTimeoutConfigured) && stageTimeoutConfigured > 0
      ? Math.min(ANALYSIS_TIMEOUT_MS, stageTimeoutConfigured)
      : ANALYSIS_TIMEOUT_MS,
    stageSessionIds: new Map(),
    completedBefore: new Set<string>(Array.isArray(initialProgress.completedStages) ? initialProgress.completedStages : []),
    checkpointSourceRunId: (typeof initialProgress.resumedFromRunId === 'string' ? initialProgress.resumedFromRunId : '') || runId,
    aggregate: {},
    workflowSessionId: input.workflowSessionId,
    signal: input.signal,
  };
  if (state.workflowSessionId) state.stageSessionIds.set('style', state.workflowSessionId);

  for (let waveIndex = 0; waveIndex < CONTEXT_GRAPH_STAGE_WAVES.length; waveIndex++) {
    if (state.signal?.aborted) throw new Error('全书预处理已取消');
    const stages = resolveWaveStages(waveIndex);
    if (!stages.length) continue;
    // 同波次只写一次 phase：并发阶段各自写会让 UI 的阶段读数来回跳动。
    db.prepare('UPDATE context_graph_runs SET phase = ? WHERE run_id = ?').run(stages[0]!.phase, runId);
    if (stages.length > 1) {
      logInfo('context-graph', '并行波次 ' + (waveIndex + 1) + '/' + CONTEXT_GRAPH_STAGE_WAVES.length +
        ' · ' + stages.map((stage) => stage.id).join('+'));
    }
    // 同波次阶段互不依赖；任一失败即整体失败，已落库的检查点留给下次恢复。
    await Promise.all(stages.map((stage) => runWorkflowStage(stage, waveIndex, state)));
  }

  patchRunProgress(db, runId, {
    strategy: 'B', workflowVersion: CONTEXT_GRAPH_WORKFLOW_VERSION,
    currentStage: null, workflowElapsedMs: Date.now() - modelAnalysisStartedAt,
    completedStages: CONTEXT_GRAPH_WORKFLOW_STAGES.map((stage) => stage.id),
  });
  return { data: state.aggregate, workflowSessionId: state.workflowSessionId };
}

/** 波次里登记的阶段 id 解析成阶段定义；未知 id 直接跳过。 */
function resolveWaveStages(waveIndex: number): WorkflowStage[] {
  const wave = CONTEXT_GRAPH_STAGE_WAVES[waveIndex]!;
  return wave
    .map((stageId) => CONTEXT_GRAPH_WORKFLOW_STAGES.find((item) => item.id === stageId) as WorkflowStage | undefined)
    .filter((stage): stage is WorkflowStage => !!stage);
}

/** 阶段 Session key：style 沿用 run 级 key，其余阶段按阶段隔离，避免并行分支互相覆盖。 */
function stageSessionKey(stageId: ContextGraphWorkflowStageId, forRunId: string): string {
  return stageId === 'style' ? workflowSessionKey(forRunId) : workflowSessionKey(forRunId, stageId);
}

/**
 * 执行单个阶段：命中检查点直接恢复，否则发起一次结构化调用并落库。
 * 同波次内多个阶段会并发调用本函数，因此每次读写 progress_json 之间不能插入 await。
 */
async function runWorkflowStage(
  stage: WorkflowStage,
  waveIndex: number,
  state: StagedWorkflowState,
): Promise<void> {
  if (state.signal?.aborted) throw new Error('全书预处理已取消');
  if (restoreStageCheckpoint(stage, state)) return;
  const { store, db, projectId, runId } = state;

  const prior = readRunProgress(db, runId);
  const completedStages = Array.isArray(prior.completedStages) ? prior.completedStages : [];
  patchRunProgress(db, runId, {
    strategy: 'B', workflowVersion: CONTEXT_GRAPH_WORKFLOW_VERSION,
    currentStage: stage.id, completedStages,
  });
  store.appendEvent(projectId, runId, 'context-graph.phase', {
    phase: stage.phase, strategy: 'B', stage: stage.id, stageLabel: stage.label,
    stageIndex: CONTEXT_GRAPH_WORKFLOW_STAGES.findIndex((item) => item.id === stage.id) + 1,
    stageCount: CONTEXT_GRAPH_WORKFLOW_STAGES.length, completedStageCount: completedStages.length,
    waveIndex: waveIndex + 1, waveSize: (CONTEXT_GRAPH_STAGE_WAVES[waveIndex] || []).length,
  });

  const { stageOutput, elapsedMs } = await executeStageCall(stage, state);
  persistWorkflowStageCheckpoint(
    db, state.revisionId, runId, stage.id, stageOutput, elapsedMs,
    state.sampleIds, state.samples,
  );
  recordStageCompletion(stage, waveIndex, state, elapsedMs);
  Object.assign(state.aggregate, stageOutput);
}

/**
 * 检查点恢复：只有「本次恢复来源 Run 已完成该阶段」且字段齐全时才复用，
 * 复用时把检查点原样写入本 Run，后续阶段仍能读到同一份数据。
 */
function restoreStageCheckpoint(stage: WorkflowStage, state: StagedWorkflowState): boolean {
  const { store, db, revisionId, projectId, runId, checkpointSourceRunId } = state;
  const checkpoint = state.completedBefore.has(stage.id)
    ? getMeta(db, revisionId, workflowCheckpointKey(checkpointSourceRunId, stage.id))
    : null;
  const validCheckpoint = checkpoint && typeof checkpoint === 'object' && !Array.isArray(checkpoint) &&
    stage.fields.every((field) => Object.prototype.hasOwnProperty.call(checkpoint, field));
  if (!validCheckpoint) return false;
  Object.assign(state.aggregate, checkpoint);
  if (checkpointSourceRunId !== runId) saveMeta(db, revisionId, workflowCheckpointKey(runId, stage.id), checkpoint);
  const restoredProgress = readRunProgress(db, runId);
  store.appendEvent(projectId, runId, 'context-graph.stage.restored', {
    strategy: 'B', stage: stage.id, stageLabel: stage.label,
    sourceRunId: checkpointSourceRunId,
    completedStageCount: Array.isArray(restoredProgress.completedStages) ? restoredProgress.completedStages.length : 0,
    stageCount: CONTEXT_GRAPH_WORKFLOW_STAGES.length,
  });
  logInfo('context-graph', '恢复已保存阶段 · ' + stage.id + ' · run=' + runId.slice(0, 8));
  return true;
}

/**
 * 阶段 Session 只在本阶段于恢复来源 Run 里真正完成过时复用。
 * 失败阶段留下的 Session 可能包含畸形工具调用或紧凑重试的「少输出」上下文；
 * 续聊会把这些污染带进新一轮，宁可重发样本也要开干净会话。
 */
function resolveStageSessionId(stage: WorkflowStage, state: StagedWorkflowState): string {
  const { db, revisionId, checkpointSourceRunId, stageSessionIds } = state;
  const inMemory = stageSessionIds.get(stage.id);
  if (inMemory) return inMemory;
  if (!state.completedBefore.has(stage.id)) return '';
  return safeText(getMeta(db, revisionId, stageSessionKey(stage.id, checkpointSourceRunId)), 500);
}

/** 记住一个阶段 Session：内存、meta 与 run 级返回值三处同步，缺一处下次就无法续聊。 */
function rememberStageSession(
  stageId: ContextGraphWorkflowStageId,
  sessionId: string,
  state: StagedWorkflowState,
): void {
  state.stageSessionIds.set(stageId, sessionId);
  saveMeta(state.db, state.revisionId, stageSessionKey(stageId, state.runId), sessionId);
  if (stageId === 'style') state.workflowSessionId = sessionId;
}

/** 一次阶段模型调用：装 Prompt、发请求、校验返回字段；结构化输出失败时有一次紧凑重试。 */
async function executeStageCall(
  stage: WorkflowStage,
  state: StagedWorkflowState,
): Promise<{ stageOutput: Record<string, any>; elapsedMs: number }> {
  const { db, revisionId, projectId, runId, prompt, agent, taskProfile, stageTimeoutMs } = state;
  const sessionId = resolveStageSessionId(stage, state);
  const stagePrompt = buildContextGraphWorkflowPrompt(
    stage.id, prompt, state.aggregate,
    agent.provider === 'workbuddy' && !!sessionId,
  );
  const stageSchema = buildContextGraphWorkflowSchema(ANALYSIS_SCHEMA, stage.id);
  const stageStartedAt = Date.now();
  // 每次阶段调用（含紧凑重试）都把输入快照、输出与 token 用量落进事件账本（ADR-0002），支持外部取消。
  const callStage = async (
    callPrompt: string,
    callSchema: Record<string, unknown>,
    resumeSessionId: string,
    persistSessionId = true,
    isCompactRetry = false,
  ) => {
    const requestId = runId + ':' + stage.id + (isCompactRetry ? ':compact' : '');
    const auditStage = 'context-graph:' + stage.id;
    const storeRef = state.store;
    storeRef.appendEvent(projectId, runId, 'context-graph.audit.input', {
      stage: auditStage, workflowStage: stage.id, requestId, provider: agent.provider,
      model: agent.model || '<runtime-default>', isCompactRetry,
      audit: { systemPrompt: DEFAULT_CONTEXT_GRAPH_SYSTEM_PROMPT, userPrompt: callPrompt, schema: callSchema },
    });
    const startedAt = Date.now();
    try {
      const result = await runAgentStructured(
        { provider: agent.provider, model: agent.model },
        callPrompt,
        DEFAULT_CONTEXT_GRAPH_SYSTEM_PROMPT,
        callSchema,
        requestId,
        'context-graph:' + projectId + ':' + revisionId + ':' + runId,
        taskProfile,
        {
          timeoutMs: stageTimeoutMs,
          signal: state.signal,
          // hy4flash 会给嵌套对象附加 observation 等无关键；按阶段 schema 裁掉后再校验，
          // 避免因为良性多余字段白白重跑一整轮阶段。
          sanitizeExtras: true,
          ...(agent.provider === 'workbuddy' ? {
            persistSession: true,
            ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
            ...(persistSessionId
              ? { onSessionId: (newSessionId: string) => rememberStageSession(stage.id, newSessionId, state) }
              : {}),
          } : {}),
        },
      );
      storeRef.appendEvent(projectId, runId, 'context-graph.audit.output', {
        stage: auditStage, workflowStage: stage.id, requestId, durationMs: Date.now() - startedAt,
        audit: { response: result.result },
      });
      const usageSummary = summarizeTurnUsage(result.usage);
      if (usageSummary) {
        storeRef.appendEvent(projectId, runId, 'model.usage', {
          stage: auditStage, workflowStage: stage.id, task: 'contextGraph', batchIndex: 0, requestId,
          provider: agent.provider,
          model: result.providerReportedModels?.[result.providerReportedModels.length - 1] || agent.model || '<runtime-default>',
          thinkingMode: taskProfile.thinkingMode, effort: taskProfile.effort, isCompactRetry,
          ...usageSummary,
        });
      }
      return result;
    } catch (error) {
      storeRef.appendEvent(projectId, runId, 'context-graph.audit.failed', {
        stage: auditStage, workflowStage: stage.id, requestId, isCompactRetry,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  let stageRun;
  let usedCompactRetry = false;
  try {
    stageRun = await callStage(stagePrompt, stageSchema, sessionId);
  } catch (error) {
    if (state.signal?.aborted) throw error;
    // 0.3.310 下 hy4flash 在全书规模输出上偶发把 StructuredOutput 参数写成 `{}`，
    // CLI 耗尽重试后报 "No response received from model"；也可能捕获到结果但
    // 字段不齐/条目超限（如 styleEvidence 漏掉 observation）。两类都是输出问题，
    // 用更小的集合上限 + 显式 required 提醒重发一次；超时等错误不重试。
    if (!isCompactRetryableFailure(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const reason = isStructuredOutputCaptureFailure(error)
      ? 'structured-output-not-captured'
      : 'schema-validation-failed';
    // 紧凑重试会话带着「少输出条目」的临时上下文，不能覆盖正式阶段 Session；
    // 否则下一轮会续聊它，产出被截断的章节/实体摘要。
    usedCompactRetry = true;
    logWarn('context-graph', '阶段 ' + stage.id + ' 结构化输出失败（' + reason + '），启用紧凑重试 · run=' + runId.slice(0, 8) + ' · ' + message);
    state.store.appendEvent(projectId, runId, 'context-graph.stage.retry', {
      strategy: 'B', stage: stage.id, reason, message: safeText(message, 300),
    });
    stageRun = await callStage(
      stagePrompt + '\n\n' + buildCompactRetrySuffix(stage.id),
      buildCompactStageSchema(ANALYSIS_SCHEMA, stage.id),
      '',
      false,
      true,
    );
  }
  if (stageRun.usage) logInfo('context-graph', 'B 阶段 ' + stage.id + ' · ' + formatTurnUsageLog(stageRun.usage));
  if (!stageRun.result || Array.isArray(stageRun.result)) {
    throw new Error('Context Graph 工作流阶段 ' + stage.id + ' 返回了非对象结果。');
  }
  const stageOutput = stageRun.result as Record<string, any>;
  const missingFields = stage.fields.filter((field) => !Object.prototype.hasOwnProperty.call(stageOutput, field));
  if (missingFields.length) {
    throw new Error('Context Graph 工作流阶段 ' + stage.id + ' 缺少结构化字段：' + missingFields.join(', '));
  }
  if (stageRun.sessionId && agent.provider === 'workbuddy' && !usedCompactRetry) {
    rememberStageSession(stage.id, stageRun.sessionId, state);
  }
  return { stageOutput, elapsedMs: Date.now() - stageStartedAt };
}

/** 阶段完成事件：带上本阶段输出计数与波次位置，便于在终端对齐 UI 的阶段读数。 */
function recordStageCompletion(
  stage: WorkflowStage,
  waveIndex: number,
  state: StagedWorkflowState,
  elapsedMs: number,
): void {
  const { store, db, projectId, runId } = state;
  const stageProgress = readRunProgress(db, runId);
  const stageSummary = Array.isArray(stageProgress.stageResults)
    ? stageProgress.stageResults.find((item: any) => item.stage === stage.id)
    : null;
  store.appendEvent(projectId, runId, 'context-graph.stage.completed', {
    strategy: 'B', stage: stage.id, stageLabel: stage.label,
    stageIndex: CONTEXT_GRAPH_WORKFLOW_STAGES.findIndex((item) => item.id === stage.id) + 1,
    stageCount: CONTEXT_GRAPH_WORKFLOW_STAGES.length,
    completedStageCount: Array.isArray(stageProgress.completedStages) ? stageProgress.completedStages.length : 0,
    elapsedMs, outputCounts: stageSummary?.outputCounts || {},
    waveIndex: waveIndex + 1,
  });
}
