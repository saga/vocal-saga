# Literary Translation Context Data Dictionary

- 日期：2026-12-01
- 范围：`local-agent-service` 的 TranslationBrief、Context Graph 与 VoiceContext
- 状态：P1.2 第一阶段（字段归属审计）；不代表所有重复项均已删除

## 1. 投影原则

TranslationBrief 是一次 Run / batch 的有界快照，不是把 LiteraryMemory、Context Graph 和所有前文资料简单拼在一起。每个事实应有一个主要投影归属；来源不同、确认状态不同或用途不同的资料不能仅因字段名称相似就合并。

## 2. 字段归属

| 数据 | 当前来源 | 主要职责 | 时间边界 / 保护 | 处理决定 |
|---|---|---|---|---|
| `glossary` | 项目提示词中的 document_terms | 用户配置的术语与固定译法 | 只保留当前批次或此前已出现的源词；别名也要通过边界 | 保留；不与模型候选映射合并 |
| `contextGraph.nameMappings` | Context Graph 节点、Run 名称决议、此前已采纳译文 | 规范专名映射与当前批次可用的强/弱映射 | 名称可见、证据边界、目标语言和已采纳译文门槛 | 保留；与 glossary 来源不同 |
| `contextGraph.characters / entities` | Context Graph 节点 | 原作人物/实体事实及独立属性证据 | 节点先可见；role、traits、voice、kind、significance 再逐属性校验 | 保留 |
| `contextGraph.relationships` | Context Graph edges | 原作关系及其 kind/description/voiceRule | 两端节点可见；关系和每项属性各自有早期证据 | 保留 |
| `contextGraph.styleGuide` | Context Graph 文风分析，可能被用户确认/编辑覆盖 | 原作叙述风格、语域、节奏、对白与措辞基线 | 只约束文风，不提供剧情事实 | 作为 TranslationBrief 的唯一文风正文投影 |
| `contextGraph.chapterSummaries` | Context Graph 章节摘要与当前章前缀 | 当前章节之前的剧情连续性 | 只取已完成的前章摘要与当前章前缀，不包含当前批次之后内容 | 作为 TranslationBrief 的唯一章节摘要正文投影 |
| `voiceContext.characterVoices` | LiteraryMemory 人物声音画像 | 人物在目标语言中的可观察声音、voiceCore、contrastRules | 人物命中或已验证对白参与者；证据和启用状态过滤 | 保留；与 Context Graph 人物属性互补，不直接删除 |
| `voiceContext.relationshipVoiceRules` | LiteraryMemory | 两个角色之间的称谓、语域和说话方式规则 | 双方画像可见，全部证据早于当前批次 | 保留；不是普通剧情关系的重复副本 |
| `voiceContext.voiceAnchors / dialogueParticipants` | LiteraryMemory | 已批准的说话人/听话人归属与对白连续性 | 锚点必须关联可见前文原文；不允许无证据猜说话人 | 保留 |
| `voiceContext.entities / relationships` | LiteraryMemory | 已采纳译名、目标译名置信度、模型默认/用户确认状态及持续性关系提示 | 过滤拒绝项、时间证据与当前名称相关性 | 保留；与 Context Graph 的来源、状态和字段形状不同，后续再评估融合 |
| `voiceContext.chineseEditorialProfile` | LiteraryMemory | 目标语言中文表达偏好 | 用户/模型画像状态控制；不得提供原作剧情事实 | 保留；与原作 Style Guide 明确分工 |
| `voiceContext.recentExamples` | 同一 source revision 的 accepted translation_results | 已采纳中文译例，供表达方式参考 | source hash 匹配、早于当前批次、相关性排序与字符预算 | 保留；前文片段已排除，避免与 precedingSegments 重复 |
| `precedingSegments` | 当前 Run 锁定版本的 source_segments；可附最新 accepted 中文译文 | 相邻段落的代词、对白轮次和中文衔接 | 只取配置窗口；accepted 翻译必须 source hash 匹配；每段 1,200 字符 | 保留；不是当前翻译目标 |
| `translationBrief` metadata | TranslationBrief 自身 | 版本、hash、revision、预算与知识边界追踪 | 不承载重复正文 | 保留 |

## 3. 相似字段的差异矩阵

