/**
 * 批次执行：初译、审校、候选落库。
 *
 * 这里只处理「一批片段从发出请求到候选入库」的完整过程，不负责 Run 生命周期、
 * 波次调度与最终结账。调度方通过 RunBatchScope 提供 Store、Run 身份与审校闸门，
 * 因此同一批代码可以在翻译并发内联执行，也可以被 detach 到审校任务队列里执行。
 */
import { getReviewTimeoutMs } from '../config.ts';
import { getCodeBuddyTaskProfile, resolveRetryModel } from '../agents/taskProfiles.ts';
import { logError, logInfo, logWarn, summarizeError } from '../log.ts';
import type { DocumentProjectStore } from './projectStore.ts';
import type { DocumentTranslationStrategy } from './documentStrategy.ts';
import { buildProjectVoiceContext } from './voiceContext.ts';
import type { TranslationBrief } from './translationBrief.ts';
import { buildTranslationBrief, summarizeTranslationBrief } from './translationBrief.ts';
import { combineTranslationContextDeltas, measureTranslationContextDelta, type ValidatedTranslationContextDelta } from './translationContextDelta.ts';
import type { TranslationItem } from './translationSchema.ts';
import { buildDocumentBatchSessionScope, type ConcurrencyLimiter } from './translationConcurrency.ts';
import { buildDeterministicBatchReview, resolveBilingualVerifiedChineseEdits, selectModelReviewTargets, selectVerifiedStyleReviewCandidates } from './translationReviewPolicy.ts';
import { addRunUsage } from './translationRunUsage.ts';
import { translateBatch } from './translationBatchCall.ts';
import { runLiteraryReviewWithMissingRetry } from './translationLiteraryReview.ts';

/** 调度方为一批执行提供的外部依赖；所有字段在整个 Run 期间保持不变。 */
export interface RunBatchScope {
  store: DocumentProjectStore;
  projectId: string;
  runId: string;
  strategy: DocumentTranslationStrategy;
  batches: TranslationItem[][];
  reviewStrength: string;
  detachReviews: boolean;
  poolSize: number;
  reviewConcurrency: number;
  reviewDrainConcurrency: number;
  reviewLimiter: ConcurrencyLimiter;
  reviewTasks: Array<{ batchIndex: number; task: Promise<unknown> }>;
  /** 本 Run 的中断信号：取消 API 触发后立刻停止后续批次、重试与在飞模型流。 */
  signal?: AbortSignal;
}

/** 一批片段在审校阶段的共享状态；初译结果与候选集合在同一批内被反复读写。 */
interface BatchReviewState {
  batchContext: any;
  batchIndex: number;
  batch: TranslationItem[];
  reviewedItems: TranslationItem[];
  reviewTargets: TranslationItem[];
  translations: Map<string, string>;
  initialDrafts: Map<string, string>;
  chineseEditorialCandidateIds: Set<string>;
  precedingSegments: TranslationItem[];
  translationBrief: TranslationBrief | null;
  reviewVoiceContext: any;
  failedIds: string[];
  /** 文风/编辑候选仅暂存，等待最后的双语准确性终审验证后再提交。 */
  pendingStyleCandidateIds: Set<string>;
  pendingStyleFindings: Array<{ segmentId: string; finding: Record<string, any> }>;
  reviewTaskOutcomes: Array<{
    task: string; stage: string; status: 'completed' | 'partial' | 'failed' | 'timeout';
    reviewedCount: number; reviewedIds: string[]; missingIds: string[]; durationMs: number;
  }>;
}

