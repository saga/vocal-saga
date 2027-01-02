/**
 * 可靠性、生命周期、契约一致性与安全修复的回归测试。
 *
 * 本文件由 package.json 的 `node --import ./tests/helpers/isolated-env.mjs` 预加载脚本保证
 * LOCAL_AGENT_DATA_DIR / LOCAL_AGENT_DATABASE 指向独立临时目录，绝不触碰 ~/.vocal-saga-local-agent。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';

import { parseJsonValue } from '../src/json.ts';
import { getCodeBuddyTaskProfile, resolveEffectiveTaskModel } from '../src/agents/taskProfiles.ts';
import { collectReviewResults } from '../src/literaryReviewRun.ts';
import { initDatabase, setTranslationCache, getTranslationCache, saveDocumentSession } from '../src/db.ts';
import { DocumentProjectStore, getDocumentProjectStore } from '../src/documents/projectStore.ts';
import { createDisconnectAbortSignal } from '../src/middleware.ts';
import { parseDocumentFile } from '../src/documents/ingest.ts';
import { MAX_DOCUMENT_SEGMENTS } from '../src/documents/documentStrategy.ts';
import { validateSegments } from '../src/documents/documentStoreUtils.ts';
import { emptyTranslationContextDelta } from '../src/documents/translationContextDelta.ts';
import { runAbortControllers } from '../src/documents/translationRun.ts';
import {
  analysisAbortControllers, cancelContextGraphAnalysis, reconcileOrphanedContextGraphRun,
} from '../src/documents/contextGraphRun.ts';
import { getContextGraph, reviewContextGraphItem } from '../src/documents/contextGraph.ts';
import { handleDocumentProjectRequest } from '../src/documents/projectRoutes.ts';

/** 关闭测试自建 Store 的全部 SQLite 句柄并删除临时目录，避免 WAL 文件残留。 */
async function closeAndRemoveStore(store, root) {
  if (store) {
    for (const handle of store.projectDbs.values()) { try { handle.close(); } catch {} }
    store.projectDbs.clear();
    if (store.catalog) { try { store.catalog.close(); } catch {} }
  }
  if (root) await rm(root, { recursive: true, force: true });
}

/** 启动一个真实存活的子进程 PID，模拟「另一个仍在运行的本机进程」。 */
function spawnLiveHolderProcess() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  return child;
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', resolve));
}

// ── JSON 修复与任务档案 ─────────────────────────────────────────────

test('parseJsonValue 对无 id 的数组对象与 findings 截断输出能正确选中 jsonrepair 完整修复结果', () => {
  const repairedArray = parseJsonValue('[{"name":"Alice","role":"protagonist"}, {"name":"Bob"');
  assert.ok(Array.isArray(repairedArray), '应返回修复后的完整数组，而不是截断扫描到的第一个内层对象');
  assert.equal(repairedArray.length, 2);
  assert.equal(repairedArray[1].name, 'Bob');

  const repairedFindings = parseJsonValue('{"findings":[{"segmentId":"s1","issue":"漏译"}, {"segmentId":"s2","issue":"误译');
  assert.ok(repairedFindings && Array.isArray(repairedFindings.findings));
  assert.equal(repairedFindings.findings.length, 2);
  assert.equal(repairedFindings.findings[1].segmentId, 's2');

  // 精确可解析的 JSON 不走修复分支；无 JSON 的纯文本仍返回 null。
  assert.deepEqual(parseJsonValue('{"ok":true}'), { ok: true });
  assert.equal(parseJsonValue('抱歉，无法处理。'), null);
});

test('taskProfile 默认继承项目/请求模型，显式配置才覆盖，Prompt 模板保留字面量 auto', () => {
  const profile = getCodeBuddyTaskProfile({}, 'translation');
  assert.equal(profile.model, '');
  assert.equal(profile.fallbackModel, '');
  assert.equal(resolveEffectiveTaskModel('deepseek-v4-flash', profile), 'deepseek-v4-flash');

  const explicit = getCodeBuddyTaskProfile({ taskProfiles: { translation: { model: 'hy4flash' } } }, 'translation');
  assert.equal(resolveEffectiveTaskModel('deepseek-v4-flash', explicit), 'hy4flash');

  const autoText = getCodeBuddyTaskProfile({ taskProfiles: { translation: { userPromptTemplate: 'auto' } } }, 'translation');
  assert.equal(autoText.userPromptTemplate, 'auto');
});

