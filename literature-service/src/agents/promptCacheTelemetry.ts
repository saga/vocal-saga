import { createHash } from 'node:crypto';

/**
 * Prompt cache 诊断元数据。
 *
 * 只记录系统指令指纹和输入体积，不记录 Prompt 正文或源文/译文。
 * systemPromptFingerprint 用于识别稳定系统指令是否变化；它不是 Provider
 * 实际缓存键，也不代表 user prompt 的缓存前缀命中。
 */
export interface PromptCacheInputTelemetry {
  systemPromptFingerprint: string;
  systemPromptChars: number;
  userPromptChars: number;
  userPromptBytes: number;
}

export function summarizePromptCacheInput(
  prompt: string,
  systemPrompt: string,
): PromptCacheInputTelemetry {
  return {
    systemPromptFingerprint: createHash('sha256').update(systemPrompt, 'utf8').digest('hex').slice(0, 16),
    systemPromptChars: systemPrompt.length,
    userPromptChars: prompt.length,
    userPromptBytes: Buffer.byteLength(prompt, 'utf8'),
  };
}