/** 单批次翻译流程：构建 brief、有界重试、保存候选与 context delta、调度审校。 */
export async function processBatch(
  scope: RunBatchScope,
  batch: TranslationItem[],
  zeroBasedIndex: number,
  batchContext: any,
): Promise<void> {
  const { store, projectId, runId, batches } = scope;
  const batchIndex = zeroBasedIndex + 1;
  const status = store.getRunStatus(projectId, runId);
  if (status === 'cancelled' || status === 'paused') return;

  const batchIds = batch.map((item) => item.id);
  const precedingSegments = batchContext.run.translationMode === 'literary' && batch[0] && scope.strategy.precedingContextSegments > 0
    ? store.getPrecedingSegments(projectId, runId, batch[0].id, scope.strategy.precedingContextSegments) as TranslationItem[]
    : [];
  const inheritedParentBrief = batchContext.run.parentRunId &&
    Array.isArray(batchContext.parentBriefSnapshots)
    ? batchContext.parentBriefSnapshots.find((snapshot: any) =>
        snapshot?.sourceRevisionId === batchContext.run.sourceRevisionId &&
        snapshot?.promptRevisionId === batchContext.run.promptRevisionId &&
        (snapshot?.memoryRevisionId || null) === (batchContext.run.literaryMemoryRevisionId || null) &&
        snapshot?.brief &&
        Array.isArray(snapshot.sourceSegmentIds) &&
        batchIds.every((id) => snapshot.sourceSegmentIds.includes(id)))
    : null;
  const translationBrief = batchContext.run.translationMode === 'literary'
    ? inheritedParentBrief
      ? inheritedParentBrief.brief as TranslationBrief
      : buildTranslationBrief(batchContext, batch, precedingSegments)
    : null;
  if (translationBrief) {
    const snapshotSaved = store.saveTranslationBriefSnapshot(
      projectId, runId, batchIndex, translationBrief as unknown as Record<string, any>,
    );
    if (!snapshotSaved) {
      store.appendEvent(projectId, runId, 'batch.discarded', {
        batchIndex, reason: 'Run left active state before TranslationBrief snapshot commit',
      });
      return;
    }
    store.appendEvent(projectId, runId, inheritedParentBrief ? 'translation-brief.inherited' : 'translation-brief.ready', {
      batchIndex, ...summarizeTranslationBrief(translationBrief),
      ...(inheritedParentBrief ? {
        parentRunId: batchContext.run.parentRunId,
        parentBatchIndex: inheritedParentBrief.batchIndex,
        parentContextHash: inheritedParentBrief.contextHash,
        parentSourceSegmentIds: inheritedParentBrief.sourceSegmentIds,
      } : {}),
    });
  }
  if (!store.markRunSegments(projectId, runId, batchIds, 'running')) {
    store.appendEvent(projectId, runId, 'batch.discarded', {
      batchIndex, reason: 'Run left active state before batch could be marked running',
    });
    return;
  }
  store.appendEvent(projectId, runId, 'batch.started', {
    batchIndex,
    batchCount: batches.length,
    chapter: batch[0]?.contextPath || batchContext.project.title,
    segmentIds: batchIds,
    precedingContextCount: precedingSegments.length,
    sessionStrategy: 'independent-per-batch',
  });

  const pending = new Map(batch.map((item) => [item.id, item]));
  const translations = new Map<string, string>();
  const contextDeltaParts: ValidatedTranslationContextDelta[] = [];

  // maxModelAttempts 是整个 batch 的模型调用总预算（包含首次调用），不是重试轮数。
  const attemptOutcome = await runModelAttempts(
    scope, batchContext, batchIndex, precedingSegments, translationBrief || undefined,
    pending, translations, contextDeltaParts,
  );
  if (attemptOutcome.cancelled) return;

  // 落盘之前再检查一次 stop；取消之后不许任何迟到的模型响应提交，
  // 哪怕它和一次重试失败是在同一轮里回来的。
  if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) {
    store.appendEvent(projectId, runId, 'batch.discarded', {
      batchIndex, reason: 'cancelled before candidate commit',
    });
    return;
  }
  const candidatesCommitted = store.saveCandidates(
    projectId,
    runId,
    Array.from(translations, ([segmentId, text]) => ({ segmentId, text })),
  );
  if (!candidatesCommitted) {
    store.appendEvent(projectId, runId, 'batch.discarded', {
      batchIndex,
      reason: 'Run entered a non-active state before atomic candidate commit',
      candidateCount: translations.size,
    });
    return;
  }
  if (batchContext.run.translationMode === 'literary' && batch[0]) {
    saveBatchContextDelta(scope, batchIndex, batch[0].id, batchIds, contextDeltaParts);
  }
  if (pending.size > 0) {
    store.markRunSegments(projectId, runId, Array.from(pending.keys()), 'failed', attemptOutcome.lastError);
  }

  const failedIds = Array.from(pending.keys());
  if (failedIds.length) {
    // 批次失败只在文件日志里出现一次，就够定位「哪一批、哪些片段、什么原因」。
    logWarn('document-agent', 'batch failed · project=' + projectId + ' · run=' + runId +
      ' · batch=' + batchIndex + '/' + batches.length +
      ' · failed=' + failedIds.length + '/' + batch.length +
      ' · ids=' + failedIds.slice(0, 8).join(',') + (failedIds.length > 8 ? '…' : '') +
      ' · error=' + summarizeError(attemptOutcome.lastError));
  }
  const shouldReview = translations.size > 0 &&
    batchContext.run.translationMode === 'literary' &&
    batchContext.run.reviewEnabled;
  store.appendEvent(projectId, runId, 'batch.translation.completed', {
    batchIndex,
    batchCount: batches.length,
    candidateCount: translations.size,
    candidateSegmentIds: Array.from(translations.keys()),
    failedIds,
    reviewScheduled: shouldReview,
  });

  if (!shouldReview) {
    store.appendEvent(projectId, runId, 'batch.completed', {
      batchIndex, batchCount: batches.length, candidateCount: translations.size,
      failedIds, reviewCompleted: false,
    });
    return;
  }
  const job = () => runBatchReview(scope, {
    batchContext,
    batchIndex,
    batch,
    // 审校只覆盖本批真正拿到译文的片段；缺失片段在 failedIds 里单独上报。
    reviewedItems: batch.filter((item) => translations.has(item.id)),
    reviewTargets: [],
    translations,
    initialDrafts: new Map(batch.filter((item) => translations.has(item.id))
      .map((item) => [item.id, translations.get(item.id)!])),
    chineseEditorialCandidateIds: new Set<string>(),
    precedingSegments,
    translationBrief,
    reviewVoiceContext: null,
    failedIds,
    pendingStyleCandidateIds: new Set<string>(),
    pendingStyleFindings: [],
    reviewTaskOutcomes: [],
  });
  if (scope.detachReviews) {
    // 这里不要 await：这次审校还在飞的时候，另一个翻译批次就该能开跑。
    scope.reviewTasks.push({ batchIndex, task: scope.reviewLimiter(job) });
  } else {
    // 会话池只有一个槽位时，翻译和审校没法安全重叠。
    await scope.reviewLimiter(job);
  }
}

/**
 * 单批的模型调用预算：首次调用按原 batch 请求，若响应不完整，只用剩余预算补齐全部缺失 ID，
 * 避免按 4 段切组突破调用上限。取消发生在任何一次调用前后都会立刻中止，不再发起下一次。
 */
async function runModelAttempts(
  scope: RunBatchScope,
  batchContext: any,
  batchIndex: number,
  precedingSegments: TranslationItem[],
  translationBrief: TranslationBrief | undefined,
  pending: Map<string, TranslationItem>,
  translations: Map<string, string>,
  contextDeltaParts: ValidatedTranslationContextDelta[],
): Promise<{ cancelled: boolean; lastError: string }> {
  const { store, projectId, runId } = scope;
  let lastError = '模型未返回完整的片段集合';
  // 重试换用 profile 里配置的 fallback 模型：主模型若对结构化 JSON 输出不稳定，
  // 同一模型重复调用只会复现同样的格式错误。fallback 只影响模型选择，
  // 提示词、思考强度、缓存档位与批次预算保持不变。
  const fallbackModel = getCodeBuddyTaskProfile(batchContext.prompt?.config || {}, 'translation').fallbackModel;
  for (let attempt = 0; attempt < scope.strategy.maxModelAttempts && pending.size > 0 && !scope.signal?.aborted; attempt++) {
    if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) {
      store.appendEvent(projectId, runId, 'batch.discarded', {
        batchIndex, reason: 'cancelled before model call',
      });
      return { cancelled: true, lastError };
    }
    const current = Array.from(pending.values());
    const currentGroups = current.length ? [current] : [];
    for (let groupIndex = 0; groupIndex < currentGroups.length; groupIndex++) {
      if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) {
        store.appendEvent(projectId, runId, 'batch.discarded', {
          batchIndex, reason: 'cancelled before retry chunk', retryChunkIndex: groupIndex + 1,
        });
        return { cancelled: true, lastError };
      }
      const group = currentGroups[groupIndex]!;
      const callId = runId + '-b' + batchIndex + '-a' + attempt +
        (currentGroups.length > 1 ? '-r' + (groupIndex + 1) : '');
      try {
        const retryModel = resolveRetryModel(fallbackModel, attempt) || undefined;
        const output = await translateBatch(
          batchContext, group, callId, batchIndex, precedingSegments, translationBrief, retryModel, scope.signal,
        );
        if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) {
          store.appendEvent(projectId, runId, 'batch.discarded', {
            batchIndex, reason: 'cancelled while model call was in flight',
          });
          return { cancelled: true, lastError };
        }
        for (const [id, translated] of output.translations) {
          translations.set(id, translated);
          pending.delete(id);
        }
        if (batchContext.run.translationMode === 'literary') contextDeltaParts.push(output.contextDelta);
        const groupMissing = group.filter((item) => pending.has(item.id)).map((item) => item.id);
        if (groupMissing.length) {
          lastError = '模型响应未返回全部片段；尚有 ' + pending.size + ' 段未完成';
          store.appendEvent(projectId, runId, 'batch.partial', {
            batchIndex, attempt: attempt + 1,
            retryChunkIndex: groupIndex + 1, retryChunkCount: currentGroups.length,
            requestedIds: group.map((item) => item.id),
            missingIds: groupMissing, remainingMissingCount: pending.size,
          });
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        // 取消/中断信号触发时立即终止剩余重试预算，不再写 model.call.failed 或继续发起调用。
        if (scope.signal?.aborted || store.getRunStatus(projectId, runId) === 'cancelled') {
          return { cancelled: true, lastError };
        }
        store.appendEvent(projectId, runId, 'model.call.failed', {
          batchIndex, attempt: attempt + 1, retryChunkIndex: groupIndex + 1,
          retryChunkCount: currentGroups.length, requestedIds: group.map((item) => item.id),
          error: lastError,
        });
      }
    }
  }
  return { cancelled: false, lastError };
}