// ── Reviewer 漏译修复与缓存/会话契约 ─────────────────────────────────

test('Reviewer 漏译修复在 sourceExcerpt + revisedExcerpt 齐全时生效，缺补入证据时不替换初译', () => {
  const segments = [{ id: 'p1', source: 'He walked out and closed the door.', draft: '他走了出去。' }];
  const repaired = collectReviewResults({
    results: [{
      id: 'p1',
      finalTranslation: '他走了出去，随手关上了门。',
      findings: [{
        category: 'accuracy',
        sourceExcerpt: 'He walked out and closed the door.',
        draftExcerpt: '',
        revisedExcerpt: '随手关上了门',
        reason: '初译漏掉了关门动作',
        suggestion: '补全漏译分句',
      }],
    }],
  }, segments, 'accuracy', false);
  assert.equal(repaired.translations.p1, '他走了出去，随手关上了门。');
  assert.equal(repaired.findings[0].applicationStatus, 'applied');
  assert.equal(repaired.findings[0].applicationMethod, 'automatic-bilingual-review-omission-evidence');

  // 漏译修复若拿不出补入后的连续引文证据，不能仅凭一句建议改写初译。
  const ungrounded = collectReviewResults({
    results: [{
      id: 'p1',
      finalTranslation: '他走了出去，随手关上了门。',
      findings: [{
        category: 'accuracy', sourceExcerpt: 'He walked out and closed the door.', draftExcerpt: '',
        reason: '初译漏译', suggestion: '补上关门动作',
      }],
    }],
  }, segments, 'accuracy', false);
  assert.equal(ungrounded.translations.p1, '他走了出去。');
  assert.equal(ungrounded.findings[0].applicationStatus, 'pending');

  // 既有插入证据保护不受影响：draftExcerpt 非空但没有 revisedExcerpt 时仍拒绝替换。
  const noInsertionEvidence = collectReviewResults({
    results: [{
      id: 'p1', finalTranslation: '“滚出去。”他说。',
      findings: [{ category: 'accuracy', sourceExcerpt: 'Get out.', draftExcerpt: '滚出去', reason: '缺前引号' }],
    }],
  }, [{ id: 'p1', source: 'He said, Get out.', draft: '他说，滚出去。' }], 'accuracy', false);
  assert.equal(noInsertionEvidence.translations.p1, '他说，滚出去。');
});

test('翻译缓存 ttlMs=0 立即失效，sessionId 长度 500 与路由契约一致', () => {
  initDatabase();
  setTranslationCache('reliability-ttl-zero', { v: 1 }, 0);
  assert.equal(getTranslationCache('reliability-ttl-zero'), null, 'ttlMs=0 必须立即读不到缓存');
  setTranslationCache('reliability-ttl-200d', { v: 2 }, 200 * 24 * 60 * 60 * 1000);
  assert.deepEqual(getTranslationCache('reliability-ttl-200d'), { v: 2 });

  const longSessionId = 's'.repeat(500);
  assert.doesNotThrow(() => saveDocumentSession(longSessionId, '标题', 'txt', { snapshot: { translations: [] } }));
});

// ── Store 采纳指针、图谱拒绝墓碑与所有权租约 ─────────────────────────

test('acceptCandidates 保留人工译文时同步 candidate_result_id，runSummary 不展示被跳过的候选', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vs-accept-ptr-'));
  let store;
  try {
    store = new DocumentProjectStore(root);
    const project = store.createProject({
      title: '采纳指针', format: 'txt', segments: [{ id: 'p1', text: 'The door opened.', contextPath: 'C1' }],
    });
    const run = store.createRun(project.projectId, { scope: { type: 'all' } });
    store.saveCandidate(project.projectId, run.runId, 'p1', '模型候选译文');
    store.saveManualEdit(project.projectId, 'p1', '用户人工修改后的译文');
    store.finishRun(project.projectId, run.runId);

    const accepted = store.acceptCandidates(project.projectId, run.runId);
    assert.equal(accepted.segments[0].status, 'accepted');
    assert.equal(
      accepted.segments[0].candidateTranslation,
      '用户人工修改后的译文',
      'segment 标为 accepted 后，详情视图展示的必须是保留的实际译文，而不是未采纳的候选',
    );
    assert.equal(store.getSegments(project.projectId, { limit: 10 })[0].acceptedTranslation, '用户人工修改后的译文');
    assert.throws(() => store.saveManualEdit(project.projectId, 'p1', '   '), /非空|不能为空/);
  } finally {
    await closeAndRemoveStore(store, root);
  }
});

