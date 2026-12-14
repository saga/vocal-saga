/**
 * 笔记功能回归测试：
 * - POST /api/notes 需要 AUTH_KEY，校验 Markdown 内容；
 * - 首页列表展示笔记标题/摘要/删除按钮；
 * - /note/:id 渲染 Markdown，且不允许原始 HTML / javascript: 链接注入；
 * - DELETE /api/notes/:id 需要 AUTH_KEY 且拒绝跨站删除。
 */
import { describe, it, expect, beforeEach } from 'vitest';

import { createApp } from '../lib/app';
import { MapStorage, setDefaultStorage } from '../lib/storage';

const AUTH = { Authorization: 'Bearer test-auth-key-123456' };

beforeEach(() => {
  process.env.AUTH_KEY = 'test-auth-key-123456';
  setDefaultStorage(new MapStorage('test:notes-' + Math.random().toString(36).slice(2)));
});

function req(path: string, init?: RequestInit): Request {
  return new Request(`http://test${path}`, init);
}

function postNote(markdown: unknown, headers: Record<string, string> = AUTH): Request {
  return req('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ markdown }),
  });
}

describe('POST /api/notes — 创建笔记', () => {
  it('未授权时拒绝创建', async () => {
    const app = createApp();
    const res = await app.request(postNote('# 秘密', {}));
    expect(res.status).toBe(401);
  });

  it('拒绝空内容、非字符串和跨站提交', async () => {
    const app = createApp();
    expect((await app.request(postNote('   '))).status).toBe(400);
    expect((await app.request(postNote(123))).status).toBe(400);
    const cross = req('/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...AUTH, Origin: 'https://evil.example' },
      body: JSON.stringify({ markdown: '# 跨域' }),
    });
    expect((await app.request(cross)).status).toBe(403);
    expect((await app.request(req('/api/notes'))).status).toBe(200);
    const list: any = await (await app.request(req('/api/notes'))).json();
    expect(list.notes).toHaveLength(0);
  });

  it('创建成功并返回 note', async () => {
    const app = createApp();
    const res = await app.request(postNote('# 我的笔记\n\nHello **world**'));
    expect(res.status).toBe(201);
    const body: any = await res.json();
    expect(body.ok).toBe(true);
    expect(body.note.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(body.note.markdown).toContain('Hello **world**');
  });
});

describe('GET / — 笔记列表', () => {
  it('首页显示笔记输入框、标题、摘要和删除按钮', async () => {
    const app = createApp();
    await app.request(postNote('# 会议记录\n\n明天讨论 **Markdown** 笔记'));
    const res = await app.request(req('/'));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('笔记（Markdown）');
    expect(html).toContain('id="note-markdown"');
    expect(html).toContain('会议记录');
    expect(html).toContain('明天讨论 Markdown 笔记');
    expect(html).toMatch(/data-note-delete-id="[0-9a-f-]{36}"/i);
  });
});

describe('GET /note/:id — Markdown 详情', () => {
  it('渲染 Markdown 并转义危险内容', async () => {
    const app = createApp();
    const created: any = await (await app.request(postNote(
      '# 标题\n\n这是 **粗体** 与 `代码`。\n\n- 第一项\n- 第二项\n\n[安全](https://example.com) [危险](javascript:alert(1))\n\n<script>alert(2)</script>',
    ))).json();
    const res = await app.request(req(`/note/${created.note.id}`));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h1>标题</h1>');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<code>代码</code>');
    expect(html).toContain('<li>第一项</li>');
    expect(html).toContain('href="https://example.com"');
    expect(html).not.toContain('href="javascript:');
    // 原始 HTML 只能作为文本出现，不能变成可执行标签。
    expect(html).not.toContain('<script>alert(2)</script>');
    expect(html).toContain('&lt;script&gt;alert(2)&lt;/script&gt;');
  });

  it('无效或不存在 ID 返回 404', async () => {
    const app = createApp();
    expect((await app.request(req('/note/not-a-uuid'))).status).toBe(404);
    expect((await app.request(req('/note/00000000-0000-4000-8000-000000000000'))).status).toBe(404);
  });
});

describe('DELETE /api/notes/:id — 删除笔记', () => {
  it('未授权和跨站删除被拒绝', async () => {
    const app = createApp();
    const created: any = await (await app.request(postNote('# 保留'))).json();
    const id = created.note.id;
    expect((await app.request(req(`/api/notes/${id}`, { method: 'DELETE' }))).status).toBe(401);
    const cross = req(`/api/notes/${id}`, {
      method: 'DELETE',
      headers: { ...AUTH, Origin: 'https://evil.example' },
    });
    expect((await app.request(cross)).status).toBe(403);
    const list: any = await (await app.request(req('/api/notes'))).json();
    expect(list.notes).toHaveLength(1);
  });

  it('本站授权删除后从列表和详情移除', async () => {
    const app = createApp();
    const created: any = await (await app.request(postNote('# 删除我'))).json();
    const id = created.note.id;
    const del = req(`/api/notes/${id}`, {
      method: 'DELETE',
      headers: { ...AUTH, Origin: 'http://test' },
    });
    const res = await app.request(del);
    expect(res.status).toBe(200);
    expect((await app.request(req(`/note/${id}`))).status).toBe(404);
    const list: any = await (await app.request(req('/api/notes'))).json();
    expect(list.notes).toHaveLength(0);
  });
});
