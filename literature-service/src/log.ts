/**
 * 本机服务的终端日志格式。
 *
 * 目标是「出问题能在终端直接定位」：每条日志带作用域与本地时间戳，便于和扩展端、终端
 * 操作时间对齐；错误统一带一行摘要，栈只保留尾部若干行，避免刷屏盖住上下文。
 */

import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';

/** 本地时间戳（时:分:秒），与 `[agent …]` 现有格式一致。 */
export function logStamp(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

/**
 * 日志文件路径。优先读取 LOCAL_AGENT_LOG_FILE；未设置时写入数据目录下的 logs/local-agent.log，
 * 便于离线排查（与 diagnose 脚本扫描的 logs 目录一致）。
 */
export function getLogFilePath(): string {
  const explicit = (process.env.LOCAL_AGENT_LOG_FILE || '').trim();
  if (explicit) return path.resolve(explicit);
  const dataDir = path.resolve(process.env.LOCAL_AGENT_DATA_DIR || path.join(homedir(), '.vocal-saga-local-agent'));
  return path.join(dataDir, 'logs', 'local-agent.log');
}

/** 单个日志文件的最大体积（默认 10 MiB），超出后滚动到同名 `.1` 备份（最多保留 2 份，防止无限增长）。 */
const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
const LOG_ROTATION_CHECK_INTERVAL = 100;

let trackedLogPath = '';
let trackedLogBytes = 0;
let logSizeCheckCountdown = 0;

/**
 * 当 filePath 超过 maxBytes 时滚动为 `${filePath}.1`（覆盖上一份 .1 备份）。
 * 只保留一个滚动备份，控制磁盘占用有界；返回是否发生了滚动。
 */
export function rotateLogFileIfNeeded(filePath: string, maxBytes = DEFAULT_MAX_LOG_BYTES): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= maxBytes) return false;
    const backupPath = filePath + '.1';
    try { fs.rmSync(backupPath, { force: true }); } catch { /* 备份不存在时忽略 */ }
    fs.renameSync(filePath, backupPath);
    return true;
  } catch {
    return false;
  }
}

/** 追加一行到日志文件；失败时静默，避免日志本身影响主流程。 */
export function appendLogToFile(line: string): void {
  try {
    const file = getLogFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 摊销大小检查：每 100 行才 stat 一次文件大小，避免高频日志放大同步 IO 开销。
    if (trackedLogPath !== file || logSizeCheckCountdown <= 0) {
      trackedLogPath = file;
      logSizeCheckCountdown = LOG_ROTATION_CHECK_INTERVAL;
      try { trackedLogBytes = fs.statSync(file).size; } catch { trackedLogBytes = 0; }
      if (rotateLogFileIfNeeded(file)) trackedLogBytes = 0;
    }
    logSizeCheckCountdown -= 1;
    const lineBytes = Buffer.byteLength(line + '\n', 'utf8');
    trackedLogBytes += lineBytes;
    if (trackedLogBytes > DEFAULT_MAX_LOG_BYTES) {
      if (rotateLogFileIfNeeded(file)) trackedLogBytes = 0;
    }
    // 必须是真实换行。历史版本这里写成 '\\n'（字面反斜杠 + n），导致整个日志文件只有
    // 一个物理行，wc -l / tail / grep -n 全部失效，1.2 MB 的日志无法按行检索。
    fs.appendFileSync(file, line + '\n', { encoding: 'utf8' });
  } catch {
    // 日志落盘失败不应影响主流程；终端输出仍保留。
  }
}

/** 统一行格式 `[作用域 时:分:秒] 消息`，终端与日志文件共用同一套，便于按时间对齐。 */
export function formatLogLine(scope: string, message: string): string {
  return '[' + scope + ' ' + logStamp() + '] ' + message;
}

/** 普通信息：同时写终端 stdout 与日志文件。 */
export function logInfo(scope: string, message: string): void {
  const line = formatLogLine(scope, message);
  console.info(line);
  appendLogToFile(line);
}

/** 可继续执行的异常：写 stderr 并落盘，不会中断流程。 */
export function logWarn(scope: string, message: string): void {
  const line = formatLogLine(scope, message);
  console.warn(line);
  appendLogToFile(line);
}

/** 导致当前操作失败的异常：写 stderr 并落盘；调用方负责决定是否继续。 */
export function logError(scope: string, message: string): void {
  const line = formatLogLine(scope, message);
  console.error(line);
  appendLogToFile(line);
}

/**
 * 进度/状态行：走 stderr，避免污染 CLI 的 JSON stdout，同时保持统一时间戳格式。
 * 语义上是「正在进行」而非「出错」，所以不占用 logError 的红色级别。
 */
