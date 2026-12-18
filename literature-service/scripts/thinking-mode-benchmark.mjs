#!/usr/bin/env node
/**
 * 文学初译 thinkingMode 自循环对比 CLI。
 *
 * 目标
 * ----
 * 针对「文学初译」这一步，用完全相同的原文页面、项目 Prompt 与批次划分，只改变
 * thinkingMode（adaptive 自适应 / disabled 不思考 / enabled 思考），比较哪种配置的
 * 译文质量更好。翻译模型默认 minimax-m4，显式使用 300K context window；随后由
 * deepseek-v4-pro 以盲评方式（每段候选 A/B/C 独立随机置换）打分并排序。
 *
 * 自循环
 * ------
 * 1. 翻译自愈：每个批次若模型漏段/格式失败，只重试缺失 ID（有界次数）。
 * 2. 审校闭环：每轮重新随机候选标签（消除位置偏置），按片段重新打分；
 *    达到最少轮次且领先者稳定、领先幅度 >= --stop-margin 即停，否则继续，最多 --max-review-rounds 轮。
 * 3. 输出建议配置：把胜出配置整理成可直接回填项目的 taskProfiles.translation 片段。
 *
 * 只读承诺
 * --------
 * - 以 readOnly 打开项目 SQLite 读取原文、Prompt 与最新文学记忆，不写项目库；
 * - 只调用运行中的本机服务 HTTP 端点（/v1/chat/completions），不创建项目/Run/候选；
 * - 所有产物写到 --out 目录（默认系统临时目录），不改生产数据。
 *
 * 前置条件
 * --------
 * 服务的 /api/codebuddy/config-options 必须对所用模型提供对应 context window 档位。
 * 如果模型目录缺少元数据，需要在服务工作目录的 .codebuddy/models.json 中为该模型补充
 * maxInputTokens 与 contextWindow.supportedLengths（见 README「WorkBuddy / CodeBuddy context-window 档位」）。
 *
 * 用法
 * ----
 *   npm run benchmark:thinking-modes -- --project <id> --page 1 --page-size 80
 *   node --import tsx scripts/thinking-mode-benchmark.mjs translate --out <dir>
 *   node --import tsx scripts/thinking-mode-benchmark.mjs review --out <dir>
 *   node --import tsx scripts/thinking-mode-benchmark.mjs --help
 *
 * 环境变量：LOCAL_AGENT_URL（默认 http://127.0.0.1:8789）、LOCAL_AGENT_TOKEN、
 *           LOCAL_AGENT_DATA_DIR（默认 ~/.vocal-saga-local-agent）
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { buildBatches } from '../src/documents/translationBatchPlan.ts';
import { applyRunLanguageDirection } from '../src/documents/languageMatch.ts';
import {
  buildBatchOutputConstraint,
  buildUserPrompt,
  parseTranslations,
} from '../src/documents/translationPrompt.ts';
import {
  LITERARY_RUNTIME_CONTRACT,
  TRANSLATION_SCHEMA,
} from '../src/documents/translationSchema.ts';

// ── 常量 ────────────────────────────────────────────────────────────────────

/** 支持的思考模式与中文标签（与 taskProfiles 的 CodeBuddyThinkingMode 一致）。 */
export const THINKING_MODES = ['adaptive', 'disabled', 'enabled'];
export const THINKING_MODE_LABELS = {
  adaptive: '自适应',
  disabled: '不思考',
  enabled: '思考',
};
export const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
export const REVIEW_LABELS = ['A', 'B', 'C', 'D', 'E'];

/** 综合分权重：忠实度优先，其次中文自然度与文学性。 */
export const SCORE_WEIGHTS = { fidelity: 0.4, naturalness: 0.3, literary: 0.3 };

const DEFAULT_PAGE_SIZE = 80;
const COMMANDS = new Set(['run', 'translate', 'review', 'help']);

export const DEFAULT_OPTIONS = {
  command: 'run',
  project: '',
  page: 1,
  pageSize: DEFAULT_PAGE_SIZE,
  model: 'minimax-m4',
  contextWindow: 300_000,
  modes: [...THINKING_MODES],
  efforts: ['low'],
  reviewer: 'deepseek-v4-pro',
  reviewerThinking: 'adaptive',
  reviewerEffort: 'low',
  reviewerContextWindow: null,
  reviewChunkSize: 4,
  minReviewRounds: 2,
  maxReviewRounds: 3,
  stopMargin: 0.25,
  reviewAttempts: 2,
  maxAttempts: 2,
  concurrency: 3,
  reviewConcurrency: 3,
  requestTimeoutMs: 240_000,
  seed: 'thinking-mode-loop',
  out: '',
  dataDir: '',
  baseUrl: process.env.LOCAL_AGENT_URL || 'http://127.0.0.1:8789',
  token: process.env.LOCAL_AGENT_TOKEN || '',
  resume: false,
};

// ── 命令行解析 ──────────────────────────────────────────────────────────────

function parseInteger(name, raw, min = 1) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`--${name} 必须是 >= ${min} 的整数，收到：${raw}`);
  }
  return value;
}

function parseList(raw) {
  return String(raw).split(',').map((item) => item.trim()).filter(Boolean);
}

/** 打印用法（--help）。 */
export function usageText() {
  return [
    '文学初译 thinkingMode 自循环盲评 CLI',
    '',
    '用法：',
    '  node --import tsx scripts/thinking-mode-benchmark.mjs [run|translate|review] [options]',
    '',
    '命令：',
    '  run        翻译 + 多轮盲评 + 输出报告（默认）',
    '  translate  只执行文学初译，写 <out>/translations.json',
    '  review     复用 <out>/translations.json 执行盲评闭环，写报告',
    '',
    '常用选项：',
    '  --project=<id>              项目 ID；默认选最近有翻译运行的项目',
    '  --page=<n>                  页码，从 1 开始（默认 1）',
    '  --page-size=<n>             每页片段数（默认 80）',
    '  --model=<id>                初译模型（默认 minimax-m4）',
    '  --context-window=<tokens>   上下文窗口档位（默认 300000）',
    '  --modes=a,b,c               thinkingMode 列表（默认 adaptive,disabled,enabled）',
    '  --efforts=low[,high]        推理强度列表（默认 low，与项目配置一致）',
    '  --reviewer=<id>             盲评模型（默认 deepseek-v4-pro）',
    '  --reviewer-thinking=<mode>  盲评思考模式（默认 adaptive）',
    '  --reviewer-effort=<effort>  盲评推理强度（默认 low；大块+高 effort 容易超过 180s 服务超时）',
    '  --reviewer-context-window=n 盲评上下文窗口（默认与 --context-window 相同）',
    '  --review-chunk-size=<n>     每次盲评请求包含的片段数（默认 4，控制单次审校 < 180s）',
    '  --min-review-rounds=<n>     最少盲评轮次（默认 2）',
    '  --max-review-rounds=<n>     最多盲评轮次（默认 3）',
    '  --stop-margin=<score>       领先达到该分值且连续两轮领先者一致即停止（默认 0.25）',
    '  --concurrency=<n>           翻译并发（默认 3）',
    '  --review-concurrency=<n>    盲评并发（默认 3）',
    '  --max-attempts=<n>          单批翻译缺失重试上限（默认 2）',
    '  --review-attempts=<n>       单个盲评分块重试上限（默认 2）',
    '  --out=<dir>                 输出目录（默认系统临时目录）',
    '  --base-url=<url>            本机服务地址（默认 http://127.0.0.1:8789）',
    '  --token=<token>             鉴权 token（默认 LOCAL_AGENT_TOKEN）',
    '  --data-dir=<dir>            数据目录（默认 LOCAL_AGENT_DATA_DIR 或 ~/.vocal-saga-local-agent）',
    '  --seed=<string>             盲评随机种子（默认 thinking-mode-loop）',
    '  --resume                    复用输出目录里已完成的译文',
    '  --help                      显示本帮助',
  ].join('\n');
}

/**
 * 解析 argv。支持 `--key=value`、`--key value` 与布尔开关 `--resume` / `--help`。
 * 未知参数与非法取值直接抛错（不静默忽略）。
 */
