import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULT_CODEBUDDY_TASK_PROFILES,
  applyCodeBuddyTaskPrompt,
  codeBuddyPromptCacheEnv,
  codeBuddyThinkingOption,
  getCodeBuddyTaskProfile,
  normalizeCodeBuddyTaskProfile,
  normalizeCodeBuddyTaskProfiles,
  resolveEffectiveAgentModel,
  resolveEffectiveTaskModel,
  resolveRetryModel,
} from '../src/agents/taskProfiles.ts';
import { buildWorkbuddyOptions } from '../src/agents/workbuddy.ts';

test('literary translation defaults to disabled thinking at low effort', () => {
  assert.deepEqual(codeBuddyThinkingOption(DEFAULT_CODEBUDDY_TASK_PROFILES.translation), { type: 'disabled' });
  assert.deepEqual(codeBuddyThinkingOption(DEFAULT_CODEBUDDY_TASK_PROFILES.accuracyReview), { type: 'adaptive' });
  assert.equal(DEFAULT_CODEBUDDY_TASK_PROFILES.translation.thinkingMode, 'disabled');
  assert.equal(DEFAULT_CODEBUDDY_TASK_PROFILES.translation.effort, 'low');
  assert.deepEqual(
    Object.values(DEFAULT_CODEBUDDY_TASK_PROFILES).map((profile) => profile.model),
    Array(6).fill(''),
    'task profile defaults must inherit the project/run model instead of silently overriding it with a hardcoded model',
  );
  // 常量表与归一化函数的实际默认值必须一致，不能出现常量与归一化默认值分裂。
  const emptyProfile = getCodeBuddyTaskProfile({}, 'translation');
  assert.equal(emptyProfile.model, DEFAULT_CODEBUDDY_TASK_PROFILES.translation.model);
  assert.equal(emptyProfile.fallbackModel, DEFAULT_CODEBUDDY_TASK_PROFILES.translation.fallbackModel);
  assert.equal(resolveEffectiveTaskModel('user-chosen-model', emptyProfile), 'user-chosen-model');
  // 显式指定 taskProfile.model 时才覆盖基础模型；'auto' 视同未配置。
  assert.equal(getCodeBuddyTaskProfile({ taskProfiles: { translation: { model: 'explicit-model' } } }, 'translation').model, 'explicit-model');
  assert.equal(getCodeBuddyTaskProfile({ taskProfiles: { translation: { model: ' auto ' } } }, 'translation').model, '');
  // 防止缺省或非法配置意外开启初译 Thinking。
  const normalizedEmpty = normalizeCodeBuddyTaskProfiles(undefined);
  assert.equal(normalizedEmpty.translation.thinkingMode, 'disabled');
  assert.equal(normalizedEmpty.translation.effort, 'low');
  const normalizedInvalid = normalizeCodeBuddyTaskProfile({ thinkingMode: 'invalid', effort: 'invalid' }, 'translation');
  assert.equal(normalizedInvalid.thinkingMode, 'disabled');
  assert.equal(normalizedInvalid.effort, 'low');
  assert.equal(DEFAULT_CODEBUDDY_TASK_PROFILES.styleReview.effort, 'high');
  assert.equal(DEFAULT_CODEBUDDY_TASK_PROFILES.chineseEditorial.effort, 'high');
  assert.equal(DEFAULT_CODEBUDDY_TASK_PROFILES.chineseEditorial.thinkingMode, 'adaptive');
  assert.equal(DEFAULT_CODEBUDDY_TASK_PROFILES.contextGraph.effort, 'high');
});

test('normalizes model inheritance without a thinking token budget', () => {
  const normalized = normalizeCodeBuddyTaskProfile({
    model: 'auto',
    fallbackModel: ' auto ',
    thinkingMode: 'enabled',
    effort: 'xhigh',
    systemPromptAppendix: '  Keep names consistent  ',
  }, 'styleReview');

  assert.equal(normalized.model, '');
  assert.equal(normalized.fallbackModel, '');
  assert.equal(normalized.effort, 'xhigh');
  assert.equal(normalized.systemPromptAppendix, 'Keep names consistent');
  assert.deepEqual(codeBuddyThinkingOption(normalized), { type: 'enabled' });
});

test('builds documented query Options for the selected task', () => {
  const profile = normalizeCodeBuddyTaskProfile({
    model: 'review-model',
    fallbackModel: 'backup-model',
    thinkingMode: 'enabled',
    effort: 'high',
  }, 'accuracyReview');
  const options = buildWorkbuddyOptions({ provider: 'workbuddy', model: 'review-model' }, undefined, profile);

  assert.equal(options.model, 'review-model');
  assert.equal(options.fallbackModel, 'backup-model');
  assert.deepEqual(options.thinking, { type: 'enabled' });
  assert.equal(options.effort, 'high');
  assert.deepEqual(options.tools, []);
  assert.equal(options.maxTurns, 1);
});

