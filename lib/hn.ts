/**
 * Hacker News 数据源与展示页。
 *
 * 两个上游：
 *   - 榜单（官方 Firebase API，https://github.com/hackernews/api）
 *       /v0/topstories.json  —— 当前热门
 *       /v0/beststories.json —— 算法精选高质
 *       /v0/item/<id>.json   —— 单条条目（评论用 kids 递归）
 *   - 文章 + 完整评论树（Algolia API，https://hn.algolia.com/api）
 *       /api/v1/items/<id>   —— 一次请求返回整棵嵌套 children 树
 *
 * Algolia 是默认详情数据源：省一次请求一层递归的开销。官方 Firebase 作为
 * 严格实时（`?source=firebase`）的可选路径，按 kids 逐层并发拉取。
 *
 * 平台无关：Cloudflare Workers 与 Node 测试均可直接使用。
 */

import { parseHTML } from 'linkedom';

export type HnList = 'top' | 'best';
export type HnSource = 'algolia' | 'firebase';

export interface HnStory {
  /** HN 条目 id */
  id: number;
  /** 标题（已去首尾空白） */
  title: string;
  /** 原文链接；Ask HN 等没有 url 时为空字符串 */
  url: string;
  /** HN 讨论页链接，始终可用 */
  hnUrl: string;
  /** 点数 */
  score: number;
  /** 作者 */
  by: string;
  /** Unix 秒 */
  time: number;
  /** 评论数 */
  comments: number;
}

/** 评论节点：text 是已白名单过滤的 HTML 片段，可直接渲染。 */
export interface HnComment {
  id: number;
  author: string;
  text: string;
  createdAtI: number;
  children: HnComment[];
}

export interface HnStoryDetail {
  id: number;
  title: string;
  url: string;
  /** Ask HN 等纯文本帖正文，已过滤；普通链接帖为空 */
  text: string;
  author: string;
  points: number;
  createdAtI: number;
  hnUrl: string;
  comments: HnComment[];
  commentCount: number;
  source: HnSource;
}

const HN_API_BASE = 'https://hacker-news.firebaseio.com/v0';
const HN_ALGOLIA_BASE = 'https://hn.algolia.com/api/v1';

/** 单页默认条数。HN 列表最多 500 条，这里只取头部，避免一次发出几百个请求。 */
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
/** item 详情的并发上限，避免瞬打上游。 */
const ITEM_CONCURRENCY = 8;
/** 单个请求的超时时间（毫秒）。 */
const REQUEST_TIMEOUT_MS = 10_000;
/** 递归深度保护，防止异常数据把调用栈打爆。真实 HN 线程远小于此值。 */
const MAX_COMMENT_DEPTH = 200;

/** 只接受两个已知 tab；未知值一律回落到热门。 */
export function normalizeHnList(value: unknown): HnList {
  return value === 'best' ? 'best' : 'top';
}

/** 只接受两个已知数据源；未知值回落到 Algolia。 */
export function normalizeHnSource(value: unknown): HnSource {
  return value === 'firebase' ? 'firebase' : 'algolia';
}