export function parseCliArgs(argv) {
  const opts = { ...DEFAULT_OPTIONS, modes: [...DEFAULT_OPTIONS.modes], efforts: [...DEFAULT_OPTIONS.efforts] };
  let command = '';
  const stringFlags = new Map([
    ['project', 'project'], ['page', 'page'], ['page-size', 'pageSize'], ['model', 'model'],
    ['context-window', 'contextWindow'], ['modes', 'modes'], ['efforts', 'efforts'], ['effort', 'efforts'],
    ['reviewer', 'reviewer'], ['reviewer-thinking', 'reviewerThinking'], ['reviewer-effort', 'reviewerEffort'],
    ['reviewer-context-window', 'reviewerContextWindow'], ['review-chunk-size', 'reviewChunkSize'],
    ['min-review-rounds', 'minReviewRounds'], ['max-review-rounds', 'maxReviewRounds'],
    ['stop-margin', 'stopMargin'], ['review-attempts', 'reviewAttempts'], ['max-attempts', 'maxAttempts'],
    ['concurrency', 'concurrency'], ['review-concurrency', 'reviewConcurrency'],
    ['request-timeout-ms', 'requestTimeoutMs'], ['seed', 'seed'], ['out', 'out'],
    ['data-dir', 'dataDir'], ['base-url', 'baseUrl'], ['token', 'token'],
  ]);

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      opts.command = 'help';
      continue;
    }
    if (arg === '--resume') {
      opts.resume = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      if (!command) {
        command = arg;
        continue;
      }
      throw new Error('多余的参数：' + arg);
    }
    const equal = arg.indexOf('=');
    const key = equal > 0 ? arg.slice(2, equal) : arg.slice(2);
    let raw;
    if (equal > 0) {
      raw = arg.slice(equal + 1);
    } else {
      raw = argv[++index];
      if (raw === undefined) throw new Error('--' + key + ' 缺少值');
    }
    const target = stringFlags.get(key);
    if (!target) throw new Error('未知选项：--' + key);
    opts[target] = raw;
  }

  if (command) opts.command = command;
  if (!COMMANDS.has(opts.command)) throw new Error('未知命令：' + opts.command + '（可用：run / translate / review / help）');
  if (opts.command === 'help') return opts;

  opts.page = parseInteger('page', opts.page, 1);
  opts.pageSize = parseInteger('page-size', opts.pageSize, 1);
  opts.contextWindow = parseInteger('context-window', opts.contextWindow, 1);
  opts.reviewChunkSize = parseInteger('review-chunk-size', opts.reviewChunkSize, 1);
  opts.minReviewRounds = parseInteger('min-review-rounds', opts.minReviewRounds, 1);
  opts.maxReviewRounds = parseInteger('max-review-rounds', opts.maxReviewRounds, 1);
  opts.reviewAttempts = parseInteger('review-attempts', opts.reviewAttempts, 1);
  opts.maxAttempts = parseInteger('max-attempts', opts.maxAttempts, 1);
  opts.concurrency = parseInteger('concurrency', opts.concurrency, 1);
  opts.reviewConcurrency = parseInteger('review-concurrency', opts.reviewConcurrency, 1);
  opts.requestTimeoutMs = parseInteger('request-timeout-ms', opts.requestTimeoutMs, 1_000);
  opts.stopMargin = Number(opts.stopMargin);
  if (!Number.isFinite(opts.stopMargin) || opts.stopMargin < 0) {
    throw new Error('--stop-margin 必须是非负数');
  }
  if (opts.maxReviewRounds < opts.minReviewRounds) {
    throw new Error('--max-review-rounds 不能小于 --min-review-rounds');
  }
  if (opts.reviewerContextWindow == null || opts.reviewerContextWindow === '') {
    opts.reviewerContextWindow = opts.contextWindow;
  } else {
    opts.reviewerContextWindow = parseInteger('reviewer-context-window', opts.reviewerContextWindow, 1);
  }

  opts.modes = Array.isArray(opts.modes) ? opts.modes : parseList(opts.modes);
  opts.efforts = Array.isArray(opts.efforts) ? opts.efforts : parseList(opts.efforts);
  // --effort a,b 与 --efforts 等价；空列表直接报错。
  if (!opts.modes.length) throw new Error('--modes 不能为空');
  if (!opts.efforts.length) throw new Error('--efforts 不能为空');
  for (const mode of opts.modes) {
    if (!THINKING_MODES.includes(mode)) throw new Error('不支持的 thinkingMode：' + mode + '（可用：' + THINKING_MODES.join(',') + '）');
  }
  for (const effort of opts.efforts) {
    if (!EFFORTS.includes(effort)) throw new Error('不支持的 effort：' + effort + '（可用：' + EFFORTS.join(',') + '）');
  }
  if (!THINKING_MODES.includes(opts.reviewerThinking)) {
    throw new Error('不支持的 reviewer-thinking：' + opts.reviewerThinking);
  }
  if (!EFFORTS.includes(opts.reviewerEffort)) throw new Error('不支持的 reviewer-effort：' + opts.reviewerEffort);
  opts.modes = [...new Set(opts.modes)];
  opts.efforts = [...new Set(opts.efforts)];
  if (opts.out) opts.out = path.resolve(opts.out);
  return opts;
}

// ── 参数组合与盲评随机置换 ──────────────────────────────────────────────────

/**
 * 生成待比较的配置变体：thinkingMode × effort 的笛卡尔积。
 * 单 effort 时变体 id 就是 thinkingMode（adaptive/disabled/enabled）以便阅读；
 * 多 effort 时用 `<mode>@<effort>` 区分。
 */
export function planVariants({ modes, efforts }) {
  const multiEffort = efforts.length > 1;
  const variants = [];
  for (const mode of modes) {
    for (const effort of efforts) {
      const id = multiEffort ? mode + '@' + effort : mode;
      const label = multiEffort
        ? THINKING_MODE_LABELS[mode] + ' / ' + effort
        : THINKING_MODE_LABELS[mode];
      variants.push({ id, thinkingMode: mode, effort, label });
    }
  }
  return variants;
}

/** 由种子字符串取 32 位整数，供确定性洗牌使用。 */
function seedToUint32(seed) {
  const digest = createHash('sha256').update(String(seed)).digest();
  return digest.readUInt32LE(0) >>> 0;
}

