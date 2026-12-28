/**
 * GET /nvd/<target-without-scheme> 路由单测。
 *
 * NVIDIA 翻译路由，使用 build.nvidia.com 的 thinkingmachines/inkling-2-mini 模型。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// mock pipeline
vi.mock('../lib/translate/pipeline', () => ({
  translateUrl: vi.fn(async (args: { url: string; mode: string; provider: string }) => ({
    html: `<html><body>nvidia: ${args.url} (${args.provider})</body></html>`,
    blocks: 3,
    chunks: 1,
    duration_ms: 50,
  })),
}));

import { createApp } from '../lib/app';
import { MapStorage, setDefaultStorage } from '../lib/storage';

beforeAll(() => {
  process.env.AUTH_KEY = 'test-auth-key-123456';
  process.env.DEEPSEEK_API_KEY = 'sk-test-dummy';
  process.env.NVIDIA_API_KEY = 'nvapi-test-dummy';
});

beforeEach(async () => {
  setDefaultStorage(new MapStorage('test:nvd-' + Math.random().toString(36).slice(2)));
  const { translateUrl } = await import('../lib/translate/pipeline');
  (translateUrl as any).mockClear();
  (translateUrl as any).mockResolvedValue({
    html: '<html><body>ok</html></html>',
    title: 'Test',
    blocks: 1,
    chunks: 1,
    duration_ms: 10,
  });
});

function buildApp() {
  return createApp();
}

function req(path: string): Request {
  return new Request(`http://test${path}`);
}

describe('GET /nvd/<target> — (default)', () => {
  it('200 with valid request', async () => {
    const app = buildApp();
    const res = await app.request(req('/nvd/example.com'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
  });

  it('uses nvidia provider', async () => {
    const app = buildApp();
    await app.request(req('/nvd/example.com'));
    const { translateUrl } = await import('../lib/translate/pipeline');
    const call = (translateUrl as any).mock.calls[0][0];
    expect(call.provider).toBe('nvidia');
  });

  it('uses default model when no prefix', async () => {
    const app = buildApp();
    await app.request(req('/nvd/example.com'));
    const { translateUrl } = await import('../lib/translate/pipeline');
    const call = (translateUrl as any).mock.calls[0][0];
    expect(call.model).toBe('thinkingmachines/inkling-2-mini');
  });

});

describe('GET /nvd/qwen/<target> — NVIDIA qwen/qwen4-35b-a3b', () => {
  it('uses nvidia provider with qwen model', async () => {
    const app = buildApp();
    await app.request(req('/nvd/qwen/example.com'));
    const { translateUrl } = await import('../lib/translate/pipeline');
    const call = (translateUrl as any).mock.calls[0][0];
    expect(call.provider).toBe('nvidia');
    expect(call.model).toBe('qwen/qwen4-35b-a3b');
  });

  it('strips qwen/ prefix from URL', async () => {
    const app = buildApp();
    await app.request(req('/nvd/qwen/example.com/article'));
    const { translateUrl } = await import('../lib/translate/pipeline');
    const call = (translateUrl as any).mock.calls[0][0];
    expect(call.url).toBe('https://example.com/article');
  });
});

describe('GET /nvd/glm/<target> — NVIDIA z-ai/glm-5.3-flash', () => {
  it('uses nvidia provider with glm model', async () => {
    const app = buildApp();
    await app.request(req('/nvd/glm/example.com'));
    const { translateUrl } = await import('../lib/translate/pipeline');
    const call = (translateUrl as any).mock.calls[0][0];
    expect(call.provider).toBe('nvidia');
    expect(call.model).toBe('z-ai/glm-5.3-flash');
  });

  it('strips glm/ prefix from URL', async () => {
    const app = buildApp();
    await app.request(req('/nvd/glm/example.com/article'));
    const { translateUrl } = await import('../lib/translate/pipeline');
    const call = (translateUrl as any).mock.calls[0][0];
    expect(call.url).toBe('https://example.com/article');
  });
});
