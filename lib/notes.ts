/**
 * 轻量笔记：Markdown 原文存 KV，首页列表展示标题/摘要，详情页渲染 Markdown。
 *
 * 设计取舍：
 * - 只用现有 StorageAdapter，不引入新 binding 或 D1 表。
 * - 单个 KV key 保存全部笔记，个人使用场景下写冲突概率低；换取实现简单。
 * - 渲染前先转义，再生成受控 HTML；原始 HTML 一律当作普通文本，禁止 XSS。
 * - 创建/删除由调用方挂 requireAuth；这里只做输入校验和存储。
 */

import { getDefaultStorage } from './storage';

export interface Note {
  id: string;
  markdown: string;
  createdAt: string;
  updatedAt: string;
}

const NOTE_KEY = 'vocal-saga:notes:v1';
const NOTE_MAX_CHARS = 20000;
const NOTE_MAX_COUNT = 200;

/** 校验 note id，只接受 UUID，避免把任意路径片段拼进存储 key。 */
export function isValidNoteId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
}

/** HTML 转义：所有用户文本进入 HTML 前必须经过这里。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 去掉 Markdown 标记，供标题和摘要使用；不用于安全过滤。 */
function stripMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s{0,3}>\s?/, '')
    .replace(/^\s{0,3}(?:[-*+]|\d+\.)\s+/, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 取第一个标题，或第一行非空文本作为列表标题。 */
export function noteTitle(markdown: string): string {
  const heading = markdown.match(/^\s{0,3}#{1,6}\s+(.+)$/m);
  const firstLine = markdown.split(/\r?\n/).find((line) => line.trim());
  const title = stripMarkdown(heading?.[1] || firstLine || '');
  return title ? title.slice(0, 80) : '无标题笔记';
}

/** 首页列表摘要。 */
export function notePreview(markdown: string): string {
  const preview = stripMarkdown(markdown);
  return preview.length > 140 ? preview.slice(0, 140) + '…' : preview;
}

/** 读取笔记数组；坏数据直接忽略，避免一条脏记录打挂首页。 */
async function readNotes(): Promise<Note[]> {
  const stored = await getDefaultStorage().getJSON<unknown>(NOTE_KEY);
  if (!Array.isArray(stored)) return [];
  const notes: Note[] = [];
  for (const item of stored) {
    if (!item || typeof item !== 'object') continue;
    const note = item as Partial<Note>;
    if (typeof note.id !== 'string' || !isValidNoteId(note.id)) continue;
    if (typeof note.markdown !== 'string') continue;
    notes.push({
      id: note.id,
      markdown: note.markdown,
      createdAt: typeof note.createdAt === 'string' ? note.createdAt : new Date().toISOString(),
      updatedAt: typeof note.updatedAt === 'string' ? note.updatedAt : new Date().toISOString(),
    });
  }
  notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return notes;
}

/** 写回笔记数组；限制总条数，防止单个 KV value 无限增长。 */
async function writeNotes(notes: Note[]): Promise<void> {
  await getDefaultStorage().setJSON(NOTE_KEY, notes.slice(0, NOTE_MAX_COUNT));
}

/** 列出全部笔记，按创建时间倒序。 */
export async function listNotes(): Promise<Note[]> {
  return readNotes();
}

/** 按 id 查笔记。 */
export async function getNote(id: string): Promise<Note | null> {
  if (!isValidNoteId(id)) return null;
  const notes = await readNotes();
  return notes.find((note) => note.id === id) ?? null;
}

/** 新建笔记；抛出 Error 表示输入不合法，调用方应返回 400。 */
export async function createNote(input: unknown): Promise<Note> {
  const markdown = typeof input === 'string' ? input : '';
  if (!markdown.trim()) throw new Error('Markdown 内容不能为空');
  if (markdown.length > NOTE_MAX_CHARS) {
    throw new Error(`Markdown 内容不能超过 ${NOTE_MAX_CHARS} 字符`);
  }
  const now = new Date().toISOString();
  const note: Note = { id: crypto.randomUUID(), markdown, createdAt: now, updatedAt: now };
  await writeNotes([note, ...await readNotes()]);
  return note;
}

/** 删除笔记；返回 false 表示 id 不存在。 */
export async function deleteNote(id: string): Promise<boolean> {
  if (!isValidNoteId(id)) return false;
  const notes = await readNotes();
  const remaining = notes.filter((note) => note.id !== id);
  if (remaining.length === notes.length) return false;
  await writeNotes(remaining);
  return true;
}

/** 渲染行内 Markdown。输入先转义，链接协议再白名单校验。 */
function renderInline(raw: string): string {
  let html = escapeHtml(raw);
  const codeTokens: string[] = [];
  html = html.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    const token = `\u0000CODE${codeTokens.length}\u0000`;
    codeTokens.push(`<code>${code}</code>`);
    return token;
  });
  html = html.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_match, alt: string, url: string) => {
    const href = url.replace(/&amp;/g, '&');
    if (!/^https?:\/\//i.test(href)) return alt;
    return `<img src="${escapeHtml(href)}" alt="${alt}" loading="lazy">`;
  });
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, url: string) => {
    const href = url.replace(/&amp;/g, '&');
    if (!/^(?:https?:\/\/|mailto:)/i.test(href)) return label;
    return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  html = html.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_match, index: string) => codeTokens[Number(index)] || '');
  return html;
}