/** 上下文记忆属于初译的附属产物。即使其序列化/持久化失败，也不撤销前面成功保存的译文候选。 */
function saveBatchContextDelta(
  scope: RunBatchScope,
  batchIndex: number,
  firstSegmentId: string,
  batchIds: string[],
  contextDeltaParts: ValidatedTranslationContextDelta[],
): void {
  const { store, projectId, runId } = scope;
  const contextDelta = combineTranslationContextDeltas(contextDeltaParts);
  const sizeMetrics = measureTranslationContextDelta(contextDelta);
  const validation = {
    modelAttempts: Math.max(1, contextDeltaParts.length),
    entityCandidateCount: contextDelta.entityCandidates.length,
    entityMentionCount: contextDelta.entityMentions.length,
    relationshipCount: contextDelta.relationshipDeltas.length,
    openQuestionCount: contextDelta.openQuestions.length,
    conflictCount: contextDelta.conflicts.length,
    contextDeltaChars: sizeMetrics.serializedChars,
    contextDeltaBytes: sizeMetrics.serializedBytes,
    contextDeltaFieldChars: sizeMetrics.fieldChars,
  };
  try {
    const deltaPersisted = store.saveTranslationContextDelta(
      projectId, runId, batchIndex, firstSegmentId, batchIds,
      contextDelta as unknown as Record<string, any>, validation,
    );
    if (deltaPersisted) {
      store.appendEvent(projectId, runId, 'translation.context-delta.saved', {
        batchIndex, firstSegmentId,
        sourceSegmentCount: batchIds.length,
        ...validation,
        availableToLaterWaves: true,
      });
    } else {
      store.appendEvent(projectId, runId, 'translation.context-delta.discarded', {
        batchIndex, firstSegmentId,
        reason: 'Run entered a non-active state before context-delta commit',
      });
    }
  } catch (error) {
    const warning = error instanceof Error ? error.message : String(error);
    try {
      store.appendEvent(projectId, runId, 'stage.warning', {
        stage: 'context-delta', batchIndex,
        warning: '初译已保存，但本批人物/上下文增量未能持久化：' + warning,
      });
    } catch (eventError) {
      logWarn('document-agent', 'context-delta persistence failed · run=' + runId + ' batch=' + batchIndex + ' · ' + warning + ' · ' + (eventError instanceof Error ? eventError.message : String(eventError)));
    }
  }
}

/**
 * 单批的审校阶段。开始前与拿到结果后都检查一次 Run 状态：
 * 已取消则丢弃结果并写 `review.discarded`，不把审校结论写回已取消的运行。
 */
async function runBatchReview(scope: RunBatchScope, state: BatchReviewState): Promise<void> {
  const { store, projectId, runId, batches } = scope;
  const { batchContext, batchIndex, translations, failedIds } = state;
  if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) {
    store.appendEvent(projectId, runId, 'review.discarded', {
      batchIndex, reason: 'cancelled before reviewer started',
    });
    return;
  }
  if (!state.reviewedItems.length) {
    store.appendEvent(projectId, runId, 'batch.completed', {
      batchIndex, batchCount: batches.length, candidateCount: translations.size,
      failedIds, reviewCompleted: false, reviewStatus: 'partial',
      reviewDisposition: 'needs_review',
      qualityAccepted: false,
      reviewMissingIds: failedIds,
      reviewReason: 'no-translated-segments',
    });
    return;
  }

  state.reviewTargets = selectModelReviewTargets(state.reviewedItems, scope.reviewStrength);
  const reviewStartedAt = Date.now();
  state.reviewVoiceContext = state.translationBrief?.voiceContext || buildProjectVoiceContext(
    batchContext.memory,
    state.reviewedItems.map((item) => ({ id: item.id, text: item.text, contextPath: item.contextPath })),
    state.batch[0]?.contextPath || batchContext.project.title,
    state.precedingSegments,
  );
  appendReviewContextEvent(scope, state);

  // 三个强度都运行本地确定性检查；它只产生可追溯 findings，不直接改写译文。
  const deterministicComplete = await runDeterministicReview(scope, state);
  if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) return;
  if (!deterministicComplete) {
    state.reviewTaskOutcomes.push({
      task: 'deterministic', stage: 'deterministic-review', status: 'partial',
      reviewedCount: 0, reviewedIds: [], missingIds: state.reviewedItems.map((item) => item.id), durationMs: 0,
    });
  }
  if (scope.reviewStrength === 'weak') {
    emitBatchReviewCompleted(scope, state);
    return;
  }

  const targetIsChinese = /^zh(?:[-_]|$)/i.test(String(batchContext.run.targetLang || ''));
  const finalReviewFocus = scope.reviewStrength === 'medium' ? 'combined' : 'accuracy';
  const finalReviewStage = finalReviewFocus === 'combined' ? 'combined-review' : 'accuracy-review';
  try {
    if (scope.reviewStrength === 'medium') {
      // 中档：一次合并双语文学审校，同时覆盖原文准确性、专名、中文自然度与人物声音。
      await runBilingualReview(scope, state, 'combined');
    } else {
      // 强档：职责分离——中文单语编辑（只看中文表现）、人物声音/叙述风格审校、双语准确性终审。
      if (targetIsChinese) {
        await runStyleReview(scope, state, {
          task: 'chineseEditorial', chineseMonolingualEdit: true,
        });
        if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) return;
      }
      await runStyleReview(scope, state, {
        task: 'styleReview', chineseMonolingualEdit: false, styleReviewScope: targetIsChinese ? 'voice' : 'full',
      });
      if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) return;
      await runBilingualReview(scope, state, 'accuracy');
    }
  } catch (error) {
    if (!state.reviewTaskOutcomes.some((item) => item.task === 'accuracyReview')) {
      const status = reviewFailureStatus(error);
      state.reviewTaskOutcomes.push({
        task: 'accuracyReview', stage: finalReviewStage, status,
        reviewedCount: 0, reviewedIds: [], missingIds: state.reviewTargets.map((item) => item.id),
        durationMs: Date.now() - reviewStartedAt,
      });
    }
    logWarn('document-agent', 'review failed · project=' + projectId + ' · run=' + runId +
      ' · batch=' + batchIndex + '/' + batches.length +
      ' · strength=' + scope.reviewStrength +
      ' · segments=' + state.reviewTargets.length +
      ' · durationMs=' + (Date.now() - reviewStartedAt) +
      ' · error=' + summarizeError(error));
    restoreInitialDrafts(state);
    if (state.pendingStyleFindings.length && store.getRunStatus(projectId, runId) !== 'cancelled') {
      const pendingFindings = state.pendingStyleFindings.map(({ segmentId, finding }) => {
        const pending: Record<string, any> = { ...finding, applicationStatus: 'pending' };
        delete pending.applicationMethod;
        return { segmentId, finding: pending };
      });
      store.saveCandidates(projectId, runId, [], pendingFindings);
    }
    if (store.getRunStatus(projectId, runId) !== 'cancelled') {
      store.appendEvent(projectId, runId, 'stage.warning', {
        stage: finalReviewStage, batchIndex,
        warning: (finalReviewFocus === 'combined' ? '合并双语文学审校失败' : '准确性终审失败，未通过终审的文学编辑修改已回退，保留初译') +
          '：' + (error instanceof Error ? error.message : String(error)),
        durationMs: Date.now() - reviewStartedAt,
      });
    }
  }
  emitBatchReviewCompleted(scope, state);
}

