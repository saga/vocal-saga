/**
 * Hacker News 路由单测。
 *
 * 覆盖：榜单 tab（top/best）、limit 归一、文章 + 完整嵌套评论树
 * （Algolia 默认 / Firebase 实时）、HTML 白名单过滤、XSS 转义、上游失败。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { createApp } from '../lib/app';
import { MapStorage, setDefaultStorage } from '../lib/storage';
import { normalizeHnLimit, normalizeHnList, sanitizeHnHtml } from '../lib/hn';

type MockPayload = unknown | Error | Response;

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** 按 URL 子串匹配返回 mock 数据；记录所有调用便于断言。 */
function installFetch(routes: Array<[string, MockPayload]>) {
  const calls: string[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    for (const [part, payload] of routes) {
      if (!url.includes(part)) continue;
      if (payload instanceof Response) return payload;
      if (payload instanceof Error) throw payload;
      return json(payload);
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', mock);
  return { calls, mock };
}

function story(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: 'story',
    title: `Story ${id}`,
    url: `https://example.com/${id}`,
    score: 10 + id,
    by: 'alice',
    time: 1_700_000_000,
    descendants: 1,
    ...extra,
  };
}

function req(path: string): Request {
  return new Request(`http://test${path}`);
}

beforeEach(() => {
  setDefaultStorage(new MapStorage('test:hn-' + Math.random().toString(36).slice(2)));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('参数归一', () => {
  it('list 只接受 top/best', () => {
    expect(normalizeHnList('best')).toBe('best');
    expect(normalizeHnList('new')).toBe('top');
    expect(normalizeHnList(undefined)).toBe('top');
  });

  it('limit 限定在 1..100', () => {
    expect(normalizeHnLimit(undefined)).toBe(30);
    expect(normalizeHnLimit('abc')).toBe(30);
    expect(normalizeHnLimit(0)).toBe(1);
    expect(normalizeHnLimit(999)).toBe(100);
    expect(normalizeHnLimit(7)).toBe(7);
  });
});

describe('GET /api/hn — 榜单 JSON', () => {
  it('默认拉 topstories，过滤非 story', async () => {
    const { calls } = installFetch([
      ['v0/topstories.json', [11, 12, 13]],
      ['v0/item/11.json', story(11)],
      ['v0/item/12.json', { id: 12, type: 'comment', text: 'x' }],
      ['v0/item/13.json', { id: 13, type: 'story', title: 'Deleted', deleted: true }],
    ]);
    const res = await createApp().request(req('/api/hn'));

    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.list).toBe('top');
    expect(body.stories).toHaveLength(1);
    expect(body.stories[0].id).toBe(11);
    expect(calls[0]).toContain('v0/topstories.json');
    expect(calls).toHaveLength(4);
  });

  it('list=best&limit=2 用 beststories 且只取 2 条', async () => {
    const { calls } = installFetch([
      ['v0/beststories.json', [21, 22, 23]],
      ['v0/item/21.json', story(21)],
      ['v0/item/22.json', story(22)],
      ['v0/item/23.json', story(23)],
    ]);
    const res = await createApp().request(req('/api/hn?list=best&limit=2'));
    const body: any = await res.json();

    expect(body.list).toBe('best');
    expect(body.stories.map((s: any) => s.id)).toEqual([21, 22]);
    expect(calls).toHaveLength(3);
  });

  it('上游失败返回 502', async () => {
    installFetch([['v0/topstories.json', new Response('boom', { status: 503 })]]);
    const res = await createApp().request(req('/api/hn'));
    expect(res.status).toBe(502);
    expect((await res.json() as any).error).toContain('503');
  });
});

describe('GET /hn — 带 tab 的列表页', () => {
  it('渲染两个 tab，best 为 active，标题转义', async () => {
    installFetch([
      ['v0/beststories.json', [31]],
      ['v0/item/31.json', story(31, { title: '<img src=x onerror=alert(1)>' })],
    ]);
    const res = await createApp().request(req('/hn?tab=best'));
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(html).toContain('href="/hn?tab=top"');
    expect(html).toContain('class="tab active" href="/hn?tab=best"');
    expect(html).toContain('/hn/item/31');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('>HN</a>');
    expect(html).not.toContain('alice');
  });

  it('支持按页读取榜单，并显示正确的连续序号和翻页链接', async () => {
    const ids = Array.from({ length: 65 }, (_, index) => index + 1);
    installFetch([
      ['v0/topstories.json', ids],
      ...ids.map((id) => [`v0/item/${id}.json`, story(id)] as [string, MockPayload]),
    ]);

    const res = await createApp().request(req('/hn?tab=top&page=2'));
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain('第 2 页');
    expect(html).toContain('href="/hn?tab=top&page=1">上一页</a>');
    expect(html).toContain('href="/hn?tab=top&page=3">下一页</a>');
    expect(html).toContain('<span class="rank">31.</span>');
    expect(html).toContain('Story 31');
    expect(html).not.toContain('Story 1</a>');
  });

  it('同一榜单首页在 30 分钟内复用 KV 缓存', async () => {
    const values = new Map<string, string>();
    const putOptions: unknown[] = [];
    const kv = {
      get: vi.fn(async (key: string) => values.get(key) ?? null),
      put: vi.fn(async (key: string, value: string, options?: unknown) => {
        values.set(key, value);
        putOptions.push(options);
      }),
    };
    const { calls } = installFetch([
      ['v0/topstories.json', [41]],
      ['v0/item/41.json', story(41)],
    ]);
    const app = createApp({ VOCAL_SAGA_KV: kv });

    // Hono 的 app.request 第三参才是 c.env；createApp 的 env 只用于注入配置，
    // 不会自动进入路由上下文，漏传会让 KV 缓存看起来完全没生效。
    const first = await app.request(req('/hn'), undefined, { VOCAL_SAGA_KV: kv });
    const second = await app.request(req('/hn'), undefined, { VOCAL_SAGA_KV: kv });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('public, max-age=1800');
    expect(calls).toHaveLength(2);
    expect(kv.get).toHaveBeenCalledTimes(2);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(putOptions[0]).toEqual({ expirationTtl: 1800 });
  });
});

describe('GET /api/hn/item/:id — Algolia 单次请求拿完整评论树', () => {
  const algoliaStory = () => ({
    id: 8863,
    title: 'Dropbox',
    url: 'https://getdropbox.com',
    text: '<p>Hi<script>alert(1)</script><a href="javascript:alert(2)">bad</a><a href="https://ok.com">ok</a></p>',
    author: 'dhouston',
    points: 104,
    created_at_i: 1_175_714_200,
    children: [
      { id: 2, author: 'bob', text: '<p>late</p>', created_at_i: 200, children: [] },
      {
        id: 1,
        author: 'alice',
        text: '<p>early</p>',
        created_at_i: 100,
        children: [
          { id: 3, author: 'carol', text: '<p>nested</p>', created_at_i: 150, children: [] },
        ],
      },
      { id: 4, author: 'gone', text: null, created_at_i: 300, children: [] },
    ],
  });

  it('递归保留所有层级，同级按时间升序，统计总数', async () => {
    const { calls } = installFetch([['hn.algolia.com/api/v1/items/8863', algoliaStory()]]);
    const res = await createApp().request(req('/api/hn/item/8863'));

    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.source).toBe('algolia');
    expect(calls).toHaveLength(1); // 一次请求拿整棵树
    expect(body.comments.map((c: any) => c.id)).toEqual([1, 2]);
    expect(body.comments[0].children[0].id).toBe(3);
    // id=4 的已删除评论被过滤，只统计可见节点：1、3、2
    expect(body.commentCount).toBe(3);
  });

  it('过滤 script 与 javascript: 链接，保留安全 HTML', async () => {
    installFetch([['hn.algolia.com/api/v1/items/8863', algoliaStory()]]);
    const body: any = await (await createApp().request(req('/api/hn/item/8863'))).json();

    expect(body.text).not.toContain('<script');
    expect(body.text).not.toContain('javascript:');
    expect(body.text).toContain('https://ok.com');
    expect(body.text).toContain('<p>');
  });

  it('非法 id 返回 400，未找到返回 404', async () => {
    const app = createApp();
    expect((await app.request(req('/api/hn/item/abc'))).status).toBe(400);
    installFetch([['hn.algolia.com/api/v1/items/123', {}]]);
    expect((await app.request(req('/api/hn/item/123'))).status).toBe(404);
  });
});

describe('GET /hn/item/:id — 文章 + 可折叠完整评论页', () => {
  it('渲染嵌套 details、评论数与已过滤正文', async () => {
    installFetch([['hn.algolia.com/api/v1/items/8863', {
      id: 8863,
      title: 'Ask HN: test',
      url: null,
      text: '<p>Body</p>',
      author: 'alice',
      points: 5,
      created_at_i: 1000,
      children: [
        {
          id: 9, author: 'bob', text: '<script>bad()</script><p>ok</p>', created_at_i: 100,
          children: [{ id: 10, author: 'carol', text: '<p>child</p>', created_at_i: 110, children: [] }],
        },
      ],
    }]]);
    const res = await createApp().request(req('/hn/item/8863'));
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain('Ask HN: test');
    expect(html).toContain('评论 · 2');
    expect(html).toContain('<details class="comment" open>');
    expect(html).toContain('class="comment-children"');
    expect(html).not.toContain('<script>bad()</script>');
    expect(html).not.toContain('<script>');
  });
});

describe('GET /api/hn/item/:id?source=firebase — 官方实时递归', () => {
  it('按 kids 逐层拉取，过滤 deleted 评论', async () => {
    const { calls } = installFetch([
      ['v0/item/8863.json', { ...story(8863, { title: 'Firebase story', kids: [9001, 9002] }) }],
      ['v0/item/9001.json', { id: 9001, type: 'comment', by: 'a', text: '<p>one</p>', time: 100, kids: [9003] }],
      ['v0/item/9002.json', { id: 9002, deleted: true }],
      ['v0/item/9003.json', { id: 9003, type: 'comment', by: 'b', text: '<p>two</p>', time: 200 }],
    ]);
    const res = await createApp().request(req('/api/hn/item/8863?source=firebase'));
    const body: any = await res.json();

    expect(res.status).toBe(200);
    expect(body.source).toBe('firebase');
    expect(body.comments).toHaveLength(1);
    expect(body.comments[0].id).toBe(9001);
    expect(body.comments[0].children[0].id).toBe(9003);
    expect(body.commentCount).toBe(2);
    expect(calls).toHaveLength(4);
  });
});

describe('sanitizeHnHtml', () => {
  it('移除危险标签和事件属性', () => {
    const out = sanitizeHnHtml(
      '<p onclick="x()">hi<iframe src="evil"></iframe><b>bold</b></p>',
    );
    expect(out).not.toContain('iframe');
    expect(out).not.toContain('onclick');
    expect(out).toContain('<b>bold</b>');
  });

  it('a[href] 仅保留安全协议', () => {
    expect(sanitizeHnHtml('<a href="javascript:alert(1)">x</a>')).not.toContain('javascript:');
    expect(sanitizeHnHtml('<a href="mailto:a@b.com">m</a>')).toContain('mailto:a@b.com');
  });
});