/** mulberry32 确定性 PRNG，返回 [0,1)。 */
function mulberry32(state) {
  let value = state >>> 0;
  return () => {
    value = (value + 0x6D2B79F5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher–Yates 确定性洗牌，不修改原数组。 */
export function shuffleDeterministic(items, seed) {
  const result = [...items];
  const random = mulberry32(seedToUint32(seed));
  for (let index = result.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

/**
 * 为某个片段的候选随机分配盲评标签。每个片段独立置换，跨轮次用不同种子，
 * 让位置偏置在多轮与多片段之间抵消。返回 { A: variantId, ... }。
 */
export function assignLabels(variantIds, seed, round, segmentId) {
  if (variantIds.length > REVIEW_LABELS.length) {
    throw new Error('候选数超过盲评标签上限：' + variantIds.length);
  }
  const labels = REVIEW_LABELS.slice(0, variantIds.length);
  const shuffled = shuffleDeterministic(variantIds, `${seed}|round=${round}|segment=${segmentId}`);
  const mapping = {};
  labels.forEach((label, index) => { mapping[label] = shuffled[index]; });
  return mapping;
}

// ── 项目/页面读取（只读）────────────────────────────────────────────────────

function resolveDataDir(opts) {
  return path.resolve(
    opts.dataDir
    || process.env.LOCAL_AGENT_DATA_DIR
    || path.join(os.homedir(), '.vocal-saga-local-agent'),
  );
}

function readJsonColumn(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 解析项目：显式 --project 必须存在；否则优先选最近更新且确实有 translation_runs 的项目，
 * 避免把最近创建的空测试项目当成默认目标。
 */
export function resolveProject(dataDir, projectId) {
  const catalogPath = path.join(dataDir, 'documents', 'catalog.sqlite');
  let catalogRows = [];
  if (existsSync(catalogPath)) {
    const db = new DatabaseSync(catalogPath, { readOnly: true });
    try {
      catalogRows = db.prepare(
        'SELECT project_id, title, format, updated_at FROM document_projects ORDER BY updated_at DESC, rowid DESC',
      ).all();
    } finally {
      db.close();
    }
  }
  const hasRuns = (id) => {
    const sqlitePath = path.join(dataDir, 'documents', id, 'project.sqlite');
    if (!existsSync(sqlitePath)) return false;
    try {
      const db = new DatabaseSync(sqlitePath, { readOnly: true });
      try {
        const row = db.prepare('SELECT COUNT(*) AS n FROM translation_runs').get();
        return Number(row?.n || 0) > 0;
      } finally {
        db.close();
      }
    } catch {
      return false;
    }
  };
  if (projectId) {
    const row = catalogRows.find((item) => item.project_id === projectId);
    const dir = path.join(dataDir, 'documents', projectId);
    if (!existsSync(path.join(dir, 'project.sqlite'))) {
      throw new Error('找不到项目：' + projectId + '（期望 ' + path.join(dir, 'project.sqlite') + '）');
    }
    return {
      projectId,
      title: row?.title || projectId,
      format: row?.format || 'txt',
      dir,
      sqlitePath: path.join(dir, 'project.sqlite'),
    };
  }
  const preferred = catalogRows.find((row) => hasRuns(row.project_id))
    || catalogRows.find((row) => existsSync(path.join(dataDir, 'documents', row.project_id, 'project.sqlite')));
  if (!preferred) {
    throw new Error('在 ' + path.join(dataDir, 'documents') + ' 找不到任何项目；请用 --project 指定。');
  }
  return {
    projectId: preferred.project_id,
    title: preferred.title,
    format: preferred.format,
    dir: path.join(dataDir, 'documents', preferred.project_id),
    sqlitePath: path.join(dataDir, 'documents', preferred.project_id, 'project.sqlite'),
  };
}

/**
 * 读取项目上下文（只读）：当前来源版本、最新 Prompt 与最新文学记忆。
 * 不加载 Run 专属 TranslationBrief，保证所有变体的输入提示逐字一致。
 */
export function loadProjectSnapshot(project) {
  const db = new DatabaseSync(project.sqlitePath, { readOnly: true });
  try {
    const metaRows = db.prepare('SELECT key, value FROM project_meta').all();
    const meta = new Map(metaRows.map((row) => [row.key, row.value]));
    const sourceRevisionId = meta.get('current_source_revision_id') || '';
    if (!sourceRevisionId) throw new Error('项目缺少 current_source_revision_id');
    const promptRow = db.prepare(
      'SELECT prompt_revision_id, system_prompt, user_prompt_template, config_json, created_at FROM prompt_revisions ' +
      'ORDER BY created_at DESC, rowid DESC LIMIT 1',
    ).get();
    if (!promptRow) throw new Error('项目还没有 Prompt 修订');
    const config = readJsonColumn(promptRow.config_json);
    const memoryRow = db.prepare(
      'SELECT memory_revision_id, memory_json FROM literary_memory_revisions ORDER BY created_at DESC, rowid DESC LIMIT 1',
    ).get();
    const totalRow = db.prepare(
      'SELECT COUNT(*) AS n FROM source_segments WHERE source_revision_id = ?',
    ).get(sourceRevisionId);
    return {
      project: { projectId: project.projectId, title: project.title, format: project.format },
      sourceRevisionId,
      totalSegments: Number(totalRow?.n || 0),
      prompt: {
        promptRevisionId: promptRow.prompt_revision_id,
        systemPrompt: dashboardText(promptRow.system_prompt),
        userPromptTemplate: dashboardText(promptRow.user_prompt_template),
        config,
      },
      memory: readJsonColumn(memoryRow?.memory_json || ''),
    };
  } finally {
    db.close();
  }
}

function dashboardText(value) {
  return typeof value === 'string' ? value : '';
}

/** 把 source_segments 行转成 TranslationItem 结构；null 字段保持 undefined 以对齐生产序列化。 */
function rowToItem(row) {
  return {
    id: String(row.segment_id),
    text: String(row.text),
    kind: String(row.kind || 'paragraph'),
    contextPath: String(row.context_path || ''),
    ...(row.page != null ? { page: row.page } : {}),
    ...(row.level != null ? { level: row.level } : {}),
    ...(row.marker != null ? { marker: row.marker } : {}),
  };
}

/** 读取指定页的原文片段（按 ordinal 升序）。 */
export function loadPageSegments(project, snapshot, page, pageSize) {
  const db = new DatabaseSync(project.sqlitePath, { readOnly: true });
  try {
    const offset = (page - 1) * pageSize;
    const rows = db.prepare(
      'SELECT segment_id, ordinal, text, kind, context_path, page, level, marker FROM source_segments ' +
      'WHERE source_revision_id = ? ORDER BY ordinal LIMIT ? OFFSET ?',
    ).all(snapshot.sourceRevisionId, pageSize, offset);
    return rows.map((row) => ({
      ...rowToItem(row),
      ordinal: Number(row.ordinal),
    }));
  } finally {
    db.close();
  }
}

/**
 * 读取某批首个片段之前的上下文，语义对齐 projectStoreRuns.getPrecedingSegments：
 * 优先同章节前 N 段，不够时退到全书前 N 段；文本截到 900 字符。
 */
export function loadPrecedingSegments(project, snapshot, firstSegmentId, limit = 4) {
  const bounded = Math.max(0, Math.min(6, Math.floor(limit)));
  if (!bounded) return [];
  const db = new DatabaseSync(project.sqlitePath, { readOnly: true });
  try {
    const current = db.prepare(
      'SELECT ordinal, context_path FROM source_segments WHERE source_revision_id = ? AND segment_id = ?',
    ).get(snapshot.sourceRevisionId, firstSegmentId);
    if (typeof current?.ordinal !== 'number') return [];
    const sameChapter = current.context_path
      ? db.prepare(
          'SELECT segment_id, text, kind, context_path, page, level, marker FROM source_segments ' +
          'WHERE source_revision_id = ? AND ordinal < ? AND context_path = ? ORDER BY ordinal DESC LIMIT ?',
        ).all(snapshot.sourceRevisionId, current.ordinal, current.context_path, bounded)
      : [];
    const rows = sameChapter.length ? sameChapter : db.prepare(
      'SELECT segment_id, text, kind, context_path, page, level, marker FROM source_segments ' +
      'WHERE source_revision_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?',
    ).all(snapshot.sourceRevisionId, current.ordinal, bounded);
    return rows.reverse().map((row) => ({
      ...rowToItem(row),
      text: String(row.text).slice(0, 900),
    }));
  } finally {
    db.close();
  }
}

// ── 翻译提示构建 ────────────────────────────────────────────────────────────

/**
 * 复用生产「文学初译」的 Prompt 组装：项目系统提示 + 运行语言方向 + 文学运行时契约，
 * 以及项目用户模板 / 片段负载 / 批次输出约束。不注入 Run 专属 TranslationBrief，
 * 让三种 thinkingMode 的输入逐字一致。
 */
export function buildTranslationPrompt({ snapshot, run, items, preceding }) {
  const context = {
    project: snapshot.project,
    prompt: {
      systemPrompt: snapshot.prompt.systemPrompt,
      userPromptTemplate: snapshot.prompt.userPromptTemplate,
      config: snapshot.prompt.config,
    },
    run,
    memory: snapshot.memory,
  };
  const baseUserPrompt = buildUserPrompt(
    snapshot.prompt.userPromptTemplate,
    items,
    context,
    preceding,
    null,
    undefined,
  );
  const userPrompt = baseUserPrompt + buildBatchOutputConstraint(items);
  const systemPrompt = [
    applyRunLanguageDirection(snapshot.prompt.systemPrompt || '', run),
    'CURRENT RUN LANGUAGE (server-enforced): source=' + String(run.sourceLang || 'auto') +
      '; target=' + String(run.targetLang || 'zh') +
      '. Translate from the source language to the target language; if source=auto, identify it from the current source text.',
    LITERARY_RUNTIME_CONTRACT,
  ].filter(Boolean).join('\n\n');
  return { systemPrompt, userPrompt };
}

// ── HTTP 调用 ───────────────────────────────────────────────────────────────

function endpoint(baseUrl, pathname) {
  return baseUrl.replace(/\/$/, '') + pathname;
}

async function fetchJson(url, options = {}, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    if (!response.ok) {
      throw new Error('HTTP ' + response.status + '：' + text.slice(0, 400));
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('响应不是合法 JSON：' + text.slice(0, 200));
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('请求超时（' + timeoutMs + 'ms）：' + url);
    if (error instanceof TypeError) throw new Error('无法连接本机服务 ' + url + '：' + error.message);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 校验运行中的服务为模型提供指定 context window 档位；缺失时给出可操作提示，
 * 而不是等第一次模型调用时才被服务端拒绝。
 */
export async function checkContextWindowOption(baseUrl, model, contextWindow) {
  const data = await fetchJson(
    endpoint(baseUrl, '/api/codebuddy/config-options?model=' + encodeURIComponent(model)),
  );
  const option = Array.isArray(data.configOptions)
    ? data.configOptions.find((item) => item?.id === 'context_window')
    : undefined;
  const options = Array.isArray(option?.options) ? option.options.map((item) => String(item.value)) : [];
  if (!options.includes(String(contextWindow))) {
    throw new Error(
      '模型 ' + model + ' 当前不提供 contextWindow=' + contextWindow + ' 档位（可用档位：' +
      (options.length ? options.join(', ') : '无') + '）。' +
      '请在服务工作目录的 .codebuddy/models.json 中为该模型补充 maxInputTokens 与 ' +
      'contextWindow.supportedLengths（参见 README「WorkBuddy / CodeBuddy context-window 档位」），' +
      '或换用 --context-window 支持的档位。',
    );
  }
}

/** 调一次 /v1/chat/completions；返回 content 文本、usage 与耗时。 */
async function callChatCompletion(opts, {
  model, systemPrompt, userPrompt, schema, thinkingMode, effort, contextWindow, sessionId,
}) {
  const startedAt = Date.now();
  const body = {
    model: 'workbuddy:' + model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    response_format: { type: 'json_schema', json_schema: schema },
    metadata: {
      documentSessionId: sessionId,
      sourceLang: 'ja',
      targetLang: 'zh',
      translationMode: 'literary',
      taskProfiles: {
        translation: {
          model,
          fallbackModel: '',
          thinkingMode,
          effort,
          promptCacheRetention: 'long',
          contextWindow,
          systemPromptAppendix: '',
          userPromptTemplate: '',
        },
      },
    },
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.requestTimeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(endpoint(opts.baseUrl, '/v1/chat/completions'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(opts.token ? { authorization: 'Bearer ' + opts.token } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) throw new Error('HTTP ' + response.status + '：' + text.slice(0, 500));
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error('服务响应不是合法 JSON：' + text.slice(0, 200));
    }
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('模型返回了空内容');
    }
    return {
      content,
      usage: {
        promptTokens: Number(payload?.usage?.prompt_tokens || 0),
        completionTokens: Number(payload?.usage?.completion_tokens || 0),
      },
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('请求超时（' + opts.requestTimeoutMs + 'ms）');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function parseModelJson(content, context) {
  try {
    return JSON.parse(content);
  } catch {
    // 与生产解析一致：允许外层多余空白/代码围栏，但其余必须可解析。
    const stripped = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
      return JSON.parse(stripped);
    } catch {
      throw new Error(context + ' 不是合法 JSON：' + content.slice(0, 160));
    }
  }
}

// ── 并发工具 ────────────────────────────────────────────────────────────────

/** 以固定并发度执行异步任务；单个任务失败向上抛出。 */
async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  let firstError;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      if (firstError) return;
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        firstError = error;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (firstError) throw firstError;
  return results;
}

// ── 初译执行 ────────────────────────────────────────────────────────────────

function emptyVariantState(variant) {
  return {
    id: variant.id,
    thinkingMode: variant.thinkingMode,
    effort: variant.effort,
    label: variant.label,
    status: 'pending',
    translations: {},
    missingIds: [],
    errors: [],
    usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
    durationMs: 0,
  };
}

/**
 * 按项目翻译策略切批（尊重章节边界），再为每个变体跑全部批次。
 * 同一批次漏段时只重试缺失 ID；并发总量由 opts.concurrency 控制。
 */
async function translatePage(opts, project, snapshot, segments, variants, state, outDir) {
  const strategy = snapshot.prompt.config?.translationStrategy || {};
  const batches = buildBatches(segments, true, strategy);
  const maxPreceding = Number(strategy.precedingContextSegments ?? 4);
  const jobs = [];
  for (const variant of variants) {
    const existing = state.variants[variant.id]?.translations || {};
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      // 续跑时整批已有译文的任务直接跳过，只补真正缺失的批次。
      if (batches[batchIndex].every((item) => typeof existing[item.id] === 'string' && existing[item.id].trim())) continue;
      jobs.push({ variantId: variant.id, batchIndex, items: batches[batchIndex], batchCount: batches.length });
    }
  }

  const variantById = new Map(variants.map((variant) => [variant.id, variant]));
  const variantStartedAt = new Map();
  const startedAt = Date.now();
  let completedJobs = 0;
  console.log(
    `初译开始：${variants.length} 个变体 × ${batches.length} 批 = ${jobs.length} 个任务（并发 ${opts.concurrency}，模型 ${opts.model}，contextWindow=${opts.contextWindow}）`,
  );

  await runWithConcurrency(jobs, opts.concurrency, async (job) => {
    const variant = variantById.get(job.variantId);
    const variantState = state.variants[variant.id];
    if (!variantStartedAt.has(variant.id)) variantStartedAt.set(variant.id, Date.now());
    const preceding = loadPrecedingSegments(project, snapshot, job.items[0].id, maxPreceding);
    const pending = new Map(job.items.map((item) => [item.id, item]));
    let lastError = '';
    let attempt = 0;
    while (pending.size > 0 && attempt < opts.maxAttempts) {
      attempt++;
      const attemptItems = job.items.filter((item) => pending.has(item.id));
      const prompt = buildTranslationPrompt({
        snapshot,
        run: snapshot.run,
        items: attemptItems,
        preceding,
      });
      try {
        const result = await callChatCompletion(opts, {
          model: opts.model,
          systemPrompt: prompt.systemPrompt,
          userPrompt: prompt.userPrompt,
          schema: TRANSLATION_SCHEMA,
          thinkingMode: variant.thinkingMode,
          effort: variant.effort,
          contextWindow: opts.contextWindow,
          sessionId: `${opts.seed.slice(0, 30)}-${variant.id}-${opts.page}-${job.batchIndex}`.replace(/[^a-zA-Z0-9._:-]/g, '-').slice(0, 100),
        });
        variantState.usage.calls += 1;
        variantState.usage.promptTokens += result.usage.promptTokens;
        variantState.usage.completionTokens += result.usage.completionTokens;
        const parsedResponse = parseModelJson(
          result.content,
          `变体 ${variant.id} 批次 ${job.batchIndex} 第 ${attempt} 次输出`,
        );
        const { translations, diagnostics } = parseTranslations(
          parsedResponse,
          new Set(attemptItems.map((item) => item.id)),
        );
        for (const [id, text] of translations) {
          if (!variantState.translations[id]) variantState.translations[id] = text;
          pending.delete(id);
        }
        const missingNow = attemptItems.filter((item) => pending.has(item.id)).map((item) => item.id);
        if (missingNow.length) {
          lastError = `批次 ${job.batchIndex} 第 ${attempt} 次缺少 ${missingNow.length} 段` +
            (diagnostics.duplicateCount ? `（重复 ID ${diagnostics.duplicateCount}）` : '');
        }
      } catch (error) {
        lastError = `批次 ${job.batchIndex} 第 ${attempt} 次失败：` + (error instanceof Error ? error.message : String(error));
      }
    }
    if (pending.size > 0) {
      variantState.errors.push(...Array.from(pending.keys()).map((id) => ({
        batchIndex: job.batchIndex, segmentId: id, error: lastError || '模型未返回该片段',
      })));
      for (const id of pending.keys()) {
        if (!variantState.missingIds.includes(id)) variantState.missingIds.push(id);
      }
    }
    completedJobs++;
    console.log(`  初译进度 ${completedJobs}/${jobs.length} · 变体 ${variant.id} 批次 ${job.batchIndex + 1}/${job.batchCount} · ` +
      `已得 ${Object.keys(variantState.translations).length}/${segments.length} 段` +
      (pending.size ? ` · 缺 ${pending.size} 段` : ''));
    persistTranslations(outDir, state);
  });

  for (const variant of variants) {
    const variantState = state.variants[variant.id];
    variantState.missingIds = segments.filter((segment) => !variantState.translations[segment.id]).map((segment) => segment.id);
    variantState.status = variantState.missingIds.length === 0 ? 'complete' : 'partial';
    const variantStart = variantStartedAt.get(variant.id);
    if (variantStart) variantState.durationMs = (variantState.durationMs || 0) + (Date.now() - variantStart);
  }
  state.translationDurationMs = Date.now() - startedAt;
  state.updatedAt = new Date().toISOString();
  persistTranslations(outDir, state);
  return { batches: batches.length };
}

function persistTranslations(outDir, state) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'translations.json'), JSON.stringify(state, null, 2));
}

// ── 盲评 ────────────────────────────────────────────────────────────────────

/** 根据候选标签生成盲评 JSON Schema；2 个候选与 3 个候选都可用，但至少 2 个。 */
export function buildReviewSchema(labels) {
  const scoreSchema = {
    type: 'object',
    properties: {
      fidelity: { type: 'number', minimum: 0, maximum: 10 },
      naturalness: { type: 'number', minimum: 0, maximum: 10 },
      literary: { type: 'number', minimum: 0, maximum: 10 },
    },
    required: ['fidelity', 'naturalness', 'literary'],
    additionalProperties: false,
  };
  const scoresProperties = {};
  for (const label of labels) scoresProperties[label] = scoreSchema;
  return {
    type: 'object',
    properties: {
      reviews: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 160 },
            scores: {
              type: 'object',
              properties: scoresProperties,
              required: [...labels],
              additionalProperties: false,
            },
            ranking: {
              type: 'array',
              items: { type: 'string', enum: [...labels] },
              minItems: labels.length,
              maxItems: labels.length,
              uniqueItems: true,
            },
            note: { type: 'string', maxLength: 240 },
          },
          required: ['id', 'scores', 'ranking'],
          additionalProperties: false,
        },
      },
    },
    required: ['reviews'],
    additionalProperties: false,
  };
}

const REVIEW_SYSTEM_PROMPT = [
  '你是资深文学翻译审校与盲评员。输入是一段源文和它的多个匿名中译文候选（每个片段的 A/B/C… 标签独立随机分配，同一字母在不同片段不代表同一来源）。',
  '你的任务：只看当前片段源文与候选译文，独立评分并排序。不要猜测候选来自哪个模型；不要因为译文更长、辞藻更多就自动给高分；也不要把“忠实”误解为逐词对应。',
  '评分维度（0–10 整数）：',
  '- fidelity：事实、语义、否定、指代、时态语气、人称与叙述视角是否准确保留，无漏译、无增译、无曲解。',
  '- naturalness：目标语中文是否自然、流畅、无翻译腔，句法重组得当。',
  '- literary：文学性——作者声音/叙述语调、风格与节奏、意象与潜台词是否传达；对白是否有人物区分。',
  'ranking：必须给出从最好到最差的严格排序，包含全部标签且每个恰好一次。',
  'reviews 必须为输入中的每个片段返回一条，id 与输入完全一致；除了 JSON 对象不要输出任何其他文本。',
].join('\n');

/** 组装一次盲评请求的输入；候选只以标签键出现，不泄露变体名称。 */
export function buildReviewPrompt(segmentEntries) {
  const payload = {
    task: 'blind-literary-translation-quality-review',
    instructions: [
      '每个片段给出 scores（每个标签的 fidelity/naturalness/literary，0–10 整数）与 ranking（由好到差）。',
      '按每个片段的源文独立判断；候选标签在不同片段间不保持对应关系。',
      '保持保守：不确定时不要把明显漏译/误译的候选排到前面。',
    ],
    segments: segmentEntries.map((entry) => ({
      id: entry.id,
      ...(entry.contextPath ? { contextPath: entry.contextPath } : {}),
      kind: entry.kind || 'paragraph',
      source: entry.source,
      candidates: entry.candidates,
    })),
  };
  return { system: REVIEW_SYSTEM_PROMPT, user: JSON.stringify(payload) };
}

/** 校验并归一化一条审校结果；非法返回 null。 */
function normalizeReviewEntry(raw, labels) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  if (!raw.scores || typeof raw.scores !== 'object') return null;
  for (const label of labels) {
    const score = raw.scores[label];
    if (!score || typeof score !== 'object') return null;
    for (const key of ['fidelity', 'naturalness', 'literary']) {
      const value = score[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10) return null;
    }
  }
  if (!Array.isArray(raw.ranking) || raw.ranking.length !== labels.length) return null;
  const ranking = raw.ranking.map((item) => String(item));
  if (new Set(ranking).size !== labels.length || ranking.some((item) => !labels.includes(item))) return null;
  return {
    id,
    scores: Object.fromEntries(labels.map((label) => [label, {
      fidelity: raw.scores[label].fidelity,
      naturalness: raw.scores[label].naturalness,
      literary: raw.scores[label].literary,
    }])),
    ranking,
    ...(typeof raw.note === 'string' && raw.note.trim() ? { note: raw.note.trim().slice(0, 240) } : {}),
  };
}