/**
 * Re-evaluate deterministic must-fix findings against the final candidate text.
 * A terminology drift detected before model review must not stay pending after a
 * verified reviewer correction; conversely, a detector that still fires remains open.
 */
function reconcileDeterministicMustFixFindings(scope: RunBatchScope, state: BatchReviewState): void {
  const { store, projectId, runId } = scope;
  const currentFindings = buildDeterministicBatchReview({
    items: state.reviewedItems,
    translations: state.translations,
    memory: state.batchContext.memory && typeof state.batchContext.memory === 'object'
      ? state.batchContext.memory : null,
    sourceLang: String(state.batchContext.run.sourceLang || 'en'),
    targetLang: String(state.batchContext.run.targetLang || 'zh'),
  });
  const activeKeys = new Set(currentFindings
    .filter((entry) => entry.finding.priority === 'must_fix')
    .map((entry) => entry.segmentId + ':' + String(entry.finding.detector || '')));
  const { db } = store.getProjectContext(projectId);
  db.exec('BEGIN IMMEDIATE');
  try {
    const run = db.prepare('SELECT status FROM translation_runs WHERE run_id = ?').get(runId) as { status?: string } | undefined;
    if (!run || !['queued', 'running'].includes(String(run.status))) {
      db.exec('ROLLBACK');
      return;
    }
    const batchSegmentIds = state.reviewedItems.map((item) => item.id);
    const rows = batchSegmentIds.length ? db.prepare(
      "SELECT finding_id, segment_id, finding_json FROM review_findings " +
      "WHERE run_id = ? AND segment_id IN (" + batchSegmentIds.map(() => '?').join(',') + ") " +
      "AND category = 'terminology' AND priority = 'must_fix' AND status = 'pending'",
    ).all(runId, ...batchSegmentIds) as Array<{ finding_id: number; segment_id: string; finding_json: string }> : [];
    const update = db.prepare(
      "UPDATE review_findings SET status = 'applied', finding_json = ? WHERE finding_id = ? AND status = 'pending'",
    );
    const resolved: Array<{ findingId: number; segmentId: string; detector: string }> = [];
    for (const row of rows) {
      let finding: Record<string, any>;
      try { finding = JSON.parse(row.finding_json); } catch { continue; }
      if (finding.dimension !== 'deterministic_check') continue;
      const detector = String(finding.detector || '');
      if (activeKeys.has(row.segment_id + ':' + detector)) continue;
      finding.applicationStatus = 'applied';
      finding.applicationMethod = 'automatic-deterministic-recheck';
      finding.resolutionEvidence = 'The same deterministic detector no longer reproduces against the final candidate translation.';
      if (Number(update.run(JSON.stringify(finding), row.finding_id).changes || 0) === 1) {
        resolved.push({ findingId: row.finding_id, segmentId: row.segment_id, detector });
      }
    }
    db.exec('COMMIT');
    if (resolved.length) {
      store.appendEvent(projectId, runId, 'review.deterministic-findings.reconciled', {
        batchIndex: state.batchIndex, resolvedCount: resolved.length, resolved,
        policy: 'same-detector-rechecked-against-final-candidate',
      });
    }
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw error;
  }
}

/** 审校终态以最后的准确性终审为准；任何未完成子任务都会使结果降为 partial。 */
function emitBatchReviewCompleted(scope: RunBatchScope, state: BatchReviewState): void {
  const { store, projectId, runId, batches, reviewStrength } = scope;
  if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) return;
  const accuracy = state.reviewTaskOutcomes.find((item) => item.task === 'accuracyReview');
  reconcileDeterministicMustFixFindings(scope, state);
  let reviewStatus: 'completed' | 'partial' | 'failed' | 'timeout' = 'completed';
  if (reviewStrength !== 'weak') {
    if (!accuracy || accuracy.status === 'failed') reviewStatus = 'failed';
    else if (accuracy.status === 'timeout') reviewStatus = 'timeout';
    else if (accuracy.status === 'partial' || state.reviewTaskOutcomes.some((item) => item.status !== 'completed')) {
      reviewStatus = 'partial';
    }
  } else if (state.reviewTaskOutcomes.some((item) => item.status !== 'completed')) {
    reviewStatus = 'partial';
  }
  const reviewMissingIds = new Set(state.reviewTaskOutcomes
    .filter((item) => item.status !== 'completed')
    .flatMap((item) => item.missingIds));
  if (reviewStrength !== 'weak' && !accuracy) {
    for (const item of state.reviewTargets) reviewMissingIds.add(item.id);
  }
  const { db } = store.getProjectContext(projectId);
  const batchSegmentIds = state.reviewedItems.map((item) => item.id);
  const unresolvedMustFix = batchSegmentIds.length ? db.prepare(
    "SELECT DISTINCT segment_id FROM review_findings WHERE run_id = ? " +
    "AND segment_id IN (" + batchSegmentIds.map(() => '?').join(',') + ") " +
    "AND priority = 'must_fix' AND status = 'pending'",
  ).all(runId, ...batchSegmentIds) as Array<{ segment_id: string }> : [];
  const unresolvedMustFixIds = unresolvedMustFix.map((row) => String(row.segment_id));
  for (const id of unresolvedMustFixIds) reviewMissingIds.add(id);
  const qualityAccepted = reviewStatus === 'completed' && unresolvedMustFixIds.length === 0;
  store.appendEvent(projectId, runId, 'batch.completed', {
    batchIndex: state.batchIndex,
    batchCount: batches.length,
    candidateCount: state.translations.size,
    failedIds: state.failedIds,
    reviewCompleted: reviewStatus === 'completed',
    reviewStatus,
    reviewDisposition: qualityAccepted ? 'reviewed' : 'needs_review',
    qualityAccepted,
    unresolvedMustFixCount: unresolvedMustFixIds.length,
    unresolvedMustFixIds,
    ...(unresolvedMustFixIds.length ? { reviewReason: 'unresolved-must-fix-findings' } : {}),
    reviewMissingIds: Array.from(reviewMissingIds),
    reviewStages: state.reviewTaskOutcomes,
  });
}