test('单条 Context Graph review 拒绝节点时，服务端在同一事务写入 rejectedItems 墓碑并清理记忆投影', async (t) => {
  const store = getDocumentProjectStore();
  const project = store.createProject({
    title: '单条拒绝墓碑', format: 'txt',
    prompt: { translationMode: 'literary', sourceLang: 'en', targetLang: 'zh' },
    segments: [{ id: 'g1', text: 'Alice trusts Bob in this room.', contextPath: 'Chapter 1' }],
  });
  t.after(() => {
    // 测试项目建在预加载隔离临时目录内，定期由 OS 清理；这里不污染用户目录。
  });
  getContextGraph(project.projectId); // 初始化生产 context_graph schema
  const { db, currentSourceRevisionId } = store.getProjectContext(project.projectId);
  const now = new Date().toISOString();
  db.prepare('INSERT INTO context_graph_nodes(node_id, source_revision_id, kind, name, normalized_name, attributes_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('node-alice-tomb', currentSourceRevisionId, 'character', 'Alice', 'alice',
      JSON.stringify({ aliases: ['Ally'], entityKind: 'person' }), 'candidate', now, now);
  db.prepare('INSERT INTO context_graph_evidence(source_revision_id, node_id, segment_id, quote, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(currentSourceRevisionId, 'node-alice-tomb', 'g1', 'Alice trusts Bob', 'character', now);
  store.saveLiteraryMemory(project.projectId, {
    entities: [{
      source: 'Alice', target: '爱丽丝', kind: 'person', aliases: ['Ally'],
      reviewStatus: 'confirmed', confirmationSource: 'user-confirmed',
      evidenceRefs: [{ segmentId: 'g1', sourceQuote: 'Alice trusts Bob' }],
    }],
    relationships: [], characterVoices: [], rejectedItems: [],
  });

  const reviewed = reviewContextGraphItem(project.projectId, 'node', 'node-alice-tomb', 'rejected');
  assert.equal(reviewed.status, 'rejected');

  const current = store.getCurrentLiteraryMemory(project.projectId);
  assert.ok(current.memory.rejectedItems.some((item) => item.type === 'entity' && item.source === 'Alice'),
    '拒绝墓碑必须写入 LiteraryMemory.rejectedItems');
  assert.equal(current.memory.entities.some((entity) => entity.source === 'Alice'), false,
    '墓碑对应的活动实体投影必须被清除，避免后续 Brief 继续注入');
});

test('跨进程所有权租约：CLI/第二 Store 启动恢复不会误杀另一个存活进程正在执行的 Run 或预处理', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vs-lease-'));
  const holder = spawnLiveHolderProcess();
  let storeA; let storeB;
  try {
    storeA = new DocumentProjectStore(root);
    const project = storeA.createProject({
      title: '租约测试', format: 'txt', segments: [{ id: 'p1', text: 'First line.', contextPath: 'C1' }, { id: 'p2', text: 'Second line.', contextPath: 'C1' }],
    });
    const run = storeA.createRun(project.projectId, { scope: { type: 'all' } });
    storeA.setRunStatus(project.projectId, run.runId, 'running');
    storeA.markRunSegments(project.projectId, run.runId, ['p1'], 'running');
    const { db } = storeA.getProjectContext(project.projectId);
    const now = new Date().toISOString();
    db.prepare('UPDATE translation_runs SET owner_pid = ?, heartbeat_at = ? WHERE run_id = ?').run(holder.pid, now, run.runId);

    // 构造另一个仍存活的运行中 Context Graph Run，同样挂在 holder 进程名下。
    // 用公开 Context Graph 初始化确保表存在后再插入最小分析行。
    const { ensureSchema } = await import('../src/documents/contextGraphSchema.ts');
    ensureSchema(db);
    db.prepare("INSERT INTO context_graph_runs(run_id, source_revision_id, status, phase, progress_json, started_at, owner_pid, heartbeat_at) VALUES ('graph-live-1', ?, 'running', 'model-analysis', '{}', ?, ?, ?)")
      .run(project.currentSourceRevisionId, now, holder.pid, now);

    // 模拟另一个进程（如 CLI）启动并执行恢复。
    storeB = new DocumentProjectStore(root);
    storeB.initialize();
    assert.equal(storeB.getRun(project.projectId, run.runId).status, 'running', '他人存活的 Run 不能被恢复逻辑改成 failed');
    assert.equal(storeB.claimRunOwnership(project.projectId, run.runId), false, '他人存活的 Run 不能被本进程重复认领');
    const p1 = db.prepare("SELECT status FROM run_segments WHERE run_id = ? AND segment_id = 'p1'").get(run.runId);
    assert.equal(p1.status, 'running', '他人正在跑的 running 片段不能被重置成 pending');
    const graphRow = db.prepare("SELECT status FROM context_graph_runs WHERE run_id = 'graph-live-1'").get();
    assert.equal(graphRow.status, 'running', '他人存活的预处理不能被恢复逻辑判为失败');
    // 直接调用孤儿回收函数也应受租约保护。
    reconcileOrphanedContextGraphRun(project.projectId, db, 'graph-live-1', 'test-orphan-reconcile');
    assert.equal(db.prepare("SELECT status FROM context_graph_runs WHERE run_id = 'graph-live-1'").get().status, 'running');

    // holder 进程死亡后，下次恢复必须能正常收敛为可恢复的 failed/pending。
    holder.kill('SIGKILL');
    await waitForExit(holder);
    // 清掉租约内存之外的差异：holder pid 已死，isProcessAlive=false 立即生效。
    storeB.recoverInterruptedRuns();
    assert.equal(storeB.getRun(project.projectId, run.runId).status, 'failed');
    assert.equal(db.prepare("SELECT status FROM run_segments WHERE run_id = ? AND segment_id = 'p1'").get(run.runId).status, 'pending');
    assert.equal(db.prepare("SELECT status FROM context_graph_runs WHERE run_id = 'graph-live-1'").get().status, 'failed');
  } finally {
    holder.kill('SIGKILL');
    await closeAndRemoveStore(storeB, root);
    await closeAndRemoveStore(storeA, root);
  }
});