/**
 * 执行一轮盲评：把共享片段按 chunk 分块，每块内每个片段独立置换标签；
 * 模型输出缺漏/非法时对缺失片段重试，最多 reviewAttempts 次。
 */
async function runReviewRound(opts, state, round, sharedSegments, variantIds, outDir) {
  const labels = REVIEW_LABELS.slice(0, variantIds.length);
  const schema = buildReviewSchema(labels);
  const chunks = [];
  for (let index = 0; index < sharedSegments.length; index += opts.reviewChunkSize) {
    chunks.push(sharedSegments.slice(index, index + opts.reviewChunkSize));
  }
  const startedAt = Date.now();
  const entries = [];
  const failures = [];
  const usage = { promptTokens: 0, completionTokens: 0, calls: 0 };
  let completed = 0;

  console.log(`第 ${round} 轮盲评：${sharedSegments.length} 段 / ${chunks.length} 块，审校模型 ${opts.reviewer}（并发 ${opts.reviewConcurrency}）`);
  await runWithConcurrency(chunks, opts.reviewConcurrency, async (chunk, chunkIndex) => {
    // 单块审校超时或缺漏时自动二分重试：服务端单次调用硬上限 180s，
    // 把超时的块拆小比原样重复撞墙更有效，同时保持同一轮随机标签不变。
    const processChunk = async (chunkSegments, suffix, depth) => {
      const chunkLabel = `${chunkIndex}${suffix}`;
      const assignments = new Map(chunkSegments.map((segment) => [
        segment.id,
        assignLabels(variantIds, opts.seed, round, segment.id),
      ]));
      const pending = new Map(chunkSegments.map((segment) => [segment.id, segment]));
      let lastError = '';
      for (let attempt = 1; attempt <= opts.reviewAttempts && pending.size > 0; attempt++) {
        const currentSegments = chunkSegments.filter((segment) => pending.has(segment.id));
        const segmentEntries = currentSegments.map((segment) => {
          const mapping = assignments.get(segment.id);
          const candidates = {};
          for (const label of labels) {
            const variantId = mapping[label];
            candidates[label] = state.variants[variantId].translations[segment.id];
          }
          return {
            id: segment.id,
            contextPath: segment.contextPath,
            kind: segment.kind,
            source: segment.text,
            candidates,
          };
        });
        const prompt = buildReviewPrompt(segmentEntries);
        try {
          const result = await callChatCompletion(opts, {
            model: opts.reviewer,
            systemPrompt: prompt.system,
            userPrompt: prompt.user,
            schema,
            thinkingMode: opts.reviewerThinking,
            effort: opts.reviewerEffort,
            contextWindow: opts.reviewerContextWindow,
            sessionId: `${opts.seed.slice(0, 24)}-review-r${round}-c${chunkLabel}-a${attempt}`.replace(/[^a-zA-Z0-9._:-]/g, '-').slice(0, 100),
          });
          usage.calls += 1;
          usage.promptTokens += result.usage.promptTokens;
          usage.completionTokens += result.usage.completionTokens;
          const parsed = parseModelJson(result.content, `第 ${round} 轮盲评分块 ${chunkLabel} 第 ${attempt} 次输出`);
          const rows = Array.isArray(parsed?.reviews) ? parsed.reviews : [];
          const byId = new Map();
          for (const raw of rows) {
            const normalized = normalizeReviewEntry(raw, labels);
            if (!normalized) continue;
            if (!assignments.has(normalized.id) || !pending.has(normalized.id)) continue;
            if (byId.has(normalized.id)) continue;
            byId.set(normalized.id, normalized);
          }
          for (const [id, review] of byId) {
            const mapping = assignments.get(id);
            entries.push({
              round,
              segmentId: id,
              labelToVariant: mapping,
              review,
            });
            pending.delete(id);
          }
          const stillMissing = Array.from(pending.keys());
          if (stillMissing.length) {
            lastError = `分块 ${chunkLabel} 第 ${attempt} 次缺少或非法 ${stillMissing.length} 段`;
          }
        } catch (error) {
          lastError = `分块 ${chunkLabel} 第 ${attempt} 次失败：` + (error instanceof Error ? error.message : String(error));
        }
      }
      if (pending.size > 0 && chunkSegments.length > 1 && depth < 2) {
        const pendingSegments = chunkSegments.filter((segment) => pending.has(segment.id));
        const mid = Math.ceil(pendingSegments.length / 2);
        console.warn(`  盲评块 ${chunkLabel} 仍有 ${pending.size} 段未完成（${lastError.slice(0, 160)}），` +
          `自动拆分为 ${mid}+${pendingSegments.length - mid} 段重试`);
        await Promise.all([
          processChunk(pendingSegments.slice(0, mid), suffix + 'a', depth + 1),
          processChunk(pendingSegments.slice(mid), suffix + 'b', depth + 1),
        ]);
        return;
      }
      for (const id of pending.keys()) {
        failures.push({ round, chunkIndex, chunkId: chunkLabel, segmentId: id, error: lastError || '盲评未返回该片段' });
      }
    };
    await processChunk(chunk, '', 0);
    completed++;
    console.log(`  盲评进度 ${completed}/${chunks.length} 块 · 第 ${round} 轮`);
  });

  const roundData = {
    round,
    seed: opts.seed,
    labels,
    createdAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    usage,
    entries,
    failures,
  };
  mkdirSync(path.join(outDir, 'reviews'), { recursive: true });
  writeFileSync(path.join(outDir, 'reviews', `round-${round}.json`), JSON.stringify(roundData, null, 2));
  console.log(`  第 ${round} 轮盲评完成：${entries.length}/${sharedSegments.length} 段有效，` +
    `调用 ${usage.calls} 次，失败 ${failures.length} 项`);
  return roundData;
}

