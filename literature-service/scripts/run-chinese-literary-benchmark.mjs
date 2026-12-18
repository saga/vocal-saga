#!/usr/bin/env node
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_BATCH_SIZE = 32;

export function parseJsonl(text) {
  return String(text || '').split(/\r?\n/u).flatMap((line, index) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; }
    catch (error) { throw new Error('JSONL 第 ' + (index + 1) + ' 行无法解析：' + (error instanceof Error ? error.message : String(error))); }
  });
}

export function validateBenchmarkDataset(rows, { allowSmall = false } = {}) {
  if (!Array.isArray(rows)) throw new Error('Benchmark dataset 必须是 JSONL 对象数组。');
  if (rows.length > 200 || (!allowSmall && rows.length < 100) || (allowSmall && rows.length < 1)) {
    throw new Error(allowSmall
      ? 'Smoke dataset 必须包含 1-200 段。'
      : '正式 Benchmark 必须包含 100-200 段；少量样本只能使用 --allow-small 做连通性检查。');
  }
  const seen = new Set();
  let targetLang = '';
  let sourceLang = '';
  return rows.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('第 ' + (index + 1) + ' 条必须是对象。');
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const source = typeof row.source === 'string' ? row.source.trim() : '';
    const draft = typeof row.draft === 'string' ? row.draft.trim() : '';
    const genre = typeof row.genre === 'string' ? row.genre.trim() : '';
    const lang = typeof row.targetLang === 'string' && row.targetLang.trim() ? row.targetLang.trim() : 'zh-CN';
    const sourceLanguage = typeof row.sourceLang === 'string' && row.sourceLang.trim() ? row.sourceLang.trim() : 'en';
    if (!id || !source || !draft || !genre) throw new Error('第 ' + (index + 1) + ' 条缺少 id/source/draft/genre。');
    if (seen.has(id)) throw new Error('Benchmark segment ID 重复：' + id);
    seen.add(id);
    if (!/^zh(?:-CN|-TW)?$/iu.test(lang)) throw new Error('只支持中文目标语言，segment=' + id + ' targetLang=' + lang);
    if (targetLang && targetLang !== lang) throw new Error('同一 Benchmark 不允许混合目标语言。');
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/iu.test(sourceLanguage)) throw new Error('源语言必须是明确的语言代码；不支持 auto。segment=' + id);
    if (sourceLang && sourceLang !== sourceLanguage) throw new Error('同一 Benchmark 不允许混合源语言。');
    targetLang = lang;
    sourceLang = sourceLanguage;
    const rights = row.rights && typeof row.rights === 'object' ? row.rights : {};
    if (!['public-domain', 'user-owned', 'licensed'].includes(String(rights.basis || '')) ||
        typeof rights.reference !== 'string' || !rights.reference.trim()) {
      throw new Error('segment=' + id + ' 必须声明 rights.basis（public-domain/user-owned/licensed）和 rights.reference。');
    }
    return {
      id, source, draft, genre, sourceLang: sourceLanguage, targetLang: lang,
      rights: { basis: rights.basis, reference: rights.reference.trim(), notes: typeof rights.notes === 'string' ? rights.notes.trim() : '' },
    };
  });
}

