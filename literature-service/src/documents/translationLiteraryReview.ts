/**
 * 文学审校调用与缺失片段补审。
 *
 * 从 translationAgent 抽出：一次审校请求的组装、专名映射的合并确认、未覆盖片段的重试，
 * 都在这里；候选与 finding 的落库仍由调用方决定。
 */
import { addTurnUsage, summarizeTurnUsage } from '../agents/usage.ts';
import { runLiteraryReview } from '../literary.ts';
import {
  canonicalMarkerCountsMatch,
  canonicalTermPattern,
  isCompatibleCanonicalAlias,
  isGenericCanonicalNameForm,
  normalizeCanonicalTerm,
  protectCanonicalReviewSegments,
  restoreCanonicalMarkersDeep,
} from './canonicalTermProtection.ts';
import { getDocumentProjectStore } from './projectStore.ts';
import {
  REVIEW_BATCH_MAX_COMBINED_CHARS,
  REVIEW_BATCH_MAX_INPUT_CHARS,
  REVIEW_BATCH_MAX_SEGMENTS,
  REVIEW_BATCH_MAX_SOURCE_CHARS,
} from '../config.ts';
import { planAdaptiveReviewChunks } from './reviewBatchPolicy.ts';
import { getReviewAdaptiveFeedback, recordRunModelCall, recordReviewAdaptiveOutcome } from './translationRunUsage.ts';
/**
 * Reviewer 专用的安全合并：保留图谱快照中可能被裁剪的确认译名，并要求名称/别名出现在当前审校源文中。
 */
