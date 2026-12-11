/**
 * 回归：翻译管线不得在模块作用域跨请求复用 Promise。
 *
 * Cloudflare Workers 的 handle_cross_request_promise_resolution 禁止
 * 一个请求 await 另一个请求创建的 Promise。旧实现用模块级 Map 缓存
 * chunk 级 singleflight Promise，线上表现为：
 *   "This promise was created by a request that has since ended"
 *   → Translation produced no results
 *
 * 断言：相同 cacheKey 的并发调用必须各自发起 provider 调用。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { translateChunk } from '../lib/translate/pipeline';
import { MapStorage, setDefaultStorage } from '../lib/storage';

beforeEach(() => {
  setDefaultStorage(new MapStorage('test:cross-request-' + Math.random().toString(36).slice(2)));
});

describe('translateChunk — 无跨请求 Promise 共享', () => {
  it('相同 cacheKey 的并发调用各自调用 provider', async () => {
    const translate = vi.fn(async () =>
      JSON.stringify([{ id: 'b1', translated_text: '你好' }]),
    );
    const service = { translate } as any;
    const chunk: any = {
      id: 'c1',
      jsonContent: JSON.stringify([{ id: 'b1', text: 'Hello' }]),
      blocks: [{ id: 'b1', text: 'Hello', xpath: '', tag: 'p' }],
      estimatedTokens: 1,
    };

    const call = () => translateChunk(
      service, chunk, 'en', 'zh', undefined,
      /* isRetry */ false, 'deepseek', undefined, /* skipCache */ true,
    );
    const results = await Promise.all([call(), call()]);

    expect(translate).toHaveBeenCalledTimes(2);
    expect(results[0].get('b1')).toBe('你好');
    expect(results[1].get('b1')).toBe('你好');
  });
});