export function summarizeEditorOutput(rows, output) {
  const translations = output?.translations && typeof output.translations === 'object' ? output.translations : {};
  const reviewedIds = new Set(Array.isArray(output?.reviewedIds)
    ? output.reviewedIds.filter((id) => typeof id === 'string')
    : []);
  const reviewed = rows.filter((row) => reviewedIds.has(row.id) && typeof translations[row.id] === 'string');
  const initialTranslations = output?.initialTranslations && typeof output.initialTranslations === 'object'
    ? output.initialTranslations : {};
  const edited = reviewed.filter((row) =>
    translations[row.id] !== (typeof initialTranslations[row.id] === 'string' ? initialTranslations[row.id] : row.draft));
  const findings = Array.isArray(output?.findings) ? output.findings : [];
  const aspectCounts = {};
  for (const finding of findings) {
    const aspect = typeof finding.editingAspect === 'string' ? finding.editingAspect : 'unspecified';
    aspectCounts[aspect] = (aspectCounts[aspect] || 0) + 1;
  }
  return {
    segmentCount: rows.length,
    reviewedCount: reviewed.length,
    editedCount: edited.length,
    unchangedCount: reviewed.length - edited.length,
    missingCount: rows.length - reviewed.length,
    missingIds: rows.filter((row) => !reviewedIds.has(row.id)).map((row) => row.id),
    editRatePercent: reviewed.length ? Math.round(edited.length / reviewed.length * 1000) / 10 : null,
    unchangedRatePercent: reviewed.length ? Math.round((reviewed.length - edited.length) / reviewed.length * 1000) / 10 : null,
    findingCount: findings.length,
    editingAspectCounts: aspectCounts,
  };
}

