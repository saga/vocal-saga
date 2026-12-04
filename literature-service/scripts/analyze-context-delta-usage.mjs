#!/usr/bin/env node
/**
 * Read-only analysis of real Local Agent literary Runs.
 * Separates model proposals, validator acceptance, per-batch persistence,
 * same-Run wave visibility, final LiteraryMemory merge and next-Run reuse.
 * This script reports counts only and never emits source/translation/entity text.
 */
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { getDocumentProjectStore } from '../src/documents/projectStore.ts';

const DELTA_TYPES = {
  entityCandidates: ['acceptedEntityCandidates', 'rejectedEntityCandidates'],
  entityMentions: ['acceptedEntityMentions', 'rejectedEntityMentions'],
  relationships: ['acceptedRelationships', 'rejectedRelationships'],
  openQuestions: ['acceptedOpenQuestions', 'rejectedOpenQuestions'],
  conflicts: ['acceptedConflicts', 'rejectedConflicts'],
};

function rate(accepted, total) {
  return total > 0 ? Number((accepted / total).toFixed(4)) : null;
}

function normalize(value) {
  return String(value || '').normalize('NFKC').toLocaleLowerCase().replace(/[._'’\-]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function entityMatches(candidate, entity) {
  const sourceNames = [entity?.source, ...(Array.isArray(entity?.aliases) ? entity.aliases : [])].map(normalize);
  const candidateNames = [candidate?.canonicalSource, ...(Array.isArray(candidate?.aliases) ? candidate.aliases : [])].map(normalize);
  return candidateNames.some((name) => name && sourceNames.includes(name));
}

function relationshipMatches(candidate, relationship) {
  return normalize(candidate?.subjectSource) === normalize(relationship?.subject) &&
    normalize(candidate?.predicate) === normalize(relationship?.predicate) &&
    normalize(candidate?.objectSource) === normalize(relationship?.object);
}

export function summarizeRunEvidence(run, events, deltas, memorySnapshot = null) {
  const parsed = events.filter((event) => event.type === 'translation.context-delta.parsed');
  const savedEvents = events.filter((event) => event.type === 'translation.context-delta.saved');
  const discardedEvents = events.filter((event) => event.type === 'translation.context-delta.discarded');
  const persisted = events.filter((event) => event.type === 'translation.context-memory.persisted');
  const unchanged = events.filter((event) => event.type === 'translation.context-memory.unchanged');
  const skipped = events.filter((event) => event.type === 'translation.context-memory.skipped');
  const waves = events.filter((event) => event.type === 'translation.context-wave.ready');
  const promptReady = events.filter((event) => event.type === 'batch.prompt.ready' && event.payload?.stage === 'translate');
  const usageEvents = events.filter((event) => event.type === 'model.usage' && event.payload?.stage === 'translate');

  const validator = {};
  for (const [key, fields] of Object.entries(DELTA_TYPES)) {
    let accepted = 0;
    let rejected = 0;
    for (const event of parsed) {
      accepted += Number(event.payload?.[fields[0]] || 0);
      rejected += Number(event.payload?.[fields[1]] || 0);
    }
    const dropped = key === 'entityCandidates'
      ? parsed.reduce((sum, event) => sum + Number(event.payload?.droppedLowValueEntityCandidates || 0), 0)
      : 0;
    const denominator = accepted + rejected + dropped;
    validator[key] = { accepted, rejected, dropped, denominator, acceptanceRate: rate(accepted, denominator) };
  }
  const rawEntityCandidateCount = parsed.reduce((sum, event) => sum + Number(event.payload?.candidateCount || 0), 0);
  const droppedLowValueEntityCandidates = parsed.reduce((sum, event) =>
    sum + Number(event.payload?.droppedLowValueEntityCandidates || 0), 0);
  const rejectedCompoundEntityCandidates = parsed.reduce((sum, event) =>
    sum + Number(event.payload?.rejectedCompoundEntityCandidates || 0), 0);
  const rejectedTargetQualityCandidates = parsed.reduce((sum, event) =>
    sum + Number(event.payload?.rejectedTargetQualityCandidates || 0), 0);
  const entityCandidates = deltas.flatMap((item) => item.delta?.entityCandidates || []);
  const relationshipDeltas = deltas.flatMap((item) => item.delta?.relationshipDeltas || []);
  const openQuestions = deltas.flatMap((item) => item.delta?.openQuestions || []);
  const conflicts = deltas.flatMap((item) => item.delta?.conflicts || []);
  const mentions = deltas.flatMap((item) => item.delta?.entityMentions || []);
  const persistedEntities = Array.isArray(memorySnapshot?.entities) ? memorySnapshot.entities : [];
  const persistedRelationships = Array.isArray(memorySnapshot?.relationships) ? memorySnapshot.relationships : [];
  const persistedQuestions = Array.isArray(memorySnapshot?.openQuestions) ? memorySnapshot.openQuestions : [];
  const entityRetained = entityCandidates.filter((candidate) =>
    persistedEntities.some((entity) => entityMatches(candidate, entity)));
  const entityTargetRetained = entityCandidates.filter((candidate) =>
    persistedEntities.some((entity) => entityMatches(candidate, entity) &&
      normalize(entity?.target) === normalize(candidate?.targetProposal)));
  const relationshipsRetained = relationshipDeltas.filter((candidate) =>
    persistedRelationships.some((relationship) => relationshipMatches(candidate, relationship)));
  const questionsRetained = openQuestions.filter((candidate) =>
    persistedQuestions.some((question) => normalize(question).includes(normalize(candidate.question))));
  const conflictQuestionsRetained = conflicts.filter((candidate) =>
    persistedQuestions.some((question) =>
      normalize(question).includes(normalize(candidate.topic))));

  const savedPayloads = savedEvents.map((event) => event.payload || {});
  const contextBytes = savedPayloads.reduce((sum, payload) => sum + Number(payload.contextDeltaBytes || 0), 0);
  const contextChars = savedPayloads.reduce((sum, payload) => sum + Number(payload.contextDeltaChars || 0), 0);
  const waveVisiblePriorDeltas = waves.reduce((sum, event) => sum + Number(event.payload?.visiblePriorDeltaCount || 0), 0);
  const waveVisibleCandidates = waves.reduce((sum, event) => sum + Number(event.payload?.visibleCandidateCount || 0), 0);
  const waveMemoryEntityCount = waves.reduce((sum, event) => sum + Number(event.payload?.memoryEntityCount || 0), 0);
  const promptInjection = {
    events: promptReady.length,
    injectedEntities: promptReady.reduce((sum, event) => sum + Number(event.payload?.injectedEntities || 0), 0),
    injectedRelationships: promptReady.reduce((sum, event) => sum + Number(event.payload?.injectedRelationships || 0), 0),
    memoryEntities: promptReady.reduce((sum, event) => sum + Number(event.payload?.memoryEntities || 0), 0),
    contextGraphEntities: promptReady.reduce((sum, event) => sum + Number(event.payload?.contextGraphEntities || 0), 0),
  };

  const memoryCommitEvents = events.filter((event) => event.type === 'translation.context-memory.persisted' || event.type === 'translation.context-memory.unchanged');
  const memoryCommitEvent = memoryCommitEvents[memoryCommitEvents.length - 1] || null;
  const memoryEvent = memoryCommitEvent?.payload || null;
  const usage = usageEvents.reduce((sum, event) => {
    const payload = event.payload || {};
    sum.calls++;
    sum.inputTokens += Number(payload.totalInputTokens ?? payload.inputTokens ?? 0);
    sum.outputTokens += Number(payload.outputTokens || 0);
    sum.cacheReadTokens += Number(payload.cacheReadTokens || 0);
    sum.cacheCreationTokens += Number(payload.cacheCreationTokens || 0);
    sum.totalTokens += Number(payload.totalTokens || 0);
    return sum;
  }, { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0 });
  return {
    run: {
      runId: run.runId,
      status: run.status,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
      provider: run.provider,
      model: run.model,
      sourceRevisionId: run.sourceRevisionId,
      inputMemoryRevisionId: run.literaryMemoryRevisionId || null,
      totalSegments: run.counts?.total || 0,
      acceptedSegments: run.counts?.accepted || 0,
      failedSegments: run.counts?.failed || 0,
    },
    validator: {
      modelAttemptCount: parsed.length,
      rawEntityCandidateCount,
      droppedLowValueEntityCandidates,
      rejectedCompoundEntityCandidates,
      rejectedTargetQualityCandidates,
      categories: validator,
    },
    runLedger: {
      persistedBatchRows: deltas.length,
      savedEvents: savedEvents.length,
      discardedEvents: discardedEvents.length,
      entityCandidates: entityCandidates.length,
      entityMentions: mentions.length,
      relationships: relationshipDeltas.length,
      openQuestions: openQuestions.length,
      conflicts: conflicts.length,
      deltaCharacters: contextChars,
      deltaUtf8Bytes: contextBytes,
      meanBatchDeltaCharacters: savedEvents.length ? Number((contextChars / savedEvents.length).toFixed(1)) : 0,
    },
    laterBatchVisibility: {
      waveCount: waves.length,
      visiblePriorDeltaReferences: waveVisiblePriorDeltas,
      visibleEntityCandidateReferences: waveVisibleCandidates,
      waveMemoryEntityCountSum: waveMemoryEntityCount,
      promptInjection,
      translationUsage: usage,
    },
    longTermMemory: {
      mergePersisted: persisted.length,
      mergeUnchanged: unchanged.length,
      mergeSkipped: skipped.length,
      lastMergeSummary: memoryEvent ? {
        memoryRevisionId: memoryEvent.memoryRevisionId || null,
        deltaBatchCount: Number(memoryEvent.deltaBatchCount || 0),
        addedEntities: Number(memoryEvent.addedEntities || 0),
        mergedEntities: Number(memoryEvent.mergedEntities || 0),
        entityTargetConflicts: Number(memoryEvent.entityTargetConflicts || 0),
        addedRelationships: Number(memoryEvent.addedRelationships || 0),
        addedOpenQuestions: Number(memoryEvent.addedOpenQuestions || 0),
        unchanged: memoryCommitEvent?.type === 'translation.context-memory.unchanged',
      } : null,
      retainedFromRunDelta: memorySnapshot ? {
        entityCandidates: entityCandidates.length,
        entitiesPresentInPersistedRevision: entityRetained.length,
        entityRetentionRate: rate(entityRetained.length, entityCandidates.length),
        matchingTargetMappings: entityTargetRetained.length,
        matchingTargetRetentionRate: rate(entityTargetRetained.length, entityCandidates.length),
        relationships: relationshipDeltas.length,
        relationshipsPresentInPersistedRevision: relationshipsRetained.length,
        relationshipRetentionRate: rate(relationshipsRetained.length, relationshipDeltas.length),
        openQuestions: openQuestions.length,
        openQuestionsPresentInPersistedRevision: questionsRetained.length,
        openQuestionRetentionRate: rate(questionsRetained.length, openQuestions.length),
        conflicts: conflicts.length,
        conflictsRepresentedAsOpenQuestions: conflictQuestionsRetained.length,
      } : null,
      note: memorySnapshot
        ? 'Retention is checked against the exact memory revision referenced by the persisted or unchanged event; this is snapshot presence, not proof that a later model used every item.'
        : 'No matching persisted/unchanged Memory revision snapshot was found.',
    },
  };
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (!item.startsWith('--')) continue;
    const split = item.indexOf('=');
    if (split > 0) args[item.slice(2, split)] = item.slice(split + 1);
    else args[item.slice(2)] = argv[++index];
  }
  return args;
}

function readMemorySnapshot(db, memoryRevisionId) {
  if (!memoryRevisionId) return null;
  const row = db.prepare('SELECT memory_json FROM literary_memory_revisions WHERE memory_revision_id = ?')
    .get(memoryRevisionId);
  if (!row?.memory_json) return null;
  try { return JSON.parse(row.memory_json); } catch { return null; }
}

export async function analyzeProjectRuns(store, options = {}) {
  const projects = options.projectId
    ? [store.getProject(options.projectId)].filter(Boolean)
    : store.listProjects(false);
  const output = [];
  for (const project of projects) {
    const projectId = project.projectId;
    let runs = store.listRuns(projectId, 200).filter((run) => run.translationMode === 'literary');
    if (options.runIds?.length) runs = runs.filter((run) => options.runIds.includes(run.runId));
    const db = store.openProjectDb(projectId);
    const summarized = runs.map((run) => {
      const events = store.getEvents(projectId, run.runId, 0, 5000, true);
      const deltas = store.listTranslationContextDeltas(projectId, run.runId);
      const memoryCommitEvent = events.findLast((event) => event.type === 'translation.context-memory.persisted' || event.type === 'translation.context-memory.unchanged');
      const memorySnapshot = readMemorySnapshot(db, memoryCommitEvent?.payload?.memoryRevisionId);
      return summarizeRunEvidence(run, events, deltas, memorySnapshot);
    });
    const byCreatedAt = [...runs].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const reuse = [];
    for (const run of runs) {
      const summary = summarized.find((item) => item.run.runId === run.runId);
      const persistedId = summary?.longTermMemory?.lastMergeSummary?.memoryRevisionId;
      if (!persistedId) continue;
      const nextRun = byCreatedAt.find((candidate) =>
        candidate.runId !== run.runId &&
        String(candidate.createdAt) > String(run.finishedAt || run.createdAt) &&
        candidate.literaryMemoryRevisionId === persistedId);
      if (!nextRun) continue;
      const nextEvents = store.getEvents(projectId, nextRun.runId, 0, 5000, true);
      const waves = nextEvents.filter((event) => event.type === 'translation.context-wave.ready');
      const prompts = nextEvents.filter((event) => event.type === 'batch.prompt.ready');
      reuse.push({
        sourceRunId: run.runId,
        memoryRevisionId: persistedId,
        followingRunId: nextRun.runId,
        followingRunStatus: nextRun.status,
        followingRunWaveCount: waves.length,
        followingRunPromptCount: prompts.length,
        followingRunMemoryEntitiesInjected: prompts.reduce((sum, event) =>
          sum + Number(event.payload?.memoryEntities || event.payload?.injectedEntities || 0), 0),
      });
    }
    output.push({
      project: { projectId, name: project.title || null, currentSourceRevisionId: project.currentSourceRevisionId || null },
      literaryRunCount: runs.length,
      runs: summarized,
      crossRunMemoryReuse: reuse,
    });
  }
  return {
    generatedAt: new Date().toISOString(),
    privacy: 'Counts, revision identifiers and Run IDs only. No source passages, translations, entity names or prompt bodies are emitted.',
    projects: output,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const store = getDocumentProjectStore();
  const report = await analyzeProjectRuns(store, {
    projectId: args['project-id'],
    runIds: args['run-id'] ? String(args['run-id']).split(',').filter(Boolean) : undefined,
  });
  const json = JSON.stringify(report, null, 2) + '\n';
  if (args.output) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(args.output, json, 'utf8');
    process.stdout.write('Wrote privacy-safe context-delta report to ' + args.output + '\n');
  } else {
    process.stdout.write(json);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  });
}
