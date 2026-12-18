import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'vocal-saga-name-dependency-'));
process.env.LOCAL_AGENT_DATA_DIR = dataDir;
process.env.LOCAL_AGENT_DATABASE = path.join(dataDir, 'service.sqlite');

const { getDocumentProjectStore } = await import('../src/documents/projectStore.ts');
const { buildRunNameDependencyWaves } = await import('../src/documents/translationNameDecisions.ts');

function memoryWithEntity(entity) {
  return {
    version: 2,
    entities: entity ? [entity] : [],
    relationships: [],
    styleGuide: {},
    chapterSummaries: [],
    recentExamples: [],
    characterVoices: [],
    relationshipVoiceRules: [],
    voiceAnchors: [],
  };
}

function createRunFixture({ entity, sourceName = 'Tennent' } = {}) {
  const store = getDocumentProjectStore();
  const ids = ['name-first', 'unrelated-middle', 'name-later', 'unrelated-last'];
  const project = store.createProject({
    title: 'Name Dependency Barrier',
    format: 'txt',
    sourceFileName: 'name-dependency-barrier.txt',
    prompt: { translationMode: 'literary', sourceLang: 'en', targetLang: 'zh' },
    segments: [
      { id: ids[0], text: sourceName + ' entered the room.', kind: 'paragraph', contextPath: 'Chapter 1' },
      { id: ids[1], text: 'The window was open.', kind: 'paragraph', contextPath: 'Chapter 1' },
      { id: ids[2], text: sourceName + ' looked back at the door.', kind: 'paragraph', contextPath: 'Chapter 1' },
      { id: ids[3], text: 'Rain began before dawn.', kind: 'paragraph', contextPath: 'Chapter 1' },
    ],
  });
  store.saveLiteraryMemory(project.projectId, memoryWithEntity(entity));
  const run = store.createRun(project.projectId, { scope: { type: 'ids', ids } });
  const context = store.getRunContext(project.projectId, run.runId);
  const batches = ids.map((id) => [{ id, text: store.getSegments(project.projectId, { limit: 10 }).find((item) => item.id === id).text }]);
  return { store, project, run, context, batches };
}

test('first-use barrier splits only dependent later batches and preserves unrelated concurrency', () => {
  const { store, project, run, context, batches } = createRunFixture({
    entity: {
      source: 'Tennent', target: '坦嫩特', kind: 'person', aliases: [],
      reviewStatus: 'confirmed', confirmationSource: 'model-default',
    },
  });

  const waves = buildRunNameDependencyWaves(store, project.projectId, run.runId, context, batches, 3);

  assert.deepEqual(waves, [[0, 1], [2, 3]],
    'the first-mention batch and an unrelated batch may run together; only the later Tennent batch waits');
});

test('named organism candidates use the same first-use barrier as other canonical entities', () => {
  const sourceName = 'キムネコウヨウジャク';
  const { store, project, run, context, batches } = createRunFixture({
    sourceName,
    entity: {
      source: sourceName, target: '黄胸织雀', kind: 'organism', aliases: [],
      reviewStatus: 'confirmed', confirmationSource: 'model-default',
    },
  });
  const waves = buildRunNameDependencyWaves(store, project.projectId, run.runId, context, batches, 3);
  assert.deepEqual(waves, [[0, 1], [2, 3]],
    'the later occurrence must wait for the first-use decision');
});

test('no eligible canonical-name candidate means no artificial first-use barrier', () => {
  const { store, project, run, context, batches } = createRunFixture({
    entity: {
      source: 'ordinary', target: '普通', kind: 'other', aliases: [],
      reviewStatus: 'confirmed', confirmationSource: 'model-default',
    },
  });

  const waves = buildRunNameDependencyWaves(store, project.projectId, run.runId, context, batches, 3);

  assert.deepEqual(waves, [[0, 1, 2], [3]],
    'ordinary concepts must not serialize otherwise independent translation batches');
});
