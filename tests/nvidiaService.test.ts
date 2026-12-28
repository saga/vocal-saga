/**
 * NvidiaTranslationService 与 modelResolver 的 NVIDIA 请求契约测试。
 *
 * 约束（实测 NVIDIA build 网关）：
 * - 默认模型 thinkingmachines/inkling-2-mini（旧 step-3.7-flash 等已 410 EOL）。
 * - 强制 response_format=json_object 与扁平 reasoning_effort；严禁 DeepSeek 的
 *   thinking / user_id 或 OpenRouter 的 reasoning:{effort} 字段（thinking 会触发 422）。
 * - max_tokens 下限抬高，避免 reasoning_content 的 token 耗尽配额截断译文。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NvidiaTranslationService } from '../lib/translate/service/nvidia';
import { setNvidiaApiKey } from '../lib/config';
import { resolveModel, NVIDIA_DEFAULT_MODEL } from '../lib/modelResolver';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('NvidiaTranslationService', () => {
  beforeEach(() => {
    setNvidiaApiKey('nvapi-test-key');
  });

  it('sends inkling-2-mini default model with json_object and low reasoning_effort', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{"translations":[{"id":"f1","translated_text":"你好"}]}', reasoning_content: 'thinking...' } }],
    }), { status: 200 }));
    globalThis.fetch = fetchMock as any;

    const svc = new NvidiaTranslationService();
    const out = await svc.translate('[{"id":"f1","text":"Hello"}]', 'en', 'zh');
    expect(out).toContain('你好');

    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
    expect(init.headers.Authorization).toBe('Bearer nvapi-test-key');
    const body = JSON.parse(init.body);
    expect(body.model).toBe('thinkingmachines/inkling-2-mini');
    expect(body.stream).toBe(false);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.reasoning_effort).toBe('low');
    expect(body.max_tokens).toBeGreaterThanOrEqual(8192);
    expect(body.thinking).toBeUndefined();
    expect(body.reasoning).toBeUndefined();
    expect(body.user_id).toBeUndefined();
  });

  it('honours explicit model override', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{"translations":[]}' } }],
    }), { status: 200 }));
    globalThis.fetch = fetchMock as any;

    const svc = new NvidiaTranslationService('z-ai/glm-5.3-flash');
    await svc.translate('[]', 'en', 'zh');
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(body.model).toBe('z-ai/glm-5.3-flash');
  });

  it('uses flat reasoning_effort and stream=true in translateStream', async () => {
    const sse = 'data: {"choices":[{"delta":{"content":"{}"}}]}\n\ndata: [DONE]\n\n';
    const fetchMock = vi.fn(async () => new Response(sse, { status: 200 }));
    globalThis.fetch = fetchMock as any;

    const svc = new NvidiaTranslationService();
    const gen = svc.translateStream('[{"id":"f1","text":"Hi"}]', 'en', 'zh');
    for await (const _ of gen) { /* consume */ }

    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(body.stream).toBe(true);
    expect(body.reasoning_effort).toBe('low');
    expect(body.reasoning).toBeUndefined();
    expect(body.thinking).toBeUndefined();
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  it('throws clear error when NVIDIA returns non-200', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'bad model' } }), { status: 404 })) as any;
    const svc = new NvidiaTranslationService('retired/model');
    await expect(svc.translate('[{"id":"f1","text":"Hi"}]', 'en', 'zh')).rejects.toThrow('NVIDIA API error: HTTP 404');
  });
});

describe('resolveModel for NVIDIA', () => {
  it('defaults nvidia backend to inkling-2-mini when model omitted', () => {
    expect(resolveModel(undefined, 'nvidia')).toEqual({ backend: 'nvidia', model: NVIDIA_DEFAULT_MODEL });
    expect(resolveModel('', 'nvidia')).toEqual({ backend: 'nvidia', model: NVIDIA_DEFAULT_MODEL });
  });

  it('keeps explicit nvidia model and auto-detects thinkingmachines prefix', () => {
    expect(resolveModel('z-ai/glm-5.3-flash', 'nvidia')).toEqual({ backend: 'nvidia', model: 'z-ai/glm-5.3-flash' });
    expect(resolveModel('thinkingmachines/inkling-2-mini', undefined)).toEqual({ backend: 'nvidia', model: 'thinkingmachines/inkling-2-mini' });
  });
});
