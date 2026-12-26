/**
 * Run 上下文增量（context delta）并入长期 LiteraryMemory 的统一事务入口。
 *
 * 前台收尾（finalizeRunExecution）与服务重启恢复（recoverAwaitingAcceptanceRun /
 * recoverInterruptedRuns）必须共用同一份「只保留已采纳译文支撑的增量」过滤与合并逻辑。
 * 旧实现前台过滤已采纳证据、重启恢复不过滤，且重启恢复在采纳前合并，导致两条路径产出不同记忆。
 *
 * 幂等标记：translation_runs.context_memory_committed
 * - 新建 Run 时为 0；历史迁移行默认 1（不对老 Run  retroactive 补合并）；
 * - 每次最终化都执行一次本函数并在同一写事务内把标记置 1（包括 unchanged / skipped 分支）；
 * - 若进程在自动采纳之后、本事务提交之前崩溃，重启恢复会按标记 = 0 精确补跑这一同构事务。
 */
import type { DocumentProjectStore } from './projectStore.ts';
import { mergeTranslationContextDeltasIntoMemory, type ValidatedTranslationContextDelta } from './translationContextDelta.ts';

/**
 * 只允许被当前原文版本、当前 source_hash 且已采纳（accepted = 1）的译文支撑的增量进入长期记忆。
 * 波次内仍可使用原始已校验 delta；这里是项目级持久化的第二道门。
 */
export function retainAcceptedEvidenceDeltas(
  db: any,
  sourceRevisionId: string,
  deltas: ValidatedTranslationContextDelta[],
): ValidatedTranslationContextDelta[] {
  const acceptedRows = db.prepare(
    'SELECT tr.segment_id AS segmentId, tr.translation_text AS translation, s.text AS sourceText ' +
    'FROM translation_results tr JOIN source_segments s ' +
    'ON s.source_revision_id = tr.source_revision_id AND s.segment_id = tr.segment_id ' +
    'WHERE tr.source_revision_id = ? AND tr.accepted = 1 AND tr.source_hash = s.source_hash ' +
    'ORDER BY COALESCE(tr.accepted_at, tr.created_at) DESC, tr.created_at DESC, tr.rowid DESC'
  ).all(sourceRevisionId) as Array<{ segmentId: string; translation: string; sourceText: string }>;
  const accepted = new Map<string, { segmentId: string; translation: string; sourceText: string }>();
  for (const row of acceptedRows) {
    if (!accepted.has(row.segmentId)) accepted.set(row.segmentId, row);
  }
  const isAcceptedEvidence = (item: any) => {
    const row = accepted.get(String(item?.segmentId || ''));
    const quote = String(item?.sourceQuote || '').normalize('NFKC').trim();
    return !!row && quote.length > 0 &&
      String(row.sourceText || '').normalize('NFKC').includes(quote);
  };
  const hasAcceptedEvidence = (evidence: any[]) =>
    (Array.isArray(evidence) ? evidence : []).some(isAcceptedEvidence);
  const output = deltas.map((delta) => {
    const entityMentions = (delta.entityMentions || []).filter((mention: any) => {
      const row = accepted.get(String(mention.segmentId || ''));
      const targetSurface = String(mention.targetSurface || '').normalize('NFKC').trim();
      return !!row && isAcceptedEvidence(mention) && targetSurface.length > 0 &&
        row.translation.normalize('NFKC').includes(targetSurface);
    });
    const acceptedMentions = new Set(entityMentions.map((mention: any) => String(mention.entityRef || '')));
    const entityCandidates = (delta.entityCandidates || []).filter((candidate: any) =>
      hasAcceptedEvidence(candidate.evidence) &&
      (acceptedMentions.has(String(candidate.localId || '')) ||
        (Array.isArray(candidate.evidence) && candidate.evidence.some((item: any) => {
          const row = accepted.get(String(item?.segmentId || ''));
          return !!row && !!candidate.targetProposal &&
            row.translation.normalize('NFKC').includes(String(candidate.targetProposal).normalize('NFKC'));
        }))));
    return {
      ...delta,
      entityCandidates,
      entityMentions: entityMentions.filter((mention: any) =>
        entityCandidates.some((candidate: any) => String(candidate.localId) === String(mention.entityRef)) ||
        entityCandidates.some((candidate: any) => String(candidate.canonicalSource) === String(mention.entityRef))),
      relationshipDeltas: (delta.relationshipDeltas || []).filter((item: any) => hasAcceptedEvidence(item.evidence)),
      openQuestions: (delta.openQuestions || []).filter((item: any) => hasAcceptedEvidence(item.evidence)),
      conflicts: (delta.conflicts || []).filter((item: any) => hasAcceptedEvidence(item.evidence)),
    };
  });
  return output;
}

