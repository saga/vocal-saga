/**
 * NVIDIA 翻译服务：使用 build.nvidia.com API。
 *
 * 与 DeepSeekTranslationService 共享 TranslationService 接口，
 * 但指向 NVIDIA 的 API 端点。
 */
import type { TranslationService, Glossary } from './_service';
import { parseSSEStream } from './streamParser';
import { getNvidiaApiKey } from '../../config';
import { NVIDIA_DEFAULT_MODEL } from '../../modelResolver';
import { buildTranslationBody, stripThinkingTags, stripMarkdownCodeBlock, cleanJsonString, repairJson, type PromptStyle, type TranslationMode } from './shared';

const API_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const DEFAULT_MODEL = NVIDIA_DEFAULT_MODEL;

// inkling-2-mini 会在 message.reasoning_content 中单独输出思考过程，但其 token 仍计入
// max_tokens；抬高 max_tokens 下限避免思考耗尽配额导致译文截断。reasoning_effort 只支持
// OpenAI 扁平字段（不能写 reasoning:{effort}），且严禁携带 DeepSeek 的 thinking 字段
//（NVIDIA 网关对 thinking 字段直接返回 422 content safety screening）。
function toNvidiaRequestBody(body: Record<string, unknown>, stream: boolean): string {
  return JSON.stringify({
    ...body,
    max_tokens: Math.max(32000, typeof body.max_tokens === 'number' ? body.max_tokens : 0),
    response_format: { type: 'json_object' },
    reasoning_effort: 'low',
    stream,
  });
}

function buildHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${getNvidiaApiKey()}`,
    Accept: 'application/json',
  };
}

async function callApi(body: string): Promise<string> {
  const apiKey = getNvidiaApiKey();
  if (!apiKey) throw new Error('NVIDIA API key not configured');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 180_000);

  let response: Response;
  try {
    response = await fetch(API_URL, {
      method: 'POST',
      headers: buildHeaders(),
      body,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeout);
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('NVIDIA API timeout (180s)');
    }
    throw err;
  }
  clearTimeout(timeout);

  console.log('[NVIDIA] Response status:', response.status);

  const responseText = await response.text().catch(() => '');

  if (!response.ok) {
    let errorMessage = `HTTP ${response.status}`;
    try {
      const errorJson = JSON.parse(responseText);
      if (errorJson.error) {
        errorMessage += ` - ${errorJson.error.message || errorJson.error}`;
      } else if (errorJson.message) {
        errorMessage += ` - ${errorJson.message}`;
      } else {
        errorMessage += ` - ${responseText.substring(0, 200)}`;
      }
    } catch {
      errorMessage += ` - ${responseText.substring(0, 200)}`;
    }
    throw new Error(`NVIDIA API error: ${errorMessage}`);
  }

  const data = JSON.parse(responseText);
  const content = data.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error('NVIDIA returned invalid response: missing choices[0].message.content');
  }

  let cleaned = stripThinkingTags(content);
  cleaned = stripMarkdownCodeBlock(cleaned);
  try {
    JSON.parse(cleaned);
  } catch {
    cleaned = cleanJsonString(cleaned);
    try {
      JSON.parse(cleaned);
    } catch {
      // LLM 输出可能因 max_tokens 被截断，尝试修复未闭合的 JSON
      cleaned = repairJson(cleaned);
    }
  }

  return cleaned;
}

export class NvidiaTranslationService implements TranslationService {
  private model: string;
  /** 翻译文风，默认 undefined 表示使用通用直译风格 */
  private style?: PromptStyle;
  private translationMode: TranslationMode;

  constructor(model?: string, style?: PromptStyle, translationMode: TranslationMode = 'technical') {
    this.model = model || DEFAULT_MODEL;
    this.style = style;
    this.translationMode = translationMode;
  }

  async translate(
    jsonContent: string,
    sourceLang: string,
    targetLang: string,
    glossary?: Glossary,
  ): Promise<string> {
    const blocks = JSON.parse(jsonContent);

    const body = buildTranslationBody(blocks, sourceLang, targetLang, glossary, this.model, this.style, this.translationMode);
    const raw = await callApi(toNvidiaRequestBody(body, false));

    // 简单的 unchanged 检测
    try {
      const parsed = JSON.parse(raw);
      const translations = parsed.translations || parsed;
      if (Array.isArray(translations)) {
        const unchanged = translations.filter(
          (t: any, i: number) => t.translated_text === blocks[i]?.text || t.text === blocks[i]?.text
        ).length;
        if (unchanged > 0 && unchanged === translations.length) {
          console.warn('[NVIDIA] ALL translated blocks came back unchanged');
        }
      }
    } catch {
      // parse 失败不阻塞
    }

    return raw;
  }

  async *translateStream(
    jsonContent: string,
    sourceLang: string,
    targetLang: string,
    glossary?: Glossary,
  ): AsyncGenerator<string, string, unknown> {
    const blocks = JSON.parse(jsonContent);

    const body = buildTranslationBody(blocks, sourceLang, targetLang, glossary, this.model, this.style, this.translationMode);

    // 180s 超时（推理模型首 token 较慢）
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 180_000);

    let response: Response;
    try {
      response = await fetch(API_URL, {
        method: 'POST',
        headers: buildHeaders(),
        body: toNvidiaRequestBody(body, true),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('NVIDIA stream timeout (180s)');
      }
      throw err;
    }
    clearTimeout(timeout);

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`NVIDIA API error: HTTP ${response.status} - ${text.substring(0, 200)}`);
    }

    if (!response.body) {
      throw new Error('NVIDIA API error: response body is null');
    }

    const reader = response.body.getReader();
    let fullContent = '';

    for await (const delta of parseSSEStream(reader)) {
      fullContent += delta;
      yield fullContent;
    }

    return fullContent;
  }
}