test('重启恢复最终化顺序正确（先采纳后合并已采纳证据 delta），并补齐已完成但未提交记忆的 Run', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vs-recovery-memory-'));
  const sourceSegments = [
    { id: 'p1', text: 'Alice opened the door.', kind: 'paragraph', contextPath: 'C1' },
    { id: 'p2', text: 'Bob closed the window.', kind: 'paragraph', contextPath: 'C1' },
  ];
  const makeDelta = (localId, name, target, segId, quote) => ({
    ...emptyTranslationContextDelta(),
    entityCandidates: [{
      localId, canonicalSource: name, targetProposal: target, aliases: [], kind: 'person',
      evidence: [{ segmentId: segId, sourceQuote: quote }],
    }],
    entityMentions: [{
      entityRef: localId, segmentId: segId, sourceQuote: quote, targetSurface: target,
    }],
  });
  let store1; let store2; let store3;
  try {
    store1 = new DocumentProjectStore(root);
    const project = store1.createProject({
      title: '记忆恢复', format: 'txt',
      prompt: { translationMode: 'literary', sourceLang: 'en', targetLang: 'zh', literaryReview: false },
      segments: sourceSegments,
    });
    // Run 1：awaiting_acceptance 遗留，重启恢复应先采纳再合并 delta。
    const run1 = store1.createRun(project.projectId, { scope: { type: 'ids', ids: ['p1'] } });
    store1.saveCandidate(project.projectId, run1.runId, 'p1', '爱丽丝打开了门。');
    assert.equal(store1.saveTranslationContextDelta(project.projectId, run1.runId, 1, 'p1', ['p1'],
      makeDelta('e1', 'Alice', '爱丽丝', 'p1', 'Alice opened the door'), {}), true);
    store1.finishRun(project.projectId, run1.runId);
    // 新 Run 的 context_memory_committed 应为 0。
    const { db } = store1.getProjectContext(project.projectId);
    assert.equal(db.prepare('SELECT context_memory_committed FROM translation_runs WHERE run_id = ?').get(run1.runId).context_memory_committed, 0);

    store2 = new DocumentProjectStore(root);
    store2.initialize();
    assert.equal(store2.getRun(project.projectId, run1.runId).status, 'completed');
    const afterRun1Memory = store2.getCurrentLiteraryMemory(project.projectId).memory;
    assert.ok(afterRun1Memory.entities.some((entity) => entity.source === 'Alice' && entity.target === '爱丽丝'),
      '重启恢复采纳候选后必须把受已采纳译文支撑的记忆合并进 LiteraryMemory');

    // Run 2：模拟候选已自动采纳（completed），但在合并记忆前崩溃（标记仍为 0）。
    const run2 = store2.createRun(project.projectId, { scope: { type: 'ids', ids: ['p2'] } });
    store2.saveCandidate(project.projectId, run2.runId, 'p2', '鲍勃关上了窗户。');
    store2.saveTranslationContextDelta(project.projectId, run2.runId, 1, 'p2', ['p2'],
      makeDelta('e2', 'Bob', '鲍勃', 'p2', 'Bob closed the window'), {});
    store2.finishRun(project.projectId, run2.runId);
    store2.acceptCandidates(project.projectId, run2.runId);
    db.prepare('UPDATE translation_runs SET context_memory_committed = 0 WHERE run_id = ?').run(run2.runId);

    store3 = new DocumentProjectStore(root);
    store3.initialize();
    assert.equal(store3.getRun(project.projectId, run2.runId).status, 'completed');
    const afterRun2Memory = store3.getCurrentLiteraryMemory(project.projectId).memory;
    assert.ok(afterRun2Memory.entities.some((entity) => entity.source === 'Bob' && entity.target === '鲍勃'),
      '已完成但 context_memory_committed=0 的 Run 必须在重启时补做记忆合并');
    assert.equal(db.prepare('SELECT context_memory_committed FROM translation_runs WHERE run_id = ?').get(run2.runId).context_memory_committed, 1);
  } finally {
    await closeAndRemoveStore(store3, root);
    await closeAndRemoveStore(store2, root);
    await closeAndRemoveStore(store1, root);
  }
});

