/**
 * POST /fanyi/blocks —— 大页面分批翻译端点。
 * 该端点不解析 HTML、不写 D1 整页缓存，只调度 translateBlocks 并返回 id→译文映射。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

vi.mock('../lib/translate/pipeline', () => ({
  translateBlocks: vi.fn(),
  withWebQualityContext: vi.fn((glossary: any) => glossary),
}));

import { createApp } from '../lib/app';
import { MapStorage, setDefaultStorage } from '../lib/storage';

beforeAll(() => {
  process.env.AUTH_KEY = 'test-auth-key-123456';
  process.env.DEEPSEEK_API_KEY = 'sk-test-dummy';
});

beforeEach(async () => {
  setDefaultStorage(new MapStorage('test:fanyi-blocks-' + Math.random().toString(36).slice(2)));
  const { translateBlocks } = await import('../lib/translate/pipeline');
  vi.mocked(translateBlocks).mockReset();
  vi.mocked(translateBlocks).mockResolvedValue(new Map([
    ['b1', '你好世界'],
    ['b2', '这是一个测试段落。'],
  ]));
});

function blocksRequest(body: unknown) {
  return createApp().request(new Request('http://test/fanyi/blocks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

const baseBody = {
  url: 'https://model-spec.openai.com/2026-10-29.html',
  source: 'en',
  target: 'zh',
  provider: 'gemini',
  promptStyle: 'default',
  qualityMode: 'fast',
  blocks: [
    { id: 'b1', tag: 'h1', text: 'Hello World' },
    { id: 'b2', tag: 'p', text: 'This is a test paragraph.' },
  ],
};

describe('POST /fanyi/blocks', () => {
  it('returns an id-to-translation map without parsing HTML', async () => {
    const res = await blocksRequest(baseBody);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const payload = await res.json();
    expect(payload).toMatchObject({
      translations: { b1: '你好世界', b2: '这是一个测试段落。' },
      missingIds: [],
    });
    const { translateBlocks } = await import('../lib/translate/pipeline');
    expect(translateBlocks).toHaveBeenCalledWith(expect.objectContaining({
      source: 'en',
      target: 'zh',
      provider: 'gemini',
      translationMode: 'technical',
      concurrency: 2,
    }));
  });

  it('reports missing ids when upstream returns a partial translation', async () => {
    const { translateBlocks } = await import('../lib/translate/pipeline');
    vi.mocked(translateBlocks).mockResolvedValue(new Map([['b1', '你好世界']]));
    const res = await blocksRequest(baseBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      translations: { b1: '你好世界' },
      missingIds: ['b2'],
    });
  });

  it('returns 500 when upstream produces no translations', async () => {
    const { translateBlocks } = await import('../lib/translate/pipeline');
    vi.mocked(translateBlocks).mockResolvedValue(new Map());
    const res = await blocksRequest(baseBody);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: 'Translation produced no results', missingIds: ['b1', 'b2'] });
  });

  it('rejects empty or malformed blocks', async () => {
    expect((await blocksRequest({ ...baseBody, blocks: [] })).status).toBe(400);
    expect((await blocksRequest({ ...baseBody, blocks: [{ id: 'b1' }] })).status).toBe(400);
    expect((await blocksRequest({ ...baseBody, url: '' })).status).toBe(400);
  });

  it('enforces per-batch block and text budgets', async () => {
    const many = Array.from({ length: 151 }, (_, i) => ({ id: `b${i}`, tag: 'p', text: 'hi' }));
    const tooMany = await blocksRequest({ ...baseBody, blocks: many });
    expect(tooMany.status).toBe(413);
    expect((await tooMany.json()).maxBlocks).toBe(150);

    const tooLong = await blocksRequest({
      ...baseBody,
      blocks: [{ id: 'b1', tag: 'p', text: 'x'.repeat(40_001) }],
    });
    expect(tooLong.status).toBe(413);
    expect((await tooLong.json()).maxChars).toBe(40_000);
  });

  it('rejects removed opencode provider and missing deepseek apiKey', async () => {
    const oc = await blocksRequest({ ...baseBody, provider: 'opencode' });
    expect(oc.status).toBe(400);
    expect((await oc.json()).error).toContain('provider must be one of');

    const noKey = await blocksRequest({ ...baseBody, provider: 'deepseek' });
    expect(noKey.status).toBe(400);
    expect((await noKey.json()).error).toBe('apiKey is required');
  });

  it('passes enhanced quality context to translateBlocks', async () => {
    const { withWebQualityContext } = await import('../lib/translate/pipeline');
    const res = await blocksRequest({ ...baseBody, qualityMode: 'enhanced', title: 'Model Spec' });
    expect(res.status).toBe(200);
    expect(withWebQualityContext).toHaveBeenCalled();
  });
});
