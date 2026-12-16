/**
 * 独立媒体下载 API。
 *
 * 对外只暴露通用的 /api/media/download 契约；具体下载器仅作为服务端实现细节。
 * 下载任务在本机执行，文件写入专用目录，不进入翻译项目或 Agent Run 生命周期。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import {
  MEDIA_DOWNLOADER_BIN,
  MEDIA_DOWNLOAD_DIR,
  MEDIA_DOWNLOAD_TIMEOUT_MS,
} from './config.ts';
import { sendApiError, sendJson } from './middleware.ts';

type MediaPlatform = 'x' | 'instagram' | 'tiktok' | 'douyin';
type MediaDownloadOptions = { downloader?: string; downloadRoot?: string; timeoutMs?: number };

export class MediaDownloadError extends Error {
  constructor(message: string, readonly status: number, readonly mediaCode: string) {
    super(message);
    this.name = 'MediaDownloadError';
  }
}

/** 只接收首期明确支持的平台域名；短链交给下载器解析最终帖子地址。 */
const PLATFORM_DOMAINS: Record<MediaPlatform, readonly string[]> = {
  x: ['x.com', 'twitter.com', 't.co'],
  instagram: ['instagram.com', 'instagr.am'],
  tiktok: ['tiktok.com'],
  douyin: ['douyin.com', 'iesdouyin.com'],
};

function hostnameMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith('.' + domain);
}

/** 校验 URL，避免把本机下载进程变成任意协议/任意主机的网络访问代理。 */
export function validateMediaUrl(input: unknown): { url: string; platform: MediaPlatform } {
  if (typeof input !== 'string' || !input.trim() || input.length > 4096) {
    throw new MediaDownloadError('url 必须是 1-4096 字符的 HTTPS 链接', 400, 'INVALID_MEDIA_URL');
  }
  let parsed: URL;
  try { parsed = new URL(input.trim()); }
  catch { throw new MediaDownloadError('媒体 URL 格式无效', 400, 'INVALID_MEDIA_URL'); }

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new MediaDownloadError('只接受不带凭证和自定义端口的 HTTPS 媒体链接', 400, 'INVALID_MEDIA_URL');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  for (const [platform, domains] of Object.entries(PLATFORM_DOMAINS) as Array<[MediaPlatform, readonly string[]]>) {
    if (domains.some((domain) => hostnameMatches(hostname, domain))) return { url: parsed.toString(), platform };
  }
  throw new MediaDownloadError('暂不支持该媒体平台的链接', 400, 'UNSUPPORTED_MEDIA_PLATFORM');
}

/** 下载参数固定由服务端生成，客户端不能注入命令行选项或文件路径。 */
export function buildMediaDownloadArgs(url: string, jobDirectory: string): string[] {
  return [
    '--no-playlist', '--no-warnings', '--newline', '--restrict-filenames', '--write-info-json',
    '--socket-timeout', '30', '--retries', '3', '--fragment-retries', '3',
    '--output', path.join(jobDirectory, '%(id)s.%(ext)s'),
    '--print', 'after_move:__MEDIA_FILE__%(filepath)s',
    '--no-simulate', url,
  ];
}

