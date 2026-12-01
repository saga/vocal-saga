# `local-agent-service` 小说文学翻译管线修订分析与演进方案

- **日期**：2026-12-01
- **依据文档**：
  - 初版诊断：[LOCAL-AGENT-LITERARY-PIPELINE-ANALYSIS-2026-12-01.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-LITERARY-PIPELINE-ANALYSIS-2026-12-01.md)
  - 审查修正意见：[LOCAL-AGENT-LITERARY-PIPELINE-REVIEW-2026-12-01.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-LITERARY-PIPELINE-REVIEW-2026-12-01.md)
- **决策约束（已确认）**：
  1. **初译默认关闭 Thinking（`thinkingMode: 'disabled'`）**，保留为配置选项（`disabled` / `adaptive` / `enabled`）由用户按作品难度自行选择。
  2. **“文学质量优先于模型调用数量”为高优先级总原则**：精简目标是消除**无效重复调用、互相抵消的防御机制和上下文浪费**，而不是为了省调用次数把长篇小说翻译简化回无记忆逐段直译。

---

## 1. 总体判断：从“删减流程”转向“修通有效链路、消除质量损耗”

结合源码核查与审查意见，当前 `local-agent-service` 的核心矛盾并不是“设计理念错了”，而是**在叠加多层工程防御后，真正决定小说翻译质量的链路被阻断或扭曲了**：