function reviewFailureStatus(error: unknown): 'failed' | 'timeout' {
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|超时/i.test(message) ? 'timeout' : 'failed';
}

/** 「弱」档的确定性审校：不占会话槽位，只落 finding，不改候选。 */
async function runDeterministicReview(scope: RunBatchScope, state: BatchReviewState): Promise<boolean> {
  const { store, projectId, runId } = scope;
  const { batchContext, batchIndex, translations } = state;
  const startedAt = Date.now();
  store.appendEvent(projectId, runId, 'stage.started', {
    stage: 'deterministic-review', batchIndex, reviewStrength: scope.reviewStrength,
    label: '本地确定性检查', modelCalls: 0,
  });
  const findings = buildDeterministicBatchReview({
    items: state.reviewedItems,
    translations,
    memory: batchContext.memory && typeof batchContext.memory === 'object' ? batchContext.memory : null,
    sourceLang: String(batchContext.run.sourceLang || 'en'),
    targetLang: String(batchContext.run.targetLang || 'zh'),
  });
  const persisted = findings.length ? store.saveFindings(projectId, runId, findings) : true;
  if (!persisted) {
    store.appendEvent(projectId, runId, 'review.discarded', {
      batchIndex, stage: 'deterministic-review',
      reason: 'Run left active state before deterministic finding commit',
      findingCount: findings.length,
    });
    return false;
  }
  const durationMs = Date.now() - startedAt;
  store.appendEvent(projectId, runId, 'stage.completed', {
    stage: 'deterministic-review', batchIndex,
    reviewStrength: scope.reviewStrength, modelCalls: 0,
    reviewedCount: state.reviewedItems.length, findingCount: findings.length, durationMs,
  });
  state.reviewTaskOutcomes.push({
    task: 'deterministic', stage: 'deterministic-review', status: 'completed',
    reviewedCount: state.reviewedItems.length, reviewedIds: state.reviewedItems.map((item) => item.id), missingIds: [], durationMs,
  });
  return true;
}

/** 审校上下文规模的诊断事件：哪一路记忆被注入、注入了多少条。 */
function appendReviewContextEvent(scope: RunBatchScope, state: BatchReviewState): void {
  const { store, projectId, runId } = scope;
  const { batchContext, batchIndex, translationBrief, reviewVoiceContext } = state;
  const reviewCount = (value: unknown) => Array.isArray(value) ? value.length : 0;
  store.appendEvent(projectId, runId, 'review.batchContext.ready', {
    batchIndex, segmentCount: state.reviewedItems.length,
    precedingSegmentCount: state.precedingSegments.length,
    memoryRevisionId: batchContext.memoryRevisionId || null,
    injectedEntities: reviewCount(reviewVoiceContext.entities),
    injectedRelationships: reviewCount(reviewVoiceContext.relationships),
    injectedChapterSummaries: reviewCount(reviewVoiceContext.chapterSummaries),
    injectedCharacterVoices: reviewCount(reviewVoiceContext.characterVoices),
    injectedRelationshipVoiceRules: reviewCount(reviewVoiceContext.relationshipVoiceRules),
    injectedVoiceAnchors: reviewCount(reviewVoiceContext.voiceAnchors),
    contextPolicyVersion: reviewVoiceContext.policyVersion,
    translationBriefHash: translationBrief?.contextHash || null,
    translationBriefChars: translationBrief?.contextChars || 0,
    contextGraphIncluded: !!translationBrief?.contextGraph,
    contextGraphCharacters: reviewCount((translationBrief?.contextGraph as any)?.characters),
    contextGraphEntities: reviewCount((translationBrief?.contextGraph as any)?.entities),
    contextGraphRelationships: reviewCount((translationBrief?.contextGraph as any)?.relationships),
  });
}

/** 中文单语编辑 / 文风审校：失败只降级为警告，绝不撤销已入库的准确性译文。 */
type StyleReviewOptions = {
  task: 'chineseEditorial' | 'styleReview';
  chineseMonolingualEdit: boolean;
  styleReviewScope?: 'expression' | 'voice' | 'full';
};

