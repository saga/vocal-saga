/**
 * 服务重启后的状态恢复。
 *
 * 进程被杀时可能留下：状态为 running 的片段、没有终态事件的 Run/Context Graph 记录，
 * 以及停在 awaiting_acceptance 或 context_memory_committed = 0 的最终化流程。
 * 这里把它们收敛到明确状态；对仍被本机其他存活进程持有（owner_pid + 心跳租约）的任务绝不干预，
 * 避免 CLI / 第二实例启动时把正在运行的服务器任务误杀。
 */
import { logWarn } from '../log.ts';
import { isoNow, parseJson } from './documentStoreUtils.ts';
import { type DocumentProjectStore } from './projectStore.ts';
import { evaluateLiteraryReviewAcceptance, readPersistedLiteraryReviewEvidence } from './translationReviewAcceptance.ts';
import { commitRunContextMemory } from './translationContextMemoryCommit.ts';
import { consolidateAcceptedRunNames } from './translationNameDecisions.ts';
import { ensureSchema } from './contextGraphSchema.ts';
import { isOwnedByOtherLiveProcess } from './runProcessOwnership.ts';

/**
 * 服务启动时恢复被中断的运行。
 * 将无人持有、非存活的 running 片段归一化为 pending，根据终态事件或缺失终态事件收敛 Run/Context Graph，
 * 并恢复所有 awaiting_acceptance 的最终化流程以及已终结但尚未提交 context memory 的 Run。
 */
