import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../lib/translate/pipeline', () => ({
  translateUrl: vi.fn(),
  translateText: vi.fn(),
  translateHtml: vi.fn(),
}));

import { createApp } from '../lib/app';
import { MapStorage, setDefaultStorage } from '../lib/storage';
import { buildOriginalContentHash, ORIGINAL_CONTENT_HASH_PREFIX } from '../lib/translate/pageStore';

function req(path: string, init?: RequestInit): Request {
  return new Request(`http://test${path}`, init || {});
}

function postJson(path: string, body: unknown): Request {
  return req(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function createMockDb() {
  const rows: any[] = [];
  let nextId = 1;
  return {
    _rows: rows,
    prepare: (sql: string) => ({
      all: async () => ({
        results: /PRAGMA/i.test(sql) ? [] : rows,
        success: true,
      }),
      first: async () => null,
      run: async () => ({ success: true, meta: { changes: 0 } }),
      bind: (...args: any[]) => ({
        run: async () => {
          if (/INSERT/i.test(sql)) {
            const idx = rows.findIndex((row) =>
              row.url === args[0] && row.source_lang === args[2] &&
              row.target_lang === args[3] && row.content_hash === args[5],
            );
            if (idx >= 0) {
              rows[idx].title = args[1];
              rows[idx].html = args[4];
              rows[idx].created_at = new Date().toISOString();
            } else {
              rows.push({
                id: nextId++,
                url: args[0],
                title: args[1],
                source_lang: args[2],
                target_lang: args[3],
                html: args[4],
                content_hash: args[5],
                created_at: new Date().toISOString(),
              });
            }
          }
          return { success: true };
        },
        first: async () => {
          if (/WHERE\s+id\s*=\s*\?/i.test(sql)) {
            return rows.find((row) => row.id === Number(args[0])) || null;
          }
          return null;
        },
        all: async () => ({ results: rows, success: true }),
      }),
    }),
  };
}

const RAW_HTML = '<!doctype html><html><head><title>Archive</title></head><body><p>Raw article text</p></body></html>';

describe('POST /fanyi/save-original', () => {
  beforeEach(async () => {
    setDefaultStorage(new MapStorage('test:save-original-' + Math.random().toString(36).slice(2)));
    const { translateHtml } = await import('../lib/translate/pipeline');
    vi.mocked(translateHtml).mockClear();
  });

  it('缺 html 或 url 时返回 400', async () => {
    const app = createApp();
    expect((await app.request(postJson('/fanyi/save-original', { url: 'https://example.com/a' }))).status).toBe(400);
    expect((await app.request(postJson('/fanyi/save-original', { html: RAW_HTML }))).status).toBe(400);
  });

  it('保存原始 HTML，不调用翻译流程，写入原文专用 hash', async () => {
    const db = createMockDb();
    const app = createApp();
    const res = await app.request(
      postJson('/fanyi/save-original', {
        html: RAW_HTML,
        url: 'https://example.com/a',
        title: 'Archive',
        source: 'auto',
        target: 'zh',
      }),
      {},
      { DB999: db },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.htmlChars).toBe(RAW_HTML.length);
    expect(body.contentHash).toBe(buildOriginalContentHash(RAW_HTML));
    expect(body.contentHash.startsWith(ORIGINAL_CONTENT_HASH_PREFIX)).toBe(true);

    expect(db._rows).toHaveLength(1);
    expect(db._rows[0].html).toBe(RAW_HTML);
    expect(db._rows[0].title).toBe('Archive');
    expect(db._rows[0].source_lang).toBe('auto');

    const { translateHtml } = await import('../lib/translate/pipeline');
    expect(translateHtml).not.toHaveBeenCalled();
  });

  it('详情路由直接展示原文，不重定向到重新翻译', async () => {
    const db = createMockDb();
    const app = createApp();
    const saved = await app.request(
      postJson('/fanyi/save-original', {
        html: RAW_HTML,
        url: 'https://example.com/a',
        title: 'Archive',
      }),
      {},
      { DB999: db },
    );
    expect(saved.status).toBe(200);

    const id = db._rows[0].id;
    const res = await app.request(req(`/article/${id}`), {}, { DB999: db });
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.text()).toContain('Raw article text');
  });

  it('重复保存同一页面同一内容只更新原记录', async () => {
    const db = createMockDb();
    const app = createApp();
    for (let i = 0; i < 2; i += 1) {
      await app.request(
        postJson('/fanyi/save-original', {
          html: RAW_HTML,
          url: 'https://example.com/a',
          title: 'Archive',
        }),
        {},
        { DB999: db },
      );
    }
    expect(db._rows).toHaveLength(1);
  });
});