export function logProgress(scope: string, message: string): void {
  const line = formatLogLine(scope, message);
  console.error(line);
  appendLogToFile(line);
}

/** 单行错误摘要：去掉换行、限制长度，日志里永远只占一行。 */
export function summarizeError(error: unknown, limit = 300): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').trim().slice(0, limit);
}

/** 错误栈尾部：保留最后几帧，足以看出是谁抛的，又不至于淹没日志。 */
export function errorStackTail(error: unknown, frames = 4): string {
  if (!(error instanceof Error) || !error.stack) return '';
  const lines = error.stack.split('\n').slice(1).map((line) => line.trim()).filter(Boolean);
  return lines.slice(0, frames).join(' ← ');
}

/** 日志里只描述请求路径，丢掉查询串，避免 cursor 之类的滚动参数刷屏。 */
export function requestPath(url: string): string {
  return (url.split('?')[0] || '/').slice(0, 200);
}

/**
 * 轮询型请求：扩展按 1–2 秒间隔重复发出，正常运行时每秒一条日志。
 *
 * 这类请求成功且不慢时没有信息量，只会把真正的信号挤出屏幕，所以默认静默。
 * 判定必须覆盖子路径：`/context-graph/status` 曾经因为只匹配 `/context-graph$`
 * 而漏网，实测占全量日志的 27%（2192/7934 行）。
 */
const POLLING_PATH_PATTERNS: readonly RegExp[] = [
  /\/runs\/[^/]+$/,          // 运行详情轮询
  /\/events$/,               // 事件流
  /\/context-graph(\/.*)?$/, // 预处理状态（含 /context-graph/status）
  // 项目级片段列表：扩展在 run 期间约每 21 秒拉一次，实测 25 分钟 72 行。
  // 必须锚定 /projects/<id>/segments，不能用 /\/segments$/——那会把
  // /runs/<id>/segments 这类单次读写也一起吞掉。
  /\/projects\/[^/]+\/segments$/,
];

/** 判定是否属于可静默的轮询请求：只看 GET，路径匹配见上方模式表。 */
export function isPollingRequest(method: string, path: string): boolean {
  return method === 'GET' && POLLING_PATH_PATTERNS.some((pattern) => pattern.test(path));
}

/** 汇总行里把 UUID 折成 :id，避免同一接口因为 id 不同被拆成十几行。 */
export function collapsePath(path: string): string {
  return path.replace(/\/projects\/[^/]+/, '/projects/:id').replace(/\/runs\/[^/]+/, '/runs/:id');
}

/** 静默请求的滚动窗口：只记次数和最慢耗时，够判断「在轮询且服务正常」。 */
export interface PollingRollup {
  counts: Map<string, number>;
  maxDurationMs: number;
  since: number;
}

/** 新建一个空的滚动窗口；`since` 为 0 表示窗口尚未开始计时。 */
export function createPollingRollup(): PollingRollup {
  return { counts: new Map(), maxDurationMs: 0, since: 0 };
}

/** 记一次被静默的请求：按折叠后的路径累加次数，同时更新窗口内最慢耗时。 */
export function recordPollingRequest(rollup: PollingRollup, path: string, durationMs: number, now = Date.now()): void {
  if (!rollup.since) rollup.since = now;
  const key = collapsePath(path);
  rollup.counts.set(key, (rollup.counts.get(key) || 0) + 1);
  if (durationMs > rollup.maxDurationMs) rollup.maxDurationMs = durationMs;
}

/** 打印汇总后清空窗口；下一批轮询重新从 `since = 0` 开始。 */
export function resetPollingRollup(rollup: PollingRollup): void {
  rollup.counts.clear();
  rollup.maxDurationMs = 0;
  rollup.since = 0;
}

/**
 * 一行汇总替代整个窗口的轮询日志；窗口内没有静默请求时返回 null（不打空行）。
 * 只列前三个接口，其余折叠成 `+N`，避免汇总行自己又变长。
 */
export function formatPollingSummary(rollup: PollingRollup, now = Date.now()): string | null {
  const total = [...rollup.counts.values()].reduce((sum, count) => sum + count, 0);
  if (!total) return null;
  const ranked = [...rollup.counts.entries()].sort((a, b) => b[1] - a[1]);
  const detail = ranked.slice(0, 3).map(([path, count]) => path + ' ×' + count).join(' · ');
  const rest = ranked.length > 3 ? ' · +' + (ranked.length - 3) + ' 个接口' : '';
  const seconds = Math.max(1, Math.round((now - rollup.since) / 1000));
  return '轮询汇总 · 最近 ' + seconds + 's 静默 ' + total + ' 次（' + detail + rest + ' · 最慢 ' + rollup.maxDurationMs + 'ms）';
}