- **应该保留并修复的能力**：全书级 Context Graph（人物、别名、关系、章节摘要、原作风格）、目标语侧 `Chinese Editorial Profile`、动态 `context_delta`、高强度可选中文单语编辑、可追溯的窄范围修复 Run、以及全书专名一致性治理。
- **必须立刻修复/重做的结构性故障**：
  1. **审校重复调用且被微批打碎**：默认 `medium` 实际串行跑两道模型调用，还被硬切成 4 段微批，既拖慢速度又破坏小说对话与段落连贯性；
  2. **专名占位符硬校验伤害中文文学性**：`__VSA_TERM_000__` 强制次数相等与中文自然省略冲突，导致约 20% 片段被无辜重译并蒙蔽单语编辑语感；
  3. **Context Graph 时间边界过滤过粗**：按“整个节点 `MAX(s.ordinal)`”过滤并剥光角色属性，导致预处理花了大代价抽出的主角档案和关系，在前 90% 章节里基本进不了翻译 Prompt；
  4. **紧邻前文缺失已采纳译文**：[getPrecedingSegments](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/projectStoreRuns.ts#L423-L454) 只取原文且 [retrieveAcceptedExamples](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/briefTemporalMemory.ts#L610-L613) 刻意排除了 `precedingSegments`，模型在跨批次衔接处看不到前面刚定稿的中文语气、人称和节奏；
  5. **初译默认 Thinking 成本与延迟失衡**：按本次决策将初译默认调整为 `disabled`（配置可选），把推理预算聚焦到审校与全书分析阶段。

---

## 2. 源码核对清单：问题、根因与质量影响

| 序号 | 问题域 | 当前代码实况（已核实） | 对小说文学质量与系统的实际影响 |
|---|---|---|---|
| **1** | **默认 `medium` 审校重复与微批碎化** | [translationRunBatch.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRunBatch.ts#L378-L397) 中 `medium` 先调 `styleReview(expression)` 再调 `accuracyReview`；[translationRun.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRun.ts#L368) 的 `plan.ready` 仍记为 `1` 次；[translationLiteraryReview.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationLiteraryReview.ts#L260-L263) 按 `REVIEW_BATCH_MAX_SEGMENTS = 4` / `3000` 字符（[config.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/config.ts#L84-L85)）切成微批 | 16 段默认 `medium` 至少发 **9 次**模型调用（`strong` 中文发 **13 次**）；4 段微批把多轮对白和场景节奏割裂，审校视野窄于初译，且静态上下文重复发送 8–12 次 |
| **2** | **`__VSA_TERM_NNN__` 占位符硬校验** | [canonicalTermProtection.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/canonicalTermProtection.ts#L308-L351) 校验 `expected !== actual` 计数相等，否则整段拒收重译；[protectCanonicalReviewSegments](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/canonicalTermProtection.ts#L375-L396) 对 `source` 和 `draft` 同时打码 | 强迫中文机械保留英文重复人名，否定零代词/人称省略等地道译法（注释实测 14/69 = **20%** 被重译，耗去 **19%** 墙钟）；同时让无映射表的 `chineseEditorial` 对着占位符润色，丧失韵律与字数感 |
| **3** | **Context Graph 时间边界与属性剥离** | [contextGraphBundle.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphBundle.ts#L247-L257) 用 `HAVING MAX(s.ordinal) <= knowledgeBoundary` 过滤节点；[toSelectedAttributes](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphBundle.ts#L289-L307) 丢弃 `role/traits/significance/voice`；[selectVisibleRelationships](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphBundle.ts#L315-L357) 把关系降格为 `observed-association` | 因预处理特意抽了主角的早/中/晚样本，导致 `MAX(s.ordinal)` 在书末，**主角在前 90% 章节被节点过滤整条踢出**；即便放行，人物特征和真实关系谓词也已被剥空，预处理能力大部分没有进入译文 |
| **4** | **紧邻前文缺乏已采纳译文** | [getPrecedingSegments](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/projectStoreRuns.ts#L423-L454) 只读 `source_segments`；[selectRetrievedExamples](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/briefTemporalMemory.ts#L610-L613) 将 `precedingSegments` 显式剔除出 `recentExamples` | 翻译与审校只看得到前 4 段的英文、看不到前 4 段刚采纳的中文，容易造成跨批边界的人称视角突变、句式腔调断裂和称谓微漂移 |
| **5** | **Brief 与 VoiceContext 多重冗余** | [translationBrief.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationBrief.ts#L163) 将 `graph.chapterSummaries` 复写给 `voiceContext.chapterSummaries`；`styleGuide`、`entities`、`relationships`、`constraints` 在多个区块重复出现 | 挤占上下文注意力与有效预算（单批 Brief 常达 12k–20k+ 字符）；且按批动态重排的映射放在 `userPrompt` 前半部，削弱了前缀缓存连续性 |
| **6** | **初译默认 Thinking 配置** | [taskProfiles.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/agents/taskProfiles.ts#L61-L67) 设为 `thinkingMode: 'enabled'`；[workbuddy.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/agents/workbuddy.ts#L64-L66) 无 profile 时 fallback 仍为 `enabled` | 实测初译 90%+ 输出 Token 耗在内部思考，单批耗时 80–160s 且易触及 180s 超时。改为默认 `disabled` + 可配置后，可把深度思考留给真正需要语义/文风裁决的审校阶段 |
| **7** | **首次出现人名屏障阻塞过重** | [translationRun.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRun.ts#L854-L881) 等 leader batch 的 `reviewTasks` 全结束后才开下一波；[buildRunNameDependencyWaves](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationNameDecisions.ts#L296-L356) 为少数低频新实体切波 | 实测出现 159s 空转等待；在已有全书预扫和规范译名决策的前提下，阻塞等待完整文学审校才传播首次译名性价比过低 |
| **8** | **修复 Run 与 Profile 刷新联动重型化** | [finalizeRunExecution](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRun.ts#L562-L641) 对漏段建独立修复 Run，修复 Run 结束又触发 `scheduleChineseEditorialProfileRefresh` | 1 个漏段曾引发 109s 完整修复 + 63s Profile 重分析；另外存在 `must_fix` 译文已应用但 `review_findings.status` 未同步关闭导致门禁误报 `blocked` 的状态闭合缺陷 |
| **9** | **观测字段失真** | `plan.ready` 误报 `medium` 调用数；缺少 Provider `reasoningTokens` / 可见输出 Token / 缓存读写 / 审校改动率等结构化分段对照指标 | 仅凭总输出 Token 无法精准归因成本与质量收益，容易做出过激删减或盲目调参 |

---

## 3. 核心设计决策与修正策略

### 3.1 初译 Thinking 默认关闭，并作为配置项开放给用户

- **默认配置调整**：
  - 将 [DEFAULT_CODEBUDDY_TASK_PROFILES](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/agents/taskProfiles.ts#L60-L103) 中 `translation.thinkingMode` 默认值由 `'enabled'` 改为 `'disabled'`（保留 `effort: 'low'`，当用户切回 `adaptive` 或 `enabled` 时生效）。
  - 同步对齐 [documentModelComparison.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/documentModelComparison.ts#L217) 与 [workbuddy.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/agents/workbuddy.ts#L64-L66) 的缺省回落语义，避免不同入口隐式行为不一致。
- **保留为配置选项（不写死禁用）**：
  - 用户可在项目 Prompt 配置 / 扩展设置页的 `taskProfiles.translation.thinkingMode` 中自由选择 `'disabled'`（默认，快且稳定）、`'adaptive'` 或 `'enabled'`（适合古奥文学、意识流、强多义性作品的初译），并进入 Run 的 `promptRevision` 与 `runFingerprint` 审计记录。
- **质量兜底**：
  - 初译关闭 Thinking 后，**`accuracyReview` / `styleReview` / `chineseEditorial` 仍保持 `thinkingMode: 'adaptive'`（`medium` / `high` effort）**，由具备高推理能力的合并双语审校承担长句消歧、潜台词核验与文风把关，实现“初译提速降超时 + 审校保质量”。

---

### 3.2 文学质量优先：保留并修通关键文学能力（不采纳“一刀切删除”）

按照“文学质量优先于模型调用数量”原则，明确以下 6 项核心能力**必须保留并做精准修复**：

#### （1）Context Graph：保留全书分析，修复“细粒度时间边界”与“属性投影”
- **错误现状**：按节点全部证据的 `MAX(ordinal) <= knowledgeBoundary` 决定节点是否可见，同时 `toSelectedAttributes` 把人物画像字段剥光。
- **修正方案**：
  1. **时间约束下沉到“事实/属性/别名/证据”粒度**：只要节点有至少 1 条证据位于 `knowledgeBoundary` 之前（`MIN(s.ordinal) <= knowledgeBoundary`），该人物/实体即进入当前可见集合；但只注入**在边界之前已经出现的别名**以及**边界之前的早期证据**，未来章节才出现的别名、后期身份反转和后期关系边依然严格屏蔽。
  2. **区分静态/早期已知属性与剧透风险属性**：对有边界前证据支撑的 `role`、`traits`、`voice` 摘要与关系谓词（区分亲属/上下级/敌友等真实类别，不再全部抹平为 `observed-association`），在标注“模型推断/当前可见”的前提下有界注入，让全书分析真正服务于人物声音与称谓一致性。
  3. **取消脆弱的硬性完整门槛**：沿用并巩固 [ADR-0005](file:///Users/saga/code-repos/vocal-saga/docs/adr/0005-literary-preprocessing-before-translation.md) / [ADR-0007](file:///Users/saga/code-repos/vocal-saga/docs/adr/0007-default-adoption-and-post-hoc-correction.md) 精神，不因个别文风维度为空就将整次全书预处理判为失败阻塞翻译；保留已有章节检查点增量复用。

#### （2）专名保护：放弃刚性占位符计数，改用“文学友好的规范译名保护”
- **废除反文学约束**：在文学模式下停止把源文和审校草稿替换成 `__VSA_TERM_000__` 并按出现次数相等拒收译文。
- **替代机制（兼顾一致性与自然中文）**：
  1. **明文对照注入**：将当前批次命中的规范译名（`source + aliases → target`，明确标出 `user-confirmed` / `run-canonical`）作为高优先级约束传给初译与审校，模型能直接感知名字音节、文化色彩、头衔搭配及代词省略语境。
  2. **轻量表面校验（非破坏性）**：后处理只检查明显违背约束的情况——例如源文出现 `Alice`，但译文里**既没有出现目标规范译名 `爱丽丝`，却出现了竞争性错译（如 `艾丽丝`）或未翻译的裸英文专名**时，才触发定向提示或由审校修正；允许中文在上下文清晰时合法使用“她/对方/零主语”省略，不再误杀地道中文。

#### （3）审校策略：对齐 `medium` 单次合并双语审校，自适应切片，`strong` 保留中文单语编辑
- **修正 `medium`（默认）**：
  - 彻底修正 [translationRunBatch.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRunBatch.ts#L378-L397)，让 `medium` 真正只发起 **1 次合并双语文学审校**（`reviewFocus: 'combined'`），在同一个上下文窗口内同时把关：
    - 语义忠实度（误译、漏译、增译、否定、时态、施受事、人称）；
    - 中文自然度与去翻译腔（语序、冗余虚词/代词、僵硬连接词）；
    - 文学性与人物声音（语气、节奏、对白区分、不磨平冷峻/幽默/反讽）；
    - 专名与称谓一致性。
  - 修复 [plan.ready](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRun.ts#L368) 与真实调用计数不一致的问题。
- **保留 `strong` 高质量档**：
  - 当用户明确追求极致的中文打磨、选择 `strong` 时，保留 **中文单语文学编辑（`chineseEditorial`）→ 双语准确性终审（`accuracyReview`）** 的双保险架构（去掉不必要的中间冗余拆轮，控制为清晰 2 步而非 3 步），继续执行 `provisional edit` + 原文复核回退保护，确保单语润色绝不篡改原意。
- **自适应审校切片（取代写死的 4 段微批）**：
  - 废除死板的 `REVIEW_BATCH_MAX_SEGMENTS = 4`。审校分段应基于**“源文 + 初译总字符数 + 上下文载荷 + 输出 Schema 安全余量”**自适应切分（典型小说段落约 8–12 段或总正文 ≤ 8,000–10,000 字符/组；超长段落自动缩窄段数）。既保证足够的多轮对话和段落节奏视野，又防止单次审校 JSON 过长超时漏段。
- **恪守“不为审校而改写”原则**：提示词与验收逻辑明确要求：初译已经信、达、雅兼备时保持原样返回，不制造无效修改痕迹。

#### （4）上下文重构：消除重复，并为邻近前文补充“已采纳中文译文”
- **新增紧邻已采纳中文参考**：
  - 为 `precedingSegments`（前 3–4 段）同时挂载**原文 + 已采纳中文译文**（严格限定 `accepted = 1` 且 `source_hash` 匹配，绝不注入未采纳候选），解决跨批接续的叙述腔调、人称呼应与对话连贯问题。
- **合并 `TranslationBrief` 冗余字段**：
  - `styleGuide`、`chapterSummaries`、`entities`、`relationships`、`constraints` 不再在 `contextGraph` 和 `voiceContext` 之间双份重复序列化；
  - 将上下文清晰划分为：**静态不变层**（系统翻译契约 + 确认术语基线 + 全书风格指引）与 **批次动态层**（本批人物小传与结构化特征 + 前序章节摘要 + 紧邻双语前文 + 当前待译段落），利于观测和提升 Prompt Cache 命中率。
- **保留有界 `context_delta`**：
  - 不将其缩水为单纯 `new_terms`，继续保留新实体、别名、关系变化和 `open_questions` 的轻量化提取，保证长篇推进过程中动态剧情变化与新人物能持续沉淀进记忆。

#### （5）Chinese Editorial Profile：保留定位，收窄触发条件
- 确认 `Style Guide`（原作特征）与 `Chinese Editorial Profile`（目标语中文表达习惯）职能互补，**予以保留**。
- **触发策略优化**：
  1. 样本量未产生实质增量或 `sampleFingerprint` 不变时不调用模型；
  2. `quality-audit-repair` 等小范围修复 Run 不触发全书 Profile 刷新；
  3. 异步执行且绝不阻塞翻译 Run 的完成与候选采纳；
  4. 用户编辑或拒绝后的 Profile 优先级高于自动刷新结果。

#### （6）Name Dependency Barrier 与窄范围质量修复 Run：去阻塞、去重跑
- **优化 Name Dependency Barrier**：
  - 已在全书 Context Graph 或 `run_name_decisions` 确立规范译名的人物不再切波等待；
  - 仅针对未定名的高频新实体，在首次出现批次**初译完成并校验结构/实体表面后**即生成临时决策传给下一波，**不再阻塞等待整套文学审校结束**（曾导致 159s 空等），发现分歧再交由事后一致性检查或审校仲裁。
- **保留窄范围质量修复 Run，消除全套重复开销**：
  - 保留 `createQualityRepairRun` 的版本绑定、独立审计和防覆盖边界，但在执行修复时**直接复用父 Run 已验证的 Context Graph、术语快照与精简邻近上下文**，跳过全书再分析、跳过 `chineseEditorialProfile` 重算，避免“修 1 段耗 109 秒”。
  - 同步修复 `must_fix` 译文被审校采纳后 `review_findings.status` / `applicationStatus` 未闭环更新导致的门禁误报 `blocked`。

---

## 4. 修正后的目标管线蓝图

```mermaid
flowchart TD
    P1["阶段 1：全书上下文准备<br/>bookScan 索引 + Context Graph（保留/细粒度时间边界）+ 已有记忆"] --> P2["阶段 2：批次文学初译<br/>自适应/约16段窗口 · 默认 thinking=disabled（配置可选）<br/>注入：明文规范译名 + 边界前人物/关系 + 章节摘要 + 紧邻前文(原文+已采纳中文)<br/>输出：translations + 轻量 context_delta"]
    P2 -->|高置信新译名即时传播，不阻塞等审校| P2
    P2 --> P3["阶段 3：文学审校（按强度分流）<br/>medium(默认): 1次自适应窗口合并双语文学审校（信·达·雅·声音合一）<br/>strong(可选): 中文单语编辑 -> 双语准确性终审复核"]
    P3 --> P4["阶段 4：自动采纳与质量闭环<br/>确定性检查 + findings同步闭环 + 记忆增量合并<br/>按需异步更新 Chinese Editorial Profile + 复用快照的窄范围修复 Run"]
```

---

## 5. 分阶段实施优先级与验收指标

### 实施路线（先止损高危缺陷，再提质增效）

| 优先级 | 改造事项 | 涉及核心模块 | 预期效果 |
|---|---|---|---|
| **P0** | **初译默认关闭 Thinking 并确保用户可配** | [taskProfiles.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/agents/taskProfiles.ts)、[workbuddy.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/agents/workbuddy.ts)、[documentModelComparison.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/documentModelComparison.ts) | 初译速度大幅提升、降低 180s 超时率，高难度作品仍可手动切换 `adaptive` / `enabled` |
| **P0** | **`medium` 真正合并为 1 次双语文学审校 + 修正 `plan.ready` 统计** | [translationRunBatch.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRunBatch.ts)、[translationRun.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRun.ts)、[literaryPrompts.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/literaryPrompts.ts) | 消除重复审校、统一文学与准确性标准、计划与实际调用数对齐 |
| **P0** | **自适应审校窗口（取消死板 4 段微批）** | [reviewBatchPolicy.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/reviewBatchPolicy.ts)、[config.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/config.ts) | 恢复跨段对话与场景节奏视野，大幅减少审校切碎导致的静态上下文重发 |
| **P0** | **用文学友好专名检查替换 `__VSA_TERM_NNN__` 硬计数** | [canonicalTermProtection.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/canonicalTermProtection.ts)、[translationBatchCall.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationBatchCall.ts) | 恢复中文零代词/省略自然度，消除 ~20% 误杀重译 |
| **P0** | **修复 Context Graph 细粒度时间边界与人物属性投影** | [contextGraphBundle.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphBundle.ts) | 让预处理提取的主角人设、早期关系与人物声音真正到达翻译与审校 Prompt |
| **P1** | **前文增加已采纳中文译文 & 去重 Brief / VoiceContext** | [projectStoreRuns.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/projectStoreRuns.ts)、[translationBrief.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationBrief.ts)、[voiceContext.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/voiceContext.ts) | 显著提升跨批次中文语气与人称衔接度，压缩重复元数据体积 |
| **P1** | **解耦 Name Barrier（不阻塞等完整审校）** | [translationRun.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRun.ts)、[translationNameDecisions.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationNameDecisions.ts) | 保留跨批专名一致性，同时消除波次间百秒级审校等待空转 |
| **P1** | **修复 `must_fix` finding 闭环 & 优化修复 Run / Profile 触发** | [projectStoreReview.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/projectStoreReview.ts)、[qualityRepairRun.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/qualityRepairRun.ts)、[chineseEditorialProfile.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/chineseEditorialProfile.ts) | 消除质量门禁误报 `blocked`，避免修复 1 段触发全套重分析 |
| **P2** | **补齐观测与 Prompt Cache 前缀指纹监控、清理遗留 `/literary/analyze`** | [translationBatchCall.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationBatchCall.ts)、[literaryAnalysis.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/literaryAnalysis.ts) | 精确归因 reasoning/visible/cache 成本与质量变化，收口单轨架构 |

### 必须补齐的运行观测指标（质量与成本双视角）

在没有完整观测数据前，不凭主观估算判定调优结果。每个 Run 与批次建议结构化记录：
1. **调用与时间账本**：计划调用数 vs 实际调用数（按初译 / 审校 / 重试分列）、各阶段墙钟耗时、超时/失败与 fallback 次数；
2. **Token 构成账本**：Input Tokens、Reasoning Tokens、Visible Output Tokens、Cache Read / Creation Tokens（Provider 可返回时），以及每次调用的静态前缀 SHA-256 指纹；
3. **文学质量闭环账本**：审校覆盖率与缺失 ID 数、实际修订采纳率（初译→审校修改占比）、`must_fix` 与 `style` 分布、人工事后改写率（衡量是否出现过度润色或漏修）、以及修复 Run 前后在同一片段集合上的人工盲审对比结果。