/** limit 参数限定在 1..100，非法值回落到默认 30。 */
export function normalizeHnLimit(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

/** 带超时的 JSON 读取；超时后 abort，防止 Worker 请求被上游拖死。 */
async function fetchJson(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HN API ${res.status}: ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 把 Firebase 列表接口的 item 规整成展示所需的最小结构。 */
export function normalizeHnStory(item: unknown): HnStory | null {
  if (!item || typeof item !== 'object') return null;
  const raw = item as Record<string, unknown>;
  if (raw.deleted === true || raw.dead === true) return null;
  if (raw.type !== 'story') return null;
  if (typeof raw.title !== 'string' || !raw.title.trim()) return null;

  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const url = typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url) ? raw.url.trim() : '';

  return {
    id,
    title: raw.title.trim(),
    url,
    hnUrl: `https://news.ycombinator.com/item?id=${id}`,
    score: Number(raw.score) || 0,
    by: typeof raw.by === 'string' ? raw.by : '',
    time: Number(raw.time) || 0,
    comments: Number(raw.descendants) || 0,
  };
}

/**
 * 拉取指定榜单的故事。
 *
 * 列表接口只给 id，需要再逐个取详情；用固定大小的工作协程做有界并发。
 * 详情偶发失败时跳过该条；列表接口失败则整体失败。
 */
export async function fetchHnStories(
  list: HnList,
  options: { limit?: number; offset?: number; fetchImpl?: typeof fetch } = {},
): Promise<HnStory[]> {
  const limit = normalizeHnLimit(options.limit);
  // 调用时才取全局 fetch，便于测试注入 mock。
  const fetchImpl: typeof fetch = options.fetchImpl ?? fetch;

  const idsRaw = await fetchJson(`${HN_API_BASE}/${list}stories.json`, fetchImpl);
  if (!Array.isArray(idsRaw)) throw new Error('Hacker News story list is not an array');
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const ids = idsRaw
    .filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0)
    .slice(offset, offset + limit);
  if (ids.length === 0) return [];

  const fetched = await mapWithConcurrency(ids, async (id) => {
    try {
      const item = await fetchJson(`${HN_API_BASE}/item/${id}.json`, fetchImpl);
      return normalizeHnStory(item);
    } catch (error) {
      console.warn(`[HN] skip item ${id}:`, (error as Error)?.message);
      return null;
    }
  });
  return fetched.filter((s): s is HnStory => Boolean(s));
}

