export interface LiteraryReviewAcceptanceOptions {
  translationMode: string;
  reviewEnabled: boolean;
  /** Candidate rows read from SQLite, not inferred from the event log. */
  candidateSegmentIds: readonly string[];
  /** Candidate rows whose persisted result record is missing or inconsistent. */
  candidateIntegrityErrors: readonly string[];
  /** Pending must-fix findings attached to persisted candidates. */
  unresolvedMustFixSegmentIds: readonly string[];
}

export interface LiteraryReviewAcceptanceDecision {
  allowed: boolean;
  blockedBatches: Array<{ batchIndex: number; reason: string }>;
}

export interface PersistedLiteraryReviewEvidence {
  candidateSegmentIds: string[];
  candidateIntegrityErrors: string[];
  unresolvedMustFixSegmentIds: string[];
}

/**
 * Read the authoritative candidate state and outstanding must-fix findings from SQLite.
 * The event log describes orchestration; it must never be treated as proof that no candidate
 * exists, because a crash can happen between the candidate transaction and event append.
 */
export function readPersistedLiteraryReviewEvidence(
  db: { prepare: (sql: string) => { all: (...args: any[]) => any[] } },
  runId: string,
): PersistedLiteraryReviewEvidence {
  const rows = db.prepare(
    'SELECT rs.segment_id, rs.candidate_result_id, rs.source_hash, ' +
    'tr.result_id AS persisted_result_id, tr.run_id AS result_run_id, tr.segment_id AS result_segment_id, tr.accepted, ' +
    'tr.translation_text, tr.source_hash AS result_source_hash ' +
    'FROM run_segments rs LEFT JOIN translation_results tr ' +
    'ON tr.result_id = rs.candidate_result_id AND tr.run_id = rs.run_id ' +
    "WHERE rs.run_id = ? AND rs.status = 'candidate' ORDER BY rs.rowid",
  ).all(runId) as Array<{
    segment_id: string;
    candidate_result_id?: string | null;
    source_hash?: string | null;
    persisted_result_id?: string | null;
    result_run_id?: string | null;
    result_segment_id?: string | null;
    accepted?: number | null;
    translation_text?: string | null;
    result_source_hash?: string | null;
  }>;
  const candidateSegmentIds = rows.map((row) => String(row.segment_id));
  const candidateIntegrityErrors = rows.flatMap((row) => {
    if (!row.candidate_result_id || !row.persisted_result_id) return [String(row.segment_id) + ':candidate-result-missing'];
    if (row.result_run_id !== runId) return [String(row.segment_id) + ':candidate-run-mismatch'];
    if (row.result_segment_id !== row.segment_id) return [String(row.segment_id) + ':candidate-segment-mismatch'];
    if (Number(row.accepted) !== 0) return [String(row.segment_id) + ':candidate-already-accepted'];
    if (typeof row.translation_text !== 'string' || !row.translation_text.trim()) return [String(row.segment_id) + ':candidate-text-missing'];
    if (!row.source_hash || row.result_source_hash !== row.source_hash) return [String(row.segment_id) + ':candidate-source-hash-mismatch'];
    return [];
  });
  const unresolvedRows = candidateSegmentIds.length
    ? db.prepare(
        "SELECT DISTINCT rf.segment_id FROM review_findings rf " +
        "JOIN run_segments rs ON rs.run_id = rf.run_id AND rs.segment_id = rf.segment_id " +
        "WHERE rf.run_id = ? AND rs.status = 'candidate' " +
        "AND rf.priority = 'must_fix' AND rf.status = 'pending' ORDER BY rf.segment_id",
      ).all(runId) as Array<{ segment_id: string }>
    : [];
  return {
    candidateSegmentIds,
    candidateIntegrityErrors,
    unresolvedMustFixSegmentIds: unresolvedRows.map((row) => String(row.segment_id)),
  };
}

/**
 * Literary auto-acceptance is allowed only when every persisted candidate is tied to
 * exactly one started/translated batch and that batch has complete, explicit review evidence.
 * Any disagreement between SQLite and project_events fails closed.
 */
