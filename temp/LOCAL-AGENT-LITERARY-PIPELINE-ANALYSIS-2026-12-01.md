# `local-agent-service` 小说文学翻译管线价值与复杂度分析报告

- **分析日期**：2026-12-01
- **分析范围**：`local-agent-service/src/`（核心 `.ts` 模块约 2.9 万行）及配套文档、运行日志分析报告
- **评估视角**：**小说 / 文学类长文档翻译**（“信、达、雅”同时成立、人物与文风一致性、可恢复性与综合耗时/成本比）

---

## 1. 核心结论

### 1.1 整体是否真的对小说文学翻译有帮助？

**结论：有帮助，但只集中在其中约 30% 的核心机制；其余约 70% 的流程复杂度已经越过收益拐点，当前呈现明显的“边际收益递减 + 工程复杂度反噬 + 局部负收益”状态。**

真正为小说文学翻译带来实质质量提升的部分，主要来自四个简单而有效的设计：
1. **邻近前文窗口（`precedingSegments`）**：为当前批次注入紧邻的 3–4 段前文原文，直接解决代词指代、对白说话人切换与场景衔接问题。
2. **集中、可持久化的人名/专名译名表**：结合用户修改最高优先级，避免了长篇跨章翻译中最突出的专名漂移。
3. **基于原文的双语审校**：真实运行记录（[LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md#L51-L56)）表明，审校确实能抓出初译的语义误译、修饰语错位和无根据增译。
4. **项目级 SQLite 断点续传与来源版本绑定**：保证几千段的长篇不会因为一次超时或重启前功尽弃。

### 1.2 为什么现在“步骤这么多”反而成了问题？

在过去一个月的演进中（参见 [ADR-0001](file:///Users/saga/code-repos/vocal-saga/docs/adr/0001-unified-local-translation-context-delta.md) 至 [ADR-0007](file:///Users/saga/code-repos/vocal-saga/docs/adr/0007-default-adoption-and-post-hoc-correction.md)），为了防御各种极端风险（防剧透、防模型幻觉、防模型改写人名、防单语润色改偏原意、防并行波次命名分叉、防旧版本覆盖新版本），系统不断叠加“前置分析 → 多维校验 → 状态隔离 → 占位符保护 → 多轮审校 → 事后回校 → 档案再归纳 → 全书审计 → 自动修复 Run”的防御层。

结果出现了三个严重后果：
1. **成本与耗时极度不成比例**：实测（[LOCAL-AGENT-SLOW-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-SLOW-ANALYSIS-2026-11-28.md#L11-L40)）翻译 391 段耗时 **1399 秒（23 分 19 秒）**，平均约 3.58 秒/段；即便移除 thinking budget 后（[LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md#L17-L28)），386 段仍耗时 **1069 秒（17.8 分钟）**、236 段耗时 **605 秒（10 分钟）**。按此速度，一本 3,245 段的中长篇小说仅翻译就需约 2.5 小时（尚未计入全书预处理与返工）。
2. **“防剧透”和“强保护”在代码层面误伤了核心上下文和文学表达**：全书预处理费力抽出的主角特征和关系，在检索阶段被严格时间边界大量挡掉或剥离属性；`__VSA_TERM_000__` 占位符甚至直接破坏了中文文学翻译的自然省略，导致 **20% 受保护片段被整段丢弃重译**。
3. **代码实现与设计文档出现明显漂移**：例如默认 `medium` 审校在文档和事件日志中声称是“1 次合并审校”，但实际代码仍在串行跑 **2 道审校模型调用**，并且把 16 段初译批拆成 **4 段微批** 循环调用。

---

## 2. 当前小说文学翻译全链路实况盘点

结合代码实际执行路径（而非仅看架构文档），目前一次小说翻译 Run 实际包含 **9 大环节、最多 15+ 次不同位置的模型调用类型**：

```mermaid
flowchart TD
    S0["0. 导入与 bookScan<br/>生成 book-scan-index-v2 + 72段抽样"] --> S1["1. Context Graph 强制门禁<br/>策略 B: Wave1(style+characters+entities) + Wave2(relationships+chapters)<br/>+ 缺失字段触发 completeStyleGuide 补全"]
    S1 --> S2["2. Run 准备<br/>本地停用词预检 + prepareRunNameDecisions + buildBatches(16段/8000字)"]
    S2 --> S3["3. 首次出现人名波次调度<br/>buildRunNameDependencyWaves 切分波次"]
    S3 --> S4["4. 构建 TranslationBrief<br/>合并 glossary + contextGraph + voiceContext + precedingSegments"]
    S4 --> S5["5. 初译调用 (thinking=enabled)<br/>__VSA_TERM_NNN__ 掩码 + 输出 translations & context_delta<br/>标记计数不符或漏ID -> 重试"]
    S5 --> S6["6. 波次末审校屏障<br/>等待 leader batch 审校完成 -> prepareRunFirstUseDecisions"]
    S5 --> S7["7. 多阶段微批审校 (每4段/3000字切片!)<br/>本地确定性检查 -> medium(2道串行) / strong中文(3道串行)"]
    S7 --> S8["8. Run 收尾流水线<br/>自动采纳 -> commitRunContextMemory -> consolidateAcceptedRunNames<br/>-> runProjectQualityAudit(9类审计) -> 自动建修复Run -> 抽24段归纳 chineseEditorialProfile"]
```

---

## 3. 代码层面验证的核心问题（按严重度排序）

### 问题 1（P0）：默认 `medium` 审校实际仍在串行执行两道调用，且被切成 4 段微批，调用次数爆炸

- **文档与日志的误导**：
  - [AGENTS.md](file:///Users/saga/code-repos/vocal-saga/local-agent-service/AGENTS.md#L48) 与 [documentStrategy.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/documentStrategy.ts#L85-L107) 将默认 `reviewStrength: 'medium'` 定义为“**一次合并审校调用**”。
  - [translationRun.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRun.ts#L368) 的 `plan.ready` 事件也硬编码记录 `reviewModelCallsPerBatch: reviewStrength === 'strong' ? 2 : reviewStrength === 'medium' ? 1 : 0`。
- **代码真实执行**：
  - 在 [translationRunBatch.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRunBatch.ts#L378-L397) 中：
    - `medium` 先执行 `runStyleReview(..., { task: 'styleReview', styleReviewScope: 'expression' })`，紧接着再执行 `runBilingualReview(...)`（`accuracyReview`）——**实际上是 2 道串行模型审校**；
    - `strong`（目标语为中文时）则依次执行 `chineseEditorial` → `styleReview(voice)` → `accuracyReview`——**实际上是 3 道串行模型审校**！
  - 同时，[translationLiteraryReview.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationLiteraryReview.ts#L260-L263) 调用 [chunkLiteraryReviewSegments](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/reviewBatchPolicy.ts#L5-L38)，按 [config.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/config.ts#L84-L85) 的 `REVIEW_BATCH_MAX_SEGMENTS = 4`、`REVIEW_BATCH_MAX_SOURCE_CHARS = 3_000` 把一个 16 段的初译批次**切碎成 4 个微批串行循环**。
- **实际后果**：
  - 16 段默认 `medium` 翻译，在无重试时实际发起 **1（初译）+ 4（表达审校）+ 4（准确性终审）= 9 次模型调用**；`strong` 中文模式则是 **1 + 4 + 4 + 4 = 13 次调用**！
  - 4 段一审的微批把对话上下文和段落衔接打碎，导致审校视野比初译（16 段）更窄，同时把庞大的 `glossary / voiceContext / contextGraph` 重复发送 8–12 遍。

---

### 问题 2（P0）：`__VSA_TERM_000__` 占位符掩码在文学场景下直接伤害译文自然度，并制造 20% 返工率

- **实现位置**：[canonicalTermProtection.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/canonicalTermProtection.ts#L194-L396)、[translationBatchCall.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationBatchCall.ts#L275-L326)、[translationLiteraryReview.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationLiteraryReview.ts#L221-L254)。
- **文学翻译上的结构性冲突**：
  1. **强迫中文逐次保留英文人名出现次数**：`describeCanonicalMarkerMismatch` 校验译文中的 `__VSA_TERM_NNN__` 数量必须与原文**完全相等**（`expected !== actual`）。然而英文叙事极高频重复主语/人名（例如 `"Alice looked up. Alice didn't know..."` 或 `"The King raised the King's hand"`），符合中文小说习惯的翻译往往会在第二句使用零代词省略或人称代词（“爱丽丝抬起头，一时不知……” / “国王抬起手”）。现行逻辑会把这类更地道的译文判定为“丢失标记”，**整段丢弃并触发重译**。
  2. **源码实测佐证**：[canonicalTermProtection.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/canonicalTermProtection.ts#L328-L331) 注释明确记录：实测 69 个受保护片段里 **14 个（20%）因标记数不符被整段丢弃重发，补译吃掉 19% 翻译墙钟**。
  3. **阻塞中文单语编辑的正常语感**：`protectCanonicalReviewSegments` 对 Reviewer 的 `source` 和 `draft` 同时打掩码。在 `chineseEditorial` 阶段，模型既看不到英文原文，又在 `targetOnlyContext` 中没有 `nameMappings`，只能面对 `"__VSA_TERM_000__ 看着 __VSA_TERM_001__"` 做中文文学润色——连这个名字是两字汉名还是五字音译、读起来拗口与否都无法判断。
  4. **锁死合理修饰与简称**：在小说对话中，人物有时对全名取简称/爱称，或对译名做韵律调整；占位符机械替换还可能在 CJK 标点与混排空格上引入额外隐患。

---

### 问题 3（P0）：防剧透“时间边界”过度严格，把 Context Graph 最值钱的主角和属性过滤成了空壳

在 [contextGraphBundle.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphBundle.ts) 中存在一个隐蔽但极严重的逻辑矛盾：

1. **主角在全书前 90% 章节都会被时间边界整条排除**（[contextGraphBundle.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphBundle.ts#L247-L257)）：
   ```sql
   SELECT e.node_id FROM context_graph_evidence e
   JOIN source_segments s ON s.source_revision_id = e.source_revision_id AND s.segment_id = e.segment_id
   WHERE e.source_revision_id = ? AND e.node_id IS NOT NULL
   GROUP BY e.node_id HAVING COUNT(*) > 0 AND MAX(s.ordinal) <= ?
   ```
   - 注意这里的 `MAX(s.ordinal) <= knowledgeBoundary`！
   - 然而，前序 `bookScan` 抽样策略（[bookScan.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/bookScan.ts#L69-L74)）和 [contextGraphPrompts.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphPrompts.ts#L68-L70) **刻意为高频主要人物采集早/中/晚三段样本，并要求模型附上全书证据**。
   - 结果是：**只要某个主要人物（例如主角）在后期章节有一条 `evidence`，他的 `MAX(s.ordinal)` 就落在书末**。因此翻译第 1 章到倒数第 2 章期间，`selectVisibleNodes` 会把主角和主要配角全部淘汰出 `characters`！
2. **即使节点通过，核心语义字段也被主动剥光**（[contextGraphBundle.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphBundle.ts#L289-L307)）：
   - `toSelectedAttributes` 主动丢弃了 `role`、`traits`、`significance`、`suggestedTranslation` 和 `voice`，只传 `{ id, name, status, aliases, entityKind, evidence }`。
3. **关系图谱（`relationships`）同步退化**：
   - `selectVisibleRelationships`（[contextGraphBundle.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphBundle.ts#L315-L357)）不仅要求两端节点均满足 `MAX(s.ordinal) <= knowledgeBoundary` 且进入 `selectedNodes`（上限前 4 个人物、前 8 个实体），最后还把每条关系强制覆盖为 `kind: 'observed-association', confidence: 'candidate'`，连“父子 / 夫妻 / 君臣”等真实关系谓词都抹平了。

换言之：**预处理阶段花几分钟、5 次 LLM 调用提取出来的 `characters`、`entities` 和 `relationships`，绝大多数并没有真正有效进入翻译 Prompt 的人物/关系字段。**

---

### 问题 4（P0）：初译强制开启 Thinking，90% 以上输出 Token 未进入译文，且翻译 Prompt Cache 命中率为 0

- **Thinking 预算失衡**（[taskProfiles.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/agents/taskProfiles.ts#L60-L67)）：
  - `translation` 默认 `thinkingMode: 'enabled'`、`effort: 'low'`。
  - [LOCAL-AGENT-SLOW-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-SLOW-ANALYSIS-2026-11-28.md#L18-L20) 实测：27 次初译输出 **479,095 token**，最终译文仅 **27,990 中文字符**（约 4 万 token），**超过 90% 的输出消耗在内部思考或工具调用中**。移除 `thinkingBudgetTokens` 后（[LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md#L23-L34)），每段输出仍达 1,020–1,054 token，单批仍需 80–85 秒且易触及 180 秒超时。
  - 小说初译是**语言转换与风格表达任务**，后续还有审校兜底；让初译每批思考上万 token 是极低 ROI 的开销。
- **Prompt Cache 命中为 0/41**：
  - [LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md#L25-L26) 显示两轮运行初译缓存命中 **0/25** 与 **0/16**。
  - 尽管代码已将 `systemPrompt` 保持恒定（[translationBatchCall.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationBatchCall.ts#L112-L117)），但 `userPrompt` 把高度动态且按当前 16 段重排的 `glossary`、`voiceContext`、`contextGraph`（包含动态过滤后的 `nameMappings` 和重排分数）放进了 payload 前半部（[translationPrompt.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationPrompt.ts#L49-L85)），导致超过 `systemPrompt` 之后的前缀在每批、每微批之间全盘失效。

---

### 问题 5（P1）：上下文与记忆体系多头并立、严重冗余

当前一批 16 段小说的请求里，同时注入了 **4 套互相重叠的参考结构**：
1. `glossary`（静态术语表）
2. `contextGraph`（`nameMappings` + `styleGuide` + `chapterSummaries` + `characters` + `entities` + `relationships` + `constraints`）
3. `voiceContext`（又包含 `styleGuide` + `chineseEditorialProfile` + `chapterSummaries` + `entities` + `relationships` + `characterVoices` + `relationshipVoiceRules` + `voiceAnchors` + `dialogueParticipants` + `recentExamples` + `constraints`）
4. `precedingSegments`（前文原文）

具体冗余与问题：
- **字段直接重复序列化**：[translationBrief.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationBrief.ts#L163) 直接把 `graph.chapterSummaries` 赋值拷贝给 `voiceContext.chapterSummaries`；`styleGuide`、`entities`、`relationships` 均在 `contextGraph` 与 `voiceContext` 两处出现；提醒模型“不要把参考当指令 / 不要剧透 / 保留专名”的英文与中文规则文本在 `systemPrompt`（`LITERARY_TRANSLATION_CONTRACT` + `MANDATORY_TRANSLATION_CONTRACT`）、`contextGraph.constraints`、`voiceContext.constraints` 里**反复出现 4 遍**。
- **两套全书文风画像**：Context Graph 刚归纳了 7 维 `styleGuide`，Run 结束后 [chineseEditorialProfile.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/chineseEditorialProfile.ts) 又抽 24 段已采纳译文再调一次 `styleReview` 高推理模型归纳几乎同构的 7 维 `chineseEditorialProfile`（`narrativeVoice, register, rhythm, dialogue, diction, rules, avoid`），属于典型的“模型总结模型自己的文风再喂给自己”。
- **遗留双轨分析代码**：[literaryAnalysis.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/literaryAnalysis.ts) 与 [literaryVoiceStabilize.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/literaryVoiceStabilize.ts) 仍挂在 `/literary/analyze`（[longTaskRoutes.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/longTaskRoutes.ts#L209-L216)），与 Context Graph 高度重叠。
- **实体 `kind` 分类不稳但被强依赖**：日志实测（[LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md#L63)）出现地名被标为 `person` 或反之，而 [translationNameDecisions.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationNameDecisions.ts#L43-L49) 与 [briefTemporalMemory.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/briefTemporalMemory.ts#L656-L660) 却把 `kind` 作为关键分支依据。

---

### 问题 6（P1）：调度屏障、重型修复 Run 与多状态源引发空转与状态漂移

1. **波次 barrier 与审校排空空转**：
   - [buildRunNameDependencyWaves](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationNameDecisions.ts#L296-L356) 一旦检测到某待译实体的“首次出现批次”与后续批次落在同一并发窗口，就切分波次，并在波末用 `await Promise.allSettled(leaderReviews)` **阻塞等待 leader 批次的整套审校结束**（[translationRun.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRun.ts#L854-L881)）。
   - 实测 25 批被切成 7 波，第 3 波结束后为等审校空等 **159 秒**，但 7 波中 5 波候选用量只有 0–1 个。
2. **修复 1 段拉起完整重型 Run**：
   - [finalizeRunExecution](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/translationRun.ts#L562-L606) 发现父 Run 有未完成片段时，调用 `createQualityRepairRun` 新建一个独立 Run。实测（[LOCAL-AGENT-SLOW-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-SLOW-ANALYSIS-2026-11-28.md#L39-L83)）只修 **1 个片段**，却再次走完 12,243 字符 Brief + 73s 初译 + 35s 审校 + 63s `chinese-editorial-profile` 分析，共耗 **109 秒**。
3. **4~5 层记忆/状态投影导致闭环 Bug**：
   - 目前译名与审校状态分散在 `literary_memory_revisions`、`context_graph_nodes`、`run_name_decisions`、`run_name_provisional_decisions`、`translation_context_deltas`、`review_findings` 及 `rejectedItems` tombstone 中。
   - 实测 Run `d33d5309` 出现：译文已修正并被采纳，但 `review_findings.status` 与 `applicationStatus` 仍为 `pending`，导致审计门禁误报 `qualityGateStatus=blocked`（[LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md#L12-L44)）。
4. **文档与实现多处小不一致**：
   - `LOCAL_AGENT_CONTEXT_GRAPH_STRATEGY` 在文档中写默认 `ab`（[context-graph-workflow-ab.md](file:///Users/saga/code-repos/vocal-saga/local-agent-service/docs/context-graph-workflow-ab.md#L13)），而代码实际默认为 `'b'`（[contextGraphRun.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphRun.ts#L195)）；且 `chooseContextGraphStrategy`（[contextGraphWorkflow.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/documents/contextGraphWorkflow.ts#L171-L176)）已完全忽略 `_lastStrategy`，不再做 A/B 交替。

---

## 4. 哪些步骤有用 / 低效 / 无用或过于复杂？（裁定清单）

下表从**小说文学翻译实际收益 vs. 耗时/Token/维护复杂度**做逐项裁定：

| 步骤 / 机制 | 实际收益评估 | 复杂度 / 成本 | 裁定建议 | 原因说明 |
|---|---|---|---|---|
| **1. 文档解析与稳定分段 (`ingest.ts`) + SQLite 持久化** | ★★★★★ | 低 | **保留** | EPUB/PDF/TXT 稳定 ID、不可变原文版本与断点恢复是长文档工程底座。 |
| **2. 相邻前文原文 (`precedingSegments`, 3~5 段)** | ★★★★★ | 极低 | **保留并增强** | 对代词指代、对话轮次、场景语气的帮助远胜一切抽象结构化记忆；建议同时附带**前 2~3 段的已译中文**以稳定接续感。 |
| **3. 集中人名/专名译名表（人工优先 + 首次出现锁定）** | ★★★★☆ | 中（当前实现过重） | **大幅简化后保留** | 长篇小说确实需要统一专名；但应只维护一张简洁映射表，去掉四表同步与复杂的投票状态机。 |
| **4. 全书确定性扫描 `bookScan.ts`** | ★★★☆☆ | 中 | **简化保留** | 提取章节分布和候选高频人名作为人工/模型参考很有用；但当前 10 万级 `entity_mentions` / 16 万 `text_units` 索引表对大多数小说过于重型。 |
| **5. 全书 `Context Graph` B 方案 5 阶段 + 强制门禁 + `completeStyleGuide`** | ★☆☆☆☆（当前实际进入翻译的极少） | **极高** | **大幅瘦身 / 取消强制门禁** | 5 次模型调用 + Session 续聊 + 严格 `MAX(ordinal)` 过滤导致主角信息在译文阶段基本被剥空；只需 1 次轻量全书预扫抽出核心人名表、主要地点/虚构专名、简明文风备忘（3~5 条）与章节大纲即可。 |
| **6. 初译结构化输出附带 5 类 `context_delta`** | ★★☆☆☆ | **高** | **精简为轻量新专名观察** | 在每次翻译 16 段小说时要求模型同时抽 `entity_candidates`、`entity_mentions`、`relationship_deltas`、`open_questions`、`conflicts` 并附精确引文，既分散文学翻译注意力又大幅拉长输出。只保留“本批新出现的专名→译名”轻量列表即可。 |
| **7. 初译默认 `thinkingMode: 'enabled'`** | ★☆☆☆☆ | **极高**（90% 输出 token 与翻倍墙钟） | **默认改为 `disabled` / `adaptive`** | 初译重在流畅语感与准确转换，后续已有审校兜底；每段烧 1000+ thinking token 性价比极差。 |
| **8. `__VSA_TERM_000__` 占位符掩码与严格次数校验** | **负收益**（伤语感 + 20% 重译） | 高 | **文学模式下移除** | 与中文“承前省略主语/代词化”规律冲突，且破坏单语审校语感；改用明文译名表 + 审校/确定性漂移提示即可。 |
| **9. `buildRunNameDependencyWaves` 阻塞等待 leader 审校** | ★☆☆☆☆ | 高 | **取消跨阶段阻塞** | 等待 150s+ 审校结算严重拖垮并发；如前序预扫或上一波初译已定译名，不必阻塞等待审校结束。 |
| **10. `medium` 实际串行 2 道审校 + `REVIEW_BATCH_MAX_SEGMENTS=4` 微批切片** | ★★☆☆☆（2 道重复、4 段太碎） | **极高**（8~12 次调用/批） | **合并为真正 1 次双语文学审校，窗口扩至 8~16 段** | 文档已明确“默认一次合并双语审校同时看信达雅”，但代码未对齐；合并为 1 次审校 + 放宽微批上限可直接把审校延迟与调用量砍掉 70%–85%。 |
| **11. 中文单语盲审 (`chineseEditorial` + 回退状态机)** | ★☆☆☆☆（常因不知原文改偏原意，需二次双语复核） | **极高** | **默认取消 / 合并进双语合并审校** | “蒙眼编辑中文 → 再找双语审校比对初译与盲改稿”是典型高成本低确定性路径；直接让双语审校在看到原文的前提下处理翻译腔（中文本就已包含在 [literaryPrompts.ts](file:///Users/saga/code-repos/vocal-saga/local-agent-service/src/literaryPrompts.ts#L48-L54) 中）更准更快。 |
| **12. `chineseEditorialProfile` 事后归纳任务** | ☆☆☆☆☆ | 中 | **删除** | 已经有前序全书文风分析和用户 Prompt 预设文风，再用模型总结自己刚翻出来的 24 段中文回喂自己，收益几乎为零。 |
| **13. 细粒度人物声音本体论 (`voiceCore` 8 字段 / `contrastRules` / `relationshipVoiceRules` / `voiceAnchors` / `dialogueParticipants`)** | ★☆☆☆☆ | **极高** | **降维成自然语言人物小传** | 模型并不擅长靠一个 10 字段 JSON 枚举稳定写出好对白；3–5 句简明自然语言角色说明（身份、说话口吻、彼此称谓）+ 上下文前文译例，效果更好且 Token 少 80%。 |
| **14. `recentExamples`（基于英文停用词表的词袋重合检索）** | ★☆☆☆☆ | 中 | **替换为“紧邻前文译文”** | 文学翻译看重语流连贯而非孤立词袋相似句；把紧邻前 3–4 段的已译中文给模型，比从 50 章外捞 8 个散碎片段管用得多。 |
| **15. `qualityAudit` 9 类检查 + 自动建修复 Run (`createQualityRepairRun`)** | ★★★☆☆（缺译/漂移检查有用；重复表达对齐/数字启发式噪声大） | 中高 | **保留核心检查，漏段直接在原 Run 内轻量补译** | 英文小说混杂外语词（如西班牙语）被误报英文残留、中文数字转换被误报数字不一致噪声较大；漏译片段不应再起一个重型完整 Run。 |
| **16. 遗留 `/literary/analyze` 单章分析通道 (`literaryAnalysis.ts`)** | ☆☆☆☆☆（重复实现） | 中 | **删除或合并** | 与主流程功能重复，维护两套几乎一致的 Schema 和 Prompt 没有必要。 |

---

## 5. 给小说文学翻译的精简重构建议（Target Pipeline）

遵循仓库**“原则 2：没有用的功能直接删掉，不要做 fallback design”**以及 [AGENTS.md](file:///Users/saga/code-repos/vocal-saga/local-agent-service/AGENTS.md) 的“信、达、雅同时达到、1 次合并审校”原意，建议将小说翻译管线收束为清晰的 **4 步主干**：

### 推荐主干流程

1. **轻量全书准备（可选 / 不再强阻塞，最多 1 次模型调用）**
   - `bookScan` 抽出章节结构与高频专名候选；
   - 发 **1 次**模型请求，只产出：
     - **核心专名映射表**（人名、别名、关键虚构地点/组织/物件 → 规范译名）
     - **简明人物声音备忘**（每个主要角色 2–3 句自然语言：身份、语气、相互称谓）
     - **全书文风备忘**（3–5 条可操作译法要求，不设“7 维度必填”门槛）
     - **各章简要大纲**（可选，防止剧透只需注入“前 2 章 + 当前章已译前缀”）。
   - 修复时间边界误杀：仅当实体**别名**尚未出场时不注入该未来别名，不再因为主角在后文出现过就把整个角色卡过滤掉。

2. **高质量流式 / 有界并发初译（16 段/批，1 次调用）**
   - `thinkingMode` 默认改为 `disabled`（或 `adaptive`），把延迟从 ~85s/批降回 ~10–20s/批。
   - **Prompt 结构极其克制**：
     - 静态不变部分前置（系统翻译与去翻译腔规则 + 全书固定专名表前段 + 全书文风备忘），提升 Prefix Cache 命中率；
     - 批次动态部分后置（本批命中的人物备忘 + 前 3–4 段原文**及其已译中文** + 当前 16 段原文）。
   - **取消 `__VSA_TERM_000__` 硬掩码**，改用明文对照表约束，保留中文合理的代词化与主语省略。
   - 初译只输出 `translations` + 极简 `new_terms`（仅本批新出现的专名→译名），去掉 `entity_mentions`、`relationship_deltas` 等繁琐字段。

3. **真正的单次合并双语审校（默认 `medium` = 1 次调用，8–16 段同窗口）**
   - 严格对齐设计文档：默认 `medium` 只发 **1 次**合并双语审校调用（同时检查语义准确/漏译、术语/人名统一、去翻译腔与对白语气）。
   - **去掉 `REVIEW_BATCH_MAX_SEGMENTS = 4` 的微批切碎**，改为与初译接近的 8–16 段窗口，保持段落呼吸感，直接把审校调用量砍掉 **75%–87%**（从 8–12 次降到 1 次）。
   - 仅当用户显式开启高强度精校时，才保留拆分的专项审校；移除高成本低收益的“盲审中文单语编辑 + 二次回退验证”复杂链条。

4. **轻量 Run 内闭环与事后检查**
   - 漏段或格式错误：**直接在当前 Run 内**用小提示重译缺失 ID，不再新建一个重型完整 `quality-audit-repair` Run。
   - 审校修改直接更新候选并同步关闭对应 finding（彻底消灭 finding 状态与译文脱节的门禁误报）。
   - 保留确定性的**缺译检查**与**规范人名一致性检查**，移除运行后的 `chineseEditorialProfile` 二次总结任务。

---

## 6. 预期收益估算（基于仓库现有实测基线）

若按上述方案精简，以 [LOCAL-AGENT-SLOW-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-SLOW-ANALYSIS-2026-11-28.md) 与 [LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md](file:///Users/saga/code-repos/vocal-saga/LOCAL-AGENT-POST19-ANALYSIS-2026-11-28.md) 中的实际项目数据为对照基准：

- **每 16 段模型调用次数**：从 `medium` 至少 **9 次**（`strong` 中文 **13 次**）降至 **2 次**（1 次初译 + 1 次合并审校），减少 **78%–85%**。
- **初译输出 Token 浪费**：关闭初译强制 `thinking` 可消除约 **80%–90%** 的无效思考输出，且不再因 `__VSA_TERM_NNN__` 计数不符导致 **~20%** 片段白跑重译。
- **并发与等待浪费**：取消跨审校阶段的人名波次 barrier（曾空转 159s）与 1 段拉起 109s 修复 Run 的机制，配合动态与静态 Prompt 分离恢复前缀缓存命中。
- **文学质量收益**：恢复人名在原文中的直接语义感知、允许中文自然省略重复人名主语、保持审校 8–16 段连贯视野、注入相邻前文已译中文替代词袋碎片，使模型注意力回到“把小说翻好”本身，而非应付结构化知识图谱填表和占位符保卫战。