export function recoverInterruptedRuns(store: DocumentProjectStore): void {
  const rows = store.catalogDb().prepare('SELECT project_id FROM document_projects WHERE archived = 0').all() as Array<{ project_id: string }>;
  for (const row of rows) {
    try {
      const db = store.openProjectDb(row.project_id);
      ensureSchema(db);
      db.exec('BEGIN IMMEDIATE');
      const now = isoNow();
      let recoveredTranslations = 0;
      let recoveredContextGraphs = 0;

      const runSegmentCounts = (runId: string): Record<string, number> => {
        const rows = db.prepare(
          'SELECT status, COUNT(*) AS count FROM run_segments WHERE run_id = ? GROUP BY status',
        ).all(runId) as Array<{ status: string; count: number }>;
        const counts = Object.fromEntries(rows.map((item) => [item.status, Number(item.count)]));
        return {
          total: rows.reduce((sum, item) => sum + Number(item.count), 0),
          ...counts,
        };
      };

      // 1) 活动中的 Run：先排除由另一个存活进程持有的任务，绝不改写他人正在执行的片段状态。
      const translationRuns = db.prepare(
        "SELECT run_id, owner_pid, heartbeat_at FROM translation_runs WHERE status IN ('running','queued')"
      ).all() as Array<{ run_id: string; owner_pid?: number | null; heartbeat_at?: string | null }>;
      for (const run of translationRuns) {
        if (isOwnedByOtherLiveProcess(run.owner_pid, run.heartbeat_at)) continue;
        const terminal = db.prepare(
          "SELECT event_type, payload_json, created_at FROM project_events WHERE run_id = ? AND event_type IN ('run.finished','run.failed','run.completed','run.partial','run.cancelled','run.paused','run.awaiting_acceptance') ORDER BY event_id DESC LIMIT 1"
        ).get(run.run_id) as { event_type: string; payload_json?: string; created_at?: string } | undefined;

        if (terminal) {
          const payload = parseJson<Record<string, any>>(terminal.payload_json, {});
          const reported = String(payload.status || '');
          const eventStatus = terminal.event_type === 'run.finished' ? reported : terminal.event_type.slice('run.'.length);
          const status = ['completed', 'failed', 'partial', 'cancelled', 'paused', 'awaiting_acceptance'].includes(eventStatus)
            ? eventStatus : 'failed';
          const error = status === 'completed' ? null
            : String(payload.error || '服务重启时根据已有终态事件恢复运行状态').slice(0, 2000);
          db.prepare(
            "UPDATE translation_runs SET status = ?, finished_at = COALESCE(finished_at, ?), error = ?, owner_pid = NULL WHERE run_id = ? AND status IN ('running','queued')"
          ).run(status, terminal.created_at || now, error, run.run_id);
          if (['failed', 'paused'].includes(status)) {
            db.prepare("UPDATE run_segments SET status = 'pending', updated_at = ? WHERE run_id = ? AND status = 'running'").run(now, run.run_id);
          }
          continue;
        }

        // 只对真正被本次恢复判定为中断的 Run 归一化它的 running 片段。
        db.prepare("UPDATE run_segments SET status = 'pending', updated_at = ? WHERE run_id = ? AND status = 'running'").run(now, run.run_id);
        const error = '服务重启中断了这次运行；可在 Agent 面板恢复或放弃';
        const changed = db.prepare(
          "UPDATE translation_runs SET status = 'failed', finished_at = COALESCE(finished_at, ?), error = ?, owner_pid = NULL WHERE run_id = ? AND status IN ('running','queued')"
        ).run(now, error, run.run_id);
        if (changed.changes > 0) {
          store.appendEvent(row.project_id, run.run_id, 'run.finished', {
            status: 'failed', error, recovery: 'service-restart',
            counts: runSegmentCounts(run.run_id),
          });
          recoveredTranslations++;
        }
      }

      // 迁移旧版本误留在 paused 的重启孤儿（同样尊重他人存活租约）。
      const legacyPausedRuns = db.prepare(
        "SELECT run_id, owner_pid, heartbeat_at FROM translation_runs WHERE status = 'paused' AND error = '服务重启后等待恢复'"
      ).all() as Array<{ run_id: string; owner_pid?: number | null; heartbeat_at?: string | null }>;
      for (const run of legacyPausedRuns) {
        if (isOwnedByOtherLiveProcess(run.owner_pid, run.heartbeat_at)) continue;
        const terminal = db.prepare(
          "SELECT 1 FROM project_events WHERE run_id = ? AND event_type IN ('run.finished','run.failed','run.completed','run.partial','run.cancelled','run.awaiting_acceptance') LIMIT 1"
        ).get(run.run_id);
        const error = '服务重启中断了这次运行；可在 Agent 面板恢复或放弃';
        db.prepare("UPDATE run_segments SET status = 'pending', updated_at = ? WHERE run_id = ? AND status = 'running'").run(now, run.run_id);
        db.prepare(
          "UPDATE translation_runs SET status = 'failed', finished_at = COALESCE(finished_at, ?), error = ? WHERE run_id = ? AND status = 'paused'"
        ).run(now, error, run.run_id);
        if (!terminal) {
          store.appendEvent(row.project_id, run.run_id, 'run.finished', {
            status: 'failed', error, recovery: 'legacy-restart-orphan',
            counts: runSegmentCounts(run.run_id),
          });
          recoveredTranslations++;
        }
      }
      // 旧终态行也要补：老恢复代码改了库里的状态却跳过终态事件，
      // 轨迹因此只剩阶段事件、永远收不了尾。
      const terminalTranslationRows = db.prepare(
        "SELECT r.run_id, r.status, r.error FROM translation_runs r " +
        "WHERE r.status IN ('failed','completed','partial','cancelled','awaiting_acceptance') " +
        "AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.run_id = r.run_id " +
        "AND e.event_type IN ('run.finished','run.failed','run.completed','run.partial','run.cancelled','run.awaiting_acceptance'))"
      ).all() as Array<{ run_id: string; status: string; error?: string | null }>;
      for (const run of terminalTranslationRows) {
        store.appendEvent(row.project_id, run.run_id, 'run.finished', {
          status: run.status,
          error: run.error || undefined,
          recovery: 'terminal-event-backfill',
          counts: runSegmentCounts(run.run_id),
        });
        recoveredTranslations++;
      }

      // 2) 预处理 Run 的中断恢复：跳过仍由其他存活进程执行的分析。
      const graphRuns = db.prepare(
        "SELECT run_id, owner_pid, heartbeat_at FROM context_graph_runs WHERE status IN ('running','queued')"
      ).all() as Array<{ run_id: string; owner_pid?: number | null; heartbeat_at?: string | null }>;
      for (const run of graphRuns) {
        if (isOwnedByOtherLiveProcess(run.owner_pid, run.heartbeat_at)) continue;
        const terminal = db.prepare(
          "SELECT event_type, payload_json, created_at FROM project_events WHERE run_id = ? AND event_type IN ('context-graph.completed','context-graph.failed') ORDER BY event_id DESC LIMIT 1"
        ).get(run.run_id) as { event_type: string; payload_json?: string; created_at?: string } | undefined;

        if (terminal?.event_type === 'context-graph.completed') {
          db.prepare(
            "UPDATE context_graph_runs SET status = 'completed', phase = 'completed', finished_at = COALESCE(finished_at, ?), error = NULL WHERE run_id = ? AND status IN ('running','queued')"
          ).run(terminal.created_at || now, run.run_id);
          continue;
        }
        if (terminal?.event_type === 'context-graph.failed') {
          const payload = parseJson<Record<string, any>>(terminal.payload_json, {});
          db.prepare(
            "UPDATE context_graph_runs SET status = 'failed', phase = 'failed', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, ?) WHERE run_id = ? AND status IN ('running','queued')"
          ).run(terminal.created_at || now, String(payload.error || '全书预处理已失败'), run.run_id);
          continue;
        }

        const error = '服务重启后分析中断；请重新运行 context-analyze';
        const changed = db.prepare(
          "UPDATE context_graph_runs SET status = 'failed', phase = 'failed', error = ?, finished_at = COALESCE(finished_at, ?), owner_pid = NULL WHERE run_id = ? AND status IN ('running','queued')"
        ).run(error, now, run.run_id);
        if (changed.changes > 0) {
          store.appendEvent(row.project_id, run.run_id, 'context-graph.failed', {
            error, recovery: 'service-restart', reason: 'process-interrupted',
          });
          recoveredContextGraphs++;
        }
      }

      const terminalGraphRows = db.prepare(
        "SELECT run_id, status, progress_json, error FROM context_graph_runs r " +
        "WHERE status IN ('completed','failed') " +
        "AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.run_id = r.run_id " +
        "AND e.event_type IN ('context-graph.completed','context-graph.failed'))"
      ).all() as Array<{ run_id: string; status: string; progress_json?: string; error?: string | null }>;
      for (const run of terminalGraphRows) {
        const progress = parseJson<Record<string, any>>(run.progress_json, {});
        if (run.status === 'completed') {
          store.appendEvent(row.project_id, run.run_id, 'context-graph.completed', {
            sampleCount: progress.sampleCount ?? 0,
            chapterCount: progress.chapterCount ?? 0,
            characterCount: progress.characterCount ?? 0,
            entityCount: progress.entityCount ?? 0,
            relationshipCount: progress.relationshipCount ?? 0,
            canonicalNameMappingCount: progress.canonicalNameMappingCount ?? 0,
            invalidEvidenceCount: progress.invalidEvidenceCount ?? 0,
            sourceLang: progress.sourceLang,
            targetLang: progress.targetLang,
            analysisVersion: progress.analysisVersion,
            recovery: 'terminal-event-backfill',
          });
        } else {
          store.appendEvent(row.project_id, run.run_id, 'context-graph.failed', {
            error: run.error || '全书预处理已失败（旧记录缺少终态事件）',
            recovery: 'terminal-event-backfill',
          });
        }
        recoveredContextGraphs++;
      }
      db.exec('COMMIT');

      // 3) 进程可能在 finishRun 落盘 awaiting_acceptance 之后、执行器提交记忆增量
      // 与采纳候选之前停掉。启动时把这步收尾补完；它幂等。
      const awaitingAcceptance = db.prepare(
        "SELECT run_id FROM translation_runs WHERE status = 'awaiting_acceptance' ORDER BY created_at, rowid"
      ).all() as Array<{ run_id: string }>;
      for (const pending of awaitingAcceptance) {
        try {
          store.recoverAwaitingAcceptanceRun(row.project_id, pending.run_id);
        } catch (recoveryError) {
          logWarn('document-projects', 'pending acceptance recovery failed · project=' + row.project_id +
            ' · run=' + pending.run_id + ' · ' +
            (recoveryError instanceof Error ? recoveryError.message : String(recoveryError)));
        }
      }

      // 4) 进程在自动采纳（completed/partial）之后、context memory 合并事务之前崩溃的场景：
      // 用 context_memory_committed = 0 精确找出漏收尾的 Run，调用与前台完全相同的事务补齐。
      const unsettledMemoryRuns = db.prepare(
        "SELECT run_id FROM translation_runs WHERE translation_mode = 'literary' " +
        "AND status IN ('completed','partial') AND COALESCE(context_memory_committed, 1) = 0"
      ).all() as Array<{ run_id: string }>;
      for (const pending of unsettledMemoryRuns) {
        commitRunContextMemory(store, row.project_id, pending.run_id);
      }

      if (recoveredTranslations || recoveredContextGraphs) {
        logWarn('document-projects', 'recovered interrupted runs · project=' + row.project_id +
          ' · translation=' + recoveredTranslations + ' · context-graph=' + recoveredContextGraphs);
      }
    } catch (error) {
      try { store.projectDbs.get(row.project_id)?.exec('ROLLBACK'); } catch { /* no active transaction */ }
      logWarn('document-projects', 'recovery check failed for ' + row.project_id + ': ' + (error instanceof Error ? error.message : String(error)));
    }
  }
}