| 维度 | Context Graph | VoiceContext / LiteraryMemory | 是否重复 | 冲突处理原则 |
|---|---|---|---|---|
| 人物身份 | `characters[].role`、`traits`、`voice`；每个字段有 attributeEvidence | `characterVoices[].role`、`traits`、`voiceCore`、`contrastRules`、状态与画像证据 | 有局部重叠，但不是同一记录 | Graph 是原文事实观察；VoiceContext 是目标语人物声音画像及可采纳状态。不得把 Graph 候选直接覆盖用户编辑的 Voice Profile |
| 人物别名 | 节点 `aliases`，按首次出现边界过滤 | Profile `aliases`，随画像证据/状态过滤 | 部分重叠 | 保留各自证据与画像身份；规范名称保护仍由 glossary/nameMappings 负责 |
| 实体类别与意义 | `entities[].kind/significance`，每项有独立证据 | `voiceContext.entities[].kind/targetConfidence/confirmationSource` | kind 可能重叠；其余不同 | Graph 解释原作实体是什么；Memory 表达译名状态、确认来源与目标置信度 |
| 实体译名 | `nameMappings` 结合 Graph 候选、Run 决议与已采纳译文 | `voiceContext.entities[].target` 及确认状态 | 表面重叠 | 只有用户确认/修改或满足独立佐证门槛的映射才能成为强保护；模型默认 target 仍是候选 |
| 普通关系 | `relationships[].kind/description`，两端节点和关系属性分别有时间证据 | `voiceContext.relationships[].subject/predicate/object`，有 reviewStatus / confirmationSource / confidence | 部分重叠 | Graph 表达原文关系；Memory 表达已采纳/用户确认的关系判断。不能仅按同一对端点合并 |
| 关系称谓/声音规则 | Graph 可提供有原文属性证据的 `voiceRule` | `relationshipVoiceRules` 记录 speaker/addressee、称谓、语域及证据片段 | 有主题相似但职责不同 | Graph voiceRule 是原文观察；Memory rule 是可用于目标语的关系表达指导，需保留用户确认状态 |
| 文风 | `contextGraph.styleGuide` | `voiceContext.styleGuide`（同一原作 Style Guide 的 Memory 镜像） | 是 | TranslationBrief 只序列化 Graph 的最终文风正文；VoiceContext 仅保留状态/来源元数据 |
| 章节摘要 | `contextGraph.chapterSummaries` | `voiceContext.chapterSummaries`（同一摘要的 Memory 镜像/旧投影） | 是 | TranslationBrief 只序列化 Graph 的时间受限摘要 |
| 中文表达偏好 | 无对应职责 | `chineseEditorialProfile` | 否 | 只保留在 VoiceContext；不能与原作 Style Guide 混为一谈 |

## 4. 已确认的重复项与处理

1. **Style Guide 正文重复**：Context Graph 已经通过 `applyStyleGuide` 选择最终文风基线；VoiceContext 中同一份 `styleGuide` 不应再序列化一遍。保留 VoiceContext 的 `styleGuideStatus` / `styleGuideOrigin` 元数据和 `chineseEditorialProfile`。
2. **Chapter summaries 重复**：TranslationBrief 已将 Context Graph 的章节摘要作为权威投影；VoiceContext 不再重复携带同一份摘要。
3. **不能按字段名直接删除的相似项**：Context Graph entities/relationships 与 VoiceContext entities/relationships，以及 Context Graph characters 与 VoiceContext characterVoices，来源、确认语义和使用目的不同。只有在逐字段比较、状态优先级明确、回归语料证明无损后，才考虑合并。
4. **不能合并的双语职责**：原作 Style Guide 解释原作的叙述风格；Chinese Editorial Profile 解释目标中文表达偏好。两者必须保留独立职责。

## 5. 下一步验收

- [x] 记录字段级数据归属与时间边界。
- [x] TranslationBrief 中 Style Guide 正文只保留在 Context Graph。
- [x] TranslationBrief 中章节摘要正文只保留在 Context Graph。
- [x] 对 Context Graph / VoiceContext 的人物、实体、关系做逐字段差异矩阵；明确用户确认、模型默认、证据强度和字段优先级。
- [ ] 用固定文学回归语料比较精简前后准确性、人物声音、中文自然度和跨批连续性。
- [x] 记录相同批次精简前后的 Prompt 字符数；固定回归样本从 3,580 字符降至 3,153 字符，减少 427 字符（约 11.9%）。Token 数尚未单独统计；不以 Token 下降单独作为成功标准。

## 6. 代码位置

- `src/documents/translationBrief.ts`
- `src/documents/briefTemporalMemory.ts`
- `src/documents/voiceContext.ts`
- `src/documents/contextGraphBundle.ts`
- `src/documents/translationPrompt.ts`
