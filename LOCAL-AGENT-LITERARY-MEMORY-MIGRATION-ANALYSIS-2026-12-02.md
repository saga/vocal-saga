# LiteraryBookMemory → Context Graph 迁移分析

> 状态：设计核查完成；尚未开始破坏性迁移。  
> 范围：`saga/fanyi-extension` 的 EPUB/PDF 阅读器文学记忆流程，与 `saga/vocal-saga/local-agent-service` 的 Project Agent / Context Graph 流程。  
> 结论：两者有明显重叠，但不是同一数据模型，也不是可直接删除旧模块的替代关系。

## 1. 当前实际调用链

### 阅读器旧流程（仍在使用）

`fanyi-extension/src/entrypoints/document/useDocumentTranslation.ts`

- 在阅读会话中维护 `literaryMemory`、`literaryStatus`、`analyzedChapterKeys` 和翻译快照。
- 开始正式翻译前，对全书选取代表片段进行预分析；随后按章节增量分析。
- 旧的 `useDocumentTranslation.run()` 内仍保留 `prepareLiteraryChapter()` → `analyzeLiteraryChapterViaLocalAgent()` → `POST /api/translate/document/literary/analyze` 的代码路径；测试直接调用 composable 并以 `useLocalAgent: true` 覆盖它。
- **但当前 App.vue 的正常 UI 路径不会调用这条旧分支**：
  - `documentUseLocalAgent=true` 时，开始翻译、重试和后台预翻译都走 `runWorkspaceTranslation()` / Project Agent。
  - `documentUseLocalAgent=false` 时，`buildTranslationOptions()` 会传 `useLocalAgent=false`；而 `useDocumentTranslation.run()` 对 `literaryMode=true` 会明确拒绝，提示文学书籍模式必须启用本机 Local Agent。
  - 因此当前 App.vue 没有一条可到达旧章节分析 endpoint 的正常文学翻译路径。代码引用与单测不等于当前 UI 的生产调用。
- 旧 composable 对响应仍实现 `autoConfirmLiteraryMemory()` 和 `mergeLiteraryMemory()`，但它们只服务这条 legacy/test path。
- `sessionStore.ts` 顶部明确限定 IndexedDB 为 non-Local-Agent compatibility path；Local Agent 文档项目的原文、译文、LiteraryMemory、Context Graph 和 reader-session pointer 都由服务端拥有。当前 Project Workspace 不会读取/迁移该 IndexedDB 文学记忆。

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
5. 历史 non-Local-Agent IndexedDB 快照可能包含旧 LiteraryBookMemory，但当前 Local Agent Workspace 明确不读取它；恢复流程在 Local Agent 模式只从服务端项目恢复。若要保留历史 non-Local-Agent 快照，应维持原样兼容，不能把它误当成当前 Project Agent 数据迁移来源。

## 3. 不能直接删除的模块

- `literaryAnalysis.ts`：当前 endpoint 的分析执行入口，负责模型调用、输出归一化、实体/关系证据检查和 chapter summary。
- `literaryVoiceStabilize.ts`：把每章模型生成的人物 ID 稳定到已有角色，校验证据、合并既有画像，并保护用户确认画像不被新章节静默覆盖。
- `longTaskRoutes.ts` 中的文学分析 endpoint：fanyi-extension 仍在调用。
- `localApiRoutes.ts` 的 literaryAnalysis Prompt preview：需要在新工作流接管对应调试/预览能力后才能移除。

这些模块不是单纯重复的 prompt 文件；其中包含旧阅读器目前仍依赖的跨章合并与稳定化行为。

## 4. 建议迁移路径

### M0 — 收敛 legacy 调用路径（下一步）

- 删除当前 App.vue 已不可达的 `useDocumentTranslation` 文学分析分支，或将其明确隔离为 legacy adapter；先用静态调用检查证明没有 UI 入口。
- 将旧 composable 中的分析调用测试改为验证 legacy path 不会从当前 App 被触发；不要继续维护一个与 Project Workspace 平行的文学分析工作流。
- 继续保留服务端 endpoint 一个短兼容窗口，先加弃用标识/调用观测；若需要兼容旧扩展版本，返回明确的 deprecated 响应，而不是继续执行旧模型分析。
- IndexedDB 继续只服务 non-Local-Agent compatibility path，不迁移到 Project Agent，也不增加无关 schema version 改造。

### M1 — 决定服务端兼容边界

- 核查所有仓库与已发布扩展版本对旧 endpoint 的兼容承诺；当前 main 的 App.vue 没有调用它，但旧版本可能仍会调用。
- 若需兼容，保留短期 410/deprecated stub 和迁移说明；若无兼容承诺且调用观测为零，直接删除 endpoint 与 manifest 条目。
- 删除旧 endpoint 前，明确 voiceAnchors、relationshipVoiceRules 等数据并不需要从 IndexedDB 自动导入 Project Agent；它们在当前新流程中的权威写入位置应继续是 LiteraryMemory revision 或新增专门结构。

### M2 — 移除旧分析实现

- 删除 `runLiteraryAnalysis`、`stabilizeVoiceAnalysis`、旧分析专用 schema/prompt 和仅服务它们的测试。
- 保留 Project Agent 的 Context Graph / LiteraryMemory 实现，不复制旧合并算法到新流程。
- 旧 endpoint 如需兼容，仅保留无模型调用的 deprecated stub；Prompt preview 移除 literaryAnalysis 项，但保留仍在用的 Reviewer / Chinese Editorial preview。

### M3 — 完成兼容退场

- 若保留了 deprecated stub，先观察旧客户端调用量并确认没有仍受支持的调用方。
- 历史 non-Local-Agent IndexedDB 快照保持原状；不自动转换为 Project Agent 项目，也不清除用户历史数据。
- 确认 Prompt preview / 调试 UI 不再引用 literaryAnalysis 项。

### M4 — 删除兼容层

只有以下条件全部满足后才删除 deprecated stub：
- 当前 main 的 App.vue / fanyi-extension 已无旧 endpoint 调用。
- 已发布版本兼容承诺已核查，或调用观测在约定窗口内为零。
- Prompt preview / 调试 UI 不再读取 literaryAnalysis 项。
- 删除后服务端 typecheck、API manifest、单测和完整 CI 通过。

## 5. 本轮结论与下一步

**当前不批准直接删除旧模块，也不建议现在把旧阅读器切到 Project Agent。**

已确认的首要缺口是旧代码的兼容边界，而不是当前 Workspace 缺少记忆迁移：

1. 当前 App.vue 已绕过旧 endpoint，但 composable 与单测仍保留 legacy 调用路径。
2. 旧服务端 endpoint 是否需要兼容已发布的旧扩展版本，需要明确版本支持政策或调用观测。
3. voiceAnchors / relationshipVoiceRules 的字段映射仍不可直接扁平化；若将来需要导入旧数据，必须保留原语义。
4. 历史 IndexedDB 属于 non-Local-Agent compatibility path，不是当前 Project Agent 数据源。

下一步先实施 M0：隔离/移除当前不可达的 composable 分支并更新测试；暂时不删除服务端 endpoint，待兼容边界确认后再退场。不要为此改动当前 Project Agent 翻译质量行为。