// ── 聚合与判定 ──────────────────────────────────────────────────────────────

function roundScore(value) {
  return Math.round(value * 1000) / 1000;
}

function percentile(sorted, ratio) {
  if (!sorted.length) return 0;
  const position = (sorted.length - 1) * ratio;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

/** 综合分：权重固定并导出，报告与测试共用同一口径。 */
export function compositeScore(score, weights = SCORE_WEIGHTS) {
  return weights.fidelity * score.fidelity + weights.naturalness * score.naturalness + weights.literary * score.literary;
}

/**
 * 聚合多轮盲评：对每个变体输出各维度均值、加权综合分、平均排名分（最佳=2）与首选率。
 * 仅统计被审校的共享片段；调用方负责覆盖率口径。
 */
export function aggregateReviews(entries, variantIds, sharedIds) {
  const sharedSet = new Set(sharedIds);
  const perVariant = new Map(variantIds.map((id) => [id, {
    segments: new Set(),
    fidelity: [], naturalness: [], literary: [], composite: [],
    rankPoints: [], firstPlaces: 0, ranked: 0,
  }]));
  const perSegment = new Map(); // segmentId -> variant -> composite[]

  for (const entry of entries) {
    if (!sharedSet.has(entry.segmentId)) continue;
    const { review, labelToVariant } = entry;
    for (const [label, variantId] of Object.entries(labelToVariant)) {
      const bucket = perVariant.get(variantId);
      const score = review.scores[label];
      if (!bucket || !score) continue;
      const composite = compositeScore(score);
      bucket.segments.add(entry.segmentId);
      bucket.fidelity.push(score.fidelity);
      bucket.naturalness.push(score.naturalness);
      bucket.literary.push(score.literary);
      bucket.composite.push(composite);
      if (!perSegment.has(entry.segmentId)) perSegment.set(entry.segmentId, new Map());
      const byVariant = perSegment.get(entry.segmentId);
      if (!byVariant.has(variantId)) byVariant.set(variantId, []);
      byVariant.get(variantId).push(composite);
    }
    const rankedVariants = review.ranking.map((label) => labelToVariant[label]).filter((id) => variantIds.includes(id));
    if (rankedVariants.length >= 2) {
      rankedVariants.forEach((variantId, index) => {
        const bucket = perVariant.get(variantId);
        if (!bucket) return;
        bucket.rankPoints.push(rankedVariants.length - 1 - index);
        bucket.ranked += 1;
        if (index === 0) bucket.firstPlaces += 1;
      });
    }
  }

  const mean = (list) => (list.length ? list.reduce((sum, value) => sum + value, 0) / list.length : null);
  const stats = variantIds.map((id) => {
    const bucket = perVariant.get(id);
    const compositeMean = mean(bucket.composite);
    const squares = bucket.composite.map((value) => (value - (compositeMean ?? 0)) ** 2);
    const std = squares.length ? Math.sqrt(squares.reduce((sum, value) => sum + value, 0) / squares.length) : null;
    return {
      id,
      reviewedSegments: bucket.segments.size,
      mean: {
        fidelity: roundScore(mean(bucket.fidelity) ?? 0),
        naturalness: roundScore(mean(bucket.naturalness) ?? 0),
        literary: roundScore(mean(bucket.literary) ?? 0),
        composite: roundScore(compositeMean ?? 0),
      },
      compositeStd: std == null ? null : roundScore(std),
      rankPoints: roundScore(mean(bucket.rankPoints) ?? 0),
      firstPlaceRate: bucket.ranked ? roundScore(bucket.firstPlaces / bucket.ranked) : null,
      rankedSegments: bucket.ranked,
    };
  }).sort((left, right) => right.mean.composite - left.mean.composite
    || right.firstPlaceRate - left.firstPlaceRate
    || left.id.localeCompare(right.id));

  const perSegmentAverages = {};
  for (const [segmentId, byVariant] of perSegment) {
    perSegmentAverages[segmentId] = {};
    for (const [variantId, values] of byVariant) {
      perSegmentAverages[segmentId][variantId] = mean(values);
    }
  }
  return { leaderboard: stats, perSegmentAverages };
}

/** 配对差值均值的确定性 bootstrap 置信区间（按片段重采样）。 */
export function bootstrapDeltaCI(deltas, options = {}) {
  const values = deltas.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!values.length) return null;
  const iterations = Math.max(50, Math.floor(options.iterations || 2000));
  const random = mulberry32(seedToUint32(options.seed || 'bootstrap-delta'));
  const means = [];
  for (let index = 0; index < iterations; index++) {
    let sum = 0;
    for (let pick = 0; pick < values.length; pick++) {
      sum += values[Math.floor(random() * values.length)];
    }
    means.push(sum / values.length);
  }
  means.sort((left, right) => left - right);
  return {
    mean: roundScore(values.reduce((sum, value) => sum + value, 0) / values.length),
    low: roundScore(percentile(means, 0.025)),
    high: roundScore(percentile(means, 0.975)),
    segments: values.length,
    iterations,
  };
}

