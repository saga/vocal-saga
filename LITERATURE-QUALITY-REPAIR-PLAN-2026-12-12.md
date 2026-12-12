# Literature Service 文学翻译质量修复计划

日期：2026-12-12（持续更新）  
覆盖仓库：`saga/vocal-saga`（Literature Service）与 `saga/fanyi-extension`  
目标：让文学译文同时做到**信、达、雅**。忠实和完整是底线，自然、准确的中文是表达目标，文学性来自原作的声音、节奏、语域和意象，而不是额外堆砌辞藻。

## 质量原则

- **信**：事实、否定、数量、修饰范围、指代、动作施受关系、时态、人物关系、文化专名和叙述视角准确；不漏译、不增译、不替作者解释。
- **达**：摆脱英文句法的硬搬，正确处理长句、插入语、从句、惯用语和中文搭配；不为拆短而拆短，也不为保留长句而制造嵌套病句。
- **雅**：保留作品自己的声音、时代语域、观察距离、幽默、反讽、重复、停顿和意象链；克制文字不润成浮华辞藻，不把所有人物润成同一种声音。
- **质量优先**：不以降低 Token、减少审校轮次或提高自动采纳率作为目标。性能优化不能削弱语义检查和文学编辑。

## 复核后确认的问题

1. 示例译文有可定位的语义错误：`not above doing` 被译成“并不屑于”，极性反转；`part of her cheeks and her crooked nose` 的范围发生错挂；`gave ... a hand` 被生硬直译；“退了役”“老小姐”“不停地从那里出来”等表达存在翻译腔或词义选择问题。
2. 初译 Prompt 与 Reviewer 原先没有把高风险否定习语、部分结构、并列范围和文化专门词列为足够明确的核对项；已补充。
3. 首轮恢复修复仍有漏洞：验收只依赖事件日志；candidate 已写入 SQLite、事件却全部缺失时，空事件集可能被误判为“没有待审候选”。另一个缺口是没有独立核对数据库中的 pending must-fix 和 candidate 结果完整性。
4. 原 Benchmark 只对预先给定的 draft 执行风格编辑与准确性复核，并关闭 thinking；它不能代表生产文学初译流水线。已改为通过生产 Literature Service Run 执行初译及 medium 合并审校，并保留实际推理配置。

## 修复 Checklist

### P0 — 自动采纳与恢复安全

- [x] 正常结束与服务重启复用同一套文学审校验收规则。
- [x] 验收时直接读取 SQLite 中真实 candidate，不再把事件日志当作唯一事实来源。
- [x] 核验 candidate 结果记录、Run 归属、segment 归属、译文内容、来源 hash 与 candidate 指针完整性。
- [x] candidate 与事件账本的片段 ID / 数量不一致、批次归属缺失或存在歧义时，一律 fail closed。
- [x] 必须明确满足 `reviewCompleted`、`reviewStatus=completed`、`reviewDisposition=reviewed`、`qualityAccepted=true`。
- [x] 数据库或审校事件中存在未解决的 must-fix、审校缺失片段或未完成阶段时，禁止自动采纳。
- [x] 每个必需审校阶段都必须提供实际 reviewed segment IDs，并与本批 candidate ID 集合完全相等；不能只凭数量或阶段状态为 completed 就放行。
- [x] 审校闸门阻止自动采纳时，保留候选并向扩展 UI 暴露明确状态；用户仍可检查后手动处理。
- [x] 增加回归：审校超时、全部事件缺失、事件与 SQLite 不一致、候选结果指针损坏、结果记录指向错误 segment、数据库仍有 pending must-fix、伪造“审校通过”事件，以及审校阶段返回错误/重复 ID。

### P1 — 提升初译的语义准确性

- [x] 在唯一初译 Prompt 真源中明确检查否定/限制结构及惯用表达，特别是 `not above doing`，防止极性反转。
- [x] 明确核对 `part of A and B` 等部分结构与并列项的修饰范围，防止“部分”挂错对象。
- [x] 强化文化、宗教、教会职务、建筑构件、服饰和日用品的语境辨义。
- [x] 在双语 Reviewer 中加入相同的高风险语义检查，不能因译文流畅就跳过原文逐项核对。

### P1 — 提升中文表达与文学质感

- [x] 保留原作长句和插入语的逻辑层次，按中文节奏重组，而不是机械逐词对应或一律拆短。
- [x] 明确要求校正惯用语、动宾搭配和不自然的词面直译；不把“更华丽”当成文学质量。
- [x] 增加合成回归语料，覆盖极性、范围、惯用语和语用力度；标明这是确定性失败控制，不是 LLM 实测成绩。

### P2 — 验证与真实模型评测

- [x] 本轮最新代码提交的 Literature Service 全量测试（485 项、0 失败）、TypeScript typecheck 与主仓库 CI 全部通过（GitHub Actions run #2975、#111）。
- [x] fanyi-extension 全量 Vitest、TypeScript 与 Chrome/Firefox 构建在此前修复提交上通过；本轮未改动扩展代码。
- [x] Benchmark 驱动器改为调用生产 `startProjectTranslationRun`，执行真实初译、medium 双语审校和服务端自动采纳闸门。
- [x] Benchmark 保留初译与最终译文，记录模型、thinking/effort、审校阶段、Finding、用量、覆盖和采纳结果；默认初译 thinking enabled/low，审校 adaptive/medium。
- [x] Benchmark 使用隔离的临时 SQLite 项目，装载 Literature Service 环境配置；不会写入用户真实项目数据库。
- [x] A/B 对照禁用翻译与审校 fallback model，避免主模型失败后混入其他模型污染候选集。
- [x] 同步 Benchmark README 与 dataset schema，明确 `source` 是实际参与初译的原文，`draft` 仅作为人工盲评参考，并说明生产推理配置与隔离运行方式。
- [ ] 使用固定、权利来源明确的 100–200 段长篇文学语料执行真实模型对照；初译与审校分别留存原始结果、模型/推理设置、Prompt 版本、用量、修订和最终译文。
- [ ] 对生产链路的最终候选做匿名盲评，分别评价忠实度、中文自然度、人物声音、节奏/文体与过度编辑；不能用 Finding 数量或自动采纳率代替质量结论。

## 验收命令

在 `vocal-saga`：

```bash
npm --prefix literature-service test
npm --prefix literature-service run typecheck
npm --prefix literature-service run quality:fiction-baseline
```

在 `fanyi-extension`：

```bash
npm test
npm run compile
```

真实模型对照评测（需要本机 Workbuddy 运行环境和模型权限）：

```bash
npm --prefix literature-service run benchmark:chinese-literary -- \
  --dataset <rights-cleared-100-200-segment-dataset.jsonl> \
  --model-a <translation-model-a> \
  --model-b <translation-model-b> \
  --accuracy-model <bilingual-review-model> \
  --provider workbuddy \
  --output <benchmark-output-dir>
```

少量样本仅可用于连通性 smoke test，须显式添加 `--allow-small`；不能把 smoke test 当正式质量结论。

## 当前结论边界

代码和离线回归测试只能证明已知失败模式被覆盖，不能证明模型对所有作品都达到出版级质量。生产 Benchmark 驱动器已经改为走真实翻译链路，但**真实模型评测与匿名盲评仍未执行**。最终结论必须来自固定语料的模型运行与盲评；任何自动审校都不能把“未发现问题”解释为“译文已经完美”。