export function evaluateLiteraryReviewAcceptance(
  events: readonly any[],
  options: LiteraryReviewAcceptanceOptions,
): LiteraryReviewAcceptanceDecision {
  if (options.translationMode !== 'literary' || !options.reviewEnabled) {
    return { allowed: true, blockedBatches: [] };
  }

  const blockedBatches: Array<{ batchIndex: number; reason: string }> = [];
  const addBlocked = (batchIndex: number, reason: string) => {
    if (!blockedBatches.some((item) => item.batchIndex === batchIndex && item.reason === reason)) {
      blockedBatches.push({ batchIndex, reason });
    }
  };
  for (const issue of options.candidateIntegrityErrors) {
    addBlocked(0, 'candidate-integrity-failed:' + issue);
  }
  for (const segmentId of options.unresolvedMustFixSegmentIds) {
    addBlocked(0, 'database-unresolved-must-fix:' + segmentId);
  }

  const startedSegments = new Map<string, number[]>();
  const translationEvents = new Map<number, Record<string, any>>();
  const completionEvents = new Map<number, Record<string, any>>();
  const eventCandidateIds = new Set<string>();
  const observedCandidateBatchIndexes = new Set<number>();

  for (const event of events) {
    const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
    const batchIndex = Number(payload.batchIndex);
    if (!Number.isSafeInteger(batchIndex) || batchIndex < 1) continue;
    if (event.type === 'batch.started') {
      for (const segmentId of Array.isArray(payload.segmentIds) ? payload.segmentIds : []) {
        if (typeof segmentId !== 'string' || !segmentId) continue;
        const owners = startedSegments.get(segmentId) || [];
        owners.push(batchIndex);
        startedSegments.set(segmentId, owners);
      }
    } else if (event.type === 'batch.translation.completed') {
      translationEvents.set(batchIndex, payload);
      if (Number(payload.candidateCount || 0) > 0) observedCandidateBatchIndexes.add(batchIndex);
      for (const segmentId of Array.isArray(payload.candidateSegmentIds) ? payload.candidateSegmentIds : []) {
        if (typeof segmentId === 'string' && segmentId) eventCandidateIds.add(segmentId);
      }
    } else if (event.type === 'batch.completed') {
      completionEvents.set(batchIndex, payload);
      if (Number(payload.candidateCount || 0) > 0) observedCandidateBatchIndexes.add(batchIndex);
    }
  }

  const actualCandidates = Array.from(new Set(options.candidateSegmentIds));
  const actualCandidateSet = new Set(actualCandidates);

  // A persisted candidate with no corresponding event evidence is the important crash window:
  // do not infer "no review required" from an empty or truncated event log.
  if (actualCandidates.length > 0 && eventCandidateIds.size === 0) {
    addBlocked(0, 'candidate-review-evidence-missing');
  }
  for (const segmentId of actualCandidates) {
    const owners = startedSegments.get(segmentId) || [];
    if (owners.length !== 1) {
      addBlocked(0, owners.length ? 'candidate-batch-membership-ambiguous:' + segmentId
        : 'candidate-batch-start-evidence-missing:' + segmentId);
      continue;
    }
    const batchIndex = owners[0]!;
    const translation = translationEvents.get(batchIndex);
    if (!translation) {
      addBlocked(batchIndex, 'candidate-translation-event-missing');
      continue;
    }
    const batchCandidateIds = Array.isArray(translation.candidateSegmentIds)
      ? translation.candidateSegmentIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    if (!batchCandidateIds.includes(segmentId)) {
      addBlocked(batchIndex, 'candidate-translation-membership-missing:' + segmentId);
    }
    if (translation.reviewScheduled !== true) {
      addBlocked(batchIndex, 'literary-review-not-scheduled');
    }
    if (!batchCandidateIds.length || Number(translation.candidateCount) !== batchCandidateIds.length) {
      addBlocked(batchIndex, 'candidate-translation-count-mismatch');
    }
  }

  for (const segmentId of eventCandidateIds) {
    if (!actualCandidateSet.has(segmentId)) {
      const owners = startedSegments.get(segmentId) || [];
      addBlocked(owners.length === 1 ? owners[0]! : 0, 'event-candidate-not-persisted:' + segmentId);
    }
  }

  for (const batchIndex of observedCandidateBatchIndexes) {
    const translation = translationEvents.get(batchIndex);
    const payload = completionEvents.get(batchIndex);
    const candidateIds = Array.isArray(translation?.candidateSegmentIds)
      ? translation.candidateSegmentIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    if (!translation || translation.reviewScheduled !== true) {
      addBlocked(batchIndex, 'review-schedule-event-missing');
      continue;
    }
    if (!payload) {
      addBlocked(batchIndex, 'review-completion-event-missing');
      continue;
    }
    if (Number(payload.candidateCount || 0) !== candidateIds.length ||
        candidateIds.some((id) => !actualCandidateSet.has(id))) {
      addBlocked(batchIndex, 'batch-candidate-count-or-membership-mismatch');
    }
    const status = typeof payload.reviewStatus === 'string' ? payload.reviewStatus : '';
    if (payload.reviewCompleted !== true) addBlocked(batchIndex, 'review-not-completed');
    if (status !== 'completed') addBlocked(batchIndex, status || 'review-status-missing');
    if (payload.reviewDisposition !== 'reviewed') addBlocked(batchIndex, 'review-disposition-not-accepted');
    if (payload.qualityAccepted !== true) addBlocked(batchIndex, 'quality-not-accepted');
    if (Number(payload.unresolvedMustFixCount || 0) !== 0 ||
        (Array.isArray(payload.unresolvedMustFixIds) && payload.unresolvedMustFixIds.length > 0)) {
      addBlocked(batchIndex, 'review-reports-unresolved-must-fix');
    }
    const reviewMissingIds = Array.isArray(payload.reviewMissingIds) ? payload.reviewMissingIds : [];
    if (reviewMissingIds.length > 0) {
      addBlocked(batchIndex, 'review-reports-missing-segments:' + reviewMissingIds.length);
    }

    if (!Array.isArray(payload.reviewStages) || payload.reviewStages.length === 0) {
      addBlocked(batchIndex, 'review-stage-evidence-missing');
    } else {
      for (const stage of payload.reviewStages) {
        if (!stage || stage.status !== 'completed') {
          addBlocked(batchIndex, 'review-stage-not-completed:' + String(stage?.task || 'unknown'));
          continue;
        }
        const reviewedStageIds = Array.isArray(stage.reviewedIds)
          ? stage.reviewedIds.filter((id: unknown): id is string => typeof id === 'string')
          : [];
        const reviewedStageSet = new Set(reviewedStageIds);
        if (Number(stage.reviewedCount) !== candidateIds.length ||
            reviewedStageIds.length !== candidateIds.length ||
            reviewedStageSet.size !== candidateIds.length ||
            candidateIds.some((id) => !reviewedStageSet.has(id)) ||
            reviewedStageIds.some((id) => !actualCandidateSet.has(id))) {
          addBlocked(batchIndex, 'review-stage-coverage-mismatch:' + String(stage.task || 'unknown'));
        }
        const missingStageIds = Array.isArray(stage.missingIds) ? stage.missingIds : [];
        if (missingStageIds.length > 0) {
          addBlocked(batchIndex, 'review-stage-reports-missing-segments:' + String(stage.task || 'unknown'));
        }
      }
    }
  }

  // If events describe candidate-producing batches but the database has no candidates, or
  // vice versa, the persisted record and event ledger have diverged. Never auto-accept.
  const eventCandidateCount = Array.from(translationEvents.values())
    .reduce((sum, payload) => sum + Math.max(0, Number(payload.candidateCount || 0)), 0);
  if (eventCandidateCount !== actualCandidates.length) {
    addBlocked(0, 'database-event-candidate-count-mismatch');
  }

  blockedBatches.sort((a, b) => a.batchIndex - b.batchIndex || a.reason.localeCompare(b.reason));
  return { allowed: blockedBatches.length === 0, blockedBatches };
}
