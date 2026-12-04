/**
 * 文学审校专用的自适应分批策略。初译批次不使用这组限制。
 * 综合原文+译文总字符数、附带上下文字符量、审校输出模式复杂度与历史失败/漏段率动态收紧窗口；
 * 超长单段保持完整并单独成批。
 */
export interface AdaptiveReviewChunkOptions {
  maxSegments?: number;
  maxSourceChars?: number;
  maxCombinedChars?: number;
  maxTotalInputChars?: number;
  contextChars?: number;
  reviewFocus?: 'accuracy' | 'style' | 'combined';
  chineseMonolingualEdit?: boolean;
  historicalMissingRate?: number;
  historicalFailureCount?: number;
}

export interface AdaptiveReviewChunkPlan<T> {
  groups: T[][];
  diagnostics: {
    strategy: 'adaptive';
    chunkCount: number;
    effectiveMaxSegments: number;
    effectiveMaxSourceChars: number;
    effectiveMaxCombinedChars: number;
    effectiveMaxTotalInputChars: number;
    contextChars: number;
    shrunkByHistory: boolean;
  };
}

/** 按总规模与上下文余量自适应切分审校窗口，返回分组和切分诊断。 */
export function planAdaptiveReviewChunks<T extends { source?: unknown; text?: unknown; draft?: unknown }>(
  segments: readonly T[],
  options: AdaptiveReviewChunkOptions = {},
): AdaptiveReviewChunkPlan<T> {
  const baseMaxSegments = Math.max(1, Math.floor(options.maxSegments ?? 12) || 1);
  const baseMaxSourceChars = Math.max(500, Math.floor(options.maxSourceChars ?? 6_000) || 6_000);
  const baseMaxCombinedChars = Math.max(1_000, Math.floor(options.maxCombinedChars ?? 12_000) || 12_000);
  const maxTotalInputChars = Math.max(4_000, Math.floor(options.maxTotalInputChars ?? 28_000) || 28_000);
  const contextChars = Math.max(0, Math.floor(options.contextChars ?? 0) || 0);

  // 历史出现漏段或超时/失败时自动缩窄窗口，避免整批再次超时或漏段。
  const missingRate = Math.max(0, Math.min(1, Number(options.historicalMissingRate || 0)));
  const failureCount = Math.max(0, Math.floor(Number(options.historicalFailureCount || 0)));
  const shrunkByHistory = missingRate >= 0.15 || failureCount >= 1;
  const historyFactor = failureCount >= 2 || missingRate >= 0.35 ? 0.55 : shrunkByHistory ? 0.75 : 1;

  // 合并审校（combined）需在一次返回中同时覆盖准确性与文风 findings，输出密度更高，略收紧单组上限；
  // 中文单语编辑不送原文，输入载荷较小，可保留相对完整的连续对话窗口。
  const focusFactor = options.chineseMonolingualEdit
    ? 1.15
    : options.reviewFocus === 'combined' ? 0.85 : 1;

  const effectiveMaxSegments = Math.max(1, Math.min(24, baseMaxSegments, Math.round(baseMaxSegments * historyFactor)));
  const effectiveMaxSourceChars = Math.max(500, Math.round(baseMaxSourceChars * historyFactor * focusFactor));
  const effectiveMaxCombinedChars = Math.max(1_000, Math.round(baseMaxCombinedChars * historyFactor * focusFactor));
  // Context may consume at most 70% of the total budget. Do not raise the remaining
  // segment budget afterwards: doing so silently violates small configured input caps.
  const reservedContextChars = Math.min(contextChars, Math.floor(maxTotalInputChars * 0.7));
  const availableSegmentBudget = Math.max(1, maxTotalInputChars - reservedContextChars);
  const effectiveMaxCombinedWithContext = Math.min(effectiveMaxCombinedChars, availableSegmentBudget);

  const groups: T[][] = [];
  let current: T[] = [];
  let sourceChars = 0;
  let combinedChars = 0;

  for (const segment of segments) {
    const source = typeof segment.source === 'string'
      ? segment.source
      : typeof segment.text === 'string' ? segment.text : '';
    const draft = typeof segment.draft === 'string' ? segment.draft : '';
    const srcLen = source.length;
    const combLen = (options.chineseMonolingualEdit ? 0 : srcLen) + draft.length;

    if (current.length && (
      current.length >= effectiveMaxSegments ||
      sourceChars + srcLen > effectiveMaxSourceChars ||
      combinedChars + combLen > effectiveMaxCombinedWithContext
    )) {
      groups.push(current);
      current = [];
      sourceChars = 0;
      combinedChars = 0;
    }
    current.push(segment);
    sourceChars += srcLen;
    combinedChars += combLen;
    if (srcLen > effectiveMaxSourceChars || combLen > effectiveMaxCombinedWithContext) {
      groups.push(current);
      current = [];
      sourceChars = 0;
      combinedChars = 0;
    }
  }
  if (current.length) groups.push(current);

  return {
    groups,
    diagnostics: {
      strategy: 'adaptive',
      chunkCount: groups.length,
      effectiveMaxSegments,
      effectiveMaxSourceChars,
      effectiveMaxCombinedChars: effectiveMaxCombinedWithContext,
      effectiveMaxTotalInputChars: maxTotalInputChars,
      contextChars,
      shrunkByHistory,
    },
  };
}

/**
 * 兼容旧签名的定额切片函数（保留供显式指定上限的调用方与测试使用）。
 * 段数或源文字符预算达到上限即切分；超长单段保持完整并单独成批。
 */
export function chunkLiteraryReviewSegments<T extends { source?: unknown; text?: unknown }>(
  segments: readonly T[],
  maxSegments = 12,
  maxSourceChars = 6_000,
): T[][] {
  const segmentLimit = Math.max(1, Math.floor(maxSegments) || 1);
  const charLimit = Math.max(1, Math.floor(maxSourceChars) || 1);
  const groups: T[][] = [];
  let current: T[] = [];
  let sourceChars = 0;
  for (const segment of segments) {
    const source = typeof segment.source === 'string'
      ? segment.source
      : typeof segment.text === 'string' ? segment.text : '';
    const size = source.length;
    if (current.length && (
      current.length >= segmentLimit ||
      sourceChars + size > charLimit
    )) {
      groups.push(current);
      current = [];
      sourceChars = 0;
    }
    current.push(segment);
    sourceChars += size;
    if (size > charLimit) {
      groups.push(current);
      current = [];
      sourceChars = 0;
    }
  }
  if (current.length) groups.push(current);
  return groups;
}