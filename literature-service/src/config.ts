/**
 * 本机 Agent 服务的运行时配置。
 *
 * 这些常量在模块求值时从 process.env 读取，因此 start.ts 必须先 loadEnvFile，
 * 再动态导入依赖本模块的 server.ts。
 */
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readModelCatalog, resolveWorkbuddyModel } from './agents/modelCatalog.ts';
import { logWarn } from './log.ts';

/** 监听地址与端口。默认只绑回环；改成 0.0.0.0 等于对外暴露，必须同时配 LOCAL_AGENT_TOKEN。 */
export const HOST = (process.env.LOCAL_AGENT_HOST || '127.0.0.1').trim();
/** 默认端口 8789；与扩展侧的默认配置一致，改动需两边同步。 */
export const PORT = Number.parseInt(process.env.LOCAL_AGENT_PORT || '8789', 10);
/**
 * 数据根目录，以及由它派生的三个位置：SQLite 库、Agent 工作目录、导入文档副本。
 * 每一项都能用对应环境变量单独覆盖；都不覆盖时全部落在 DATA_DIR 下，卸载只需删一个目录。
 */
export const DATA_DIR = path.resolve(process.env.LOCAL_AGENT_DATA_DIR || path.join(homedir(), '.vocal-saga-local-agent'));
/** 通用接口历史库（不是文档项目库，后者每个项目一个文件，在 documents/ 下）。 */
export const DATABASE_PATH = path.resolve(process.env.LOCAL_AGENT_DATABASE || path.join(DATA_DIR, 'local-agent.sqlite'));
/** Agent CLI 的工作目录，模型目录探测也以它为 projectRoot。 */
export const WORK_DIR = path.resolve(process.env.LOCAL_AGENT_WORKDIR || path.join(DATA_DIR, 'workspace'));
const SERVICE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 启动时要加载的 .env 文件位置，默认在服务目录下；由 start.ts 先于本模块的动态导入执行。 */
export const ENV_FILE_PATH = path.resolve(process.env.LOCAL_AGENT_ENV_FILE?.trim() || path.join(SERVICE_DIR, '.env'));
/** 文档项目目录：每个项目一个子目录与一个独立 SQLite 文件。 */
export const DOCUMENTS_DIR = path.join(DATA_DIR, 'documents');
/** 媒体文件独立保存，不混入文档项目目录。 */
export const MEDIA_DOWNLOAD_DIR = path.resolve(process.env.LOCAL_AGENT_MEDIA_DOWNLOAD_DIR || path.join(DATA_DIR, 'media-downloads'));
/** 外部下载器可执行文件路径；默认从 PATH 查找。 */
export const MEDIA_DOWNLOADER_BIN = (process.env.MEDIA_DOWNLOADER_BIN || 'yt-dlp').trim() || 'yt-dlp';

const configuredToken = (process.env.LOCAL_AGENT_TOKEN || '').trim();
// 只在回环地址上使用时 token 可以省略；示例占位值等同于未设置。
export const LOCAL_TOKEN = configuredToken && !/replace-with-a-long-random-token/i.test(configuredToken)
  ? configuredToken
  : '';

// 通过 Cloudflare Tunnel 等反向代理暴露到公网时，请求的 Host 头是隧道域名而非 loopback，
// 默认的 Host 校验会一律 403。这里列出额外允许的主机名（逗号分隔，小写），
// `*.example.com` 匹配任意层级子域。留空 = 只允许 localhost/127.0.0.1（默认行为）。
// 注意：非空即代表服务可被非本机访问，必须同时设置 LOCAL_AGENT_TOKEN，见 server.ts 的启动校验。
export const ALLOWED_HOSTS = (process.env.LOCAL_AGENT_ALLOWED_HOSTS || '')
  .split(',')
  .map((item) => item.trim().toLowerCase())
  .filter(Boolean);