export function mergeConfirmedMemoryNameMappings(
  contextGraph: Record<string, unknown> | null | undefined,
  memoryInput: unknown,
  sourceSegments?: Array<{ source?: string; text?: string }>,
): Record<string, unknown> | null {
  const graph = contextGraph && typeof contextGraph === 'object' && !Array.isArray(contextGraph)
    ? contextGraph : null;
  const rawGraphMappings = Array.isArray((graph as any)?.nameMappings)
    ? (graph as any).nameMappings as Array<Record<string, any>> : [];
  const memory = memoryInput && typeof memoryInput === 'object' && !Array.isArray(memoryInput)
    ? memoryInput as Record<string, any> : {};
  const hasSourceScope = Array.isArray(sourceSegments);
  const sourceTexts = hasSourceScope
    ? sourceSegments!.map((segment) => String(segment?.source ?? segment?.text ?? '')).filter(Boolean)
    : [];
  const visibleName = (value: unknown) => {
    if (typeof value !== 'string' || !value.trim()) return false;
    if (!hasSourceScope) return true;
    let pattern: RegExp;
    try { pattern = new RegExp(canonicalTermPattern(value), 'iu'); } catch { return false; }
    return sourceTexts.some((source) => pattern.test(source));
  };
  const safeAliases = (source: string, aliasesInput: unknown) => {
    const aliases = (Array.isArray(aliasesInput) ? aliasesInput : [])
      .filter((alias): alias is string => typeof alias === 'string' && alias.trim().length > 0)
      .map((alias) => alias.trim())
      .filter((alias) =>
        !isGenericCanonicalNameForm(alias) &&
        isCompatibleCanonicalAlias(source, alias) &&
        (!hasSourceScope || visibleName(alias)));
    return Array.from(new Map(aliases.map((alias) => [normalizeCanonicalTerm(alias), alias])).values());
  };
  const includeMapping = (source: string, aliases: string[]) =>
    !hasSourceScope || visibleName(source) || aliases.some(visibleName);
  const graphMappings = rawGraphMappings.flatMap((mapping) => {
    const source = typeof mapping?.source === 'string' ? mapping.source.trim() : '';
    const target = typeof mapping?.target === 'string' ? mapping.target.trim() : '';
    if (!source || !target || isGenericCanonicalNameForm(source)) return [];
    const aliases = safeAliases(source, mapping.aliases);
    if (!includeMapping(source, aliases)) return [];
    return [{ ...mapping, aliases }];
  });
  const confirmedEntityMappings = (Array.isArray(memory.entities) ? memory.entities : [])
    .filter((entity: any) => entity?.reviewStatus === 'confirmed' && entity?.confirmationSource === 'user-confirmed' &&
      typeof entity?.source === 'string' && entity.source.trim() &&
      typeof entity?.target === 'string' && entity.target.trim() &&
      !isGenericCanonicalNameForm(entity.source))
    .flatMap((entity: any) => {
      const source = entity.source.trim();
      const aliases = safeAliases(source, entity.aliases);
      if (!includeMapping(source, aliases)) return [];
      return [{
        source,
        target: entity.target.trim(),
        aliases,
        kind: typeof entity.kind === 'string' ? entity.kind : 'other',
        sourceStatus: 'confirmed-memory', confirmationSource: 'user-confirmed',
      }];
    });
  // 人物管理里的规范原文名/译名是独立的权威入口。旧数据可能只保存 characterVoices，
  // 没有对应 entities；已确认档案可保护译名，但候选档案只能进入软提示而非强制保护。
  const confirmedCharacterMappings = (Array.isArray(memory.characterVoices) ? memory.characterVoices : [])
    .filter((profile: any) => profile?.status === 'confirmed' && profile?.confirmationSource === 'user-confirmed' && profile?.useForTranslation !== false &&
      typeof profile?.canonicalSourceName === 'string' && profile.canonicalSourceName.trim() &&
      typeof profile?.targetName === 'string' && profile.targetName.trim() &&
      !isGenericCanonicalNameForm(profile.canonicalSourceName))
    .flatMap((profile: any) => {
      const source = profile.canonicalSourceName.trim();
      const aliases = safeAliases(source, profile.aliases);
      if (!includeMapping(source, aliases)) return [];
      return [{
        source,
        target: profile.targetName.trim(),
        aliases,
        kind: 'character',
        sourceStatus: 'confirmed-memory', confirmationSource: 'user-confirmed',
      }];
    });
  const combinedMappings: Array<Record<string, any>> = [...graphMappings, ...confirmedEntityMappings, ...confirmedCharacterMappings];
  if (!graph && !combinedMappings.length) return null;

  // 强映射之间也可能互相矛盾。候选只是建议，不能把已确认的译名顶掉；
  // 多个强来源之间若有未解冲突，就失败关闭。
  const strongTargetsBySource = new Map<string, Set<string>>();
  const targetsBySource = new Map<string, Set<string>>();
  for (const mapping of combinedMappings) {
    const key = normalizeCanonicalTerm(String(mapping.source || ''));
    const target = normalizeCanonicalTerm(String(mapping.target || ''));
    const values = targetsBySource.get(key) || new Set<string>();
    values.add(target);
    targetsBySource.set(key, values);
    if (['confirmed', 'confirmed-memory'].includes(String(mapping.sourceStatus || ''))) {
      const strong = strongTargetsBySource.get(key) || new Set<string>();
      strong.add(target);
      strongTargetsBySource.set(key, strong);
    }
  }
  const conflicted = new Set(Array.from(strongTargetsBySource.entries())
    .filter(([, targets]) => targets.size > 1).map(([key]) => key));
  const nameMappings = combinedMappings.filter((mapping) => {
    const key = normalizeCanonicalTerm(String(mapping.source || ''));
    if (conflicted.has(key)) return false;
    const strongTargets = strongTargetsBySource.get(key);
    if (!['confirmed', 'confirmed-memory'].includes(String(mapping.sourceStatus || '')) &&
        strongTargets?.size === 1 &&
        !strongTargets.has(normalizeCanonicalTerm(String(mapping.target || '')))) return false;
    return true;
  });
  const result: Record<string, unknown> = { ...(graph || {}), nameMappings };
  if (conflicted.size) {
    const conflicts = Array.from(strongTargetsBySource.entries())
      .filter(([key]) => conflicted.has(key))
      .map(([source, targets]) => ({
        source,
        targets: Array.from(targets),
      }));
    result.canonicalNameMappingConflicts = [
      ...(Array.isArray((graph as any)?.canonicalNameMappingConflicts) ? (graph as any).canonicalNameMappingConflicts : []),
      ...conflicts,
    ];
    const constraints = Array.isArray((graph as any)?.constraints) ? (graph as any).constraints : [];
    result.constraints = Array.from(new Set([
      ...constraints,
      'Conflicting confirmed canonical-name mappings are listed in canonicalNameMappingConflicts. Do not choose a target arbitrarily; request project-memory correction.',
    ]));
  }
  return result;
}