/** 独立执行一个表达/人物声音/中文编辑子任务；修改只暂存，不提前写入候选库。 */
async function runStyleReview(
  scope: RunBatchScope,
  state: BatchReviewState,
  options: StyleReviewOptions,
): Promise<void> {
  const { store, projectId, runId } = scope;
  const { batchContext, batchIndex, batch, reviewedItems, translations, initialDrafts, translationBrief } = state;
  if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) return;
  const startedAt = Date.now();
  const task = options.task;
  const stage = task === 'chineseEditorial'
    ? 'chinese-literary-editing'
    : options.styleReviewScope === 'voice' ? 'style-review-voice'
      : options.styleReviewScope === 'full' ? 'style-review-full' : 'style-review-expression';
  const label = task === 'chineseEditorial'
    ? '中文单语文学编辑'
    : options.styleReviewScope === 'voice' ? '人物声音与叙述风格审校'
      : options.styleReviewScope === 'full' ? '双语文学表达与人物声音审校' : '双语文学表达审校';
  try {
    store.appendEvent(projectId, runId, 'stage.started', {
      stage, batchIndex, timeoutMs: getReviewTimeoutMs(task), reviewStrength: scope.reviewStrength, label,
    });
    const taskScope = buildDocumentBatchSessionScope({
      projectId,
      runId: runId + '-' + stage,
      promptRevisionId: batchContext.run.promptRevisionId,
      role: 'review',
      batchIndex,
      translationMode: batchContext.run.translationMode,
      memoryRevisionId: batchContext.memoryRevisionId || 'no-memory',
    });
    const result = await runLiteraryReviewWithMissingRetry({
      projectId, runId,
      reviewType: task === 'chineseEditorial' ? 'chinese-editorial' : 'style',
      reviewTask: task,
      styleReviewScope: options.styleReviewScope,
      taskProfiles: batchContext.prompt.config?.taskProfiles || {},
      chapterTitle: batch[0]?.contextPath || batchContext.project.title,
      target: batchContext.run.targetLang,
      provider: batchContext.run.provider,
      model: batchContext.run.model,
      memory: batchContext.memory,
      precedingSegments: state.precedingSegments,
      voiceContext: state.reviewVoiceContext,
      translationBrief: translationBrief || undefined,
      reviewFocus: 'style',
      chineseMonolingualEdit: options.chineseMonolingualEdit,
      segments: reviewedItems.map((item) => ({
        id: item.id, source: item.text, draft: translations.get(item.id)!,
        kind: item.kind, contextPath: item.contextPath,
      })),
    }, runId + '-' + stage + '-' + batchIndex, taskScope, scope.signal);

    if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) {
      store.appendEvent(projectId, runId, 'review.discarded', {
        batchIndex, stage, reason: 'cancelled while reviewer was in flight',
      });
      return;
    }

    const chineseEditorialMode = result.editorialMode === 'chinese-monolingual';
    const stageFindings = (result.findings || [])
      .filter((finding: any) => finding.category === 'style')
      .map((finding: any) => {
        const staged = {
          ...finding,
          task,
          ...(chineseEditorialMode ? { editorialMode: 'chinese-monolingual' } : {}),
          ...(options.styleReviewScope ? { styleReviewScope: options.styleReviewScope } : {}),
          applicationStatus: 'pending',
        };
        delete staged.applicationMethod;
        return { segmentId: finding.id, finding: staged };
      });
    state.pendingStyleFindings.push(...stageFindings);

    const styleCandidates = selectVerifiedStyleReviewCandidates(
      result, translations, reviewedItems.map((item) => item.id),
    );
    for (const item of styleCandidates) {
      translations.set(item.segmentId, item.text);
      state.pendingStyleCandidateIds.add(item.segmentId);
    }
    if (chineseEditorialMode) {
      for (const [id, edited] of Object.entries(result.translations || {})) {
        if (typeof edited === 'string' && edited.trim() && reviewedItems.some((item) => item.id === id)) {
          translations.set(id, edited);
          if (edited !== initialDrafts.get(id)) {
            state.chineseEditorialCandidateIds.add(id);
            state.pendingStyleCandidateIds.add(id);
          }
        }
      }
    }

    const reviewedIds = Array.isArray(result.reviewedIds) ? result.reviewedIds : [];
    const missingIds = Array.isArray(result.missingIds) ? result.missingIds : [];
    const status = missingIds.length || result.retryError ? 'partial' : 'completed';
    const durationMs = Date.now() - startedAt;
    state.reviewTaskOutcomes.push({
      task, stage, status, reviewedCount: reviewedIds.length, reviewedIds, missingIds, durationMs,
    });
    recordReviewTaskUsage(scope, state, result, task, stage, runId + '-' + stage + '-' + batchIndex);
    store.appendEvent(projectId, runId, 'stage.completed', {
      stage, task, batchIndex, reviewStrength: scope.reviewStrength,
      editorialMode: result.editorialMode || null,
      reviewedIds, missingIds,
      styleFindingCount: stageFindings.length,
      proposedStyleTranslations: styleCandidates.length +
        (chineseEditorialMode ? Array.from(state.chineseEditorialCandidateIds).length : 0),
      promptChars: result.promptChars,
      systemPromptChars: result.systemPromptChars,
      contextChars: result.contextChars,
      translationBriefHash: result.translationBriefHash || translationBrief?.contextHash || null,
      status, durationMs,
      reviewChunkCount: result.reviewChunkCount || 1,
      reviewChunkCompletedCount: result.reviewChunkCompletedCount || 0,
      modelCallCount: result.modelCallCount || 1,
      retryCallCount: result.retryCallCount || 0,
      chunkErrors: result.chunkErrors || [],
    });
    if (status !== 'completed') {
      store.appendEvent(projectId, runId, 'stage.warning', {
        stage, batchIndex,
        warning: label + '未覆盖全部片段：' + missingIds.join(', ') +
          (result.retryError ? '；补审重试失败：' + String(result.retryError).slice(0, 300) : ''),
        durationMs,
      });
    }
  } catch (error) {
    const status = reviewFailureStatus(error);
    const durationMs = Date.now() - startedAt;
    state.reviewTaskOutcomes.push({
      task, stage, status, reviewedCount: 0, reviewedIds: [],
      missingIds: reviewedItems.map((item) => item.id), durationMs,
    });
    if (store.getRunStatus(projectId, runId) !== 'cancelled') {
      try {
        store.appendEvent(projectId, runId, 'stage.warning', {
          stage, batchIndex,
          warning: label + '失败；继续执行后续审校，未通过准确性终审的修改不会采纳：' +
            (error instanceof Error ? error.message : String(error)),
          durationMs,
        });
      } catch { /* Keep the original translation available even if warning persistence fails. */ }
    }
  }
}

/** 将每个模型子任务的实际模型、Thinking、Effort 和 Token 用量写入审计记录。 */
function recordReviewTaskUsage(
  scope: RunBatchScope,
  state: BatchReviewState,
  result: any,
  task: 'accuracyReview' | 'styleReview' | 'chineseEditorial',
  stage: string,
  requestId: string,
): void {
  if (result.usage) addRunUsage(scope.runId, result.usage);
  if (!result.usageSummary) return;
  const profile = getCodeBuddyTaskProfile(state.batchContext.prompt.config || {}, task);
  scope.store.appendEvent(scope.projectId, scope.runId, 'model.usage', {
    stage, task, batchIndex: state.batchIndex, requestId,
    provider: state.batchContext.run.provider,
    model: result.model || null,
    thinkingMode: profile.thinkingMode,
    effort: profile.effort,
    reviewStrength: scope.reviewStrength,
    ...result.usageSummary,
  });
}