test('workbuddy sends the stable prompt prefix through the native system role', () => {
  const source = readFileSync(new URL('../src/agents/workbuddy.ts', import.meta.url), 'utf8');
  assert.match(source, /systemPrompt: \{ append: systemPrompt \}/);
  assert.match(source, /query = sdk\.query\(\{ prompt, options: effectiveOptions \}\)/);
  assert.ok(!source.includes('buildCombinedPrompt'));
});

test('task prompts are supplemental and cannot drop the generated task payload', () => {
  const profile = normalizeCodeBuddyTaskProfile({
    systemPromptAppendix: 'Prefer short, natural Chinese.',
    userPromptTemplate: 'Task input:\n{{CONTENT}}',
  }, 'styleReview');
  const applied = applyCodeBuddyTaskPrompt(
    'source and draft JSON',
    'Built-in reviewer contract',
    profile,
  );

  assert.equal(applied.prompt, 'Task input:\nsource and draft JSON');
  assert.ok(applied.systemPrompt.indexOf('Prefer short, natural Chinese.') < applied.systemPrompt.indexOf('Built-in reviewer contract'));
});

test('old or partial profiles are filled with explicit per-task defaults', () => {
  const profiles = normalizeCodeBuddyTaskProfiles({ translation: { effort: 'low' } });
  assert.equal(profiles.translation.effort, 'low');
  assert.equal(profiles.translation.thinkingMode, 'disabled');
  assert.equal(profiles.styleReview.effort, 'high');
  assert.equal(profiles.contextGraph.thinkingMode, 'adaptive');
});

test('contextWindow is opt-in and normalized without changing task defaults', () => {
  const defaults = normalizeCodeBuddyTaskProfiles({});
  assert.equal(defaults.translation.contextWindow, undefined);
  assert.equal(DEFAULT_CODEBUDDY_TASK_PROFILES.translation.contextWindow, undefined);

  const explicit = normalizeCodeBuddyTaskProfile({ contextWindow: '1000000' }, 'translation');
  assert.equal(explicit.contextWindow, 1_000_000);
  assert.equal(normalizeCodeBuddyTaskProfile({ contextWindow: '1M' }, 'translation').contextWindow, undefined);
});

test('promptCacheRetention defaults to long and maps explicitly to the SDK kill switch', () => {
  const defaults = normalizeCodeBuddyTaskProfiles({});
  assert.equal(defaults.translation.promptCacheRetention, 'long');
  assert.deepEqual(codeBuddyPromptCacheEnv(defaults.translation), {
    CODEBUDDY_DISABLE_PROMPT_CACHING_1H: '0',
  });

  const short = normalizeCodeBuddyTaskProfile({ promptCacheRetention: 'short' }, 'translation');
  assert.equal(short.promptCacheRetention, 'short');
  assert.deepEqual(codeBuddyPromptCacheEnv(short), {
    CODEBUDDY_DISABLE_PROMPT_CACHING_1H: '1',
  });

  const invalid = normalizeCodeBuddyTaskProfile({ promptCacheRetention: 'forever' }, 'translation');
  assert.equal(invalid.promptCacheRetention, 'long');

  const options = buildWorkbuddyOptions({ provider: 'workbuddy', model: 'hy4flash' }, undefined, short);
  assert.equal(options.env.CODEBUDDY_DISABLE_PROMPT_CACHING_1H, '1');
});

test('effective model prefers the task profile over the pool default', () => {
  // 回归：审计事件曾经记录池默认模型（glm-5.3-flash），而 runner 实际用的是
  // taskProfile.model（deepseek-v4.1-flash），日志上的模型名因此是错的。
  const profile = normalizeCodeBuddyTaskProfile({ model: 'deepseek-v4.1-flash' }, 'translation');
  assert.equal(resolveEffectiveTaskModel('glm-5.3-flash', profile), 'deepseek-v4.1-flash');
  assert.equal(resolveEffectiveTaskModel('glm-5.3-flash', undefined), 'glm-5.3-flash');
  assert.equal(resolveEffectiveTaskModel('', undefined), '<runtime-default>');
  // 'auto' 表示「不覆盖」，回落到基础模型。
  assert.equal(resolveEffectiveTaskModel('glm-5.3-flash', { ...profile, model: 'auto' }), 'glm-5.3-flash');
  assert.equal(resolveEffectiveTaskModel('glm-5.3-flash', { ...profile, model: '  ' }), 'glm-5.3-flash');
});

