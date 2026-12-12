import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

const testDataDir = mkdtempSync(path.join(os.tmpdir(), 'vocal-saga-run-recovery-'));
process.env.LOCAL_AGENT_DATA_DIR = testDataDir;
process.env.LOCAL_AGENT_DATABASE = path.join(testDataDir, 'service.sqlite');

const { getDocumentProjectStore, DocumentProjectStore } = await import('../src/documents/projectStore.ts');
const { getContextGraphStatus } = await import('../src/documents/contextGraph.ts');

test('startup recovery marks orphaned runs failed and appends terminal events atomically', () => {
  const store = getDocumentProjectStore();
  const project = store.createProject({
    title: 'Run recovery regression',
    format: 'txt',
    sourceFileName: 'run-recovery.txt',
    prompt: { translationMode: 'literary', literaryReview: true },
    segments: [
      { id: 's1', text: 'Alice entered the room.', kind: 'paragraph', contextPath: 'Chapter 1' },
      { id: 's2', text: 'She closed the door.', kind: 'paragraph', contextPath: 'Chapter 1' },
      { id: 's3', text: 'The hall was silent.', kind: 'paragraph', contextPath: 'Chapter 1' },
      { id: 's4', text: 'A clock struck midnight.', kind: 'paragraph', contextPath: 'Chapter 1' },
    ],
  });

  // Initialize the Context Graph schema before simulating a process that died mid-analysis.
  getContextGraphStatus(project.projectId);
  const { db, currentSourceRevisionId } = store.getProjectContext(project.projectId);
  const graphRunId = '621e724b-2e31-4925-9b0e-01f7a8378dd0';
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  // This is the original bug shape: the old service already wrote failed to the DB but never
  // appended the matching failed event, so a restart-only running-row scan cannot repair it.
  db.prepare(
    'INSERT INTO context_graph_runs(run_id, source_revision_id, status, phase, progress_json, started_at, finished_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(graphRunId, currentSourceRevisionId, 'failed', 'failed', JSON.stringify({}), startedAt, new Date().toISOString(),
    '服务重启后分析中断；请重新运行 context-analyze');
  store.appendEvent(project.projectId, graphRunId, 'context-graph.phase', { phase: 'model-analysis' });

  const activeGraphRunId = '621e724b-2e31-4925-9b0e-01f7a8378dd1';
  db.prepare(
    'INSERT INTO context_graph_runs(run_id, source_revision_id, status, phase, progress_json, started_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(activeGraphRunId, currentSourceRevisionId, 'running', 'model-analysis', JSON.stringify({}), startedAt);
  store.appendEvent(project.projectId, activeGraphRunId, 'context-graph.phase', { phase: 'model-analysis' });

  const legacyTranslationRun = store.createRun(project.projectId, { scope: { type: 'all' } });
  db.prepare("UPDATE translation_runs SET status = 'failed', finished_at = ?, error = ? WHERE run_id = ?")
    .run(new Date().toISOString(), '服务重启中断了这次运行；可在 Agent 面板恢复或放弃', legacyTranslationRun.runId);
  store.appendEvent(project.projectId, legacyTranslationRun.runId, 'batch.started', { batchIndex: 1 });

  const legacyPausedRun = store.createRun(project.projectId, { scope: { type: 'all' } });
  db.prepare("UPDATE translation_runs SET status = 'paused', error = ? WHERE run_id = ?")
    .run('服务重启后等待恢复', legacyPausedRun.runId);
  store.appendEvent(project.projectId, legacyPausedRun.runId, 'run.paused', { error: '服务重启后等待恢复' });

  const translationRun = store.createRun(project.projectId, { scope: { type: 'all' } });
  db.prepare("UPDATE translation_runs SET status = 'running' WHERE run_id = ?").run(translationRun.runId);
  db.prepare("UPDATE run_segments SET status = 'candidate' WHERE run_id = ? AND segment_id = 's1'").run(translationRun.runId);
  db.prepare("UPDATE run_segments SET status = 'running' WHERE run_id = ? AND segment_id = 's2'").run(translationRun.runId);
  db.prepare("UPDATE run_segments SET status = 'failed', error = 'simulated failure' WHERE run_id = ? AND segment_id = 's3'").run(translationRun.runId);
  store.appendEvent(project.projectId, translationRun.runId, 'batch.started', { batchIndex: 1 });

  // A second store instance simulates the next service process opening the same project catalog.
  const restartedStore = new DocumentProjectStore(store.rootDir);
  restartedStore.initialize();

  const graphRow = db.prepare('SELECT status, phase, finished_at, error FROM context_graph_runs WHERE run_id = ?').get(graphRunId);
  assert.equal(graphRow.status, 'failed');
  assert.equal(graphRow.phase, 'failed');
  assert.ok(graphRow.finished_at);
  assert.match(graphRow.error, /服务重启/);

  const graphEvents = restartedStore.getEvents(project.projectId, graphRunId, 0, 100);
  assert.ok(graphEvents.some((event) => event.type === 'context-graph.phase'));
  assert.ok(graphEvents.some((event) =>
    event.type === 'context-graph.failed' && event.payload.recovery === 'terminal-event-backfill',
  ));

  const activeGraphRow = db.prepare('SELECT status, phase, finished_at, error FROM context_graph_runs WHERE run_id = ?').get(activeGraphRunId);
  assert.equal(activeGraphRow.status, 'failed');
  assert.equal(activeGraphRow.phase, 'failed');
  assert.ok(activeGraphRow.finished_at);
  const activeGraphEvents = restartedStore.getEvents(project.projectId, activeGraphRunId, 0, 100);
  assert.ok(activeGraphEvents.some((event) =>
    event.type === 'context-graph.failed' && event.payload.recovery === 'service-restart',
  ));

  const legacyTranslationRow = db.prepare('SELECT status, finished_at FROM translation_runs WHERE run_id = ?').get(legacyTranslationRun.runId);
  assert.equal(legacyTranslationRow.status, 'failed');
  assert.ok(legacyTranslationRow.finished_at);
  const legacyTranslationEvents = restartedStore.getEvents(project.projectId, legacyTranslationRun.runId, 0, 100);
  const legacyBackfillEvent = legacyTranslationEvents.find((event) =>
    event.type === 'run.finished' && event.payload.status === 'failed' && event.payload.recovery === 'terminal-event-backfill',
  );
  assert.ok(legacyBackfillEvent);
  assert.deepEqual(legacyBackfillEvent.payload.counts, { total: 4, pending: 4 },
    'legacy terminal-event backfill must calculate real run-segment counts');

  const legacyPausedRow = db.prepare('SELECT status, error, finished_at FROM translation_runs WHERE run_id = ?').get(legacyPausedRun.runId);
  assert.equal(legacyPausedRow.status, 'failed');
  assert.ok(legacyPausedRow.finished_at);
  const legacyPausedEvents = restartedStore.getEvents(project.projectId, legacyPausedRun.runId, 0, 100);
  assert.ok(legacyPausedEvents.some((event) =>
    event.type === 'run.finished' && event.payload.status === 'failed' && event.payload.recovery === 'legacy-restart-orphan',
  ));

  const translationRow = db.prepare('SELECT status, finished_at, error FROM translation_runs WHERE run_id = ?').get(translationRun.runId);
  assert.equal(translationRow.status, 'failed');
  assert.ok(translationRow.finished_at);
  const translationEvents = restartedStore.getEvents(project.projectId, translationRun.runId, 0, 100);
  const recoveredTranslationEvent = translationEvents.find((event) =>
    event.type === 'run.finished' && event.payload.status === 'failed' && event.payload.recovery === 'service-restart',
  );
  assert.ok(recoveredTranslationEvent);
  assert.deepEqual(recoveredTranslationEvent.payload.counts, {
    total: 4, candidate: 1, pending: 2, failed: 1,
  }, 'recovery event must report real persisted counts after running segments become pending');

  const normalizedSegments = db.prepare(
    'SELECT segment_id, status FROM run_segments WHERE run_id = ? ORDER BY segment_id',
  ).all(translationRun.runId).map((row) => ({
    segment_id: row.segment_id,
    status: row.status,
  }));
  assert.deepEqual(normalizedSegments, [
    { segment_id: 's1', status: 'candidate' },
    { segment_id: 's2', status: 'pending' },
    { segment_id: 's3', status: 'failed' },
    { segment_id: 's4', status: 'pending' },
  ]);
  // Restart finalization must not bypass a literary review that timed out or remained partial.
  const blockedReviewRun = restartedStore.createRun(project.projectId, { scope: { type: 'ids', ids: ['s1'] } });
  assert.equal(blockedReviewRun.reviewEnabled, true);
  assert.equal(restartedStore.saveCandidates(project.projectId, blockedReviewRun.runId, [
    { segmentId: 's1', text: '候选译文：审校尚未通过。' },
  ]), true);
  restartedStore.appendEvent(project.projectId, blockedReviewRun.runId, 'batch.started', {
    batchIndex: 1, segmentIds: ['s1'],
  });
  restartedStore.appendEvent(project.projectId, blockedReviewRun.runId, 'batch.translation.completed', {
    batchIndex: 1, candidateCount: 1, candidateSegmentIds: ['s1'], reviewScheduled: true,
  });
  restartedStore.appendEvent(project.projectId, blockedReviewRun.runId, 'batch.completed', {
    batchIndex: 1, candidateCount: 1, reviewCompleted: false,
    reviewStatus: 'timeout', reviewDisposition: 'needs_review', qualityAccepted: false,
  });
  db.prepare("UPDATE translation_runs SET status = 'awaiting_acceptance', finished_at = ? WHERE run_id = ?")
    .run(new Date().toISOString(), blockedReviewRun.runId);

  const reviewGateRestart = new DocumentProjectStore(store.rootDir);
  reviewGateRestart.initialize();
  const blockedRecovered = reviewGateRestart.getRun(project.projectId, blockedReviewRun.runId);
  assert.equal(blockedRecovered.status, 'awaiting_acceptance');
  assert.equal(blockedRecovered.counts.candidate, 1,
    'a candidate whose literary review timed out must remain available, not be auto-accepted');
  assert.equal(blockedRecovered.automaticAcceptanceBlocked, true);
  assert.ok(reviewGateRestart.getEvents(project.projectId, blockedReviewRun.runId, 0, 100).some((event) =>
    event.type === 'translations.auto-acceptance.skipped' &&
    event.payload.recovery === 'service-restart-review-gate',
  ));

  // A later run with explicit successful review evidence may still be finalized automatically.
  reviewGateRestart.acceptCandidates(project.projectId, blockedReviewRun.runId);
  const passedReviewRun = reviewGateRestart.createRun(project.projectId, { scope: { type: 'ids', ids: ['s2'] } });
  assert.equal(reviewGateRestart.saveCandidates(project.projectId, passedReviewRun.runId, [
    { segmentId: 's2', text: '候选译文：审校完整通过。' },
  ]), true);
  reviewGateRestart.appendEvent(project.projectId, passedReviewRun.runId, 'batch.started', {
    batchIndex: 1, segmentIds: ['s2'],
  });
  reviewGateRestart.appendEvent(project.projectId, passedReviewRun.runId, 'batch.translation.completed', {
    batchIndex: 1, candidateCount: 1, candidateSegmentIds: ['s2'], reviewScheduled: true,
  });
  reviewGateRestart.appendEvent(project.projectId, passedReviewRun.runId, 'batch.completed', {
    batchIndex: 1, candidateCount: 1, reviewCompleted: true,
    reviewStatus: 'completed', reviewDisposition: 'reviewed', qualityAccepted: true,
    unresolvedMustFixCount: 0, unresolvedMustFixIds: [], reviewMissingIds: [],
    reviewStages: [{ task: 'accuracyReview', status: 'completed', reviewedCount: 1, reviewedIds: ['s2'], missingIds: [] }],
  });
  db.prepare("UPDATE translation_runs SET status = 'awaiting_acceptance', finished_at = ? WHERE run_id = ?")
    .run(new Date().toISOString(), passedReviewRun.runId);
  const successfulReviewRestart = new DocumentProjectStore(store.rootDir);
  successfulReviewRestart.initialize();
  const acceptedAfterRestart = successfulReviewRestart.getRun(project.projectId, passedReviewRun.runId);
  assert.equal(Number(acceptedAfterRestart.counts.candidate || 0), 0);
  assert.equal(Number(acceptedAfterRestart.counts.accepted || 0), 1);
  assert.equal(acceptedAfterRestart.automaticAcceptanceBlocked, false);

  // A candidate transaction can survive even when every subsequent project event is missing.
  // Recovery must consult SQLite rather than interpreting an empty event history as success.
  const noEventsRun = successfulReviewRestart.createRun(project.projectId, { scope: { type: 'ids', ids: ['s3'] } });
  assert.equal(successfulReviewRestart.saveCandidates(project.projectId, noEventsRun.runId, [
    { segmentId: 's3', text: '候选译文：审校事件全部缺失。' },
  ]), true);
  db.prepare("UPDATE translation_runs SET status = 'awaiting_acceptance', finished_at = ? WHERE run_id = ?")
    .run(new Date().toISOString(), noEventsRun.runId);
  const noEventsRestart = new DocumentProjectStore(store.rootDir);
  noEventsRestart.initialize();
  const noEventsRecovered = noEventsRestart.getRun(project.projectId, noEventsRun.runId);
  assert.equal(noEventsRecovered.status, 'awaiting_acceptance');
  assert.equal(Number(noEventsRecovered.counts.candidate || 0), 1);
  assert.equal(noEventsRecovered.automaticAcceptanceBlocked, true);
  assert.ok(noEventsRestart.getEvents(project.projectId, noEventsRun.runId, 0, 100).some((event) =>
    event.type === 'translations.auto-acceptance.skipped',
  ));
  noEventsRestart.acceptCandidates(project.projectId, noEventsRun.runId);

  // Even forged/contradictory "passed" events cannot override a pending must-fix finding in SQLite.
  const pendingFindingRun = noEventsRestart.createRun(project.projectId, { scope: { type: 'ids', ids: ['s4'] } });
  assert.equal(noEventsRestart.saveCandidates(project.projectId, pendingFindingRun.runId, [
    { segmentId: 's4', text: '候选译文：数据库仍有未解决问题。' },
  ]), true);
  assert.equal(noEventsRestart.saveFindings(project.projectId, pendingFindingRun.runId, [{
    segmentId: 's4',
    finding: {
      category: 'accuracy', priority: 'must_fix',
      sourceExcerpt: 'source evidence', draftExcerpt: 'draft evidence',
      reason: '未解决的准确性问题', suggestion: '修正该问题',
    },
  }]), true);
  noEventsRestart.appendEvent(project.projectId, pendingFindingRun.runId, 'batch.started', {
    batchIndex: 1, segmentIds: ['s4'],
  });
  noEventsRestart.appendEvent(project.projectId, pendingFindingRun.runId, 'batch.translation.completed', {
    batchIndex: 1, candidateCount: 1, candidateSegmentIds: ['s4'], reviewScheduled: true,
  });
  noEventsRestart.appendEvent(project.projectId, pendingFindingRun.runId, 'batch.completed', {
    batchIndex: 1, candidateCount: 1, reviewCompleted: true,
    reviewStatus: 'completed', reviewDisposition: 'reviewed', qualityAccepted: true,
    unresolvedMustFixCount: 0, unresolvedMustFixIds: [], reviewMissingIds: [],
    reviewStages: [{ task: 'accuracyReview', status: 'completed', reviewedCount: 1, reviewedIds: ['s4'], missingIds: [] }],
  });
  db.prepare("UPDATE translation_runs SET status = 'awaiting_acceptance', finished_at = ? WHERE run_id = ?")
    .run(new Date().toISOString(), pendingFindingRun.runId);
  const pendingFindingRestart = new DocumentProjectStore(store.rootDir);
  pendingFindingRestart.initialize();
  const pendingFindingRecovered = pendingFindingRestart.getRun(project.projectId, pendingFindingRun.runId);
  assert.equal(pendingFindingRecovered.status, 'awaiting_acceptance');
  assert.equal(Number(pendingFindingRecovered.counts.candidate || 0), 1);
  assert.equal(pendingFindingRecovered.automaticAcceptanceBlocked, true);
  assert.ok(pendingFindingRestart.getEvents(project.projectId, pendingFindingRun.runId, 0, 100).some((event) =>
    event.type === 'translations.auto-acceptance.skipped',
  ));
  pendingFindingRestart.acceptCandidates(project.projectId, pendingFindingRun.runId);

  // A candidate pointer can be damaged while its result row still exists. The review
  // events must not make the orphaned candidate eligible for automatic acceptance.
  const corruptCandidateRun = pendingFindingRestart.createRun(project.projectId, { scope: { type: 'ids', ids: ['s4'] } });
  assert.equal(pendingFindingRestart.saveCandidates(project.projectId, corruptCandidateRun.runId, [
    { segmentId: 's4', text: '候选译文：候选结果关联已损坏。' },
  ]), true);
  db.prepare('UPDATE run_segments SET candidate_result_id = NULL WHERE run_id = ? AND segment_id = ?')
    .run(corruptCandidateRun.runId, 's4');
  pendingFindingRestart.appendEvent(project.projectId, corruptCandidateRun.runId, 'batch.started', {
    batchIndex: 1, segmentIds: ['s4'],
  });
  pendingFindingRestart.appendEvent(project.projectId, corruptCandidateRun.runId, 'batch.translation.completed', {
    batchIndex: 1, candidateCount: 1, candidateSegmentIds: ['s4'], reviewScheduled: true,
  });
  pendingFindingRestart.appendEvent(project.projectId, corruptCandidateRun.runId, 'batch.completed', {
    batchIndex: 1, candidateCount: 1, reviewCompleted: true,
    reviewStatus: 'completed', reviewDisposition: 'reviewed', qualityAccepted: true,
    unresolvedMustFixCount: 0, unresolvedMustFixIds: [], reviewMissingIds: [],
    reviewStages: [{ task: 'accuracyReview', status: 'completed', reviewedCount: 1, reviewedIds: ['s4'], missingIds: [] }],
  });
  db.prepare("UPDATE translation_runs SET status = 'awaiting_acceptance', finished_at = ? WHERE run_id = ?")
    .run(new Date().toISOString(), corruptCandidateRun.runId);
  const corruptCandidateRestart = new DocumentProjectStore(store.rootDir);
  corruptCandidateRestart.initialize();
  const corruptCandidateRecovered = corruptCandidateRestart.getRun(project.projectId, corruptCandidateRun.runId);
  assert.equal(corruptCandidateRecovered.status, 'awaiting_acceptance');
  assert.equal(Number(corruptCandidateRecovered.counts.candidate || 0), 1);
  assert.equal(corruptCandidateRecovered.automaticAcceptanceBlocked, true);
  assert.ok(corruptCandidateRestart.getEvents(project.projectId, corruptCandidateRun.runId, 0, 100).some((event) =>
    event.type === 'translations.auto-acceptance.skipped',
  ));

});
