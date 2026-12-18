import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeComparisonModelChoices } from '../src/documents/documentModelComparison.ts';
import { LITERARY_TRANSLATION_CONTRACT, LITERARY_RUNTIME_CONTRACT } from '../src/documents/translationSchema.ts';

test('two-model comparison remains supported and receives literary defaults', () => {
  const choices = normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'hy4flash' },
    { provider: 'workbuddy', model: 'hy3' },
  ]);
  assert.deepEqual(choices, [
    { provider: 'workbuddy', model: 'hy4flash', thinkingMode: 'disabled', effort: 'low', systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: '' },
    { provider: 'workbuddy', model: 'hy3', thinkingMode: 'disabled', effort: 'low', systemPromptOverride: '', systemPromptAppendix: '', userPromptTemplate: '' },
  ]);
});

test('comparison preserves independently editable system and user prompt overrides', () => {
  const choices = normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'model-a', systemPromptOverride: 'A 独立完整 System Prompt', systemPromptAppendix: '文学表达要求', userPromptTemplate: '请处理 {{CONTENT}}' },
    { provider: 'workbuddy', model: 'model-b', systemPromptAppendix: '简洁自然', userPromptTemplate: '' },
  ]);
  assert.equal(choices?.[0]?.systemPromptOverride, 'A 独立完整 System Prompt');
  assert.equal(choices?.[0]?.systemPromptAppendix, '文学表达要求');
  assert.equal(choices?.[0]?.userPromptTemplate, '请处理 {{CONTENT}}');
  assert.equal(choices?.[1]?.systemPromptAppendix, '简洁自然');
  assert.equal(choices?.[1]?.userPromptTemplate, '');
});

test('three-model comparison preserves each model thinking mode and effort independently', () => {
  const choices = normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'hy4flash', thinkingMode: 'enabled', effort: 'low' },
    { provider: 'workbuddy', model: 'hy3', thinkingMode: 'adaptive', effort: 'medium' },
    { provider: 'workbuddy', model: 'hy3', thinkingMode: 'disabled', effort: 'high' },
  ]);
  assert.equal(choices?.length, 3);
  assert.deepEqual(choices?.map(({ thinkingMode, effort }) => ({ thinkingMode, effort })), [
    { thinkingMode: 'enabled', effort: 'low' },
    { thinkingMode: 'adaptive', effort: 'medium' },
    { thinkingMode: 'disabled', effort: 'high' },
  ]);
});

test('the same model can be compared with different reasoning settings', () => {
  const choices = normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'hy4flash', thinkingMode: 'enabled', effort: 'low' },
    { provider: 'workbuddy', model: 'hy4flash', thinkingMode: 'enabled', effort: 'high' },
  ]);
  assert.equal(choices?.length, 2);
});

test('the same model can be compared under different prompt instructions', () => {
  const choices = normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'hy4flash', systemPromptAppendix: '忠实、克制' },
    { provider: 'workbuddy', model: 'hy4flash', systemPromptAppendix: '更有文学节奏' },
  ]);
  assert.equal(choices?.length, 2);
});

test('the same model can be compared with different complete System Prompts', () => {
  const choices = normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'hy4flash', systemPromptOverride: '忠实、克制' },
    { provider: 'workbuddy', model: 'hy4flash', systemPromptOverride: '更有文学节奏' },
  ]);
  assert.equal(choices?.length, 2);
});

test('identical configurations and invalid model counts are rejected', () => {
  assert.equal(normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'hy4flash' },
    { provider: 'workbuddy', model: 'hy4flash' },
  ]), null);
  assert.equal(normalizeComparisonModelChoices([{ provider: 'workbuddy', model: 'a' }]), null);
  assert.equal(normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'a' },
    { provider: 'workbuddy', model: 'b' },
    { provider: 'workbuddy', model: 'c' },
    { provider: 'workbuddy', model: 'd' },
  ]), null);
});

test('unsupported thinking modes, effort levels and providers are rejected', () => {
  assert.equal(normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'a', thinkingMode: 'random' },
    { provider: 'workbuddy', model: 'b' },
  ]), null);
  assert.equal(normalizeComparisonModelChoices([
    { provider: 'workbuddy', model: 'a', effort: 'turbo' },
    { provider: 'workbuddy', model: 'b' },
  ]), null);
  assert.equal(normalizeComparisonModelChoices([
    { provider: 'other', model: 'a' },
    { provider: 'workbuddy', model: 'b' },
  ]), null);
});

test('comparison applies per-model prompt overrides without replacing the mandatory output contract', () => {
  const source = readFileSync(new URL('../src/documents/documentModelComparison.ts', import.meta.url), 'utf8');
  assert.match(source, /choice\.systemPromptAppendix\?\.trim\(\)/);
  assert.match(source, /choice\.userPromptTemplate\?\.trim\(\) \|\| prompt\.userPromptTemplate/);
  assert.match(source, /promptOverrides:\s*\{/);
  assert.match(source, /LITERARY_RUNTIME_CONTRACT : MANDATORY_TRANSLATION_CONTRACT/);
  assert.match(source, /choice\.systemPromptOverride\?\.trim\(\) \|\| prompt\.systemPrompt/);
  assert.match(source, /effectivePromptSnapshot/);
  assert.match(source, /effectivePromptSnapshot: error && typeof error === 'object'/);
  assert.match(source, /promptIsFinal: true/);
});

test('comparison runs model calls concurrently and explicitly isolates every model session', () => {
  const source = readFileSync(new URL('../src/documents/documentModelComparison.ts', import.meta.url), 'utf8');
  assert.match(source, /await Promise\.all\(choices\.map\(/);
  assert.match(source, /persistSession:\s*false/);
  assert.match(source, /sessionFresh:\s*true/);
  assert.match(source, /sessionId:\s*result\.sessionId\s*\|\|\s*null/);
  assert.match(source, /agentTurns:\s*result\.usage\?\.numTurns\s*\?\?\s*null/);
  assert.match(source, /summarizeTurnUsage\(result\.usage\)/);
  assert.match(source, /comparison_duration_ms/);
  assert.match(source, /concurrency = \?/);
});

test('literary quality prompt is maintained by fanyi-extension; service does not duplicate it', () => {
  assert.equal(LITERARY_TRANSLATION_CONTRACT, '');
  assert.match(LITERARY_RUNTIME_CONTRACT, /server-enforced/);
  const source = readFileSync(new URL('../src/documents/documentModelComparison.ts', import.meta.url), 'utf8');
  assert.match(source, /run\.translationMode === 'literary' \? LITERARY_RUNTIME_CONTRACT : MANDATORY_TRANSLATION_CONTRACT/);
});