/**
 * 合并缺失片段补审结果。translations 可能包含回退初译，不能用它推断模型是否真正审校过。
 */
export function mergeLiteraryReviewRetryResults(
  initial: Record<string, any>,
  retry: Record<string, any>,
  expectedIds: string[],
): Record<string, any> {
  const reviewed = new Set<string>([
    ...(Array.isArray(initial.reviewedIds) ? initial.reviewedIds : []),
    ...(Array.isArray(retry.reviewedIds) ? retry.reviewedIds : []),
  ].filter((id: unknown): id is string => typeof id === 'string'));
  const usage = addTurnUsage(initial.usage ?? null, retry.usage ?? null);
  return {
    ...initial,
    translations: { ...(initial.translations || {}), ...(retry.translations || {}) },
    findings: [...(initial.findings || []), ...(retry.findings || [])],
    reviewedIds: expectedIds.filter((id) => reviewed.has(id)),
    missingIds: expectedIds.filter((id) => !reviewed.has(id)),
    promptChars: Number(initial.promptChars || 0) + Number(retry.promptChars || 0),
    systemPromptChars: Math.max(Number(initial.systemPromptChars || 0), Number(retry.systemPromptChars || 0)),
    contextChars: Number(initial.contextChars || 0) + Number(retry.contextChars || 0),
    usage,
    usageSummary: summarizeTurnUsage(usage),
    retryError: undefined,
  };
}

/** 规范译名保护失败的片段必须从有效覆盖中移除，不能让 fallback 初译冒充终审核验。 */
function markCanonicalFallbacksUnreviewed(result: any, fallbackIds: string[]): any {
  if (!fallbackIds.length) return result;
  const fallback = new Set(fallbackIds);
  const reviewedIds = (Array.isArray(result.reviewedIds) ? result.reviewedIds : [])
    .filter((id: unknown): id is string => typeof id === 'string' && !fallback.has(id));
  const missingIds = new Set<string>(
    (Array.isArray(result.missingIds) ? result.missingIds : [])
      .filter((id: unknown): id is string => typeof id === 'string'),
  );
  for (const id of fallbackIds) missingIds.add(id);
  return { ...result, reviewedIds, missingIds: Array.from(missingIds) };
}

function reviewAuditStage(input: Record<string, any>): string {
  if (input.reviewTask === 'chineseEditorial') return 'chinese-literary-editing';
  if (input.reviewFocus === 'combined') return 'combined-review';
  if (input.reviewTask === 'styleReview') {
    if (input.styleReviewScope === 'voice') return 'style-review-voice';
    if (input.styleReviewScope === 'full') return 'style-review-full';
    return 'style-review-expression';
  }
  return 'accuracy-review';
}

/**
 * 运行文学 Reviewer，并对其漏掉的 ID 做一次有界补审。
 * 调用前后都会保护/恢复强规范译名标记；重试只包含 missingIds，不重复提交整批。
 * 此函数只产出修订建议，外层必须再次检查 Run 状态并通过 Store 原子提交候选与 findings。
 */
/**
 * 运行文学 Reviewer，并对每个小批次中漏掉的 ID 做一次有界补审。
 * 一个小批次失败时继续处理其他小批次；有部分成功就返回部分结果并显式标记缺失，
 * 只有所有小批次都失败时才抛错。调用方据此保留未审校初译并标记 needs_review。
 */