// ── 取消接口与中断信号 ─────────────────────────────────────────────

test('Context Graph cancel 原子落终态、触发 AbortController，并且不被迟到写入或孤儿逻辑复活', () => {
  const store = getDocumentProjectStore();
  const project = store.createProject({
    title: '取消预处理', format: 'txt', segments: [{ id: 'c1', text: 'A simple sentence.', contextPath: 'C1' }],
  });
  getContextGraph(project.projectId);
  const { db, currentSourceRevisionId } = store.getProjectContext(project.projectId);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO context_graph_runs(run_id, source_revision_id, status, phase, progress_json, started_at, owner_pid) VALUES ('cg-cancel-1', ?, 'running', 'model-analysis', '{}', ?, ?)")
    .run(currentSourceRevisionId, now, process.pid);
  const controller = new AbortController();
  analysisAbortControllers.set('cg-cancel-1', controller);
  try {
    const result = cancelContextGraphAnalysis(project.projectId);
    assert.deepEqual(result, { cancelled: true, runId: 'cg-cancel-1' });
    assert.equal(controller.signal.aborted, true, '取消接口必须立刻触发 AbortController');
    const row = db.prepare("SELECT status, phase, error FROM context_graph_runs WHERE run_id = 'cg-cancel-1'").get();
    assert.equal(row.status, 'failed');
    assert.equal(row.phase, 'cancelled');
    reconcileOrphanedContextGraphRun(project.projectId, db, 'cg-cancel-1', 'late-orphan-check');
    assert.equal(db.prepare("SELECT phase FROM context_graph_runs WHERE run_id = 'cg-cancel-1'").get().phase, 'cancelled');
    // 再次取消幂等返回未取消（无活动任务）。
    assert.equal(cancelContextGraphAnalysis(project.projectId).cancelled, false);
    const status = db.prepare("SELECT COUNT(*) AS n FROM project_events WHERE run_id = 'cg-cancel-1' AND event_type = 'context-graph.failed'").get();
    assert.equal(status.n, 1, '终态事件只能写一次，迟到失败分支不得重复写 context-graph.failed');
  } finally {
    analysisAbortControllers.delete('cg-cancel-1');
  }
});