/**
 * 自循环停止判定（纯函数）：最少轮次后，要求领先者连续两轮一致且领先幅度 >= stopMargin；
 * 否则继续直到 maxRounds，并在达到上限时标记是否结论明确。
 */
export function decideReviewLoop({
  round, minRounds, maxRounds, stopMargin, leaderboard, previousLeaderId,
}) {
  const leader = leaderboard[0];
  const second = leaderboard[1];
  if (!leader) {
    return { stop: true, conclusive: false, reason: 'no-valid-review', leaderId: null, margin: 0 };
  }
  const margin = second ? roundScore(leader.mean.composite - second.mean.composite) : 0;
  const stable = !second || leader.id === previousLeaderId;
  if (round < minRounds) {
    return { stop: false, conclusive: false, reason: 'min-rounds', leaderId: leader.id, margin, stable };
  }
  if (!second) {
    return { stop: true, conclusive: true, reason: 'single-candidate', leaderId: leader.id, margin: 0, stable: true };
  }
  if (stable && margin >= stopMargin) {
    return { stop: true, conclusive: true, reason: 'stable-margin', leaderId: leader.id, margin, stable };
  }
  if (round >= maxRounds) {
    return { stop: true, conclusive: false, reason: 'max-rounds', leaderId: leader.id, margin, stable };
  }
  return { stop: false, conclusive: false, reason: stable ? 'margin-below-threshold' : 'leader-changed', leaderId: leader.id, margin, stable };
}

/** 计算领先者相对第二名的逐段综合分差（超过一轮时先对同段各轮取均值）。 */
export function computeLeaderDeltas(aggregate, leaderId, runnerUpId) {
  const deltas = [];
  for (const [segmentId, byVariant] of Object.entries(aggregate.perSegmentAverages)) {
    const leader = byVariant[leaderId];
    const runner = byVariant[runnerUpId];
    if (typeof leader === 'number' && typeof runner === 'number') deltas.push(leader - runner);
  }
  return deltas;
}

// ── 报告 ────────────────────────────────────────────────────────────────────

function formatVariantLabel(variant) {
  return variant.label + '（' + variant.thinkingMode + ' / ' + variant.effort + '）';
}

function buildSummary({ opts, project, snapshot, page, segments, state, rounds, aggregate, decision, deltas }) {
  const variantMeta = new Map(Object.values(state.variants).map((variant) => [variant.id, variant]));
  const leaderboard = aggregate.leaderboard.map((entry) => {
    const variant = variantMeta.get(entry.id);
    return {
      ...entry,
      label: variant?.label || entry.id,
      thinkingMode: variant?.thinkingMode,
      effort: variant?.effort,
      translatedSegments: Object.keys(state.variants[entry.id]?.translations || {}).length,
      coverage: segments.length
        ? roundScore(Object.keys(state.variants[entry.id]?.translations || {}).length / segments.length)
        : 0,
      missingIds: state.variants[entry.id]?.missingIds || [],
      usage: state.variants[entry.id]?.usage || null,
      durationMs: state.variants[entry.id]?.durationMs ?? null,
    };
  });
  const leader = leaderboard[0] || null;
  const runnerUp = leaderboard[1] || null;
  const coverageFull = leaderboard.every((entry) => entry.missingIds.length === 0);
  const recommendedTaskProfile = leader && coverageFull ? {
    model: opts.model,
    thinkingMode: leader.thinkingMode,
    effort: leader.effort,
    contextWindow: opts.contextWindow,
  } : null;
  return {
    generatedAt: new Date().toISOString(),
    verdict: {
      winnerId: leader?.id || null,
      winnerLabel: leader?.label || null,
      conclusive: decision.conclusive,
      reason: decision.reason,
      margin: decision.margin,
      rounds: rounds.length,
      coverageFull,
      deltaCI: deltas ? bootstrapDeltaCI(deltas, { seed: opts.seed + '|ci' }) : null,
      summary: leader
        ? (decision.conclusive
            ? `盲评更偏好「${leader.label}」配置（综合分 ${leader.mean.composite.toFixed(2)}，` +
              `领先第二名 ${decision.margin.toFixed(2)} 分，${rounds.length} 轮），` +
              (coverageFull ? '且该变体完整覆盖本页。' : '但存在未完成片段，请谨慎采用。')
            : `盲评倾向「${leader.label}」但未达到明确胜出标准（${decision.reason}，margin=${decision.margin.toFixed(2)}），` +
              '建议增加 --max-review-rounds 或人工复核译文。')
        : '没有可用的盲评结果。',
    },
    project: {
      projectId: project.projectId,
      title: project.title,
      format: project.format,
      sourceRevisionId: snapshot.sourceRevisionId,
      promptRevisionId: snapshot.prompt.promptRevisionId,
    },
    page: {
      page: opts.page,
      pageSize: opts.pageSize,
      totalSegments: snapshot.totalSegments,
      selectedSegments: segments.length,
      ordinalStart: segments[0]?.ordinal ?? null,
      ordinalEnd: segments[segments.length - 1]?.ordinal ?? null,
    },
    config: {
      model: opts.model,
      contextWindow: opts.contextWindow,
      modes: opts.modes,
      efforts: opts.efforts,
      reviewer: opts.reviewer,
      reviewerThinking: opts.reviewerThinking,
      reviewerEffort: opts.reviewerEffort,
      reviewerContextWindow: opts.reviewerContextWindow,
      reviewChunkSize: opts.reviewChunkSize,
      minReviewRounds: opts.minReviewRounds,
      maxReviewRounds: opts.maxReviewRounds,
      stopMargin: opts.stopMargin,
      seed: opts.seed,
      weights: SCORE_WEIGHTS,
    },
    translation: {
      durationMs: state.translationDurationMs ?? null,
      variants: Object.values(state.variants).map((variant) => ({
        id: variant.id,
        thinkingMode: variant.thinkingMode,
        effort: variant.effort,
        label: variant.label,
        status: variant.status,
        translated: Object.keys(variant.translations).length,
        missingIds: variant.missingIds,
        errors: variant.errors.slice(0, 20),
        usage: variant.usage,
      })),
    },
    review: {
      roundsCompleted: rounds.length,
      rounds: rounds.map((round) => ({
        round: round.round,
        durationMs: round.durationMs,
        usage: round.usage,
        validEntries: round.entries.length,
        failures: round.failures.length,
      })),
      leaderboard,
      runnerUpDeltaCI: deltas ? bootstrapDeltaCI(deltas, { seed: opts.seed + '|ci' }) : null,
      decision,
    },
    recommendedTaskProfile,
  };
}