/**
 * 在单个 SQLite 写事务内把本轮 Run 已采纳证据支撑的 context delta 并入长期记忆，
 * 并写入 context_memory_committed = 1 作为可恢复检查点。
 * 必须在候选译文采纳（acceptCandidates）之后调用，保证 retainAcceptedEvidenceDeltas 能读到 accepted = 1。
 * 并入失败只写警告事件、不抛错（记忆是译文附属产物，绝不能把已完成的翻译变成失败 Run）。
 */
export function commitRunContextMemory(
  store: DocumentProjectStore,
  projectId: string,
  runId: string,
  expectedSourceRevisionId?: string,
): void {
  try {
    const db = store.getProjectContext(projectId).db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const runRow = db.prepare('SELECT status, translation_mode, source_revision_id FROM translation_runs WHERE run_id = ?').get(runId) as {
        status?: string; translation_mode?: string; source_revision_id?: string;
      } | undefined;
      const markCommitted = () => {
        db.prepare('UPDATE translation_runs SET context_memory_committed = 1 WHERE run_id = ?').run(runId);
      };
      if (!runRow) {
        markCommitted();
        db.exec('COMMIT');
        return;
      }
      const lockedRunStatus = String(runRow.status || '');
      const currentSourceRevisionId = String(
        (db.prepare("SELECT value FROM project_meta WHERE key = 'current_source_revision_id'").get() as { value?: string } | undefined)?.value || '',
      );
      if (runRow.translation_mode !== 'literary') {
        markCommitted();
      } else if (expectedSourceRevisionId && runRow.source_revision_id !== expectedSourceRevisionId) {
        markCommitted();
        store.appendEvent(projectId, runId, 'translation.context-memory.skipped', {
          reason: 'run-source-revision-mismatch',
          runSourceRevisionId: runRow.source_revision_id,
          expectedSourceRevisionId,
        });
      } else if (!['completed', 'partial'].includes(lockedRunStatus)) {
        // 非成功终态（例如审校门禁拒绝自动采纳或任务被取消）不往长期记忆写入未确认候选的增量。
        markCommitted();
        store.appendEvent(projectId, runId, 'translation.context-memory.skipped', {
          reason: 'run-not-successfully-finalized',
          runStatus: lockedRunStatus,
        });
      } else if (currentSourceRevisionId !== runRow.source_revision_id) {
        markCommitted();
        store.appendEvent(projectId, runId, 'translation.context-memory.skipped', {
          reason: 'source-revision-changed',
          runSourceRevisionId: runRow.source_revision_id,
          currentSourceRevisionId,
          retainedInRunLedger: true,
        });
      } else {
        const rawRunDeltas = store.listTranslationContextDeltas(projectId, runId)
          .map((item: any) => item.delta as ValidatedTranslationContextDelta);
        const runDeltas = retainAcceptedEvidenceDeltas(db, runRow.source_revision_id!, rawRunDeltas);
        const currentMemory = store.getCurrentLiteraryMemory(projectId);
        const merged = mergeTranslationContextDeltasIntoMemory(currentMemory.memory, runDeltas);
        if (merged.changed) {
          const saved = store.saveLiteraryMemory(projectId, merged.memory);
          store.appendEvent(projectId, runId, 'translation.context-memory.persisted', {
            memoryRevisionId: saved.memoryRevisionId,
            fingerprint: saved.fingerprint,
            sourceRevisionId: runRow.source_revision_id,
            deltaBatchCount: runDeltas.length,
            ...merged.summary,
            statusPolicy: 'validated model-default records are active; user decisions are never overwritten; target confidence remains evidence-scoped',
          });
        } else {
          store.appendEvent(projectId, runId, 'translation.context-memory.unchanged', {
            memoryRevisionId: currentMemory.memoryRevisionId || null,
            fingerprint: currentMemory.fingerprint || null,
            deltaBatchCount: runDeltas.length,
            reason: 'no-new-candidates-or-context-changes',
          });
        }
        markCommitted();
      }
      db.exec('COMMIT');
    } catch (transactionError) {
      try { db.exec('ROLLBACK'); } catch { /* transaction may already have rolled back */ }
      throw transactionError;
    }
  } catch (memoryError) {
    // 上下文记忆只是翻译交付的补充，并入失败保留 context_memory_committed = 0 供下次启动恢复重试。
    // 同时写一条 stage.warning 便于现场定位，但不把已完成的翻译改成失败 Run。
    try {
      store.appendEvent(projectId, runId, 'stage.warning', {
        stage: 'context-memory',
        warning: '译文已保存，但本轮人物/上下文候选未能并入项目记忆（重启时会自动重试）：' +
          (memoryError instanceof Error ? memoryError.message : String(memoryError)),
      });
    } catch { /* 连告警事件也写不进库时不再抛出 */ }
  }
}
