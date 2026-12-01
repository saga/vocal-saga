# LiteraryBookMemory → Context Graph 迁移分析

> 状态：设计核查完成；尚未开始破坏性迁移。  
> 范围：`saga/fanyi-extension` 的 EPUB/PDF 阅读器文学记忆流程，与 `saga/vocal-saga/local-agent-service` 的 Project Agent / Context Graph 流程。  
> 结论：两者有明显重叠，但不是同一数据模型，也不是可直接删除旧模块的替代关系。

## 1. 当前实际调用链

### 阅读器旧流程（仍在使用）

`fanyi-extension/src/entrypoints/document/useDocumentTranslation.ts`

- 在阅读会话中维护 `literaryMemory`、`literaryStatus`、`analyzedChapterKeys` 和翻译快照。
- 开始正式翻译前，对全书选取代表片段进行预分析；随后按章节增量分析。
- `analyzeLiteraryChapterViaLocalAgent()` 调用 `POST /api/translate/document/literary/analyze`，发送章节/样本片段、当前 LiteraryBookMemory、语言、Provider/Model 和 taskProfiles。
- 客户端对响应执行 `autoConfirmLiteraryMemory()`，再用 `mergeLiteraryMemory()` 合并跨章节结果。
- `getSnapshot()` 将 LiteraryBookMemory、文学状态和已分析章节键写入阅读会话快照；`restoreSnapshot()` 在刷新后恢复。
- 该流程随后把记忆用于阅读器翻译与独立审校。

服务端 `longTaskRoutes.ts` 注册该 endpoint，调用 `runLiteraryAnalysis()`；后者调用 `stabilizeVoiceAnalysis()`，输出实体、关系、文风、章节摘要、人物声音画像、关系声音规则、声音锚点和 open questions。

### Project Agent 新流程

- 原文先进入不可变 source revision。
- Context Graph 在该 source revision 下保存节点、边、证据、章节摘要、运行状态与 style metadata。
- `contextGraphBundle.ts` 按当前批次及前文计算知识边界，只投影时间上可见且与当前文本相关的图谱内容。
- TranslationBrief 将 Context Graph 投影给翻译和 Reviewer。
- 用户确认、拒绝、修改等 LiteraryMemory 状态仍通过 `literary_memory_revisions` 保存；`contextGraphBundle.ts` 读取其中的 rejectedItems tombstones，防止重新分析后复活被拒绝条目。

两条流程都做人物、实体、关系和文风分析，但持久化范围、增量策略、人工编辑入口、会话恢复机制不同。

## 2. 数据模型差异

| 旧 LiteraryBookMemory | Project Agent / Context Graph 对应项 | 迁移判断 |
|---|---|---|
| `entities`（source/target/aliases/kind、reviewStatus、confirmationSource、evidenceRefs、targetEvidenceRefs） | `context_graph_nodes` 的 entity/character 节点、属性证据、nameMappings；用户确认状态还涉及 LiteraryMemory revision | 可映射核心实体事实，但必须保留用户译名、确认来源、目标译名证据和拒绝状态；不能只导入模型候选 |
| `relationships`（subject/predicate/object、证据、确认状态） | `context_graph_edges`（端点、kind、attributes、证据） | 可映射关系主干；需保留方向、关系类型、人工状态和证据 |
| `styleGuide` 与 origin/status/sourceRevision/version | Context Graph 的 style metadata 与 TranslationBrief 投影 | 大体可映射；需保留 user-edited/user-confirmed 优先级、auto-disabled 和 source revision 绑定 |
| `chapterSummaries` | `context_graph_chapters`（chapter order、summary kind、segment IDs） | 不可仅按章节标题合并；要保留章节顺序、原文版本和摘要来源 |
| `characterVoices`（characterId、voiceCore、role、traits、aliases、evidence、status、confirmationSource、contrastRules、openQuestions） | character 节点及其 attributes / attributeEvidence | 部分可映射；旧 characterId 与新 nodeId 不同，必须建立显式 ID 映射；声音证据完整性和人工确认语义必须保留 |
| `relationshipVoiceRules`（speaker/addressee、baselineRegister、addressTerms、directness、emotionalDistance、sceneDependentShift、evidenceSegmentIds、status） | edge 的 `voiceRule` 及关系属性 | **不是一对一映射**。图谱 edge 当前的 voiceRule 字段不足以完整表达这些结构化语用规则；不可扁平化后删除旧字段 |
| `voiceAnchors`（原文—译文对、speaker/addressee、segment、chapter、归属证据、confidence、approvedBy/status） | 暂无等价的一等 Context Graph 结构 | **无直接替代项**。这是人物声音的目标语实证样本，必须继续保留在 LiteraryMemory 或设计专门表 |
| `recentExamples` | 已采纳 translation_results / TranslationBrief precedingSegments | 有关联但语义不同。历史示例和当前源文版本必须核验；不能把任意历史译文直接提升为 accepted example |
| `rejectedItems` tombstones | LiteraryMemory revision；Context Graph bundle 读取它们过滤图谱投影 | 必须原样迁移并继续参与查询，不能只删除可见节点 |
| `openQuestions` | Context Graph schema / 分析审计事件 | 当前未确认有完整、稳定的持久化投影。迁移前需核对未解决问题是否会丢失 |
| `chineseEditorialProfile` | LiteraryMemory 中目标语侧画像 | 不属于 Context Graph 节点/边的替代字段，必须保留 |
| `literaryStatus`、`analyzedChapterKeys` | Project Agent run/status、source revision、workflow progress | 只能迁移业务状态含义，不能直接把旧章节 key 当成 Context Graph run 完成证明 |