/** 把 Markdown 渲染成受限 HTML。支持标题、列表、引用、代码块、段落和常见行内格式。 */
export function renderNoteMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index++;
      continue;
    }

    // 围栏代码块：内容只做 HTML 转义，不解析 Markdown。
    const fence = line.match(/^\s*```([A-Za-z0-9_-]*)\s*$/);
    if (fence) {
      const language = fence[1] || '';
      const code: string[] = [];
      index++;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        code.push(lines[index]);
        index++;
      }
      if (index < lines.length) index++;
      const className = language ? ` class="language-${escapeHtml(language)}"` : '';
      blocks.push(`<pre><code${className}>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }

    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
      blocks.push('<hr>');
      index++;
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      blocks.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      index++;
      continue;
    }

    if (/^\s{0,3}>\s?/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^\s{0,3}>\s?/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s{0,3}>\s?/, ''));
        index++;
      }
      blocks.push(`<blockquote>${quote.map((item) => renderInline(item)).join('<br>')}</blockquote>`);
      continue;
    }

    const unordered = line.match(/^\s{0,3}[-*+]\s+(.+)$/);
    if (unordered) {
      const items: string[] = [];
      while (index < lines.length) {
        const match = lines[index].match(/^\s{0,3}[-*+]\s+(.+)$/);
        if (!match) break;
        items.push(`<li>${renderInline(match[1])}</li>`);
        index++;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    const ordered = line.match(/^\s{0,3}\d+\.\s+(.+)$/);
    if (ordered) {
      const items: string[] = [];
      while (index < lines.length) {
        const match = lines[index].match(/^\s{0,3}\d+\.\s+(.+)$/);
        if (!match) break;
        items.push(`<li>${renderInline(match[1])}</li>`);
        index++;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length && lines[index].trim()) {
      const current = lines[index];
      if (
        /^\s*```/.test(current) ||
        /^\s*(?:---|\*\*\*|___)\s*$/.test(current) ||
        /^\s{0,3}#{1,6}\s+/.test(current) ||
        /^\s{0,3}>\s?/.test(current) ||
        /^\s{0,3}(?:[-*+]|\d+\.)\s+/.test(current)
      ) break;
      paragraph.push(current);
      index++;
    }
    if (paragraph.length) blocks.push(`<p>${paragraph.map(renderInline).join('<br>')}</p>`);
  }

  return blocks.join('\n');
}

/** 笔记详情页：完整 HTML，直接返回给浏览器。 */
export function renderNotePage(note: Note): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(noteTitle(note.markdown))}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; color: #1f2937; line-height: 1.7; }
  .back { color: #2563eb; text-decoration: none; font-size: 14px; }
  h1.note-title { font-size: 26px; margin: 20px 0 8px; line-height: 1.35; }
  .time { color: #9ca3af; font-size: 12px; margin-bottom: 28px; }
  .note-body { border-top: 1px solid #e5e7eb; padding-top: 20px; overflow-wrap: anywhere; }
  .note-body h1, .note-body h2, .note-body h3 { line-height: 1.35; margin: 24px 0 10px; }
  .note-body h1 { font-size: 23px; }
  .note-body h2 { font-size: 20px; }
  .note-body h3 { font-size: 17px; }
  .note-body pre { background: #f3f4f6; border-radius: 6px; padding: 14px; overflow-x: auto; }
  .note-body code { background: #f3f4f6; border-radius: 3px; padding: 1px 4px; }
  .note-body pre code { background: none; padding: 0; }
  .note-body blockquote { border-left: 3px solid #d1d5db; margin-left: 0; padding-left: 14px; color: #6b7280; }
  .note-body img { max-width: 100%; height: auto; }
</style>
</head>
<body>
<a class="back" href="/">← 返回首页</a>
<h1 class="note-title">${escapeHtml(noteTitle(note.markdown))}</h1>
<div class="time">${escapeHtml(note.createdAt)}</div>
<article class="note-body">${renderNoteMarkdown(note.markdown)}</article>
</body>
</html>`;
}
