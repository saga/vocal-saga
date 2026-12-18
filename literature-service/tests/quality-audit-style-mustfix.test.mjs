import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const testDataDir = mkdtempSync(path.join(os.tmpdir(), 'vocal-style-must-fix-audit-'));
process.env.LOCAL_AGENT_DATA_DIR = testDataDir;
process.env.LOCAL_AGENT_DATABASE = path.join(testDataDir, 'service.sqlite');

const { getDocumentProjectStore } = await import('../src/documents/projectStore.ts');
const { runProjectQualityAudit } = await import('../src/documents/qualityAudit.ts');
const { ensureTestContextGraph } = await import('./helpers/literary-context-graph.mjs');

test('a source-grounded literary style must-fix blocks the book quality gate until repaired', () => {
  try {
    const store = getDocumentProjectStore();
    const project = store.createProject({
      title: 'Literary style must-fix quality gate',
      format: 'txt',
      sourceFileName: 'style-must-fix.txt',
      prompt: { translationMode: 'literary', sourceLang: 'en', targetLang: 'zh', literaryReview: true },
      segments: [
        { id: 'p1', text: 'A veil of snow covered the window.', kind: 'paragraph', contextPath: 'Chapter 1' },
        { id: 'p2', text: 'Snow settled along the sill.', kind: 'paragraph', contextPath: 'Chapter 1' },
      ],
    });
    ensureTestContextGraph(store, project);
    const run = store.createRun(project.projectId, { scope: { type: 'ids', ids: ['p1'] } });
    const draft = '一层雪的帷幕覆盖了窗户。';
    store.saveCandidate(project.projectId, run.runId, 'p1', draft);
    store.saveFinding(project.projectId, run.runId, 'p1', {
      category: 'style',
      priority: 'must_fix',
      styleReviewScope: 'expression',
      dimension: 'chinese_literary_editing',
      sourceExcerpt: 'A veil of snow',
      draftExcerpt: '雪的帷幕',
      proposedTranslation: '窗外覆着一层雪。',
      reason: '名词化直译形成不自然搭配，损害画面表达。',
      suggestion: '改用自然中文动词结构。',
      applicationStatus: 'pending',
    });
    store.finishRun(project.projectId, run.runId);
    store.acceptCandidates(project.projectId, run.runId);

    const blocked = runProjectQualityAudit(project.projectId);
    assert.equal(blocked.metrics.styleReviewFindingCount, 1);
    assert.equal(blocked.metrics.styleReviewOpenMustFixFindingCount, 1);
    assert.equal(blocked.metrics.openMustFixReviewFindingCount, 1);
    assert.equal(blocked.metrics.qualityGateStatus, 'blocked');
    assert.equal(blocked.metrics.qualityGatePassed, false);

    store.saveManualEdit(project.projectId, 'p1', '窗外覆着一层雪。');
    const reviewResolvedButBookIncomplete = runProjectQualityAudit(project.projectId);
    assert.equal(reviewResolvedButBookIncomplete.metrics.reviewGateStatus, 'passed');
    assert.equal(reviewResolvedButBookIncomplete.metrics.reviewGatePassed, true);
    assert.equal(reviewResolvedButBookIncomplete.metrics.coverageGateStatus, 'incomplete');
    assert.equal(reviewResolvedButBookIncomplete.metrics.coverageGatePassed, false);
    assert.equal(reviewResolvedButBookIncomplete.metrics.qualityGateStatus, 'incomplete');
    assert.equal(reviewResolvedButBookIncomplete.metrics.qualityGatePassed, false);

    store.saveManualEdit(project.projectId, 'p2', '窗台边落着一层雪。');
    const repaired = runProjectQualityAudit(project.projectId);
    assert.equal(repaired.metrics.styleReviewOpenMustFixFindingCount, 0);
    assert.equal(repaired.metrics.openMustFixReviewFindingCount, 0);
    assert.equal(repaired.metrics.resolvedMustFixReviewFindingCount, 1);
    assert.equal(repaired.metrics.coverageGateStatus, 'complete');
    assert.equal(repaired.metrics.coverageGatePassed, true);
    assert.equal(repaired.metrics.qualityGateStatus, 'passed');
    assert.equal(repaired.metrics.qualityGatePassed, true);
  } finally {
    rmSync(testDataDir, { recursive: true, force: true });
  }
});
