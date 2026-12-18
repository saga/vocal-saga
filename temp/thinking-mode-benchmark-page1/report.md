# 文学初译 thinkingMode 盲评报告

- 生成时间：2026-12-18T06:57:09.304Z
- 项目：殺し屋の営業術 (野宮 有) (z library.sk, 1lib.sk, z lib.sk)（`00bbab58-f5eb-4908-865d-2fbf3344c4af`）
- 页面：第 1 页，80 段（ordinal 0–79，全书 3284 段）
- 初译模型：`minimax-m4`，contextWindow=300000
- 盲评模型：`deepseek-v4-pro`（thinking=adaptive，effort=low，contextWindow=300000）
- 综合分权重：fidelity 0.4 / naturalness 0.3 / literary 0.3

## 结论

盲评倾向「不思考」但未达到明确胜出标准（max-rounds，margin=0.20），建议增加 --max-review-rounds 或人工复核译文。

- 胜出配置：**不思考**
- 领先幅度：0.20 分（10 分制）
- 配对差值 bootstrap 95% CI：-0.03 ~ 0.58（80 段）
- 覆盖完整：是

## 排名与维度均分

| 排名 | 配置 | 综合分 | fidelity | naturalness | literary | 平均排名分 | 首位率 | 译文覆盖 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 不思考（disabled） | 8.26 | 8.42 | 8.52 | 7.78 | 0.98 | 32.3% | 80/80 |
| 2 | 自适应（adaptive） | 8.06 | 8.23 | 8.31 | 7.58 | 1.01 | 33.2% | 80/80 |
| 3 | 思考（enabled） | 8.06 | 8.19 | 8.31 | 7.62 | 1.00 | 34.5% | 80/80 |

## 初译执行

| 变体 | 状态 | 译文数 | 缺失 | 调用次数 | token 输入 | token 输出 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 自适应（adaptive） | complete | 80 | 0 | 8 | 81116 | 11203 |
| 不思考（disabled） | complete | 80 | 0 | 8 | 81118 | 9327 |
| 思考（enabled） | complete | 80 | 0 | 8 | 81116 | 13305 |

## 盲评轮次

| 轮次 | 有效片段 | 失败项 | 调用次数 | 用时 ms |
| --- | ---: | ---: | ---: | ---: |
| 1 | 80 | 0 | 20 | 394066 |
| 2 | 72 | 8 | 18 | 610948 |
| 3 | 80 | 0 | 20 | 359004 |

## 建议回填的 taskProfiles.translation（在现有配置上覆盖以下字段）

```json
{
  "model": "minimax-m4",
  "thinkingMode": "disabled",
  "effort": "low",
  "contextWindow": 300000
}
```

## 方法说明与边界

- 同一页面、同一批次划分、同一项目 Prompt；三种变体只改变 thinkingMode（以及可选 effort），不共享会话历史。
- 盲评每轮对每个片段独立随机置换 A/B/C 标签，多轮不同种子；只看源文与匿名候选，不展示变体名称。
- 综合分 = 0.4×fidelity + 0.3×naturalness + 0.3×literary；排名分最佳=2、第二=1、末位=0。
- 未注入 Run 专属 TranslationBrief / 已采纳译文；仅用项目最新 Prompt 与当前文学记忆，便于可重复对比。
- 翻译与盲评均为模型判断，不代替人工抽检；若置信区间跨越 0 或覆盖不完整，请勿直接回填优化配置。
