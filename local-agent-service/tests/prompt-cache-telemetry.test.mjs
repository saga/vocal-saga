import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizePromptCacheInput } from '../src/agents/promptCacheTelemetry.ts';

test('prompt cache telemetry fingerprints system prompt without exposing prompt content', () => {
  const first = summarizePromptCacheInput('Alice said hello.', 'Stable system instructions');
  const repeated = summarizePromptCacheInput('Bob said goodbye.', 'Stable system instructions');
  const changed = summarizePromptCacheInput('Alice said hello.', 'Changed system instructions');

  assert.equal(first.systemPromptFingerprint, repeated.systemPromptFingerprint);
  assert.notEqual(first.systemPromptFingerprint, changed.systemPromptFingerprint);
  assert.equal(first.systemPromptChars, 'Stable system instructions'.length);
  assert.equal(first.userPromptChars, 'Alice said hello.'.length);
  assert.equal(first.userPromptBytes, Buffer.byteLength('Alice said hello.', 'utf8'));
  assert.equal(JSON.stringify(first).includes('Alice'), false);
  assert.equal(JSON.stringify(first).includes('Stable system instructions'), false);
});

test('prompt cache telemetry counts UTF-8 bytes separately from JavaScript characters', () => {
  const result = summarizePromptCacheInput('中文', '系统指令');
  assert.equal(result.userPromptChars, 2);
  assert.equal(result.userPromptBytes, 6);
  assert.equal(result.systemPromptChars, 4);
});