/** 有界并发 map，结果保持输入顺序。 */
async function mapWithConcurrency<T, R>(
  items: T[],
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(ITEM_CONCURRENCY, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

// ── HTML 白名单过滤 ─────────────────────────────────────────
// HN 的 text 是原始 HTML（<p>/<a>/<i>/<code>/<blockquote>…）。服务端先按白名单
// 清洗，页面才能安全地直接渲染片段，不依赖前端 DOMPurify。
const ALLOWED_HN_TAGS = new Set([
  'P', 'A', 'I', 'EM', 'B', 'STRONG', 'CODE', 'PRE', 'BLOCKQUOTE',
  'BR', 'UL', 'OL', 'LI', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SPAN', 'DIV',
]);

/** 过滤 HN 富文本：仅保留安全标签，a[href] 仅允许 http(s)/mailto。 */
export function sanitizeHnHtml(html: string | null | undefined): string {
  if (!html || typeof html !== 'string') return '';
  const { document } = parseHTML(`<div id="hn-sanitize-root">${html}</div>`);
  const root = document.getElementById('hn-sanitize-root');
  if (!root) return '';

  for (const el of Array.from(root.querySelectorAll('*'))) {
    // 未知/危险标签（script、iframe、svg…）连同子节点一起移除。
    if (!ALLOWED_HN_TAGS.has(el.tagName.toUpperCase())) {
      el.parentNode?.removeChild(el);
      continue;
    }
    const tag = el.tagName.toUpperCase();
    const href = tag === 'A' ? el.getAttribute('href') || '' : '';
    for (const name of Array.from(el.getAttributeNames ? el.getAttributeNames() : [])) {
      el.removeAttribute(name);
    }
    if (tag === 'A' && href) {
      try {
        const parsed = new URL(href, 'https://news.ycombinator.com');
        if (['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
          el.setAttribute('href', href);
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        }
      } catch {
        // 非法 href：保留 <a> 但不带链接。
      }
    }
  }
  return root.innerHTML;
}

/** 把 Algolia 嵌套节点转成页面用的评论树；同级按时间升序。 */
function normalizeAlgoliaComment(node: unknown, depth: number): HnComment | null {
  if (!node || typeof node !== 'object' || depth > MAX_COMMENT_DEPTH) return null;
  const raw = node as Record<string, unknown>;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  // 已删除 / 无正文的评论直接跳过（与 HN 页面一致），不带空壳进树。
  if (typeof raw.text !== 'string' || !raw.text.trim()) return null;
  const childNodes = Array.isArray(raw.children) ? raw.children : [];
  const children = childNodes
    .map((child) => normalizeAlgoliaComment(child, depth + 1))
    .filter((c): c is HnComment => Boolean(c))
    .sort((a, b) => a.createdAtI - b.createdAtI);

  return {
    id,
    author: typeof raw.author === 'string' ? raw.author : '',
    text: sanitizeHnHtml(typeof raw.text === 'string' ? raw.text : ''),
    createdAtI: Number(raw.created_at_i) || 0,
    children,
  };
}

/** 把 Firebase 条目转成评论树；kids 顺序即官方排名，不打乱。 */
function normalizeFirebaseComment(
  node: unknown,
  depth: number,
  fetchImpl: typeof fetch,
): Promise<HnComment | null> {
  if (!node || typeof node !== 'object' || depth > MAX_COMMENT_DEPTH) {
    return Promise.resolve(null);
  }
  const raw = node as Record<string, unknown>;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return Promise.resolve(null);
  // 折叠/屏蔽/已删除的评论不参与渲染。
  if (raw.deleted === true || raw.dead === true) return Promise.resolve(null);
  const kids = Array.isArray(raw.kids)
    ? raw.kids.filter((k): k is number => typeof k === 'number' && Number.isInteger(k) && k > 0)
    : [];

  return mapWithConcurrency(kids, async (kid) => {
    try {
      const child = await fetchJson(`${HN_API_BASE}/item/${kid}.json`, fetchImpl);
      return await normalizeFirebaseComment(child, depth + 1, fetchImpl);
    } catch (error) {
      console.warn(`[HN] skip comment ${kid}:`, (error as Error)?.message);
      return null;
    }
  }).then((children) => ({
    id,
    author: typeof raw.by === 'string' ? raw.by : '',
    text: sanitizeHnHtml(typeof raw.text === 'string' ? raw.text : ''),
    createdAtI: Number(raw.time) || 0,
    children: children.filter((c): c is HnComment => Boolean(c)),
  }));
}

function countComments(comments: HnComment[]): number {
  return comments.reduce((total, comment) => total + 1 + countComments(comment.children), 0);
}

function buildDetail(
  id: number,
  fields: {
    title: string;
    url: string;
    text: string;
    author: string;
    points: number;
    createdAtI: number;
    comments: HnComment[];
  },
  source: HnSource,
): HnStoryDetail | null {
  if (!fields.title) return null;
  return {
    id,
    title: fields.title,
    url: fields.url,
    text: sanitizeHnHtml(fields.text),
    author: fields.author,
    points: fields.points,
    createdAtI: fields.createdAtI,
    hnUrl: `https://news.ycombinator.com/item?id=${id}`,
    comments: fields.comments,
    commentCount: countComments(fields.comments),
    source,
  };
}

/**
 * 拉取文章 + 完整评论树。
 *
 * Algolia：一次请求直接拿到递归 children（默认路径，性能最好）。
 * Firebase：先取 story，再按 kids 逐层并发递归（刚发布的评论也能拿到）。
 */
export async function fetchHnStoryDetail(
  id: number,
  options: { source?: HnSource; fetchImpl?: typeof fetch } = {},
): Promise<HnStoryDetail | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const source = normalizeHnSource(options.source);
  const fetchImpl: typeof fetch = options.fetchImpl ?? fetch;

  if (source === 'algolia') {
    const raw = await fetchJson(`${HN_ALGOLIA_BASE}/items/${id}`, fetchImpl);
    if (!raw || typeof raw !== 'object') return null;
    const item = raw as Record<string, unknown>;
    const childNodes = Array.isArray(item.children) ? item.children : [];
    return buildDetail(
      id,
      {
        title: typeof item.title === 'string' ? item.title.trim() : '',
        url: typeof item.url === 'string' && /^https?:\/\//i.test(item.url) ? item.url.trim() : '',
        text: typeof item.text === 'string' ? item.text : '',
        author: typeof item.author === 'string' ? item.author : '',
        points: Number(item.points) || 0,
        createdAtI: Number(item.created_at_i) || 0,
        comments: childNodes
          .map((child) => normalizeAlgoliaComment(child, 1))
          .filter((c): c is HnComment => Boolean(c))
          .sort((a, b) => a.createdAtI - b.createdAtI),
      },
      source,
    );
  }

  const raw = await fetchJson(`${HN_API_BASE}/item/${id}.json`, fetchImpl);
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const kids = Array.isArray(item.kids)
    ? item.kids.filter((k): k is number => typeof k === 'number' && Number.isInteger(k) && k > 0)
    : [];
  const comments = await mapWithConcurrency(kids, async (kid) => {
    try {
      const child = await fetchJson(`${HN_API_BASE}/item/${kid}.json`, fetchImpl);
      return await normalizeFirebaseComment(child, 1, fetchImpl);
    } catch (error) {
      console.warn(`[HN] skip comment ${kid}:`, (error as Error)?.message);
      return null;
    }
  });
  return buildDetail(
    id,
    {
      title: typeof item.title === 'string' ? item.title.trim() : '',
      url: typeof item.url === 'string' && /^https?:\/\//i.test(item.url) ? item.url.trim() : '',
      text: typeof item.text === 'string' ? item.text : '',
      author: typeof item.by === 'string' ? item.by : '',
      points: Number(item.score) || 0,
      createdAtI: Number(item.time) || 0,
      comments: comments.filter((c): c is HnComment => Boolean(c)),
    },
    source,
  );
}

/** HTML 转义，标题/作者/URL 都来自外部 API，必须转义后再拼进页面。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 把原文 URL 转成站内 /translate/* 直访路径。 */
function translateHref(url: string): string {
  const target = url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return `/translate/${encodeURIComponent(target)}`;
}

/** Unix 秒 → 中文相对时间；给展示用，误差不重要。 */
function relativeTime(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return '';
  const diff = Math.max(0, Date.now() - unixSeconds * 1000);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

/** 递归渲染评论树；<details> 原生支持折叠/展开，无需前端 JS。 */
function renderComments(comments: HnComment[]): string {
  return comments
    .map((comment) => {
      const author = comment.author ? escapeHtml(comment.author) : 'unknown';
      const time = relativeTime(comment.createdAtI);
      const body = comment.text
        ? `<div class="comment-text">${comment.text}</div>`
        : '<div class="comment-text muted">已删除</div>';
      const children = comment.children.length
        ? `<div class="comment-children">${renderComments(comment.children)}</div>`
        : '';
      return `<details class="comment" open>
  <summary><span class="who">${author}</span>${time ? `<span class="when">${time}</span>` : ''}<span class="kids">${comment.children.length} 条回复</span></summary>
  ${body}
  ${children}
</details>`;
    })
    .join('\n');
}

/** 渲染文章 + 完整评论树页面（/hn/item/:id）。 */
export function renderHnStoryPage(detail: HnStoryDetail, errorMessage?: string): string {
  const title = escapeHtml(detail.title);
  const author = detail.author ? escapeHtml(detail.author) : 'unknown';
  const time = relativeTime(detail.createdAtI);
  const links = [
    `<a href="${escapeHtml(detail.hnUrl)}" target="_blank" rel="noopener">HN 讨论</a>`,
    detail.url
      ? `<a href="${escapeHtml(detail.url)}" target="_blank" rel="noopener">原文</a>`
      : '',
    detail.url ? `<a href="${escapeHtml(translateHref(detail.url))}">翻译原文</a>` : '',
  ].filter(Boolean).join('<span class="sep">·</span>');
  const body = detail.text ? `<div class="story-text">${detail.text}</div>` : '';
  const content = errorMessage
    ? `<p class="error">Hacker News 暂时不可用：${escapeHtml(errorMessage)}</p>`
    : `<article class="story-detail">
  <h2>${title}</h2>
  <div class="story-meta"><span>${detail.points} 点</span><span class="sep">·</span><span>${author}</span>${time ? `<span class="sep">·</span><span>${time}</span>` : ''}</div>
  <div class="story-links">${links}</div>
  ${body}
</article>
<h3 class="comments-title">评论 · ${detail.commentCount}</h3>
${detail.comments.length ? renderComments(detail.comments) : '<p class="empty">暂无评论</p>'}`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Hacker News</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 800px; margin: 40px auto; padding: 0 20px; color: #1f2937; line-height: 1.6; }
  h1 { font-size: 22px; margin-bottom: 12px; }
  h2 { font-size: 20px; margin: 0 0 8px; }
  h3 { font-size: 16px; margin: 32px 0 12px; }
  a { color: #1d4ed8; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .back { font-size: 13px; color: #6b7280; }
  .story-detail { padding: 16px 0; border-bottom: 1px solid #e5e7eb; }
  .story-meta { color: #9ca3af; font-size: 13px; }
  .story-links { margin-top: 8px; font-size: 13px; }
  .story-text { margin-top: 12px; font-size: 14px; }
  .sep { margin: 0 6px; color: #d1d5db; }
  .comment { padding: 8px 0; font-size: 14px; }
  .comment > summary { cursor: pointer; color: #6b7280; font-size: 12px; }
  .comment > summary .who { color: #1d4ed8; font-weight: 600; }
  .comment > summary .when, .comment > summary .kids { margin-left: 8px; color: #9ca3af; }
  .comment-text { margin: 6px 0; overflow-wrap: anywhere; }
  .comment-text p { margin: 6px 0; }
  .comment-text code, .story-text code { background: #f3f4f6; padding: 1px 4px; border-radius: 3px; }
  .comment-text pre { background: #f3f4f6; padding: 8px; overflow-x: auto; }
  .comment-children { margin-left: 20px; padding-left: 12px; border-left: 1px solid #e5e7eb; }
  .muted, .empty, .error { color: #9ca3af; }
  .error { color: #b91c1c; }
  .pagination { display: flex; justify-content: center; align-items: center; gap: 20px; margin: 28px 0; font-size: 14px; }
  .pagination a { color: #2563eb; text-decoration: none; }
  .pagination .disabled { color: #d1d5db; }
  .pagination { display: flex; justify-content: center; align-items: center; gap: 20px; margin: 28px 0; font-size: 14px; }
  .pagination a { color: #2563eb; text-decoration: none; }
  .pagination .disabled { color: #d1d5db; }
  .footer { margin-top: 32px; color: #9ca3af; font-size: 12px; }
</style>
</head>
<body>
<div class="back"><a href="/hn">← 返回 HN 列表</a></div>
${content}
${paginationHtml}
<div class="footer">数据来源：<a href="https://hn.algolia.com/api" target="_blank" rel="noopener">Algolia HN API</a> / <a href="https://github.com/hackernews/api" target="_blank" rel="noopener">Firebase HN API</a></div>
</body>
</html>`;
}

/**
 * 渲染 /hn 列表页。两个 tab 用链接切换（?tab=top / ?tab=best），
 * 服务端只拉当前榜单，避免一次请求两个榜单产生双倍上游调用。
 */
export function renderHnPage(
  stories: HnStory[],
  tab: HnList,
  errorMessage?: string,
  pagination: { page?: number; hasNext?: boolean } = {},
): string {
  const page = Math.max(1, Math.floor(pagination.page ?? 1));
  const hasNext = pagination.hasNext ?? stories.length === 30;
  const pageUrl = (value: number) => `/hn?tab=${tab}&page=${value}`;
  const tabs = ([
    ['top', '当前热门'],
    ['best', '算法精选高质'],
  ] as const)
    .map(([key, label]) =>
      `<a class="tab${tab === key ? ' active' : ''}" href="/hn?tab=${key}"` +
      `${tab === key ? ' aria-current="page"' : ''}>${label}</a>`
    )
    .join('');

  const rows = stories
    .map((story, index) => {
      const title = escapeHtml(story.title);
      const time = relativeTime(story.time);
      const extra = [
        `<a href="/hn/item/${story.id}">评论</a>`,
        story.url
          ? `<a href="${escapeHtml(story.url)}" target="_blank" rel="noopener">原文</a>`
          : '',
        story.url ? `<a href="${escapeHtml(translateHref(story.url))}">翻译</a>` : '',
      ].join('<span class="sep">·</span>');
      return `<li class="story">
  <span class="rank">${(page - 1) * 30 + index + 1}.</span>
  <div class="body">
    <a class="title" href="/hn/item/${story.id}">${title}</a>
    <div class="meta">
      <span>${story.score} 点</span><span class="sep">·</span>
      <span>${story.comments} 评论</span>${time ? `<span class="sep">·</span><span>${time}</span>` : ''}
      <span class="sep">·</span>${extra}
    </div>
  </div>
</li>`;
    })
    .join('\n');

  const content = errorMessage
    ? `<p class="error">Hacker News 暂时不可用：${escapeHtml(errorMessage)}</p>`
    : rows
      ? `<ol class="stories">${rows}</ol>`
      : '<p class="empty">暂无文章</p>';
  const paginationHtml = !errorMessage && stories.length
    ? `<nav class="pagination" aria-label="榜单分页">${page > 1 ? `<a href="${pageUrl(page - 1)}">上一页</a>` : '<span class="disabled">上一页</span>'}<span>第 ${page} 页</span>${hasNext ? `<a href="${pageUrl(page + 1)}">下一页</a>` : '<span class="disabled">下一页</span>'}</nav>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hacker News · ${tab === 'best' ? '算法精选高质' : '当前热门'}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; color: #1f2937; }
  h1 { font-size: 24px; margin-bottom: 20px; }
  .tabs { display: flex; gap: 8px; border-bottom: 1px solid #e5e7eb; margin-bottom: 20px; }
  .tab { padding: 8px 14px; color: #6b7280; text-decoration: none; font-size: 14px; border-bottom: 2px solid transparent; }
  .tab:hover { color: #2563eb; }
  .tab.active { color: #2563eb; border-bottom-color: #2563eb; font-weight: 600; }
  .stories { list-style: none; padding: 0; margin: 0; }
  .story { display: flex; gap: 10px; padding: 12px 0; border-bottom: 1px solid #f3f4f6; }
  .rank { color: #9ca3af; font-size: 14px; min-width: 26px; text-align: right; }
  .body { min-width: 0; }
  .title { color: #1d4ed8; font-size: 15px; text-decoration: none; }
  .title:hover { text-decoration: underline; }
  .meta { margin-top: 4px; color: #9ca3af; font-size: 12px; }
  .meta a { color: #6b7280; text-decoration: none; }
  .meta a:hover { text-decoration: underline; }
  .sep { margin: 0 6px; color: #d1d5db; }
  .empty, .error { color: #9ca3af; font-size: 14px; }
  .error { color: #b91c1c; }
  .footer { margin-top: 32px; color: #9ca3af; font-size: 12px; }
</style>
</head>
<body>
<h1>Hacker News</h1>
<nav class="tabs">${tabs}</nav>
${content}
${paginationHtml}
<div class="footer">榜单：<a href="https://github.com/hackernews/api" target="_blank" rel="noopener">Firebase HN API</a> · 详情评论：<a href="https://hn.algolia.com/api" target="_blank" rel="noopener">Algolia HN API</a></div>
</body>
</html>`;
}