function isInsideDirectory(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function readMetadata(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

/** 执行一次媒体下载；二进制路径和输出目录可注入，以便测试使用假进程。 */
export async function downloadMedia(inputUrl: string, options: MediaDownloadOptions = {}): Promise<Record<string, unknown>> {
  const { url, platform } = validateMediaUrl(inputUrl);
  const downloader = options.downloader || MEDIA_DOWNLOADER_BIN;
  const downloadRoot = path.resolve(options.downloadRoot || MEDIA_DOWNLOAD_DIR);
  const timeoutMs = options.timeoutMs ?? MEDIA_DOWNLOAD_TIMEOUT_MS;
  const downloadId = randomUUID();
  const jobDirectory = path.join(downloadRoot, downloadId);
  await mkdir(jobDirectory, { recursive: true, mode: 0o700 });

  try {
    const args = buildMediaDownloadArgs(url, jobDirectory);
    const downloadedPath = await new Promise<string>((resolve, reject) => {
      const child = spawn(downloader, args, {
        cwd: jobDirectory,
        env: { ...process.env, HOME: process.env.HOME || process.cwd() },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (!child.stdout || !child.stderr) {
        child.kill();
        reject(new MediaDownloadError('无法建立下载进程的输出管道', 503, 'MEDIA_DOWNLOADER_START_FAILED'));
        return;
      }
      let stdoutBuffer = '';
      let stderrTail = '';
      let resultPath = '';
      let timedOut = false;
      let killTimer: NodeJS.Timeout | undefined;
      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
        killTimer.unref();
      }, timeoutMs);
      timeout.unref();

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBuffer = (stdoutBuffer + chunk).slice(-128 * 1024);
        for (const line of stdoutBuffer.split(/\r?\n/)) {
          if (line.startsWith('__MEDIA_FILE__')) resultPath = line.slice('__MEDIA_FILE__'.length).trim();
        }
        const lastLineBreak = Math.max(stdoutBuffer.lastIndexOf('\n'), stdoutBuffer.lastIndexOf('\r'));
        if (lastLineBreak >= 0) stdoutBuffer = stdoutBuffer.slice(lastLineBreak + 1);
      });
      child.stderr.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-4000); });
      child.once('error', (error: NodeJS.ErrnoException) => {
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        if (error.code === 'ENOENT') {
          reject(new MediaDownloadError('本机未安装媒体下载器，请先安装并确保命令可执行', 503, 'MEDIA_DOWNLOADER_UNAVAILABLE'));
        } else {
          reject(new MediaDownloadError('无法启动媒体下载进程', 503, 'MEDIA_DOWNLOADER_START_FAILED'));
        }
      });
      child.once('close', (code, signal) => {
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        if (timedOut) {
          reject(new MediaDownloadError('媒体下载超过时间限制，已终止任务', 408, 'MEDIA_DOWNLOAD_TIMEOUT'));
          return;
        }
        if (code !== 0) {
          const detail = stderrTail.trim().split(/\r?\n/).slice(-3).join(' ').slice(-700);
          reject(new MediaDownloadError(
            detail ? '媒体下载失败：' + detail : '媒体下载失败（exit=' + String(code) + ', signal=' + String(signal) + '）',
            502, 'MEDIA_DOWNLOAD_FAILED',
          ));
          return;
        }
        if (!resultPath) {
          reject(new MediaDownloadError('下载器已退出，但没有返回媒体文件路径', 502, 'MEDIA_OUTPUT_MISSING'));
          return;
        }
        resolve(resultPath);
      });
    });

    if (!isInsideDirectory(jobDirectory, downloadedPath)) {
      throw new MediaDownloadError('下载器返回了输出目录之外的文件，已拒绝保存结果', 502, 'INVALID_MEDIA_OUTPUT');
    }
    const fileInfo = await stat(downloadedPath);
    if (!fileInfo.isFile() || fileInfo.size <= 0) {
      throw new MediaDownloadError('下载结果不存在或为空', 502, 'INVALID_MEDIA_OUTPUT');
    }

    let metadata: Record<string, unknown> = {};
    try { metadata = readMetadata(await readFile(downloadedPath + '.info.json', 'utf8')); }
    catch { /* sidecar 是附加信息；媒体文件有效时，缺失 sidecar 不使下载失败。 */ }

    return {
      downloadId, platform,
      title: typeof metadata.title === 'string' ? metadata.title : path.basename(downloadedPath),
      mediaType: 'media',
      fileName: path.basename(downloadedPath),
      filePath: path.relative(downloadRoot, downloadedPath).split(path.sep).join('/'),
      sizeBytes: fileInfo.size,
      durationSeconds: typeof metadata.duration === 'number' ? metadata.duration : null,
      sourceUrl: typeof metadata.webpage_url === 'string' ? metadata.webpage_url : url,
      extractor: typeof metadata.extractor_key === 'string' ? metadata.extractor_key : null,
    };
  } catch (error) {
    await rm(jobDirectory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

let activeDownload = false;

/** 本机媒体下载的独立同步 endpoint，不进入 Agent/翻译任务生命周期。 */
export async function handleMediaDownloadRequest(req: Request, res: Response, url: URL): Promise<boolean> {
  if (!(req.method === 'POST' && url.pathname === '/api/media/download')) return false;
  if (activeDownload) {
    sendApiError(res, 409, '已有媒体下载正在执行，请稍后重试', '已有媒体下载正在执行，请稍后重试', {
      mediaCode: 'MEDIA_DOWNLOAD_BUSY',
    });
    return true;
  }
  activeDownload = true;
  try {
    const result = await downloadMedia(req.body?.url);
    sendJson(res, 200, { success: true, ...result });
  } catch (error) {
    if (error instanceof MediaDownloadError) {
      sendApiError(res, error.status, error.message, error.message, { mediaCode: error.mediaCode });
    } else {
      sendApiError(res, 500, error instanceof Error ? error.message : String(error));
    }
  } finally {
    activeDownload = false;
  }
  return true;
}
