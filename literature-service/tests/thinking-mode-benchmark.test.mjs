import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OPTIONS,
  aggregateReviews,
  assignLabels,
  bootstrapDeltaCI,
  buildReviewPrompt,
  buildReviewSchema,
  compositeScore,
  computeLeaderDeltas,
  decideReviewLoop,
  parseCliArgs,
  planVariants,
  shuffleDeterministic,
} from '../scripts/thinking-mode-benchmark.mjs';

test('parseCliArgs 给出默认三模式与 minimax-m4 / 300K / deepseek-v4-pro 组合', () => {
  const opts = parseCliArgs([]);
  assert.equal(opts.command, 'run');
  assert.deepEqual(opts.modes, ['adaptive', 'disabled', 'enabled']);
  assert.deepEqual(opts.efforts, ['low']);
  assert.equal(opts.model, 'minimax-m4');
  assert.equal(opts.contextWindow, 300_000);
  assert.equal(opts.reviewer, 'deepseek-v4-pro');
  assert.equal(opts.reviewerContextWindow, 300_000);
  assert.equal(opts.minReviewRounds, 2);
  assert.equal(opts.maxReviewRounds, 3);
});

test('parseCliArgs 支持命令、列表、布尔开关并拒绝非法值', () => {
  const opts = parseCliArgs([
    'translate', '--project=proj-1', '--page', '2', '--page-size=40',
    '--modes=adaptive,enabled', '--efforts=low,high', '--context-window=1000000',
    '--reviewer=deepseek-v4-pro', '--resume', '--out=/tmp/x',
  ]);
  assert.equal(opts.command, 'translate');
  assert.equal(opts.project, 'proj-1');
  assert.equal(opts.page, 2);
  assert.equal(opts.pageSize, 40);
  assert.deepEqual(opts.modes, ['adaptive', 'enabled']);
  assert.deepEqual(opts.efforts, ['low', 'high']);
  assert.equal(opts.contextWindow, 1_000_000);
  assert.equal(opts.reviewerContextWindow, 1_000_000);
  assert.equal(opts.resume, true);

  // 旧写法 --effort 与 --efforts 等价
  assert.deepEqual(parseCliArgs(['--effort=medium']).efforts, ['medium']);

  assert.throws(() => parseCliArgs(['--modes=sometimes']), /不支持的 thinkingMode/);
  assert.throws(() => parseCliArgs(['--unexpected=1']), /未知选项/);
  assert.throws(() => parseCliArgs(['--page=0']), /--page/);
  assert.throws(() => parseCliArgs(['--min-review-rounds=5', '--max-review-rounds=2']), /不能小于/);
  assert.throws(() => parseCliArgs(['bogus']), /未知命令/);
  assert.equal(parseCliArgs(['--help']).command, 'help');
});

test('planVariants 单 effort 用 mode 作 id，多 effort 用 mode@effort 区分', () => {
  const single = planVariants({ modes: ['adaptive', 'disabled', 'enabled'], efforts: ['low'] });
  assert.deepEqual(single.map((item) => item.id), ['adaptive', 'disabled', 'enabled']);
  assert.deepEqual(single.map((item) => item.label), ['自适应', '不思考', '思考']);
  const multi = planVariants({ modes: ['adaptive', 'enabled'], efforts: ['low', 'high'] });
  assert.deepEqual(multi.map((item) => item.id), ['adaptive@low', 'adaptive@high', 'enabled@low', 'enabled@high']);
  assert.equal(DEFAULT_OPTIONS.modes.length, 3);
});

