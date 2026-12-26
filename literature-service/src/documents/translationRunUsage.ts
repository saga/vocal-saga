/**
 * Run 级 token 用量与模型调用观测账本。
 *
 * 从 translationAgent 抽出：翻译与审校各自累加，最终在 Run 终结或失败时一次性结清。
 * 账本按 runId 存在进程内，进程重启后归零。
 */
import { addTurnUsage, type TurnUsage } from '../agents/usage.ts';
// 每个 Run 的 token 消耗累计（费用口径）。初译与审校每次模型调用成功后累加，
// run.finished / run.failed 时随事件透出并清理。
export const runUsageTotals = new Map<string, TurnUsage | null>();

export interface RunModelCallMetrics {
  translationCalls: number;
  translationRetries: number;
  translationFailures: number;
  translationTimeouts: number;
  reviewCalls: number;
  reviewRetries: number;
  reviewFailures: number;
  reviewTimeouts: number;
  byStage: Record<string, { calls: number; retries: number; failures: number; timeouts: number; durationMs: number }>;
}

const runCallStats = new Map<string, RunModelCallMetrics>();
const runReviewAdaptiveState = new Map<string, { requestedSegments: number; missingSegments: number; failureCount: number }>();

/** 记录本轮审校片段的覆盖与失败情况，供同 Run 后续审校批次动态收紧窗口。 */
export function recordReviewAdaptiveOutcome(
  runId: string,
  input: { requestedSegments: number; missingSegments: number; failed?: boolean },
): void {
  if (!runId) return;
  const entry = runReviewAdaptiveState.get(runId) || { requestedSegments: 0, missingSegments: 0, failureCount: 0 };
  entry.requestedSegments += Math.max(0, input.requestedSegments);
  entry.missingSegments += Math.max(0, input.missingSegments);
  if (input.failed) entry.failureCount += 1;
  runReviewAdaptiveState.set(runId, entry);
}

/** 读取同 Run 历史审校的漏段率与失败次数。 */
export function getReviewAdaptiveFeedback(runId: string): { historicalMissingRate: number; historicalFailureCount: number } {
  const entry = runId ? runReviewAdaptiveState.get(runId) : undefined;
  if (!entry || entry.requestedSegments <= 0) return { historicalMissingRate: 0, historicalFailureCount: 0 };
  return {
    historicalMissingRate: entry.missingSegments / entry.requestedSegments,
    historicalFailureCount: entry.failureCount,
  };
}

function ensureCallMetrics(runId: string): RunModelCallMetrics {
  let entry = runCallStats.get(runId);
  if (!entry) {
    entry = {
      translationCalls: 0,
      translationRetries: 0,
      translationFailures: 0,
      translationTimeouts: 0,
      reviewCalls: 0,
      reviewRetries: 0,
      reviewFailures: 0,
      reviewTimeouts: 0,
      byStage: {},
    };
    runCallStats.set(runId, entry);
  }
  return entry;
}

/** 记录一次实际发起的模型调用（区分初译/审校、是否重试、是否失败/超时与耗时）。 */
export function recordRunModelCall(
  runId: string,
  input: {
    role: 'translation' | 'review';
    stage: string;
    retry?: boolean;
    failed?: boolean;
    timedOut?: boolean;
    durationMs?: number;
  },
): void {
  if (!runId) return;
  const metrics = ensureCallMetrics(runId);
  if (input.role === 'translation') {
    metrics.translationCalls += 1;
    if (input.retry) metrics.translationRetries += 1;
    if (input.failed) metrics.translationFailures += 1;
    if (input.timedOut) metrics.translationTimeouts += 1;
  } else {
    metrics.reviewCalls += 1;
    if (input.retry) metrics.reviewRetries += 1;
    if (input.failed) metrics.reviewFailures += 1;
    if (input.timedOut) metrics.reviewTimeouts += 1;
  }
  const stage = metrics.byStage[input.stage] || { calls: 0, retries: 0, failures: 0, timeouts: 0, durationMs: 0 };
  stage.calls += 1;
  if (input.retry) stage.retries += 1;
  if (input.failed) stage.failures += 1;
  if (input.timedOut) stage.timeouts += 1;
  if (Number.isFinite(input.durationMs)) stage.durationMs += Math.max(0, Number(input.durationMs));
  metrics.byStage[input.stage] = stage;
}

/** 取出并清除某 Run 的累计模型调用观测统计。 */
export function takeRunCallStats(runId: string): RunModelCallMetrics | null {
  const stats = runCallStats.get(runId) ?? null;
  runCallStats.delete(runId);
  runReviewAdaptiveState.delete(runId);
  return stats;
}

/** 累加某 Run 的 token 消耗。 */
export function addRunUsage(runId: string, usage: TurnUsage | null): void {
  if (!usage) return;
  runUsageTotals.set(runId, addTurnUsage(runUsageTotals.get(runId) ?? null, usage));
}

/** 取出并清除某 Run 的累计 token 消耗。 */
export function takeRunUsage(runId: string): TurnUsage | null {
  const usage = runUsageTotals.get(runId) ?? null;
  runUsageTotals.delete(runId);
  return usage;
}

/**
 * 无条件清空某 Run 的所有进程内遥测状态（幂等）。
 * 用于 executeRun 的 finally 兜底：取消、暂停、预处理提前返回、抛错等不经过 finalizeRunExecution 的分支
 * 也必须释放这些 Map 条目，避免长跑服务随 Run 数量持续累积内存。
 */
export function clearRunTelemetry(runId: string): void {
  runUsageTotals.delete(runId);
  runCallStats.delete(runId);
  runReviewAdaptiveState.delete(runId);
}