/**
 * 服务重启后恢复处于 awaiting_acceptance 的 Run。
 * 顺序与前台 finalizeRunExecution 严格一致：先做门禁判定（未通过则转为 partial 解锁工作区，候选保留可手动采纳），
 * 再通过统一受保护事务 acceptCandidates 自动采纳，最后合并已采纳证据支撑的 context delta。
 */
export function recoverAwaitingAcceptanceRun(store: DocumentProjectStore, projectId: string, runId: string): void {
  const db = store.openProjectDb(projectId);
  const run = db.prepare(
    "SELECT source_revision_id, translation_mode, review_enabled, owner_pid, heartbeat_at FROM translation_runs WHERE run_id = ? AND status = 'awaiting_acceptance'"
  ).get(runId) as {
    source_revision_id?: string;
    translation_mode?: string;
    review_enabled?: number;
    owner_pid?: number | null;
    heartbeat_at?: string | null;
  } | undefined;
  if (!run) return;
  // 另一个存活进程正在做收尾时不要双跑最终化（acceptCandidates 有幂等保护，避免无谓并发写锁冲突）。
  if (isOwnedByOtherLiveProcess(run.owner_pid, run.heartbeat_at)) return;

  const translationMode = String(run.translation_mode || '');
  const reviewEnabled = Boolean(run.review_enabled);
  if (translationMode === 'literary' && reviewEnabled) {
    const eventRows = db.prepare(
      'SELECT event_type, payload_json FROM project_events WHERE run_id = ? ORDER BY event_id'
    ).all(runId) as Array<{ event_type: string; payload_json?: string | null }>;
    const events = eventRows.map((event) => ({
      type: event.event_type,
      payload: parseJson<Record<string, any>>(event.payload_json, {}),
    }));
    const persistedEvidence = readPersistedLiteraryReviewEvidence(db, runId);
    const readiness = evaluateLiteraryReviewAcceptance(events, {
      translationMode, reviewEnabled, ...persistedEvidence,
    });
    if (!readiness.allowed) {
      const alreadyRecorded = db.prepare(
        "SELECT 1 FROM project_events WHERE run_id = ? AND event_type = 'translations.auto-acceptance.skipped' LIMIT 1"
      ).get(runId);
      if (!alreadyRecorded) {
        store.appendEvent(projectId, runId, 'translations.auto-acceptance.skipped', {
          reason: 'literary-review-incomplete',
          blockedBatches: readiness.blockedBatches,
          candidateCount: Number(store.getRun(projectId, runId).counts?.candidate || 0),
          manualAcceptanceAvailable: true,
          recovery: 'service-restart-review-gate',
          message: '服务重启后重新检查文学审校记录；审校未完整通过，候选译文保留为 partial 状态（不自动采纳、不阻塞新建 Run），可手动采纳或继续恢复。',
        });
      }
      // 不永久滞留 awaiting_acceptance：转为 partial，解除新建 Run / 图谱审阅 / 来源版本更新阻塞。
      store.setRunStatus(
        projectId,
        runId,
        'partial',
        '部分文学审校未通过质量验收，候选译文已保留；可手动采纳、恢复续跑或创建新运行',
      );
      commitRunContextMemory(store, projectId, runId, run.source_revision_id);
      logWarn('document-projects', 'recovery transitioned unverified review run to partial · project=' + projectId +
        ' · run=' + runId + ' · blockedBatches=' + JSON.stringify(readiness.blockedBatches));
      return;
    }
  }

  // 先采纳候选（内部受保护事务检查原文版本、人工修订与更新采纳），再按已采纳证据合并长期记忆。
  const finished = store.acceptCandidates(projectId, runId);
  commitRunContextMemory(store, projectId, runId, run.source_revision_id);
  if (translationMode === 'literary' && ['completed', 'partial'].includes(String(finished.status))) {
    try {
      const runContext = store.getRunContext(projectId, runId);
      consolidateAcceptedRunNames(store, projectId, runId, runContext);
    } catch (consolidationError) {
      logWarn('document-projects', 'recovered name consolidation failed · run=' + runId + ' · ' +
        (consolidationError instanceof Error ? consolidationError.message : String(consolidationError)));
    }
  }
  store.appendEvent(projectId, runId, 'run.finalization.recovered', {
    status: finished.status,
    counts: finished.counts || {},
    recovery: 'service-restart-finalization',
  });
}