test('盲评标签置换：确定性、覆盖全部变体、不同轮次与片段会变化', () => {
  const variants = ['adaptive', 'disabled', 'enabled'];
  const first = assignLabels(variants, 'seed', 1, 'seg-1');
  assert.deepEqual(Object.keys(first).sort(), ['A', 'B', 'C']);
  assert.deepEqual(new Set(Object.values(first)), new Set(variants));
  assert.deepEqual(first, assignLabels(variants, 'seed', 1, 'seg-1'));
  const second = assignLabels(variants, 'seed', 2, 'seg-1');
  const labels = new Set();
  for (let index = 0; index < 40; index++) {
    const mapping = assignLabels(variants, 'seed', (index % 3) + 1, 'seg-' + index);
    for (const [label, variant] of Object.entries(mapping)) labels.add(variant + '@' + label);
  }
  // 每个变体都应出现在各个标签位置上（位置偏置被抵消）
  for (const variant of variants) {
    for (const label of ['A', 'B', 'C']) assert.ok(labels.has(variant + '@' + label));
  }
  assert.notDeepEqual(first, second);
  const shuffled = shuffleDeterministic([1, 2, 3, 4, 5], 'fixed');
  assert.deepEqual([...shuffled].sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual(shuffled, shuffleDeterministic([1, 2, 3, 4, 5], 'fixed'));
});

test('盲评 Prompt 与 Schema 只暴露匿名标签，不泄露变体名', () => {
  const schema = buildReviewSchema(['A', 'B', 'C']);
  assert.deepEqual(schema.properties.reviews.items.properties.scores.required, ['A', 'B', 'C']);
  assert.deepEqual(schema.properties.reviews.items.properties.ranking.items.enum, ['A', 'B', 'C']);

  const prompt = buildReviewPrompt([{
    id: 'seg-1', contextPath: '第一章', kind: 'paragraph', source: '原文',
    candidates: { A: '译文甲', B: '译文乙', C: '译文丙' },
  }]);
  const parsed = JSON.parse(prompt.user);
  assert.deepEqual(Object.keys(parsed.segments[0].candidates), ['A', 'B', 'C']);
  assert.ok(!JSON.stringify(parsed).includes('adaptive'));
  assert.ok(!prompt.system.includes('minimax'));
});

test('aggregateReviews 计算加权综合分、排名分与首位率，并生成逐段均值', () => {
  const variantIds = ['adaptive', 'disabled', 'enabled'];
  const sharedIds = ['s1', 's2'];
  const entries = [
    {
      round: 1, segmentId: 's1',
      labelToVariant: { A: 'adaptive', B: 'disabled', C: 'enabled' },
      review: {
        ranking: ['A', 'C', 'B'],
        scores: {
          A: { fidelity: 9, naturalness: 9, literary: 9 },
          B: { fidelity: 5, naturalness: 5, literary: 5 },
          C: { fidelity: 7, naturalness: 8, literary: 7 },
        },
      },
    },
    {
      round: 1, segmentId: 's2',
      labelToVariant: { A: 'enabled', B: 'adaptive', C: 'disabled' },
      review: {
        ranking: ['B', 'A', 'C'],
        scores: {
          A: { fidelity: 6, naturalness: 6, literary: 6 },
          B: { fidelity: 8, naturalness: 8, literary: 8 },
          C: { fidelity: 7, naturalness: 7, literary: 7 },
        },
      },
    },
  ];
  const result = aggregateReviews(entries, variantIds, sharedIds);
  const byId = Object.fromEntries(result.leaderboard.map((item) => [item.id, item]));
  // s1: adaptive 9.0, s2: adaptive 8.0 → 8.5；s1 enabled 7.3, s2 enabled 6.0 → 6.65
  assert.equal(byId.adaptive.mean.composite, 8.5);
  assert.equal(byId.enabled.mean.composite, 6.65);
  assert.equal(byId.disabled.mean.composite, 6);
  assert.equal(result.leaderboard[0].id, 'adaptive');
  // adaptive 两次都是第一：排名分 2、首位率 1
  assert.equal(byId.adaptive.rankPoints, 2);
  assert.equal(byId.adaptive.firstPlaceRate, 1);
  // s2 中 enabled 在 A，但排序在第二，排名分 1
  assert.equal(byId.enabled.rankPoints, 1);
  assert.equal(result.perSegmentAverages.s1.adaptive, 9);
  assert.equal(result.perSegmentAverages.s2.disabled, 7);

  const deltas = computeLeaderDeltas(result, 'adaptive', 'enabled');
  assert.equal(Math.round(deltas[0] * 1000) / 1000, 1.7);
  assert.equal(Math.round(deltas[1] * 1000) / 1000, 2);
  const ci = bootstrapDeltaCI(deltas, { iterations: 200, seed: 'x' });
  assert.ok(ci.low <= ci.mean && ci.mean <= ci.high);
  assert.equal(ci.segments, 2);
});

test('decideReviewLoop 在最少轮次后按领先者稳定与阈值决定是否停止', () => {
  const leaderboard = (first, second, firstScore, secondScore) => [
    { id: first, mean: { composite: firstScore }, firstPlaceRate: 0.6 },
    { id: second, mean: { composite: secondScore }, firstPlaceRate: 0.4 },
  ];
  const base = { minRounds: 2, maxRounds: 3, stopMargin: 0.25 };
  // 第一轮永远继续
  assert.equal(decideReviewLoop({ ...base, round: 1, leaderboard: leaderboard('adaptive', 'disabled', 8, 7), previousLeaderId: null }).stop, false);
  // 第二轮领先者一致且 margin 足够 → 停且结论明确
  const decisive = decideReviewLoop({ ...base, round: 2, leaderboard: leaderboard('adaptive', 'disabled', 8.4, 8.0), previousLeaderId: 'adaptive' });
  assert.equal(decisive.stop, true);
  assert.equal(decisive.conclusive, true);
  assert.equal(decisive.margin, 0.4);
  // 领先者变化 → 继续
  const changed = decideReviewLoop({ ...base, round: 2, leaderboard: leaderboard('enabled', 'adaptive', 8.2, 8.0), previousLeaderId: 'adaptive' });
  assert.equal(changed.stop, false);
  assert.equal(changed.reason, 'leader-changed');
  // 差距过小 → 继续
  const close = decideReviewLoop({ ...base, round: 2, leaderboard: leaderboard('adaptive', 'enabled', 8.1, 8.0), previousLeaderId: 'adaptive' });
  assert.equal(close.stop, false);
  assert.equal(close.reason, 'margin-below-threshold');
  // 到上限仍未达阈值 → 停但结论不明确
  const capped = decideReviewLoop({ ...base, round: 3, leaderboard: leaderboard('adaptive', 'enabled', 8.1, 8.0), previousLeaderId: 'adaptive' });
  assert.equal(capped.stop, true);
  assert.equal(capped.conclusive, false);
  assert.equal(capped.reason, 'max-rounds');
  // 单变体直接明确
  const single = decideReviewLoop({ ...base, round: 2, leaderboard: [leaderboard('adaptive', 'x', 8, 7)[0]], previousLeaderId: 'adaptive' });
  assert.equal(single.stop, true);
  assert.equal(single.conclusive, true);
});

test('compositeScore 权重固定为 0.4/0.3/0.3', () => {
  assert.equal(compositeScore({ fidelity: 10, naturalness: 0, literary: 0 }), 4);
  assert.equal(compositeScore({ fidelity: 5, naturalness: 10, literary: 5 }), 6.5);
});