/** 默认提供方。决定 Agent 走哪条 CLI 通道，可用 LOCAL_AGENT_PROVIDER 覆盖。 */
export const DEFAULT_PROVIDER = (process.env.LOCAL_AGENT_PROVIDER || 'workbuddy').toLowerCase();
// 显式配置优先；没配（或写成 auto）时从 CodeBuddy 模型目录里挑「确认免费」的模型。
// 目录读不到或没有任何 credits=0 的模型就留空，交给 CLI 运行时默认模型 —— 不猜、不硬编码。
const explicitWorkbuddyModel = (process.env.LOCAL_WORKBUDDY_MODEL || process.env.WORKBUDDY_MODEL || process.env.CODEBUDDY_DEFAULT_MODEL || '').trim();
const workbuddyCatalog = readModelCatalog({ projectRoot: WORK_DIR });
/** 实际下发请求时使用的 workbuddy 模型；空串表示交给 CLI 运行时默认，不在这里猜。 */
export const DEFAULT_WORKBUDDY_MODEL = resolveWorkbuddyModel(explicitWorkbuddyModel, workbuddyCatalog);
/** 目录里 credits 明确为 0 的模型，启动日志用来说明「为什么没选上」以及可手动指定什么。 */
export const WORKBUDDY_FREE_MODELS = workbuddyCatalog
  .filter((model) => model.credits === 0)
  .map((model) => model.id);
/** opencode 通道的模型；同样允许留空交给运行时默认。 */
export const DEFAULT_OPENCODE_MODEL = (process.env.LOCAL_OPENCODE_MODEL || process.env.OPENCODE_MODEL || '').trim();

/** 解析可选整数配置，别让 .env 里的畸形值污染运行时的定时器或 SQL。 */
export function positiveIntegerEnv(name: string, fallback: number, minimum = 1): number {
  const raw = process.env[name];
  if (raw == null || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    logWarn('local-agent', 'Ignoring invalid ' + name + '=' + JSON.stringify(raw) + '; using default ' + fallback);
    return fallback;
  }
  return Math.max(minimum, parsed);
}

/** 普通翻译与接口调用的超时，默认 180s、下限 10s。审校与全书分析各有独立上限。 */
export const REQUEST_TIMEOUT_MS = positiveIntegerEnv('LOCAL_AGENT_TIMEOUT_MS', 180_000, 10_000);
/** 媒体下载允许较长时间运行，但设置硬上限，避免本机进程永久占用。 */
export const MEDIA_DOWNLOAD_TIMEOUT_MS = Math.min(30 * 60 * 1000,
  positiveIntegerEnv('LOCAL_AGENT_MEDIA_DOWNLOAD_TIMEOUT_MS', 15 * 60 * 1000, 30_000));