### 核心语义差异

1. 旧阅读器流程以“当前阅读会话的一份可合并记忆快照”为中心；Project Agent 以 source revision 为边界，分别保存图谱、证据和不可变 LiteraryMemory revision。
2. 旧流程的 `autoConfirmLiteraryMemory()` 会将证据可定位的模型候选标为 `evidence-verified`，但这不等于用户确认。Project Agent 的 candidate/confirmed、confirmationSource、属性级证据和用户操作必须保持原语义，不能把 evidence-verified 伪装成 user-confirmed。
3. Context Graph 的节点/边证据与属性级证据有独立校验；旧记忆中的 voiceCore/evidence 聚合规则不能未经核验直接升级为属性级事实。
4. 旧阅读器可在没有 Project Agent project/source revision 的场景下运行；新流程依赖 projectId、sourceRevisionId、source segment identity 和预处理状态。迁移时必须先解决文档导入与稳定 ID 的归属。
5. 旧快照可能包含阅读进度、已分析章节集合和用户编辑后的 LiteraryBookMemory；只迁移图谱内容而忽略 IndexedDB 快照，会造成历史会话恢复行为回退。

## 3. 不能直接删除的模块

- `literaryAnalysis.ts`：当前 endpoint 的分析执行入口，负责模型调用、输出归一化、实体/关系证据检查和 chapter summary。
- `literaryVoiceStabilize.ts`：把每章模型生成的人物 ID 稳定到已有角色，校验证据、合并既有画像，并保护用户确认画像不被新章节静默覆盖。
- `longTaskRoutes.ts` 中的文学分析 endpoint：fanyi-extension 仍在调用。
- `localApiRoutes.ts` 的 literaryAnalysis Prompt preview：需要在新工作流接管对应调试/预览能力后才能移除。

这些模块不是单纯重复的 prompt 文件；其中包含旧阅读器目前仍依赖的跨章合并与稳定化行为。

## 4. 建议迁移路径

### M0 — 建立兼容边界（可先做）

- 为阅读器 LiteraryBookMemory 增加明确的 schema version / migration version。
- 将旧快照读取、清洗、恢复和写回行为固化为回归测试。
- 定义阅读器 session 与 Project Agent project/source revision 的稳定关联；不能仅依赖 document title 或临时 session ID。
- 继续保留旧 endpoint，不做双写，不改变现有用户行为。

### M1 — 建立只读投影与差异报告

- 对同一份 EPUB/PDF 原文建立 Project Agent source revision，保留原 segment IDs 或提供可审计映射。
- 旧 LiteraryBookMemory 与新 Context Graph / LiteraryMemory revision 并行生成只读投影。
- 输出逐字段差异：缺失项、状态变化、证据丢失、ID 映射冲突、用户确认被降级、未来章节信息泄漏。
- 对 voiceAnchors、relationshipVoiceRules、chineseEditorialProfile、rejectedItems 和 openQuestions 单独验收，不能用节点数量相等作为迁移成功。

### M2 — 兼容适配器与影子运行

- 由 Project Agent 执行全书预处理和增量上下文构建。
- 在兼容层将 Project Agent 的结果投影为阅读器可消费的 LiteraryBookMemory 视图；无等价字段继续存于独立扩展字段/表。
- 旧阅读器的翻译、审校、恢复和人工编辑 UX 暂时不变。
- 对同一批次比较旧/新上下文的实体映射、人物声音、关系语域、章节摘要和实际翻译质量。
- 不允许把两套结果无条件合并；必须明确哪个来源对每个字段具有写入权。

### M3 — 切换写入权

- 只有差异报告与固定小说回归语料证明语义等价或差异已被用户接受后，才把分析写入权切到 Project Agent。
- 用户确认/修改/拒绝、拒绝墓碑、人物声音锚点和关系语言规则必须有明确的新持久化位置。
- 历史阅读器快照采用惰性迁移：首次读取时迁移到新版本，保留原始快照备份；迁移失败时回退旧版本，不能清空记忆。
- 旧 endpoint 进入可观测的 deprecated 阶段，保留兼容窗口和调用计数。

### M4 — 移除旧模块

只有以下条件全部满足后才移除：
- fanyi-extension 不再调用旧 endpoint，静态检索和运行时调用观测均为零。
- 历史 IndexedDB 阅读会话完成迁移或仍可通过兼容读取恢复。
- 新旧数据差异审计通过；所有用户确认、拒绝和手工编辑都得到保留。
- 全书预分析、逐章增量、停止/恢复、重试、跨章节人物声音和术语一致性回归通过。
- 新 Project Agent 路径完成真实 Provider smoke test 和固定语料盲测。
- Prompt preview / 调试能力已有新入口。
- 最后才删除 endpoint、`runLiteraryAnalysis`、`stabilizeVoiceAnalysis` 及相关 schema / prompt。

## 5. 本轮结论与下一步

**当前不批准直接删除旧模块，也不建议现在把旧阅读器切到 Project Agent。**

已确认的首要缺口不是模型能力，而是数据与生命周期契约：

1. 阅读器 session 如何稳定映射到 Project Agent project/source revision。
2. voiceAnchors 和 relationshipVoiceRules 在新模型中的持久化归属。
3. 旧 `LiteraryBookMemory` 中用户确认、人工编辑、拒绝墓碑的迁移规则。
4. 历史 IndexedDB 快照的向后兼容与回滚。
5. 新旧记忆投影的逐字段差异和文学翻译质量对照。

下一步先实施 M0：补齐旧快照兼容测试和 schema version，再做只读迁移适配器。不要在 M0/M1 阶段改动翻译质量行为或删除旧 API。