export async function runLiteraryReviewWithMissingRetry(input: Record<string, any>, requestId: string, sessionScope?: string, signal?: AbortSignal): Promise<any> {
  const originalSegments = Array.isArray(input.segments) ? input.segments : [];
  const reviewContextGraph = input.translationBrief && typeof input.translationBrief === 'object'
    ? (input.translationBrief as any).contextGraph ?? null
    : null;
  const reviewerCanonicalContext = mergeConfirmedMemoryNameMappings(reviewContextGraph, input.memory, originalSegments);
  const protectedReview = protectCanonicalReviewSegments(originalSegments, reviewerCanonicalContext);
  const reviewInput = protectedReview.protections.length
    ? { ...input, segments: protectedReview.segments }
    : input;
  const restoreReview = (result: any, scopedSegments: any[]) => {
    if (!protectedReview.protections.length) return result;
    const scopedIds = new Set(scopedSegments.map((segment: any) => String(segment.id)));
    const rawTranslations = result?.translations && typeof result.translations === 'object'
      ? result.translations as Record<string, unknown>
      : {};
    const safeTranslations: Record<string, unknown> = { ...rawTranslations };
    const fallbackIds: string[] = [];
    const originalById = new Map(originalSegments.map((segment: any) => [String(segment.id), segment]));
    for (const maskedSegment of protectedReview.segments) {
      if (!scopedIds.has(String(maskedSegment.id))) continue;
      const relevantMarkers = protectedReview.protections.filter((term) => maskedSegment.source.includes(term.marker));
      if (!relevantMarkers.length) continue;
      const rawTranslation = rawTranslations[maskedSegment.id];
      if (typeof rawTranslation === 'string' &&
          canonicalMarkerCountsMatch(maskedSegment.source, rawTranslation, relevantMarkers)) continue;
      const original = originalById.get(maskedSegment.id) as any;
      if (original && typeof original.draft === 'string') {
        safeTranslations[maskedSegment.id] = original.draft;
        fallbackIds.push(maskedSegment.id);
      }
    }
    const restored = restoreCanonicalMarkersDeep(
      { ...result, translations: safeTranslations },
      protectedReview.protections,
    ) as any;
    return fallbackIds.length
      ? { ...markCanonicalFallbacksUnreviewed(restored, fallbackIds), canonicalTermFallbackIds: fallbackIds }
      : restored;
  };

  const store = getDocumentProjectStore();
  const projectId = typeof input.projectId === 'string' ? input.projectId : '';
  const runId = typeof input.runId === 'string' ? input.runId : '';
  const taskSegments = Array.isArray(reviewInput.segments) ? reviewInput.segments : [];
  const contextCharsEstimate = Number((input.translationBrief as any)?.contextChars || 0) ||
    (input.voiceContext ? JSON.stringify(input.voiceContext).length : 0);
  const adaptiveFeedback = getReviewAdaptiveFeedback(runId);
  const adaptivePlan = planAdaptiveReviewChunks(taskSegments, {
    maxSegments: REVIEW_BATCH_MAX_SEGMENTS,
    maxSourceChars: REVIEW_BATCH_MAX_SOURCE_CHARS,
    maxCombinedChars: REVIEW_BATCH_MAX_COMBINED_CHARS,
    maxTotalInputChars: REVIEW_BATCH_MAX_INPUT_CHARS,
    contextChars: contextCharsEstimate,
    reviewFocus: input.reviewFocus === 'combined' ? 'combined' : input.reviewFocus === 'style' ? 'style' : 'accuracy',
    chineseMonolingualEdit: input.chineseMonolingualEdit === true,
    historicalMissingRate: adaptiveFeedback.historicalMissingRate,
    historicalFailureCount: adaptiveFeedback.historicalFailureCount,
  });
  const reviewGroups = adaptivePlan.groups.length ? adaptivePlan.groups : [[]];
  const chunkResults: any[] = [];
  const chunkErrors: Array<{ chunkIndex: number; segmentIds: string[]; status: 'failed' | 'timeout'; error: string }> = [];
  let modelCallCount = 0;
  let retryCallCount = 0;

  for (let chunkIndex = 0; chunkIndex < reviewGroups.length; chunkIndex++) {
    if (signal?.aborted) throw new Error('文学审校已取消');
    const chunkSegments = reviewGroups[chunkIndex]!;
    const chunkIds = chunkSegments.map((segment: any) => String(segment.id));
    const chunkRequestId = reviewGroups.length > 1
      ? requestId + '-chunk-' + (chunkIndex + 1)
      : requestId;
    const chunkInput = { ...reviewInput, segments: chunkSegments };
    const stageName = reviewAuditStage(input);
    const auditBase = {
      stage: stageName,
      requestId: chunkRequestId,
      parentRequestId: requestId,
      sessionScope,
      reviewChunkIndex: chunkIndex + 1,
      reviewChunkCount: reviewGroups.length,
      segmentCount: chunkSegments.length,
      sourceChars: chunkSegments.reduce((sum: number, segment: any) =>
        sum + String(segment.source ?? segment.text ?? '').length, 0),
    };

    if (projectId && runId) {
      store.appendEvent(projectId, runId, 'review.audit.input', {
        ...auditBase,
        responseShape: 'review-input-snapshot',
        audit: { input: chunkInput },
      });
    }

    let rawInitial: any;
    const initialStartedAt = Date.now();
    modelCallCount++;
    try {
      rawInitial = await runLiteraryReview(chunkInput, chunkRequestId, sessionScope, signal);
      if (runId) recordRunModelCall(runId, { role: 'review', stage: stageName, durationMs: Date.now() - initialStartedAt });
      if (projectId && runId) store.appendEvent(projectId, runId, 'review.audit.output', {
        ...auditBase,
        responseShape: 'parsed-review-result',
        durationMs: Date.now() - initialStartedAt,
        audit: { response: rawInitial },
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (runId) {
        recordRunModelCall(runId, {
          role: 'review', stage: stageName, failed: true,
          timedOut: /timeout|timed out|超时/i.test(message), durationMs: Date.now() - initialStartedAt,
        });
      }
      if (projectId && runId) store.appendEvent(projectId, runId, 'review.audit.failed', {
        ...auditBase, durationMs: Date.now() - initialStartedAt, error: message, audit: { input: chunkInput },
      });
      chunkErrors.push({
        chunkIndex: chunkIndex + 1,
        segmentIds: chunkIds,
        status: /timeout|timed out|超时/i.test(message) ? 'timeout' : 'failed',
        error: message,
      });
      continue;
    }

    const initial = restoreReview(rawInitial, chunkSegments);
    const missingIds = Array.isArray(initial.missingIds) ? initial.missingIds as string[] : [];
    let chunkResult = initial;
    if (missingIds.length) {
      const missing = new Set(missingIds);
      const retrySegments = chunkSegments.filter((segment: any) => missing.has(segment.id));
      if (retrySegments.length) {
        const retryRequestId = chunkRequestId + '-missing-retry';
        const retryInput = { ...chunkInput, segments: retrySegments };
        if (projectId && runId) store.appendEvent(projectId, runId, 'review.audit.retry-input', {
          ...auditBase,
          requestId: retryRequestId,
          parentRequestId: chunkRequestId,
          missingIds,
          audit: { input: retryInput },
        });
        const retryStartedAt = Date.now();
        modelCallCount++;
        retryCallCount++;
        try {
          const rawRetry = await runLiteraryReview(retryInput, retryRequestId, sessionScope, signal);
          if (runId) recordRunModelCall(runId, { role: 'review', stage: stageName, retry: true, durationMs: Date.now() - retryStartedAt });
          if (projectId && runId) store.appendEvent(projectId, runId, 'review.audit.retry-output', {
            ...auditBase,
            requestId: retryRequestId,
            parentRequestId: chunkRequestId,
            durationMs: Date.now() - retryStartedAt,
            audit: { response: rawRetry },
          });
          const retry = restoreReview(rawRetry, retrySegments);
          chunkResult = mergeLiteraryReviewRetryResults(initial, retry, chunkIds);
        } catch (error) {
          if (signal?.aborted) throw error;
          const retryError = error instanceof Error ? error.message : String(error);
          if (runId) {
            recordRunModelCall(runId, {
              role: 'review', stage: stageName, retry: true, failed: true,
              timedOut: /timeout|timed out|超时/i.test(retryError), durationMs: Date.now() - retryStartedAt,
            });
          }
          if (projectId && runId) store.appendEvent(projectId, runId, 'review.audit.retry-failed', {
            ...auditBase,
            requestId: retryRequestId,
            parentRequestId: chunkRequestId,
            missingIdCount: retrySegments.length,
            durationMs: Date.now() - retryStartedAt,
            error: retryError,
          });
          chunkResult = { ...initial, retryError };
        }
      }
    }
    chunkResults.push(chunkResult);
  }

  if (!chunkResults.length) {
    if (runId) recordReviewAdaptiveOutcome(runId, { requestedSegments: originalSegments.length, missingSegments: originalSegments.length, failed: true });
    const allTimedOut = chunkErrors.length > 0 && chunkErrors.every((item) => item.status === 'timeout');
    const details = chunkErrors.map((item) =>
      '批次 ' + item.chunkIndex + ' [' + item.segmentIds.join(', ') + ']: ' + item.error,
    ).join('；');
    const error = new Error((allTimedOut ? '文学审校全部超时：' : '文学审校全部失败：') + details);
    error.name = allTimedOut ? 'ReviewTimeoutError' : 'ReviewBatchError';
    throw error;
  }

  const translations: Record<string, string> = {};
  const findings: any[] = [];
  const reviewed = new Set<string>();
  const retryErrors: string[] = [];
  let usage: any = null;
  let promptChars = 0;
  let systemPromptChars = 0;
  let contextChars = 0;
  for (const result of chunkResults) {
    Object.assign(translations, result.translations || {});
    findings.push(...(Array.isArray(result.findings) ? result.findings : []));
    for (const id of Array.isArray(result.reviewedIds) ? result.reviewedIds : []) {
      if (typeof id === 'string') reviewed.add(id);
    }
    if (result.usage) usage = addTurnUsage(usage, result.usage);
    promptChars += Number(result.promptChars || 0);
    systemPromptChars = Math.max(systemPromptChars, Number(result.systemPromptChars || 0));
    contextChars += Number(result.contextChars || 0);
    if (result.retryError) retryErrors.push(String(result.retryError));
  }
  if (chunkErrors.length) {
    retryErrors.push(...chunkErrors.map((item) =>
      '批次 ' + item.chunkIndex + ' 未完成（' + item.status + '）：' + item.error,
    ));
  }
  const expectedIds = originalSegments.map((segment: any) => String(segment.id));
  const reviewedIds = expectedIds.filter((id) => reviewed.has(id));
  const missingIds = expectedIds.filter((id) => !reviewed.has(id));
  if (runId) {
    recordReviewAdaptiveOutcome(runId, {
      requestedSegments: expectedIds.length,
      missingSegments: missingIds.length,
      failed: chunkErrors.length > 0,
    });
  }
  const completeChunkCount = chunkResults.filter((result) =>
    Array.isArray(result.missingIds) && result.missingIds.length === 0 && !result.retryError,
  ).length;
  return {
    ...(chunkResults[0] || {}),
    translations,
    reviewedIds,
    missingIds,
    findings: findings.slice(0, 240 * reviewGroups.length),
    promptChars,
    systemPromptChars,
    contextChars,
    usage,
    usageSummary: summarizeTurnUsage(usage),
    retryError: retryErrors.length ? retryErrors.join('；').slice(0, 4_000) : undefined,
    reviewChunkCount: reviewGroups.length,
    reviewChunkCompletedCount: completeChunkCount,
    reviewChunkStrategy: adaptivePlan.diagnostics,
    modelCallCount,
    retryCallCount,
    chunkErrors,
  };
}