test('effective agent model mirrors the runner provider override rules', () => {
  const profile = normalizeCodeBuddyTaskProfile({ model: 'deepseek-v4.1-flash' }, 'styleReview');
  // workbuddy 会应用任务档案里的模型覆盖。
  assert.equal(
    resolveEffectiveAgentModel({ provider: 'workbuddy', model: 'glm-5.3-flash' }, profile),
    'deepseek-v4.1-flash',
  );
  // 任务档案为空时沿用池/运行模型。
  assert.equal(
    resolveEffectiveAgentModel({ provider: 'workbuddy', model: 'glm-5.3-flash' }, normalizeCodeBuddyTaskProfile({}, 'styleReview')),
    'glm-5.3-flash',
  );
  // OpenCode 不应用 taskProfile.model，仍使用 agent.model。
  assert.equal(
    resolveEffectiveAgentModel({ provider: 'opencode', model: 'openai/gpt-5.4' }, profile),
    'openai/gpt-5.4',
  );
  assert.equal(resolveEffectiveAgentModel({ provider: 'workbuddy', model: '' }, profile), 'deepseek-v4.1-flash');
  assert.equal(resolveEffectiveAgentModel(null, profile), '<runtime-default>');
});


test('explicit thinking modes survive normalization for every document task', () => {
  const profile = normalizeCodeBuddyTaskProfile({
    thinkingMode: 'disabled',
    effort: 'low',
  }, 'translation');
  assert.equal(profile.thinkingMode, 'disabled');
  assert.equal(profile.effort, 'low');
  assert.deepEqual(codeBuddyThinkingOption(profile), { type: 'disabled' });

  const adaptive = normalizeCodeBuddyTaskProfile({ thinkingMode: 'adaptive' }, 'translation');
  assert.equal(adaptive.thinkingMode, 'adaptive');
  assert.deepEqual(codeBuddyThinkingOption(adaptive), { type: 'adaptive' });

  const reviewer = normalizeCodeBuddyTaskProfile({ thinkingMode: 'enabled' }, 'accuracyReview');
  assert.equal(reviewer.thinkingMode, 'enabled');
});


test('legacy thinking budget values are ignored; no-profile fallback follows the translation default', () => {
  const profile = normalizeCodeBuddyTaskProfile({
    thinkingMode: 'disabled',
    thinkingBudgetTokens: 12345,
    effort: 'low',
  }, 'translation');
  assert.equal(profile.thinkingMode, 'disabled');
  assert.equal(profile.effort, 'low');
  assert.equal(Object.hasOwn(profile, 'thinkingBudgetTokens'), false);
  assert.deepEqual(codeBuddyThinkingOption(profile), { type: 'disabled' });

  const fallback = buildWorkbuddyOptions({ provider: 'workbuddy', model: 'default-model' });
  assert.deepEqual(fallback.thinking, { type: 'disabled' });
  assert.equal(fallback.effort, 'low');
});


test('buildWorkbuddyOptions never sends a fallback model identical to the main model', () => {
  // 重试切到 fallback 后，profile.fallbackModel 仍会等于当前 agent.model；
  // SDK 会拒绝 "Fallback model cannot be the same as the main model"，所以同名时不传。
  const same = buildWorkbuddyOptions(
    { provider: 'workbuddy', model: 'hy4flash-free' },
    undefined,
    { ...normalizeCodeBuddyTaskProfile({ model: 'hy4flash-free', fallbackModel: 'hy4flash-free' }, 'translation') },
  );
  assert.equal('fallbackModel' in same, false);

  const different = buildWorkbuddyOptions(
    { provider: 'workbuddy', model: 'hy4flash-free' },
    undefined,
    normalizeCodeBuddyTaskProfile({ model: 'hy4flash-free', fallbackModel: 'hy3' }, 'translation'),
  );
  assert.equal(different.fallbackModel, 'hy3');
});

test('batch retry switches to the configured fallback model only after the first attempt', () => {
  // 主模型对结构化 JSON 输出不稳定时，同一模型重试只会复现格式错误；
  // 首次调用必须保持用户配置的模型，第二次才切到 fallback。
  assert.equal(resolveRetryModel('hy4flash-free', 0), '');
  assert.equal(resolveRetryModel('hy4flash-free', 1), 'hy4flash-free');
  assert.equal(resolveRetryModel('hy4flash-free', 2), 'hy4flash-free');
  assert.equal(resolveRetryModel('', 1), '', '未配置 fallback 时不猜模型');
  assert.equal(resolveRetryModel(' auto ', 1), '', 'auto 等于未配置');
});

test('Chinese literary editing has an independent task profile and preserves existing review profiles', () => {
  const profiles = normalizeCodeBuddyTaskProfiles({
    accuracyReview: { thinkingMode: 'enabled', effort: 'medium', model: 'accuracy-model' },
    styleReview: { thinkingMode: 'adaptive', effort: 'xhigh', model: 'voice-model' },
    chineseEditorial: { thinkingMode: 'enabled', effort: 'high', model: 'editor-model' },
  });
  assert.equal(profiles.accuracyReview.model, 'accuracy-model');
  assert.equal(profiles.accuracyReview.thinkingMode, 'enabled');
  assert.equal(profiles.styleReview.model, 'voice-model');
  assert.equal(profiles.styleReview.effort, 'xhigh');
  assert.equal(profiles.chineseEditorial.model, 'editor-model');
  assert.equal(profiles.chineseEditorial.thinkingMode, 'enabled');
});
