import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * SDK 兼容性回归防线。
 *
 * 0.3.310 的 CLI 在工具注册时对 StructuredOutput 套了一层必需的 `data` 参数守卫，
 * 但 execute 又用调用方 schema 校验整个参数对象。代码层把目标 schema 嵌进 data，
 * 并在使用前拆包；SDK 版本保持 ^0.3.310，不靠降级规避问题。
 */
test('Agent SDK stays on the current supported version range', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies['@tencent-ai/agent-sdk'], '^0.3.310');
});

test('StructuredOutput schema is wrapped for the CLI and unwrapped before validation', async () => {
  const { buildWorkbuddyOptions, wrapStructuredSchemaForCodeBuddy, unwrapStructuredOutputForCodeBuddy } =
    await import('../src/agents/workbuddy.ts');
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
  const wrapped = wrapStructuredSchemaForCodeBuddy(schema);
  assert.deepEqual(wrapped.required, ['data']);
  assert.deepEqual(wrapped.properties.data, schema);

  const options = buildWorkbuddyOptions({ provider: 'workbuddy', model: 'test' }, schema);
  assert.deepEqual(options.outputFormat.schema, wrapped);
  assert.deepEqual(JSON.parse(options.extraArgs['json-schema']), wrapped);
  assert.deepEqual(unwrapStructuredOutputForCodeBuddy({ data: { answer: 'ok' } }, schema), { answer: 'ok' });
  assert.deepEqual(unwrapStructuredOutputForCodeBuddy({ answer: 'ok' }, schema), { answer: 'ok' });
});

test('context graph events record the effective task model, not the pool default', () => {
  const source = readFileSync(new URL('../src/documents/contextGraphRun.ts', import.meta.url), 'utf8');
  assert.match(source, /resolveEffectiveAgentModel\(agent, taskProfile\)/);
  assert.match(source, /model: effectiveModel, requestedModel: agent\.model/);
  // 旧写法会把池默认 glm-5.3-flash 写成实际模型，误导 UI 与排障。
  assert.doesNotMatch(source, /model: agent\.model \|\| '<runtime-default>'/);
});

test('any workflow stage retries with a compact schema when StructuredOutput is not captured', () => {
  const source = readFileSync(new URL('../src/documents/contextGraphStagedRun.ts', import.meta.url), 'utf8');
  assert.match(source, /if \(!isStructuredOutputCaptureFailure\(error\)\) throw error/);
  assert.match(source, /buildCompactStageSchema\(ANALYSIS_SCHEMA, stage\.id\)/);
  assert.match(source, /CONTEXT_GRAPH_COMPACT_RETRY_SUFFIX/);
  assert.match(source, /context-graph\.stage\.retry/);
  // 紧凑重试必须开新会话，不能续用已经写入畸形工具调用的 Session。
  assert.match(source, /stagePrompt \+ '\\n\\n' \+ CONTEXT_GRAPH_COMPACT_RETRY_SUFFIX/);
});
