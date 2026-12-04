export interface LiteraryReviewAcceptanceOptions {
  translationMode: string;
  reviewEnabled: boolean;
}

export interface LiteraryReviewAcceptanceDecision {
  allowed: boolean;
  blockedBatches: Array<{ batchIndex: number; reason: string }>;
}

/**
 * 文学翻译开启审校后，自动采纳必须有逐批、明确的质量验收完成事件。
 * 兼容旧事件的 reviewCompleted=true；未知状态、缺完成事件一律阻止自动采纳。
 */
export function evaluateLiteraryReviewAcceptance(
  events: readonly any[],
  options: LiteraryReviewAcceptanceOptions,
): LiteraryReviewAcceptanceDecision {
  if (options.translationMode !== 'literary' || !options.reviewEnabled) {
    return { allowed: true, blockedBatches: [] };
  }
  const expected = new Set<number>();
  const completed = new Map<number, Record<string, any>>();
  for (const event of events) {
    const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
    const batchIndex = Number(payload.batchIndex);
    if (!Number.isSafeInteger(batchIndex) || batchIndex < 1) continue;
    if (event.type === 'batch.translation.completed' && payload.reviewScheduled === true) {
      expected.add(batchIndex);
    } else if (event.type === 'batch.completed') {
      completed.set(batchIndex, payload);
    }
  }
  const blockedBatches: Array<{ batchIndex: number; reason: string }> = [];
  for (const batchIndex of expected) {
    const payload = completed.get(batchIndex);
    if (!payload) {
      blockedBatches.push({ batchIndex, reason: 'review-completion-event-missing' });
      continue;
    }
    const status = typeof payload.reviewStatus === 'string' ? payload.reviewStatus : '';
    if (payload.reviewDisposition === 'needs_review' ||
        (status && status !== 'completed') ||
        payload.reviewCompleted === false ||
        (!status && payload.reviewCompleted !== true)) {
      blockedBatches.push({
        batchIndex,
        reason: status || (payload.reviewDisposition === 'needs_review' ? 'needs-review' : 'review-not-confirmed'),
      });
    }
  }
  return { allowed: blockedBatches.length === 0, blockedBatches };
}