export function buildBlindReviewPacket(rows, first, second, swap = false) {
  const firstTranslations = first?.translations || {};
  const secondTranslations = second?.translations || {};
  const firstInitial = first?.initialTranslations || {};
  const secondInitial = second?.initialTranslations || {};
  const firstReviewed = new Set(Array.isArray(first?.reviewedIds) ? first.reviewedIds : []);
  const secondReviewed = new Set(Array.isArray(second?.reviewedIds) ? second.reviewedIds : []);
  const modelA = swap ? secondTranslations : firstTranslations;
  const modelB = swap ? firstTranslations : secondTranslations;
  const initialA = swap ? secondInitial : firstInitial;
  const initialB = swap ? firstInitial : secondInitial;
  const reviewedA = swap ? secondReviewed : firstReviewed;
  const reviewedB = swap ? firstReviewed : secondReviewed;
  const items = rows.map((row) => {
    const hasA = reviewedA.has(row.id) && typeof modelA[row.id] === 'string';
    const hasB = reviewedB.has(row.id) && typeof modelB[row.id] === 'string';
    return {
      id: row.id,
      genre: row.genre,
      targetLang: row.targetLang,
      source: row.source,
      referenceDraft: row.draft,
      candidateAInitial: hasA && typeof initialA[row.id] === 'string' ? initialA[row.id] : null,
      candidateBInitial: hasB && typeof initialB[row.id] === 'string' ? initialB[row.id] : null,
      candidateA: hasA ? modelA[row.id] : null,
      candidateAStatus: hasA ? 'reviewed' : 'missing',
      candidateB: hasB ? modelB[row.id] : null,
      candidateBStatus: hasB ? 'reviewed' : 'missing',
    };
  });
  return {
    packet: {
      version: 3,
      evaluationStage: 'final output from the production literary translation + medium bilingual review pipeline',
      instructions: '候选 A/B 的模型身份已隐藏。candidateA/B 是生产链路经过 medium 合并审校后的最终候选；candidateAInitial/BInitial 是同一链路的初译，仅作过程参考。只有 candidateStatus=reviewed 的最终候选才可评分；missing 不得用参考译文或初译代替。先独立评价中文自然度、叙述声音、人物差异、文学节奏和过度编辑，再对照原文评价忠实度。不要因为改动更多就给更高分。',
      rubric: {
        chineseNaturalness: '中文是否自然、准确、成熟；是否残留翻译腔。',
        narrativeVoice: '是否保留叙述距离、语域、语气和作者声音。',
        characterVoice: '人物对白是否有差异；是否凭空添加口头禅、方言或情绪。',
        literaryRhythm: '是否尊重长句、重复、停顿、留白和修辞。',
        fidelity: '是否漏译、增译，或改变视角、否定、指代、时态和语气强度。',
        overEditing: '是否为了润色而破坏原稿已有的准确表达或文学效果。',
      },
      items,
    },
    mapping: {
      candidateA: swap ? 'second' : 'first',
      candidateB: swap ? 'first' : 'second',
    },
  };
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function csvCell(value) {
  const text = String(value ?? '');
  return '"' + text.replace(/"/gu, '""') + '"';
}

function humanReviewCsv(rows, reviewerId) {
  const columns = [
    'reviewer_id', 'id',
    'candidateA_naturalness', 'candidateB_naturalness',
    'candidateA_narrative_voice', 'candidateB_narrative_voice',
    'candidateA_literary_rhythm', 'candidateB_literary_rhythm',
    'candidateA_fidelity', 'candidateB_fidelity',
    'candidateA_over_editing', 'candidateB_over_editing',
    'preference', 'candidateA_critical_fidelity_error',
    'candidateB_critical_fidelity_error', 'notes',
  ];
  return [
    columns.join(','),
    ...rows.map((row) => [reviewerId, row.id, ...columns.slice(2).map(() => '')].map(csvCell).join(',')),
  ].join('\n') + '\n';
}

function splitRowsIntoBatches(rows, maxSegments, maxSourceChars) {
  const batches = [];
  let current = [];
  let currentChars = 0;
  for (const row of rows) {
    const chars = row.source.length;
    if (current.length && (current.length >= maxSegments || currentChars + chars > maxSourceChars)) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(row);
    currentChars += chars;
  }
  if (current.length) batches.push(current);
  return batches;
}

async function waitForRun(store, projectId, runId) {
  const deadline = Date.now() + 60 * 60 * 1000;
  const terminal = new Set(['completed', 'partial', 'failed', 'cancelled', 'paused', 'awaiting_acceptance']);
  while (Date.now() < deadline) {
    const status = store.getRunStatus(projectId, runId);
    if (terminal.has(String(status))) return store.getRun(projectId, runId);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error('Benchmark Run 超过 60 分钟仍未结束：' + runId);
}

async function readAllRunEvents(store, projectId, runId) {
  const events = [];
  let afterEventId = 0;
  for (let pageIndex = 0; pageIndex < 100; pageIndex++) {
    const page = store.getEvents(projectId, runId, afterEventId, 1_000, false);
    if (!page.length) break;
    events.push(...page);
    const lastId = Number(page[page.length - 1]?.eventId || 0);
    if (!lastId || lastId <= afterEventId) throw new Error('Benchmark Run event pagination did not advance');
    afterEventId = lastId;
    if (page.length < 1_000) break;
    if (pageIndex === 99) throw new Error('Benchmark Run event history exceeds safe read limit');
  }
  return events;
}

/**
 * Run the same production document workflow used by the application:
 * create project -> create scoped Run -> startProjectTranslationRun -> translation ->
 * configured medium bilingual review -> server acceptance gate.
 */
async function runProductionModel(
  rows, config, modelKey, sourceLang, targetLang, batchSize, dependencies,
) {
  const { store, startProjectTranslationRun, buildLiterarySystemContent } = dependencies;
  const project = store.createProject({
    title: 'Chinese literary production benchmark ' + modelKey,
    format: 'txt',
    sourceFileName: 'literary-benchmark-' + modelKey + '.txt',
    segments: rows.map((row) => ({
      id: row.id,
      text: row.source,
      kind: 'paragraph',
      contextPath: row.genre,
    })),
    prompt: {
      name: 'Production literary benchmark',
      systemPrompt: buildLiterarySystemContent(sourceLang, targetLang),
      userPromptTemplate: '',
      sourceLang,
      targetLang,
      provider: config.provider,
      model: config.model,
      translationMode: 'literary',
      literaryReview: true,
      translationStrategy: {
        maxBatchSegments: batchSize,
        maxBatchSourceChars: 6_000,
        translationConcurrency: 1,
        reviewConcurrency: 1,
        reviewStrength: 'medium',
        precedingContextSegments: 2,
        contextBudgetChars: 8_000,
        maxModelAttempts: 2,
      },
      taskProfiles: {
        translation: {
          model: config.model,
          fallbackModel: '',
          thinkingMode: config.translationThinking,
          effort: config.translationEffort,
          promptCacheRetention: 'long',
        },
        accuracyReview: {
          model: config.accuracyModel,
          fallbackModel: '',
          thinkingMode: config.reviewThinking,
          effort: config.reviewEffort,
          promptCacheRetention: 'long',
        },
      },
    },
  });

  const translations = {};
  const initialTranslations = {};
  const reviewedIds = new Set();
  const acceptedIds = new Set();
  const findings = [];
  const batches = [];
  const runSummaries = [];
  const requestedBatches = splitRowsIntoBatches(rows, batchSize, 6_000);

  for (let batchOffset = 0; batchOffset < requestedBatches.length; batchOffset++) {
    const batch = requestedBatches[batchOffset];
    const run = store.createRun(project.projectId, {
      scope: { type: 'ids', ids: batch.map((row) => row.id) },
    });
    const started = startProjectTranslationRun(project.projectId, run.runId);
    if (!started?.accepted) throw new Error('生产 Run 未能启动：' + run.runId);
    const finalRun = await waitForRun(store, project.projectId, run.runId);
    const { db } = store.getProjectContext(project.projectId);
    const resultRows = db.prepare(
      'SELECT segment_id, translation_text, accepted FROM translation_results WHERE run_id = ? ORDER BY rowid',
    ).all(run.runId);

    // First record is the raw production translation; latest record is the post-review candidate.
    for (const row of resultRows) {
      const id = String(row.segment_id);
      const text = String(row.translation_text || '');
      if (!Object.prototype.hasOwnProperty.call(initialTranslations, id)) initialTranslations[id] = text;
      translations[id] = text;
      if (Number(row.accepted) === 1) acceptedIds.add(id);
    }

    const events = await readAllRunEvents(store, project.projectId, run.runId);
    const translationEvents = new Map();
    const completionEvents = new Map();
    for (const event of events) {
      const index = Number(event.payload?.batchIndex);
      if (!Number.isSafeInteger(index) || index < 1) continue;
      if (event.type === 'batch.translation.completed') translationEvents.set(index, event.payload);
      if (event.type === 'batch.completed') completionEvents.set(index, event.payload);
    }
    for (const [index, translated] of translationEvents) {
      const completed = completionEvents.get(index);
      const stagesPass = Array.isArray(completed?.reviewStages) &&
        completed.reviewStages.length > 0 &&
        completed.reviewStages.every((stage) => stage?.status === 'completed');
      if (completed?.reviewCompleted === true &&
          completed?.reviewStatus === 'completed' &&
          completed?.reviewDisposition === 'reviewed' &&
          completed?.qualityAccepted === true &&
          Number(completed?.unresolvedMustFixCount || 0) === 0 &&
          stagesPass) {
        for (const id of Array.isArray(translated.candidateSegmentIds) ? translated.candidateSegmentIds : []) {
          if (typeof id === 'string') reviewedIds.add(id);
        }
      }
      batches.push({
        runId: run.runId,
        batchIndex: index,
        candidateSegmentIds: Array.isArray(translated.candidateSegmentIds) ? translated.candidateSegmentIds : [],
        reviewScheduled: translated.reviewScheduled === true,
        reviewStatus: completed?.reviewStatus || 'missing',
        qualityAccepted: completed?.qualityAccepted === true,
        unresolvedMustFixCount: Number(completed?.unresolvedMustFixCount || 0),
        reviewStages: Array.isArray(completed?.reviewStages) ? completed.reviewStages : [],
      });
    }

    const detail = store.getRun(project.projectId, run.runId);
    for (const item of detail.findings || []) {
      findings.push({
        ...(item.finding && typeof item.finding === 'object' ? item.finding : {}),
        findingId: item.findingId,
        segmentId: item.segmentId,
        category: item.category,
        priority: item.priority,
        persistenceStatus: item.status,
        runId: run.runId,
      });
    }

    runSummaries.push({
      runId: run.runId,
      scopeSegmentIds: batch.map((row) => row.id),
      status: finalRun.status,
      counts: finalRun.counts,
      automaticAcceptanceBlocked: finalRun.automaticAcceptanceBlocked === true,
      translationModelEvents: events.filter((event) =>
        event.type === 'batch.prompt.ready' && event.payload?.stage === 'translate')
        .map((event) => ({
          model: event.payload.model,
          thinkingMode: event.payload.thinkingMode,
          effort: event.payload.effort,
        })),
      reviewUsage: events.filter((event) =>
        event.type === 'model.usage' && String(event.payload?.stage || '').includes('review')),
      modelUsage: events.filter((event) => event.type === 'model.usage'),
    });

    // An unresolved review gate is an expected benchmark outcome, not permission to
    // start another Run against the same project while candidates are still pending.
    if (!['completed', 'partial'].includes(String(finalRun.status))) break;
  }

  const output = {
    translations,
    initialTranslations,
    findings,
    batches,
    runSummaries,
    reviewedIds: Array.from(reviewedIds),
    acceptedIds: Array.from(acceptedIds),
    missingIds: rows.filter((row) => typeof translations[row.id] !== 'string').map((row) => row.id),
  };
  return {
    ...output,
    metrics: {
      ...summarizeEditorOutput(rows, output),
      acceptedCount: acceptedIds.size,
      unacceptedCandidateCount: Object.keys(translations).length - acceptedIds.size,
      reviewedCount: reviewedIds.size,
      reviewFindingCount: findings.length,
      unresolvedMustFixFindingCount: findings.filter((item) =>
        item.priority === 'must_fix' && item.persistenceStatus === 'pending').length,
    },
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (!value.startsWith('--')) continue;
    const key = value.slice(2);
    if (['allow-small', 'validate-only'].includes(key)) args[key] = true;
    else args[key] = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dataset) {
    throw new Error('用法：npm run benchmark:chinese-literary -- --dataset <dataset.jsonl> --model-a <model> --model-b <model> --accuracy-model <model> --provider workbuddy --output <dir>');
  }
  const datasetPath = path.resolve(args.dataset);
  const rows = validateBenchmarkDataset(parseJsonl(await readFile(datasetPath, 'utf8')), { allowSmall: !!args['allow-small'] });
  // Load the same service .env before importing config-dependent modules, then isolate all benchmark data.
  const serviceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const envPath = process.env.LOCAL_AGENT_ENV_FILE?.trim()
    ? path.resolve(process.env.LOCAL_AGENT_ENV_FILE)
    : path.join(serviceDir, '.env');
  if (existsSync(envPath)) process.loadEnvFile(envPath);

  const sourceLang = String(args['source-lang'] || rows[0].sourceLang);
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/iu.test(sourceLang)) throw new Error('source-lang 必须是明确的语言代码；不支持 auto。');
  const datasetHash = sha256(JSON.stringify({ sourceLang, rows }));
  if (args['validate-only']) {
    process.stdout.write(JSON.stringify({ valid: true, segmentCount: rows.length, sourceLang, targetLang: rows[0].targetLang, datasetHash }, null, 2) + '\n');
    return;
  }

  const provider = String(args.provider || process.env.CHINESE_LITERARY_BENCHMARK_PROVIDER || 'workbuddy');
  const modelA = String(args['model-a'] || process.env.CHINESE_LITERARY_BENCHMARK_MODEL_A || '');
  const modelB = String(args['model-b'] || process.env.CHINESE_LITERARY_BENCHMARK_MODEL_B || '');
  const accuracyModel = String(args['accuracy-model'] || process.env.CHINESE_LITERARY_BENCHMARK_ACCURACY_MODEL || '');
  const translationThinking = String(args['translation-thinking'] || 'disabled');
  const translationEffort = String(args['translation-effort'] || 'low');
  const reviewThinking = String(args['review-thinking'] || 'adaptive');
  const reviewEffort = String(args['review-effort'] || 'medium');
  const validThinking = ['disabled', 'adaptive', 'enabled'];
  const validEffort = ['low', 'medium', 'high', 'xhigh'];
  if (provider !== 'workbuddy' || !modelA || !modelB || !accuracyModel || modelA === modelB) {
    throw new Error('生产 Benchmark 当前要求 provider=workbuddy，并显式提供不同的 model-a/model-b 与 accuracy-model；不会静默回退到未验证配置。');
  }
  if (!validThinking.includes(translationThinking) || !validThinking.includes(reviewThinking) ||
      !validEffort.includes(translationEffort) || !validEffort.includes(reviewEffort)) {
    throw new Error('thinking 参数必须是 disabled/adaptive/enabled；effort 参数必须是 low/medium/high/xhigh。');
  }
  const batchSize = Math.max(1, Math.min(12, Number(args['batch-size']) || 12));
  const runId = randomUUID();
  const outputDir = path.resolve(args.output || path.join('benchmarks', 'results', new Date().toISOString().replace(/[:.]/gu, '-')));
  await mkdir(outputDir, { recursive: true });

  const isolatedDataDir = await mkdtemp(path.join(os.tmpdir(), 'vocal-saga-literary-benchmark-'));
  process.env.LOCAL_AGENT_DATA_DIR = isolatedDataDir;
  process.env.LOCAL_AGENT_DATABASE = path.join(isolatedDataDir, 'local-agent.sqlite');
  process.env.LOCAL_AGENT_WORKDIR ||= process.cwd();
  process.env.LOCAL_AGENT_LOG_FILE = path.join(isolatedDataDir, 'benchmark.log');

  let storeForCleanup;
  try {
    const [{ getDocumentProjectStore }, { startProjectTranslationRun }, { buildLiterarySystemContent }] = await Promise.all([
      import('../src/documents/projectStore.ts'),
      import('../src/documents/translationRun.ts'),
      import('../../lib/translate/service/prompt-style.ts'),
    ]);
    const store = getDocumentProjectStore();
    storeForCleanup = store;
    store.initialize();
    const config = {
      provider, accuracyModel,
      translationThinking, translationEffort, reviewThinking, reviewEffort,
    };
    process.stdout.write('Running the production Literature Service pipeline for model A and model B concurrently...\n');
    const dependencies = { store, startProjectTranslationRun, buildLiterarySystemContent };
    const [first, second] = await Promise.all([
      runProductionModel(rows, { ...config, model: modelA }, 'first', sourceLang, rows[0].targetLang, batchSize, dependencies),
      runProductionModel(rows, { ...config, model: modelB }, 'second', sourceLang, rows[0].targetLang, batchSize, dependencies),
    ]);

    const swap = randomInt(0, 2) === 1;
    const blind = buildBlindReviewPacket(rows, first, second, swap);
    const modelResults = {
      runId, datasetHash, segmentCount: rows.length, sourceLang, targetLang: rows[0].targetLang,
      workflow: 'production-translation-and-medium-bilingual-review',
      provider,
      settings: {
        translationThinking, translationEffort,
        reviewThinking, reviewEffort,
        reviewStrength: 'medium',
        modelFallback: 'disabled for translation and bilingual review to prevent mixed-model candidates',
        batchSize,
        contextPolicy: 'production selected-ID scope; lightweight context for scopes within 12 segments and 6000 source chars',
      },
      models: {
        first: { model: modelA, metrics: first.metrics, runs: first.runSummaries, findings: first.findings },
        second: { model: modelB, metrics: second.metrics, runs: second.runSummaries, findings: second.findings },
      },
      outputs: {
        first: { initialTranslations: first.initialTranslations, translations: first.translations },
        second: { initialTranslations: second.initialTranslations, translations: second.translations },
      },
    };
    const mapping = {
      runId, datasetHash,
      candidateA: swap ? { provider, model: modelB } : { provider, model: modelA },
      candidateB: swap ? { provider, model: modelA } : { provider, model: modelB },
    };
    const complete = first.metrics.missingCount === 0 &&
      second.metrics.missingCount === 0 &&
      first.metrics.reviewedCount === rows.length &&
      second.metrics.reviewedCount === rows.length &&
      first.metrics.acceptedCount === rows.length &&
      second.metrics.acceptedCount === rows.length;
    const status = complete ? 'complete' : 'incomplete';
    const reviewerDir = path.join(outputDir, 'reviewer');
    const privateDir = path.join(outputDir, 'private');
    await Promise.all([
      mkdir(reviewerDir, { recursive: true }),
      mkdir(privateDir, { recursive: true }),
    ]);
    const manifest = {
      version: 3, runId, createdAt: new Date().toISOString(), datasetPath,
      datasetHash, segmentCount: rows.length, sourceLang, targetLang: rows[0].targetLang,
      workflow: 'production-translation-and-medium-bilingual-review',
      provider, batchSize, status,
      settings: {
        translationThinking, translationEffort,
        reviewThinking, reviewEffort,
        reviewStrength: 'medium',
        modelFallback: 'disabled for translation and bilingual review to prevent mixed-model candidates',
        contextPolicy: 'production selected-ID scope; lightweight context for scopes within 12 segments and 6000 source chars',
      },
      coverage: {
        modelA: { translated: Object.keys(first.translations).length, reviewed: first.metrics.reviewedCount, accepted: first.metrics.acceptedCount, missing: first.metrics.missingCount },
        modelB: { translated: Object.keys(second.translations).length, reviewed: second.metrics.reviewedCount, accepted: second.metrics.acceptedCount, missing: second.metrics.missingCount },
      },
      note: 'Share only reviewer/. The private/ directory contains model identities, original texts, raw outputs and execution records; keep it separate until all independent ratings are locked.',
    };
    const reviewerFiles = [
      'reviewer/blind-review-packet.json',
      'reviewer/human-review-reviewer-1.csv',
      'reviewer/human-review-reviewer-2.csv',
    ];
    const privateFiles = ['private/blind-mapping.json', 'private/model-results.json'];
    await Promise.all([
      writeFile(path.join(reviewerDir, 'blind-review-packet.json'), JSON.stringify(blind.packet, null, 2) + '\n', 'utf8'),
      writeFile(path.join(privateDir, 'blind-mapping.json'), JSON.stringify(mapping, null, 2) + '\n', 'utf8'),
      writeFile(path.join(privateDir, 'model-results.json'), JSON.stringify(modelResults, null, 2) + '\n', 'utf8'),
      writeFile(path.join(outputDir, 'run-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8'),
      writeFile(path.join(reviewerDir, 'human-review-reviewer-1.csv'), humanReviewCsv(blind.packet.items, 'reviewer-1'), 'utf8'),
      writeFile(path.join(reviewerDir, 'human-review-reviewer-2.csv'), humanReviewCsv(blind.packet.items, 'reviewer-2'), 'utf8'),
    ]);
    process.stdout.write(JSON.stringify({
      completed: complete, status, runId, segmentCount: rows.length, outputDir,
      reviewerDir, privateDir, reviewerFiles, privateFiles,
      modelA: first.metrics, modelB: second.metrics,
    }, null, 2) + '\n');
    if (!complete) process.exitCode = 2;
  } finally {
    if (storeForCleanup) {
      for (const db of storeForCleanup.projectDbs.values()) {
        try { db.close(); } catch { /* best-effort close before removing the isolated database directory */ }
      }
      try { storeForCleanup.catalog?.close(); } catch { /* best-effort close before cleanup */ }
    }
    await rm(isolatedDataDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  });
}