// 审校调用可以开高推理强度，而且要处理更长的多片段提示词。
// 它们的截止时间要与普通翻译、接口调用分开。
export const REVIEW_TIMEOUT_MS = positiveIntegerEnv('LOCAL_AGENT_REVIEW_TIMEOUT_MS', 300_000, 10_000);
/** 文学审校按任务类型设独立截止时间。 */
export const CHINESE_EDITORIAL_TIMEOUT_MS = positiveIntegerEnv('LOCAL_AGENT_REVIEW_CHINESE_EDITORIAL_TIMEOUT_MS', 240_000, 10_000);
export const STYLE_REVIEW_TIMEOUT_MS = positiveIntegerEnv('LOCAL_AGENT_REVIEW_STYLE_TIMEOUT_MS', 300_000, 10_000);
export const ACCURACY_REVIEW_TIMEOUT_MS = positiveIntegerEnv('LOCAL_AGENT_REVIEW_ACCURACY_TIMEOUT_MS', 360_000, 10_000);
/** 仅用于审校子任务；不改变初译批次的段数与字符预算。默认按字符/上下文余量自适应切分。 */
export const REVIEW_BATCH_MAX_SEGMENTS = Math.min(24, positiveIntegerEnv('LOCAL_AGENT_REVIEW_BATCH_MAX_SEGMENTS', 12, 1));
export const REVIEW_BATCH_MAX_SOURCE_CHARS = Math.min(16_000, positiveIntegerEnv('LOCAL_AGENT_REVIEW_BATCH_MAX_SOURCE_CHARS', 6_000, 500));
export const REVIEW_BATCH_MAX_COMBINED_CHARS = Math.min(32_000, positiveIntegerEnv('LOCAL_AGENT_REVIEW_BATCH_MAX_COMBINED_CHARS', 12_000, 1_000));
export const REVIEW_BATCH_MAX_INPUT_CHARS = Math.min(64_000, positiveIntegerEnv('LOCAL_AGENT_REVIEW_BATCH_MAX_INPUT_CHARS', 28_000, 4_000));
export type LiteraryReviewTask = 'chineseEditorial' | 'styleReview' | 'accuracyReview';
export function getReviewTimeoutMs(task: LiteraryReviewTask): number {
  if (task === 'chineseEditorial') return CHINESE_EDITORIAL_TIMEOUT_MS;
  if (task === 'styleReview') return STYLE_REVIEW_TIMEOUT_MS;
  return ACCURACY_REVIEW_TIMEOUT_MS;
}
// 全书预处理要在一个调用里读完数十段样本，输出人物/实体/关系/章节摘要，
// 单个调用常常超过普通翻译批次的阈值。给这类长任务单独设上限，
// 避免把「正常的慢」误判成超时；仍然保留硬上限，防止真卡死时无限等待。
export const ANALYSIS_TIMEOUT_MS = positiveIntegerEnv('LOCAL_AGENT_ANALYSIS_TIMEOUT_MS', 900_000, 30_000);
// 长驻会话池：大小对齐扩展侧扇出；单会话最多复用轮数（防历史变长导致变慢变贵）。
// 复用轮数只是上限；实际上下文长度、时延与成本取决于 Prompt、输入长度和运行时。
export const WORKBUDDY_POOL_SIZE = positiveIntegerEnv('LOCAL_AGENT_POOL_SIZE', 6, 1);
/** 单个会话最多复用几轮；超过就换新会话，避免历史越滚越长导致变慢变贵。 */
export const WORKBUDDY_POOL_MAX_USES = positiveIntegerEnv('LOCAL_AGENT_POOL_MAX_USES', 10, 1);
/** 普通接口的请求体上限。文档导入单独放宽，见下方 MAX_DOCUMENT_BODY_BYTES。 */
export const MAX_BODY_BYTES = 24 * 1024 * 1024;
// 文档项目创建会把整本书的片段正文放进一个 JSON 请求。20 MiB 源文件解析出的正文按 UTF-8
// 最坏情况（中文 3 字节/字符 + JSON 转义）约为源文件的三倍，远超普通接口的 24 MiB。
// 只对 /api/documents 这一族路由放宽，其他接口仍受 MAX_BODY_BYTES 约束。
export const MAX_DOCUMENT_BODY_BYTES = 100 * 1024 * 1024;
/** 请求历史表保留的最大行数，超出后清理最旧的记录。 */
export const MAX_HISTORY_ROWS = positiveIntegerEnv('LOCAL_AGENT_MAX_HISTORY', 500, 50);
/**
 * 是否把请求/响应正文完整存入历史表。置 false 时只留元数据（模型、字符数、耗时），
 * 用于不希望原文落盘的场景；代价是无法再从历史里回看具体内容。
 */
export const STORE_CONTENT = (process.env.LOCAL_AGENT_STORE_CONTENT || 'true').toLowerCase() !== 'false';
// 本地终端日志只预览失败的 JSON 响应；设为 false 可关掉文本预览。
export const LOG_RESPONSE_PREVIEW = (process.env.LOCAL_AGENT_LOG_RESPONSE_PREVIEW || 'true').toLowerCase() !== 'false';