test('HTTP 路由：Run cancel 接口落库 cancelled 并立即 abort 本进程在飞控制器；Context Graph cancel 路由可达', async () => {
  const store = getDocumentProjectStore();
  const project = store.createProject({
    title: 'HTTP取消', format: 'txt', segments: [{ id: 'r1', text: 'Cancel me.', contextPath: 'C1' }],
  });
  const run = store.createRun(project.projectId, { scope: { type: 'all' } });
  store.setRunStatus(project.projectId, run.runId, 'running');
  const controller = new AbortController();
  runAbortControllers.set(run.runId, controller);
  try {
    const invoke = async (method, pathname) => {
      let statusCode = 0; let body = null;
      const req = { method, headers: {}, originalUrl: pathname };
      const res = {
        status(code) { statusCode = code; return this; },
        set() { return this; },
        json(payload) { body = payload; },
      };
      const handled = await handleDocumentProjectRequest(req, res, new URL('http://127.0.0.1' + pathname));
      return { handled, statusCode, body };
    };
    const cancelled = await invoke('POST', `/api/documents/projects/${project.projectId}/runs/${run.runId}/cancel`);
    assert.equal(cancelled.handled, true);
    assert.equal(cancelled.statusCode, 200);
    assert.equal(controller.signal.aborted, true);
    assert.equal(store.getRunStatus(project.projectId, run.runId), 'cancelled');

    getContextGraph(project.projectId);
    const { db, currentSourceRevisionId } = store.getProjectContext(project.projectId);
    db.prepare("INSERT INTO context_graph_runs(run_id, source_revision_id, status, phase, progress_json, started_at) VALUES ('cg-http-cancel', ?, 'queued', 'queued', '{}', ?)")
      .run(currentSourceRevisionId, new Date().toISOString());
    const cgCancel = await invoke('POST', `/api/documents/projects/${project.projectId}/context-graph/cancel`);
    assert.equal(cgCancel.statusCode, 200);
    assert.deepEqual(cgCancel.body, { cancelled: true, runId: 'cg-http-cancel' });

    // 前缀相似路径不得被当成项目集合路由处理。
    const boundaryReq = { method: 'GET', headers: {} };
    const boundaryRes = { status() { return this; }, set() { return this; }, json() {} };
    assert.equal(await handleDocumentProjectRequest(boundaryReq, boundaryRes, new URL('http://127.0.0.1/api/documents/projectsXYZ')), false);
  } finally {
    runAbortControllers.delete(run.runId);
  }
});

test('createDisconnectAbortSignal 只在响应未正常结束时触发取消', () => {
  const liveRes = new EventEmitter();
  liveRes.writableEnded = false;
  const live = createDisconnectAbortSignal(liveRes);
  liveRes.emit('close');
  assert.equal(live.signal.aborted, true, '响应未结束时客户端断开必须中断模型调用');
  live.dispose();

  const doneRes = new EventEmitter();
  doneRes.writableEnded = true;
  const done = createDisconnectAbortSignal(doneRes);
  doneRes.emit('close');
  assert.equal(done.signal.aborted, false, '正常完成响应后的 close 不能误触发取消');
  done.dispose();
});

