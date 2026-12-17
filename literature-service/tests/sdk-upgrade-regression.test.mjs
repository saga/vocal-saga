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
  assert.equal(pkg.dependencies['@tencent-ai/agent-sdk'], '^0.3.315');
});

test('StructuredOutput schema is wrapped for the CLI and unwrapped before validation', async () => {
  const { buildWorkbuddyOptions, wrapStructuredSchemaForCodeBuddy, unwrapStructuredOutputForCodeBuddy } =
    await import('../src/agents/workbuddy.ts');
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
  const wrapped = wrapStructuredSchemaForCodeBuddy(schema);
  assert.deepEqual(wrapped.required, ['data']);
  // data 同时接受目标对象与 JSON 字符串：hy4flash 偶发把嵌套对象序列化成字符串。
  assert.deepEqual(wrapped.properties.data.anyOf[0], schema);
  assert.deepEqual(wrapped.properties.data.anyOf[1], { type: 'string' });

  const options = buildWorkbuddyOptions({ provider: 'workbuddy', model: 'test' }, schema);
  assert.deepEqual(options.outputFormat.schema, wrapped);
  assert.deepEqual(JSON.parse(options.extraArgs['json-schema']), wrapped);
  assert.deepEqual(unwrapStructuredOutputForCodeBuddy({ data: { answer: 'ok' } }, schema), { answer: 'ok' });
  assert.deepEqual(unwrapStructuredOutputForCodeBuddy({ answer: 'ok' }, schema), { answer: 'ok' });
  // 字符串形式：正常 JSON 与多一个尾花括号的畸形输出都要能解析回对象。
  assert.deepEqual(unwrapStructuredOutputForCodeBuddy({ data: '{"answer":"ok"}' }, schema), { answer: 'ok' });
  assert.deepEqual(unwrapStructuredOutputForCodeBuddy({ data: '{"answer":"ok"}}' }, schema), { answer: 'ok' });

  // SDK 会用同一 schema 校验工具参数：对象和字符串都必须通过，避免在到达本服务前被拒收。
  const { default: Ajv } = await import('ajv');
  const validate = new Ajv({ allErrors: true }).compile(wrapped);
  assert.equal(validate({ data: { answer: 'ok' } }), true);
  assert.equal(validate({ data: '{"answer":"ok"}}' }), true);
  assert.equal(validate({ data: 123 }), false);
});

test('context graph events record the effective task model, not the pool default', () => {
  const source = readFileSync(new URL('../src/documents/contextGraphRun.ts', import.meta.url), 'utf8');
  assert.match(source, /resolveEffectiveAgentModel\(agent, taskProfile\)/);
  assert.match(source, /model: effectiveModel, requestedModel: agent\.model/);
  // 旧写法会把池默认 glm-5.3-flash 写成实际模型，误导 UI 与排障。
  assert.doesNotMatch(source, /model: agent\.model \|\| '<runtime-default>'/);
});

test('any workflow stage retries with a compact schema on capture or validation failure', () => {
  const source = readFileSync(new URL('../src/documents/contextGraphStagedRun.ts', import.meta.url), 'utf8');
  assert.match(source, /if \(!isCompactRetryableFailure\(error\)\) throw error/);
  assert.match(source, /buildCompactStageSchema\(ANALYSIS_SCHEMA, stage\.id\)/);
  assert.match(source, /buildCompactRetrySuffix\(stage\.id\)/);
  assert.match(source, /context-graph\.stage\.retry/);
  assert.match(source, /schema-validation-failed/);
  assert.match(source, /sanitizeExtras: true/);
  // 紧凑重试必须开新会话，不能续用已经写入畸形工具调用的 Session。
  assert.match(source, /stagePrompt \+ '\\n\\n' \+ buildCompactRetrySuffix\(stage\.id\)/);
  // 紧凑重试的临时 Session 也不能写回阶段槽位，否则下一轮会续聊并产出截断结果。
  assert.match(source, /usedCompactRetry = true/);
  assert.match(source, /agent\.provider === 'workbuddy' && !usedCompactRetry/);
  // 失败阶段留下的 Session（尤其紧凑重试）不能作为下一轮的续聊起点。
  assert.match(source, /state\.completedBefore\.has\(stage\.id\)/);
  assert.match(source, /buildCompactRetrySuffix\(stage\.id\),\s*\n\s*buildCompactStageSchema\(ANALYSIS_SCHEMA, stage\.id\),\s*\n\s*'',\s*\n\s*false,/);
});

test('workflow stage timeout uses the full analysis budget', () => {
  const source = readFileSync(new URL('../src/documents/contextGraphStagedRun.ts', import.meta.url), 'utf8');
  assert.match(source, /: ANALYSIS_TIMEOUT_MS,/);
  // 旧的固定 5 分钟上限会把慢模型（minimax-m3.1-flash）的人物阶段判死。
  assert.doesNotMatch(source, /5 \* 60 \* 1000/);
});