/** 双语审校：支持合并文学审校（medium）与准确性终审（strong），含中文单语编辑复核与原子提交。 */
async function runBilingualReview(
  scope: RunBatchScope,
  state: BatchReviewState,
  reviewFocus: 'accuracy' | 'combined' = 'accuracy',
): Promise<boolean> {
  const { store, projectId, runId } = scope;
  const { batchContext, batchIndex, batch, translations, translationBrief } = state;
  const accuracyStartedAt = Date.now();
  const isCombined = reviewFocus === 'combined';
  const stage = isCombined ? 'combined-review' : 'accuracy-review';
  const label = isCombined ? '合并双语文学审校' : '双语准确性与术语终审';
  const requestId = runId + '-' + stage + '-' + batchIndex;
  store.appendEvent(projectId, runId, 'stage.started', {
    stage, task: 'accuracyReview', reviewFocus, batchIndex,
    timeoutMs: getReviewTimeoutMs('accuracyReview'), reviewStrength: scope.reviewStrength, label,
  });
  const reviewScope = buildDocumentBatchSessionScope({
    projectId, runId,
    promptRevisionId: batchContext.run.promptRevisionId,
    role: 'review',
    batchIndex,
    translationMode: batchContext.run.translationMode,
    memoryRevisionId: batchContext.memoryRevisionId || 'no-memory',
  });
  let result: any;
  try {
    result = await runLiteraryReviewWithMissingRetry({
    projectId, runId,
    reviewType: isCombined ? 'combined-literary' : 'accuracy-terminology',
    reviewTask: 'accuracyReview',
    ...(isCombined ? { styleReviewScope: 'full' } : {}),
    taskProfiles: batchContext.prompt.config?.taskProfiles || {},
    chapterTitle: batch[0]?.contextPath || batchContext.project.title,
    target: batchContext.run.targetLang,
    provider: batchContext.run.provider,
    model: batchContext.run.model,
    memory: batchContext.memory,
    precedingSegments: state.precedingSegments,
    voiceContext: state.reviewVoiceContext,
    translationBrief: translationBrief || undefined,
    reviewFocus,
    segments: state.reviewTargets.map((item) => ({
      id: item.id, source: item.text, draft: translations.get(item.id)!,
      initialDraft: state.initialDrafts.get(item.id),
      kind: item.kind, contextPath: item.contextPath,
    })),
    }, requestId, reviewScope, scope.signal);
  } catch (error) {
    state.reviewTaskOutcomes.push({
      task: 'accuracyReview', stage, status: reviewFailureStatus(error),
      reviewedCount: 0, reviewedIds: [], missingIds: state.reviewTargets.map((item) => item.id),
      durationMs: Date.now() - accuracyStartedAt,
    });
    throw error;
  }

  if ((store.getRunStatus(projectId, runId) === 'cancelled' || scope.signal?.aborted)) {
    restoreInitialDrafts(state);
    store.appendEvent(projectId, runId, 'review.discarded', {
      batchIndex, stage, reason: 'cancelled while accuracy reviewer was in flight',
    });
    return false;
  }

  const reviewedIds = new Set<string>(Array.isArray(result.reviewedIds)
    ? result.reviewedIds.filter((id: unknown): id is string => typeof id === 'string') : []);
  const missingIds = new Set<string>(Array.isArray(result.missingIds)
    ? result.missingIds.filter((id: unknown): id is string => typeof id === 'string') : []);
  const candidates = collectRevisedCandidates(result, state.initialDrafts);
  const chineseVerification = verifyChineseEditorialEdits(state, result, candidates);

  // Final accuracy result is authoritative. Segments not explicitly covered revert to first-pass translation.
  for (const item of state.reviewTargets) {
    const id = item.id;
    if (!reviewedIds.has(id) || missingIds.has(id)) {
      const initial = state.initialDrafts.get(id);
      if (initial !== undefined) translations.set(id, initial);
    } else if (!state.chineseEditorialCandidateIds.has(id) && typeof result.translations?.[id] === 'string') {
      translations.set(id, result.translations[id]);
    }
  }

  // A style candidate that the accuracy reviewer retained is still a revision against the original draft.
  for (const id of state.pendingStyleCandidateIds) {
    if (!reviewedIds.has(id) || missingIds.has(id)) continue;
    const finalText = translations.get(id);
    const initial = state.initialDrafts.get(id);
    if (typeof finalText !== 'string' || initial === undefined) continue;
    const index = candidates.findIndex((candidate) => candidate.segmentId === id);
    if (finalText !== initial) {
      if (index >= 0) candidates[index]!.text = finalText;
      else candidates.push({ segmentId: id, text: finalText });
    } else if (index >= 0) {
      candidates.splice(index, 1);
    }
  }

  const coveredIds = new Set(Array.from(reviewedIds).filter((id) => !missingIds.has(id)));
  const stagedFindings = state.pendingStyleFindings.map(({ segmentId, finding }) => {
    const finalText = translations.get(segmentId);
    const verifiedApplied = coveredIds.has(segmentId) &&
      state.pendingStyleCandidateIds.has(segmentId) &&
      typeof finding.proposedTranslation === 'string' &&
      finding.proposedTranslation !== state.initialDrafts.get(segmentId) &&
      finding.proposedTranslation === finalText;
    const persistedFinding: Record<string, any> = {
      ...finding,
      applicationStatus: verifiedApplied ? 'applied' : 'pending',
    };
    if (verifiedApplied) persistedFinding.applicationMethod = 'automatic-verified-style-review';
    else delete persistedFinding.applicationMethod;
    return { segmentId, finding: persistedFinding };
  });
  const accuracyFindings = (result.findings || []).map((finding: any) => ({
    segmentId: finding.id, finding,
  }));
  const findings = [...stagedFindings, ...accuracyFindings];

  if (!store.saveCandidates(projectId, runId, candidates, findings)) {
    restoreInitialDrafts(state);
    store.appendEvent(projectId, runId, 'review.discarded', {
      batchIndex, stage, reason: 'Run left active state before atomic final review commit',
      revisedCount: candidates.length, findingCount: findings.length,
    });
    return false;
  }
  if (!markChineseEditorialReviewed(scope, state, chineseVerification)) return false;

  const missingList = Array.from(missingIds);
  const status = missingList.length || result.retryError ? 'partial' : 'completed';
  state.reviewTaskOutcomes.push({
    task: 'accuracyReview', stage, status,
    reviewedCount: coveredIds.size, reviewedIds: Array.from(coveredIds), missingIds: missingList,
    durationMs: Date.now() - accuracyStartedAt,
  });
  emitReviewOutcome(scope, state, result, candidates.length, accuracyStartedAt, stage, requestId, reviewFocus);
  return true;
}

/** 只收「被复核过、未被标记缺失、确实改了」的修订，避免把缺审片段当成新候选。 */
function collectRevisedCandidates(review: any, initialDrafts: Map<string, string>): Array<{ segmentId: string; text: string }> {
  const revisedCandidates: Array<{ segmentId: string; text: string }> = [];
  const reviewedIds = new Set(Array.isArray(review.reviewedIds) ? review.reviewedIds : []);
  const missingIds = new Set(Array.isArray(review.missingIds) ? review.missingIds : []);
  for (const [id, revised] of Object.entries(review.translations || {})) {
    const originalDraft = initialDrafts.get(id);
    if (!reviewedIds.has(id) || missingIds.has(id) || originalDraft === undefined ||
        typeof revised !== 'string' || !revised.trim() || revised === originalDraft) continue;
    revisedCandidates.push({ segmentId: id, text: revised });
  }
  return revisedCandidates;
}

/**
 * 中文单语编辑的候选在双语审校覆盖之前都是临时值。
 * 覆盖成功则保留双语审校的最终文本，覆盖缺失则回退到首译。
 */