// ── 文档解析安全与 DOCX 分隔修复 ─────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** 构造最小内存 ZIP（可指定伪造的中央目录 size，用于测试解压大小炸弹拦截）。 */
function buildZipBuffer(files, overrides = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const file of files) {
    const nameBytes = Buffer.from(file.name, 'utf8');
    const compressed = file.stored ? file.data : deflateRawSync(file.data);
    const realSize = file.data.length;
    const declaredSize = overrides[file.name]?.size ?? realSize;
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(file.stored ? 0 : 8, 8);
    local.writeUInt32LE(crc32(file.data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(declaredSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(file.stored ? 0 : 8, 10);
    central.writeUInt32LE(crc32(file.data), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

test('DOCX 的 w:tab 与 w:br 转为空格分隔，不把相邻单词粘成一个词', async () => {
  const xml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>world</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>again</w:t></w:r></w:p></w:body></w:document>`;
  const zip = buildZipBuffer([{ name: 'word/document.xml', data: Buffer.from(xml) }]);
  const parsed = await parseDocumentFile('sample.docx', zip);
  assert.equal(parsed.segments[0].text, 'Hello world again');
});

test('ZIP 中央目录虚报小 size 时按声明大小截停解压，拒绝谎报大小的条目', async () => {
  const xml = `<w:document><w:body><w:p><w:t>${'a'.repeat(2000)}</w:t></w:p></w:body></w:document>`;
  const zip = buildZipBuffer([{ name: 'word/document.xml', data: Buffer.from(xml) }], {
    'word/document.xml': { size: 10 },
  });
  await assert.rejects(() => parseDocumentFile('bomb.docx', zip), /解压失败或超过安全上限|大小校验失败/);
});

test('EPUB 内部链接含裸 % 编码时返回 400 而非未捕获 URIError(500)', async () => {
  const container = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="ch1" href="100%.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
  const zip = buildZipBuffer([
    { name: 'META-INF/container.xml', data: Buffer.from(container) },
    { name: 'OEBPS/content.opf', data: Buffer.from(opf) },
  ]);
  await assert.rejects(
    () => parseDocumentFile('bad-href.epub', zip),
    (error) => error.status === 400 && /编码无效/.test(error.message),
  );
});


test('EPUB 段落数超过 100,000 时按放宽后的片段上限正常解析', async () => {
  const paragraphCount = 100_050;
  const body = '<p>aa</p>'.repeat(paragraphCount);
  const container = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata><dc:title>Omnibus</dc:title></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
  const zip = buildZipBuffer([
    { name: 'META-INF/container.xml', data: Buffer.from(container) },
    { name: 'OEBPS/content.opf', data: Buffer.from(opf) },
    { name: 'OEBPS/ch1.xhtml', data: Buffer.from(`<html><body>${body}</body></html>`) },
  ]);
  const parsed = await parseDocumentFile('omnibus.epub', zip);
  assert.equal(parsed.format, 'epub');
  assert.ok(parsed.segments.length >= paragraphCount, '导入结果不能被旧的 100,000 段上限截断');
  assert.equal(new Set(parsed.segments.map((segment) => segment.id)).size, parsed.segments.length);
});

test('片段上限可接受超过 100,000 段，并在超过安全上限时拒绝', () => {
  const segments = Array.from({ length: 100_050 }, (_, index) => ({
    id: 's' + index, text: 'aa', kind: 'paragraph', contextPath: '正文',
  }));
  assert.equal(validateSegments(segments).length, 100_050);
  const oversized = new Array(MAX_DOCUMENT_SEGMENTS + 1).fill(null);
  assert.throws(() => validateSegments(oversized), (error) => error.status === 400 && /片段|segments/.test(error.message));
});

test('日志文件超过上限时滚动到 .1 且只保留一份滚动备份，磁盘占用有界', async () => {
  const { rotateLogFileIfNeeded } = await import('../src/log.ts');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vs-log-rotate-'));
  try {
    const file = path.join(dir, 'local-agent.log');
    const { writeFileSync, appendFileSync, existsSync, readFileSync } = await import('node:fs');
    writeFileSync(file, 'x'.repeat(500));
    assert.equal(rotateLogFileIfNeeded(file, 100), true);
    assert.equal(existsSync(file), false, '滚动后旧日志改名为 .1，等待下次追加重建');
    assert.equal(readFileSync(file + '.1', 'utf8').length, 500);
    appendFileSync(file, 'y'.repeat(200));
    rotateLogFileIfNeeded(file, 100);
    assert.equal(readFileSync(file + '.1', 'utf8'), 'y'.repeat(200), '第二次滚动覆盖旧 .1，不保留无限多代备份');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('归档项目会同步取消活动 Run 并中断本进程在飞控制器', async () => {
  const store = getDocumentProjectStore();
  const project = store.createProject({ title: '归档停止', format: 'txt', segments: [{ id: 'a1', text: 'Archive test.', contextPath: 'C1' }] });
  const run = store.createRun(project.projectId, { scope: { type: 'all' } });
  store.setRunStatus(project.projectId, run.runId, 'running');
  const controller = new AbortController();
  runAbortControllers.set(run.runId, controller);
  try {
    let statusCode = 0;
    const req = { method: 'DELETE', headers: {} };
    const res = { status(code) { statusCode = code; return this; }, set() { return this; }, json() {} };
    const url = new URL('http://127.0.0.1/api/documents/projects/' + project.projectId);
    assert.equal(await handleDocumentProjectRequest(req, res, url), true);
    assert.equal(statusCode, 200);
    assert.equal(store.getProject(project.projectId), null, '归档后 catalog 查询应返回空');
    assert.equal(store.getRunStatus(project.projectId, run.runId), 'cancelled');
    assert.equal(controller.signal.aborted, true);
  } finally {
    runAbortControllers.delete(run.runId);
  }
});