function renderMarkdownReport(summary) {
  const lines = [];
  lines.push('# 文学初译 thinkingMode 盲评报告');
  lines.push('');
  lines.push(`- 生成时间：${summary.generatedAt}`);
  lines.push(`- 项目：${summary.project.title}（\`${summary.project.projectId}\`）`);
  lines.push(`- 页面：第 ${summary.page.page} 页，${summary.page.selectedSegments} 段（ordinal ${summary.page.ordinalStart}–${summary.page.ordinalEnd}，全书 ${summary.page.totalSegments} 段）`);
  lines.push(`- 初译模型：\`${summary.config.model}\`，contextWindow=${summary.config.contextWindow}`);
  lines.push(`- 盲评模型：\`${summary.config.reviewer}\`（thinking=${summary.config.reviewerThinking}，effort=${summary.config.reviewerEffort}，contextWindow=${summary.config.reviewerContextWindow}）`);
  lines.push(`- 综合分权重：fidelity ${SCORE_WEIGHTS.fidelity} / naturalness ${SCORE_WEIGHTS.naturalness} / literary ${SCORE_WEIGHTS.literary}`);
  lines.push('');
  lines.push('## 结论');
  lines.push('');
  lines.push(summary.verdict.summary);
  if (summary.verdict.winnerLabel) {
    lines.push('');
    lines.push(`- 胜出配置：**${summary.verdict.winnerLabel}**`);
    lines.push(`- 领先幅度：${summary.verdict.margin.toFixed(2)} 分（10 分制）`);
    if (summary.verdict.deltaCI) {
      lines.push(`- 配对差值 bootstrap 95% CI：${summary.verdict.deltaCI.low.toFixed(2)} ~ ${summary.verdict.deltaCI.high.toFixed(2)}（${summary.verdict.deltaCI.segments} 段）`);
    }
    lines.push(`- 覆盖完整：${summary.verdict.coverageFull ? '是' : '否'}`);
  }
  lines.push('');
  lines.push('## 排名与维度均分');
  lines.push('');
  lines.push('| 排名 | 配置 | 综合分 | fidelity | naturalness | literary | 平均排名分 | 首位率 | 译文覆盖 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  summary.review.leaderboard.forEach((entry, index) => {
    lines.push('| ' + [
      index + 1,
      entry.label + '（' + entry.id + '）',
      entry.mean.composite.toFixed(2),
      entry.mean.fidelity.toFixed(2),
      entry.mean.naturalness.toFixed(2),
      entry.mean.literary.toFixed(2),
      entry.rankPoints.toFixed(2),
      entry.firstPlaceRate == null ? 'n/a' : (entry.firstPlaceRate * 100).toFixed(1) + '%',
      entry.translatedSegments + '/' + summary.page.selectedSegments,
    ].join(' | ') + ' |');
  });
  lines.push('');
  lines.push('## 初译执行');
  lines.push('');
  lines.push('| 变体 | 状态 | 译文数 | 缺失 | 调用次数 | token 输入 | token 输出 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const variant of summary.translation.variants) {
    lines.push('| ' + [
      variant.label + '（' + variant.id + '）',
      variant.status,
      variant.translated,
      variant.missingIds.length,
      variant.usage?.calls ?? 0,
      variant.usage?.promptTokens ?? 0,
      variant.usage?.completionTokens ?? 0,
    ].join(' | ') + ' |');
  }
  lines.push('');
  lines.push('## 盲评轮次');
  lines.push('');
  lines.push('| 轮次 | 有效片段 | 失败项 | 调用次数 | 用时 ms |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const round of summary.review.rounds) {
    lines.push(`| ${round.round} | ${round.validEntries} | ${round.failures} | ${round.usage?.calls ?? 0} | ${round.durationMs} |`);
  }
  lines.push('');
  lines.push('## 建议回填的 taskProfiles.translation（在现有配置上覆盖以下字段）');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(summary.recommendedTaskProfile, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('## 方法说明与边界');
  lines.push('');
  lines.push('- 同一页面、同一批次划分、同一项目 Prompt；三种变体只改变 thinkingMode（以及可选 effort），不共享会话历史。');
  lines.push('- 盲评每轮对每个片段独立随机置换 A/B/C 标签，多轮不同种子；只看源文与匿名候选，不展示变体名称。');
  lines.push('- 综合分 = 0.4×fidelity + 0.3×naturalness + 0.3×literary；排名分最佳=2、第二=1、末位=0。');
  lines.push('- 未注入 Run 专属 TranslationBrief / 已采纳译文；仅用项目最新 Prompt 与当前文学记忆，便于可重复对比。');
  lines.push('- 翻译与盲评均为模型判断，不代替人工抽检；若置信区间跨越 0 或覆盖不完整，请勿直接回填优化配置。');
  lines.push('');
  return lines.join('\n');
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

function printConsoleSummary(summary) {
  console.log('\n══════ 文学初译 thinkingMode 盲评结论 ══════');
  console.log('结论：' + summary.verdict.summary);
  console.log('\n排名（综合分 / fidelity / naturalness / literary / 首位率 / 覆盖）:');
  for (const [index, entry] of summary.review.leaderboard.entries()) {
    console.log(`  ${index + 1}. ${entry.label}（${entry.id}） composite=${entry.mean.composite.toFixed(2)} ` +
      `fidelity=${entry.mean.fidelity.toFixed(2)} naturalness=${entry.mean.naturalness.toFixed(2)} ` +
      `literary=${entry.mean.literary.toFixed(2)} first=${entry.firstPlaceRate == null ? 'n/a' : (entry.firstPlaceRate * 100).toFixed(1) + '%'} ` +
      `coverage=${entry.translatedSegments}/${summary.page.selectedSegments}`);
  }
  console.log('\n初译明细：');
  for (const variant of summary.translation.variants) {
    console.log(`  - ${variant.id}: status=${variant.status} translated=${variant.translated}/${summary.page.selectedSegments} ` +
      `calls=${variant.usage?.calls ?? 0} tokens=${variant.usage?.promptTokens ?? 0}+${variant.usage?.completionTokens ?? 0} ` +
      `missing=${variant.missingIds.length}`);
  }
  if (summary.review.runnerUpDeltaCI) {
    const ci = summary.review.runnerUpDeltaCI;
    console.log(`\n领先者相对第二名逐段差值：${ci.mean.toFixed(3)}（bootstrap 95% CI ${ci.low.toFixed(3)} ~ ${ci.high.toFixed(3)}，${ci.segments} 段）`);
  }
}

function createOutDir(opts, project) {
  if (opts.out) {
    mkdirSync(opts.out, { recursive: true });
    return opts.out;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(
    os.tmpdir(),
    'vocal-saga-thinking-loop',
    `${project.projectId.slice(0, 8)}-page${opts.page}-${stamp}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.command === 'help') {
    console.log(usageText());
    return;
  }

  const dataDir = resolveDataDir(opts);
  const project = resolveProject(dataDir, opts.project);
  const snapshot = loadProjectSnapshot(project);
  const config = snapshot.prompt.config || {};
  const run = {
    runId: 'thinking-mode-benchmark-' + opts.seed,
    promptRevisionId: snapshot.prompt.promptRevisionId,
    sourceRevisionId: snapshot.sourceRevisionId,
    sourceLang: String(config.sourceLang || 'auto'),
    targetLang: String(config.targetLang || 'zh'),
    translationMode: 'literary',
    provider: String(config.provider || 'workbuddy'),
    model: String(config.model || 'auto'),
    reviewEnabled: false,
  };
  snapshot.run = run;
  const variants = planVariants({ modes: opts.modes, efforts: opts.efforts });

  let outDir;
  let state;
  let effectiveVariants = variants;
  if (opts.command === 'review') {
    if (!opts.out) throw new Error('review 命令需要 --out=<已有输出目录>');
    outDir = path.resolve(opts.out);
    const translationsPath = path.join(outDir, 'translations.json');
    if (!existsSync(translationsPath)) throw new Error('找不到 ' + translationsPath + '，请先运行 translate 或 run');
    state = JSON.parse(readFileSync(translationsPath, 'utf8'));
    // review 只消费已有译文：变体集合以 translations.json 为准，避免命令行默认值覆盖原实验。
    effectiveVariants = Object.values(state.variants || {}).map((variant) => ({
      id: variant.id,
      thinkingMode: variant.thinkingMode,
      effort: variant.effort,
      label: variant.label || THINKING_MODE_LABELS[variant.thinkingMode] || variant.id,
    }));
  } else {
    outDir = createOutDir(opts, project);
    const translationsPath = path.join(outDir, 'translations.json');
    if (opts.resume && existsSync(translationsPath)) {
      state = JSON.parse(readFileSync(translationsPath, 'utf8'));
      console.log('复用已完成译文：' + translationsPath);
    } else {
      const segments = loadPageSegments(project, snapshot, opts.page, opts.pageSize);
      if (!segments.length) {
        throw new Error(`第 ${opts.page} 页没有片段（pageSize=${opts.pageSize}，全书 ${snapshot.totalSegments} 段）`);
      }
      state = {
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        project: {
          projectId: project.projectId,
          title: project.title,
          format: project.format,
          sourceRevisionId: snapshot.sourceRevisionId,
          promptRevisionId: snapshot.prompt.promptRevisionId,
        },
        page: {
          page: opts.page,
          pageSize: opts.pageSize,
          totalSegments: snapshot.totalSegments,
          ordinalStart: segments[0].ordinal,
          ordinalEnd: segments[segments.length - 1].ordinal,
        },
        config: {
          model: opts.model,
          contextWindow: opts.contextWindow,
          modes: opts.modes,
          efforts: opts.efforts,
          seed: opts.seed,
        },
        segments,
        batches: 0,
        variants: Object.fromEntries(variants.map((variant) => [variant.id, emptyVariantState(variant)])),
      };
      mkdirSync(outDir, { recursive: true });
    }
  }

  const segments = state.segments;
  if (!Array.isArray(segments) || !segments.length) throw new Error('输出目录的 translations.json 缺少 segments');
  const displayProject = opts.command === 'review' && state.project
    ? state.project
    : project;
  console.log(`项目：${displayProject.title}（${displayProject.projectId}）`);
  console.log(`页面：第 ${state.page.page} 页 / ${segments.length} 段（ordinal ${state.page.ordinalStart}–${state.page.ordinalEnd}，全书 ${state.page.totalSegments} 段）`);
  console.log(`输出目录：${outDir}`);

  console.log('校验模型与上下文窗口档位…');
  if (opts.command === 'run' || opts.command === 'translate') {
    await checkContextWindowOption(opts.baseUrl, opts.model, opts.contextWindow);
    if (opts.reviewer !== opts.model || opts.reviewerContextWindow !== opts.contextWindow) {
      await checkContextWindowOption(opts.baseUrl, opts.reviewer, opts.reviewerContextWindow);
    }
  } else {
    await checkContextWindowOption(opts.baseUrl, opts.reviewer, opts.reviewerContextWindow);
  }

  if (opts.command === 'translate') {
    const result = await translatePage(opts, project, snapshot, segments, variants, state, outDir);
    console.log(`初译完成：${variants.length} 个变体，${result.batches} 批；状态与译文写入 ${path.join(outDir, 'translations.json')}`);
    for (const variant of variants) {
      const variantState = state.variants[variant.id];
      console.log(`  ${variant.id}: ${variantState.status}，${Object.keys(variantState.translations).length}/${segments.length} 段` +
        (variantState.missingIds.length ? `，缺失 ${variantState.missingIds.length}` : ''));
    }
    return;
  }

  // run 命令：若复用旧状态，状态里变体已完整则不再翻译；否则重跑缺失（整变体重跑，保持输出可解释）。
  if (opts.command === 'run') {
    for (const variant of variants) {
      if (!state.variants[variant.id]) state.variants[variant.id] = emptyVariantState(variant);
    }
    const needsTranslate = variants.some((variant) => {
      const variantState = state.variants[variant.id];
      return !variantState || Object.keys(variantState.translations || {}).length < segments.length;
    });
    if (needsTranslate) {
      const result = await translatePage(opts, project, snapshot, segments, variants, state, outDir);
      state.batches = result.batches;
    } else {
      console.log('所有变体已有完整译文，跳过初译。');
    }
  }

  // 盲评共享片段：所有参与比较的变体都已有译文的片段。
  const variantIds = effectiveVariants.map((variant) => variant.id);
  if (variantIds.length < 2) throw new Error('盲评至少需要两个变体（请检查 --modes / --efforts）');
  for (const variant of effectiveVariants) {
    if (!state.variants[variant.id]) {
      state.variants[variant.id] = emptyVariantState(variant);
    }
  }
  const sharedSegments = segments.filter((segment) =>
    variantIds.every((id) => typeof state.variants[id]?.translations?.[segment.id] === 'string'
      && state.variants[id].translations[segment.id].trim()));
  if (!sharedSegments.length) throw new Error('所有变体都没有可用译文，无法盲评');

  const rounds = [];
  const allEntries = [];
  let aggregate = null;
  let decision = { stop: false, conclusive: false, reason: 'not-started', leaderId: null, margin: 0 };
  let previousLeaderId = null;
  let deltas = null;

  for (let round = 1; round <= opts.maxReviewRounds; round++) {
    const roundData = await runReviewRound(opts, state, round, sharedSegments, variantIds, outDir);
    rounds.push(roundData);
    allEntries.push(...roundData.entries);
    aggregate = aggregateReviews(allEntries, variantIds, sharedSegments.map((segment) => segment.id));
    decision = decideReviewLoop({
      round,
      minRounds: opts.minReviewRounds,
      maxRounds: opts.maxReviewRounds,
      stopMargin: opts.stopMargin,
      leaderboard: aggregate.leaderboard,
      previousLeaderId,
    });
    const leader = aggregate.leaderboard[0];
    const runnerUp = aggregate.leaderboard[1];
    console.log(`  追加判定：领先 ${leader?.id || 'n/a'}，margin=${(decision.margin ?? 0).toFixed(3)}，` +
      `stable=${decision.stable}，reason=${decision.reason}，stop=${decision.stop}`);
    previousLeaderId = leader?.id ?? null;
    if (decision.stop) break;
  }

  const leader = aggregate.leaderboard[0];
  const runnerUp = aggregate.leaderboard[1];
  if (leader && runnerUp) {
    deltas = computeLeaderDeltas(aggregate, leader.id, runnerUp.id);
  }
  const reportProject = {
    projectId: state.project?.projectId || project.projectId,
    title: state.project?.title || project.title,
    format: state.project?.format || project.format,
  };
  const reportSnapshot = {
    sourceRevisionId: state.project?.sourceRevisionId || snapshot.sourceRevisionId,
    prompt: { promptRevisionId: state.project?.promptRevisionId || snapshot.prompt.promptRevisionId },
    totalSegments: state.page?.totalSegments ?? snapshot.totalSegments,
  };
  const summary = buildSummary({ opts, project: reportProject, snapshot: reportSnapshot, page: state.page, segments, state, rounds, aggregate, decision, deltas });
  writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  writeFileSync(path.join(outDir, 'report.md'), renderMarkdownReport(summary));
  printConsoleSummary(summary);
  console.log(`\n报告：${path.join(outDir, 'report.md')}`);
  console.log(`结构化数据：${path.join(outDir, 'summary.json')}`);
}

// 只有直接作为入口运行时才执行 main；测试导入时保持纯函数可用。
const isDirectRun = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  main().catch((error) => {
    console.error('执行失败：' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  });
}
