import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRunEvidence } from '../scripts/analyze-context-delta-usage.mjs';

test('context delta analysis distinguishes validator acceptance, persistence, later visibility and memory retention', () => {
  const run = {
    runId: 'run-a', status: 'completed', provider: 'workbuddy', model: 'test-model',
    sourceRevisionId: 'source-1', literaryMemoryRevisionId: 'memory-before',
    createdAt: '2026-12-01T00:00:00.000Z', finishedAt: '2026-12-01T00:10:00.000Z',
    counts: { total: 8, accepted: 8, failed: 0 },
  };
  const events = [
    { type: 'translation.context-delta.parsed', payload: {
      candidateCount: 4, acceptedEntityCandidates: 2, rejectedEntityCandidates: 1,
      droppedLowValueEntityCandidates: 1, acceptedEntityMentions: 2, rejectedEntityMentions: 1,
      acceptedRelationships: 1, rejectedRelationships: 0, acceptedOpenQuestions: 0, rejectedOpenQuestions: 1,
      acceptedConflicts: 0, rejectedConflicts: 0,
    } },
    { type: 'translation.context-delta.saved', payload: { contextDeltaChars: 500, contextDeltaBytes: 620 } },
    { type: 'translation.context-wave.ready', payload: { visiblePriorDeltaCount: 1, visibleCandidateCount: 2, memoryEntityCount: 4 } },
    { type: 'batch.prompt.ready', payload: { stage: 'translate', injectedEntities: 2, injectedRelationships: 1, memoryEntities: 4, contextGraphEntities: 5 } },
    { type: 'model.usage', payload: { stage: 'translate', totalInputTokens: 1200, outputTokens: 300, cacheReadTokens: 400, cacheCreationTokens: 100 } },
    { type: 'translation.context-memory.persisted', payload: {
      memoryRevisionId: 'memory-after', deltaBatchCount: 1, addedEntities: 1,
      mergedEntities: 1, entityTargetConflicts: 0, addedRelationships: 1, addedOpenQuestions: 0,
    } },
  ];
  const deltas = [{
    delta: {
      entityCandidates: [{ canonicalSource: 'Alice', aliases: [], targetProposal: '爱丽丝' }, { canonicalSource: 'Bob', aliases: [], targetProposal: '鲍勃' }],
      entityMentions: [{ segmentId: 's1' }, { segmentId: 's2' }],
      relationshipDeltas: [{ subjectSource: 'Alice', predicate: 'trusts', objectSource: 'Bob' }],
      openQuestions: [], conflicts: [],
    },
  }];
  const memory = {
    entities: [{ source: 'Alice', target: '爱丽丝', aliases: [] }, { source: 'Bob', target: '鲍勃', aliases: [] }],
    relationships: [{ subject: 'Alice', predicate: 'trusts', object: 'Bob' }],
    openQuestions: [],
  };
  const summary = summarizeRunEvidence(run, events, deltas, memory);
  assert.equal(summary.validator.modelAttemptCount, 1);
  assert.equal(summary.validator.categories.entityCandidates.acceptanceRate, 0.5);
  assert.equal(summary.validator.categories.entityCandidates.dropped, 1);
  assert.equal(summary.runLedger.persistedBatchRows, 1);
  assert.equal(summary.runLedger.deltaUtf8Bytes, 620);
  assert.equal(summary.laterBatchVisibility.visibleEntityCandidateReferences, 2);
  assert.equal(summary.laterBatchVisibility.promptInjection.injectedEntities, 2);
  assert.equal(summary.laterBatchVisibility.translationUsage.inputTokens, 1200);
  assert.equal(summary.laterBatchVisibility.translationUsage.cacheReadTokens, 400);
  assert.equal(summary.longTermMemory.retainedFromRunDelta.entitiesPresentInPersistedRevision, 2);
  assert.equal(summary.longTermMemory.retainedFromRunDelta.entityRetentionRate, 1);
  assert.equal(summary.longTermMemory.lastMergeSummary.memoryRevisionId, 'memory-after');
});

test('analysis emits null rates when no corresponding candidate or relationship exists', () => {
  const result = summarizeRunEvidence(
    { runId: 'empty', counts: {} }, [], [], null,
  );
  assert.equal(result.validator.categories.relationships.acceptanceRate, null);
  assert.equal(result.longTermMemory.retainedFromRunDelta, null);
});

test('unchanged memory event still resolves its exact existing Memory revision', () => {
  const result = summarizeRunEvidence(
    { runId: 'run-unchanged', counts: {} },
    [{ type: 'translation.context-memory.unchanged', payload: { memoryRevisionId: 'memory-existing', deltaBatchCount: 1 } }],
    [],
    { entities: [{ source: 'Alice', target: '爱丽丝', aliases: [] }], relationships: [], openQuestions: [] },
  );
  assert.equal(result.longTermMemory.lastMergeSummary.memoryRevisionId, 'memory-existing');
  assert.equal(result.longTermMemory.lastMergeSummary.unchanged, true);
  assert.equal(result.longTermMemory.retainedFromRunDelta.entityCandidates, 0);
});