function verifyChineseEditorialEdits(
  state: BatchReviewState,
  review: any,
  revisedCandidates: Array<{ segmentId: string; text: string }>,
): { verified: Array<{ segmentId: string; text: string }>; fallbacks: Array<{ segmentId: string; text: string }>; candidates: Array<{ segmentId: string; text: string }> } {
  const { translations, initialDrafts, chineseEditorialCandidateIds } = state;
  const chineseEditorialEdits = new Map<string, string>();
  for (const id of chineseEditorialCandidateIds) {
    const edited = translations.get(id);
    if (typeof edited === 'string') chineseEditorialEdits.set(id, edited);
  }
  const verification = resolveBilingualVerifiedChineseEdits(initialDrafts, chineseEditorialEdits, review);
  for (const item of verification.fallbacks) translations.set(item.segmentId, item.text);
  for (const item of verification.verified) translations.set(item.segmentId, item.text);
  for (const item of verification.candidates) {
    translations.set(item.segmentId, item.text);
    const existing = revisedCandidates.find((candidate) => candidate.segmentId === item.segmentId);
    if (!existing) revisedCandidates.push(item);
    else existing.text = item.text;
  }
  for (let index = revisedCandidates.length - 1; index >= 0; index--) {
    const segmentId = revisedCandidates[index]!.segmentId;
    if (chineseEditorialCandidateIds.has(segmentId) &&
        !verification.candidates.some((item) => item.segmentId === segmentId)) {
      revisedCandidates.splice(index, 1);
    }
  }
  return verification;
}

/** 双语复核后回写中文单语编辑的 finding 状态；写失败只放弃本次状态更新。 */
function markChineseEditorialReviewed(
  scope: RunBatchScope,
  state: BatchReviewState,
  chineseVerification: { verified: Array<{ segmentId: string; text: string }>; candidates: Array<{ segmentId: string; text: string }> },
): boolean {
  const { store, projectId, runId } = scope;
  if (!state.chineseEditorialCandidateIds.size) return true;
  const correctedIds = new Set(chineseVerification.candidates.map((item) => item.segmentId));
  const editorialResults = chineseVerification.verified
    .map(({ segmentId }) => ({
      segmentId,
      status: correctedIds.has(segmentId) ? 'corrected' as const : 'reverted' as const,
      proposedTranslation: state.translations.get(segmentId)!,
    }));
  const marked = store.markChineseEditorialFindingsReviewed(projectId, runId, editorialResults);
  if (!marked) {
    store.appendEvent(projectId, runId, 'review.discarded', {
      batchIndex: state.batchIndex, stage: 'chinese-literary-editing',
      reason: 'Run left active state before bilingual verification status commit',
    });
    return false;
  }
  return true;
}

/** 审校的完成事件、文件日志与未覆盖告警。 */
function emitReviewOutcome(
  scope: RunBatchScope,
  state: BatchReviewState,
  review: any,
  revisedCount: number,
  reviewStartedAt: number,
  stage: string,
  requestId: string,
  reviewFocus: 'accuracy' | 'combined',
): void {
  const { store, projectId, runId, batches } = scope;
  const { batchContext, batchIndex, translationBrief } = state;
  const reviewDurationMs = Date.now() - reviewStartedAt;
  // 审校的模型用量以前只出现在文件日志里，project_events 查不到，
  // 于是 run 级成本统计永远缺审校那一半（而审校正是最贵的一半）。
  if (review.usage) addRunUsage(runId, review.usage);
  if (review.usageSummary) {
    const taskProfile = getCodeBuddyTaskProfile(
      batchContext.prompt.config || {},
      'accuracyReview',
    );
    store.appendEvent(projectId, runId, 'model.usage', {
      stage, task: 'accuracyReview', reviewFocus, batchIndex, requestId,
      provider: batchContext.run.provider, model: review.model || null,
      thinkingMode: taskProfile.thinkingMode,
      effort: taskProfile.effort,
      reviewStrength: scope.reviewStrength,
      ...review.usageSummary,
    });
  }
  store.appendEvent(projectId, runId, 'stage.completed', {
    stage,
    task: 'accuracyReview',
    reviewFocus,
    batchIndex,
    reviewStrength: scope.reviewStrength,
    reviewedIds: review.reviewedIds,
    missingIds: review.missingIds,
    findingCount: review.findings.length,
    accuracyFindingCount: review.findings.filter((item: any) => item.category === 'accuracy').length,
    terminologyFindingCount: review.findings.filter((item: any) => item.category === 'terminology').length,
    styleFindingCount: review.findings.filter((item: any) => item.category === 'style').length,
    revisedCount,
    promptChars: review.promptChars,
    systemPromptChars: review.systemPromptChars,
    contextChars: review.contextChars,
    translationBriefHash: review.translationBriefHash || translationBrief?.contextHash || null,
    reviewChunkCount: review.reviewChunkCount || 1,
    reviewChunkCompletedCount: review.reviewChunkCompletedCount || 0,
    ...(review.reviewChunkStrategy ? { reviewChunkStrategy: review.reviewChunkStrategy } : {}),
    modelCallCount: review.modelCallCount || 1,
    retryCallCount: review.retryCallCount || 0,
    chunkErrors: review.chunkErrors || [],
    durationMs: reviewDurationMs,
  });
  // 审校耗时是判断「为什么一批要一分多钟」的第一手依据，必须进文件日志。
  logInfo('document-agent', stage + ' done · run=' + runId +
    ' · batch=' + batchIndex + '/' + batches.length +
    ' · strength=' + scope.reviewStrength +
    ' · focus=' + reviewFocus +
    ' · segments=' + state.reviewTargets.length +
    ' · findings=' + review.findings.length +
    ' · missing=' + (Array.isArray(review.missingIds) ? review.missingIds.length : 0) +
    ' · revised=' + revisedCount +
    ' · calls=' + (review.modelCallCount || 1) +
    ' · promptChars=' + (review.promptChars || 0) +
    ' · model=' + (review.model || '<运行时默认>') +
    ' · durationMs=' + reviewDurationMs);
  if ((review.missingIds || []).length || review.retryError) {
    store.appendEvent(projectId, runId, 'stage.warning', {
      stage, batchIndex,
      warning: (reviewFocus === 'combined' ? '合并双语文学审校' : '准确性终审') + '仍有片段未覆盖：' + (review.missingIds || []).join(', ') +
        (review.retryError ? '；补审重试失败：' + String(review.retryError).slice(0, 300) : ''),
      durationMs: Date.now() - reviewStartedAt,
    });
  }
}

/**
 * 把中文编辑候选的译文回退到初译版本。仅在中文编辑通道整批失败时调用，
 * 保证不留下「看似审校过、实则半改」的译文。
 */
function restoreInitialDrafts(state: BatchReviewState): void {
  for (const id of state.pendingStyleCandidateIds) {
    const initial = state.initialDrafts.get(id);
    if (initial !== undefined) state.translations.set(id, initial);
  }
  for (const id of state.chineseEditorialCandidateIds) {
    const initial = state.initialDrafts.get(id);
    if (initial !== undefined) state.translations.set(id, initial);
  }
}
