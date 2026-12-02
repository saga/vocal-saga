# LOCAL-AGENT-LITERARY-PIPELINE-ACTION-PLAN-2026-12-01

- 日期：2026-12-01
- 范围：`vocal-saga/local-agent-service` 小说文学翻译链路
- 依据：
  - `LOCAL-AGENT-LITERARY-PIPELINE-ANALYSIS-2026-12-01.md`
  - `LOCAL-AGENT-LITERARY-PIPELINE-REVIEW-2026-12-01.md`
  - `LOCAL-AGENT-LITERARY-PIPELINE-REVISED-ANALYSIS-2026-12-01.md`
  - `LOCAL-AGENT-LITERARY-PIPELINE-REVISED-ANALYSIS-REVIEW-2026-12-01.md`
  - 最新已合并 PR #47：Tighten task-specific Structured Output schemas
  - 前序相关 PR：#45（审校拆分）、#46（审校批次与采纳策略）

## 1. 总体决策

本轮目标不是重写翻译系统，也不是简单减少模型调用，而是修复已经确认的质量损耗和实现不一致，保留小说翻译真正需要的能力。

必须遵守：
1. **初译 Thinking 保持 enabled / low**。不得按修订分析中曾提出的方案改成 disabled；任何变更必须先有同一模型、同一批文本的对照证据和明确决策。
2. 保留 Context Graph、原作风格资料、中文 Editorial Profile、动态 context_delta、专名一致性、断点续传、审校覆盖跟踪和可追溯修复 Run。
3. 默认 medium 合并为一次完整双语文学审校，不得牺牲准确性、中文自然度、人物声音和文学节奏。
4. 先验证真实代码和运行数据，再改架构；不把单次运行数据或报告中的推断直接当作已证实的系统事实。
5. 每项修改都要有针对性回归测试；不能以“代码已提交”代替验收。

## 2. PR #47 状态与遗留事项

PR #47 已合并到 main（merge commit：`ccca4a5`）。它主要完成：
- 对 Workbuddy SDK、Workbuddy text-JSON fallback、OpenCode 等结构化 Agent 响应增加 AJV 校验；
- 将审校输出 schema 拆分为 accuracy、style、combined、Chinese-only 等任务类型；
- 补全 Context Graph / literary analysis 的嵌套结构；
- 对文学实体和关系声明增加当前输入片段的来源证据核验；
- 加强 translation 与 Context Graph schema，并扩展 `check:structured`。

PR #47 **不等于文学翻译管线问题已经解决**。其范围没有完成 medium 调用合并、专名保护重构、Context Graph 事实级时间边界、accepted 中文前文注入等事项。

还需补充核对：
- CI 与本地 `check:structured` 是否通过；Workbuddy live compatibility smoke test 是否实际执行。PR 描述将 live smoke test 标为 opt-in，不能把 schema 静态测试等同于真实模型兼容性验证。
- 新 schema 的必填字段、数组约束、长度上限是否与真实模型输出和合法空结果兼容；AJV 校验失败后的错误分类、重试/降级路径是否明确。
- `additionalProperties: false`、`minItems`、枚举和最大长度等约束，是否被各 Provider 的 Structured Output 实现一致支持；不能只验证 AJV 自身接受 schema。
- schema 校验通过不代表语义完整：必须继续校验 reviewedIds、missingIds、动态 segment IDs、证据引用和每段覆盖情况。
- PR #47 的 Cloudflare Preview 评论出现构建失败记录。需区分部署构建失败与 GitHub Actions / 单元测试结果，定位是否为本次变更引起；不能忽略，也不能未经日志核对就认定核心测试失败。

## 3. Action Plan

### P0 — 核心质量与正确性问题

状态说明：P0.1（medium 合并审校）、P0.5（自适应审校窗口）为当前 main 已有实现并经回归覆盖；P0.2 已通过 PR #48 修改、测试并合并。P0.3 已通过 PR #49 与 PR #52 完成并合并：节点/边先按早期证据判断可见性，人物 role/traits/voice、实体 kind/significance、关系 kind/description/voiceRule 再按各自属性证据独立判断；分析与工作流版本已升级，要求旧图谱重新分析。P0.4 已通过 PR #50 补齐调用账本回归测试并合并。P1.1 已通过 PR #51 合并：前文只注入 source revision/hash 匹配的最新 accepted 中文译文，并限制每段 1,200 字符；该译文仅作为文学模式连续性参考。

- [x] **P0.1 medium 审校合并为一次完整双语文学审校**（已在当前 main 实现并验证）
  - 核对当前 main 的实际调用路径、任务 Prompt 和 Schema。
  - 将表达/风格与双语准确性重复覆盖的工作合并，统一检查误译、漏译、增译、指代、语序、翻译腔、人物声音、叙述视角和文学节奏。
  - 保留逐段 reviewedIds / missingIds、findings、修订译文及失败状态；不得把结构化响应存在误判为所有段落已审。
  - 验收：默认 medium 每个 review chunk 的计划/实际调用数符合设计；失败和缺失段不会被自动采纳；回归样本证明准确性与文学性覆盖没有下降。

- [x] **P0.2 专名保护改为语义约束，不再机械要求 marker 次数相等**（PR #48 已合并；自然省略与额外重复均有回归测试）
  - 保留用户确认/项目确认规范译名的强约束。
  - 允许中文自然省略、零主语、代词、简称等正常表达；原文出现次数不等于译文必须出现次数。
  - 审校阶段必须能看到规范译名映射或等价明文信息，不能只面对不可理解的占位符。
  - 重点核查 marker 丢失、重复、错配、重排、跨段替换、中文空格和标点恢复。
  - 验收：同一人物重复出现时可自然省略；错误译名和规范译名漂移仍能被拦截；不会因合理省略触发整段无意义重译。

- [x] **P0.3 Context Graph 实施事实/属性/关系级时间边界**（PR #49、#52 已合并；PR #52 `5dff4a5`）
  - 不得用整个节点的 MAX(evidence ordinal) 决定节点是否可见，也不能简单改成 MIN。
  - 每条事实、属性、别名、人物声音规则和关系分别保留证据及首次可见位置。
  - 节点早期出现但后期才揭示的身份/关系，必须只在后续章节可见。
  - 检查 chapter summary、自由文本描述、voice rules 等旁路是否泄漏未来信息。
  - 恢复对翻译有用的 role、traits、significance、voice 和真实关系谓词，但必须受各自证据边界约束。
  - 验收：覆盖身份反转、晚揭示亲属关系、晚出现别名、多证据部分早于边界、关系撤销、摘要未来信息泄漏等测试。
  - PR #49（`630648a`）修复同一节点/边同时具有早期和未来证据时，未来证据导致整项被排除的问题。
  - PR #52（`5dff4a5`）新增 attributeEvidence：人物 role/traits/voice、实体 kind/significance、关系 kind/description/voiceRule 分别绑定原文引用；持久化时核验引用与字段值，投影时再次核验引用存在且 ordinal 早于当前批次。没有独立证据的字段继续隐藏。
  - Context Graph analysis/workflow 版本升级到 v11/v3，旧版全书分析不会被当作新契约结果复用；需要按新版本重新分析。新增回归覆盖早期属性可恢复、未来属性不泄漏。

- [x] **P0.4 调用计划与真实执行观测一致**（现有调用账本补充回归测试；PR #50 已合并）
  - 分别记录 planned calls、actual calls、retry、fallback、cancelled calls；不要用硬编码的 reviewModelCallsPerBatch 代替真实事件。
  - 按 Run / batch / task / provider / model 记录耗时、输入输出 Token、reasoning Token、cached Token（Provider 提供时）、超时及错误。
  - 验收：plan.ready 仅表达计划；Run 完成后可从事件还原真实调用数，重试不会被隐藏或重复计数。

- [x] **P0.5 审校窗口自适应，不直接把固定段数调大**（已有实现与回归测试）
  - 以原文+译文字符/Token、上下文长度、预期结构化输出、对话连续性、Provider 限制和历史耗时决定 chunk。
  - 长段落保持完整；必要时单段独立处理；任何拆分都保留 segment ID 与完整覆盖追踪。
  - 用真实小说样本对比多个窗口，记录完整率、截断率、超时率、重试率、质量差异和总耗时。
  - 验收：无静默漏审；输出截断和超时可检测；窗口调整不能以质量下降换取速度。

- [ ] **P0.6 核对 PR #47 Structured Output 的运行时兼容性**
  - 已完成静态验证接入：PR #53（`08e48b3`）增加 `check:structured -- --validate-only`，CI 会对文档初译、审校、文学分析、Context Graph 全量及分阶段 Schema 执行 AJV 编译；Local Agent Service tests、typecheck、离线 Schema 检查和仓库 CI 均通过。
  - PR #47 的 Cloudflare `Workers Builds: ss` check 确认失败（build ID `6679c39e-3946-4e81-853c-4e9893b8c2ca`），但 PR #47 文件变更仅涉及 `local-agent-service`，没有修改 Worker 源码或 Worker 配置；同一提交的 GitHub tests / validate 均成功。现有 Check 输出只有 build ID，没有构建日志，因此可判断它不是本次 Structured Output 代码直接改动 Worker 的结果，但尚不能从 Cloudflare 构建日志确认部署环境根因。
  - 已准备真实 Provider smoke test 命令：Workbuddy 先运行 npm run check:codebuddy 核对 SDK/CLI/会话池，再运行 npm run check:structured -- workbuddy:<model>（不带 --validate-only，覆盖初译、审校、Context Graph、池化会话）；OpenCode 运行 npm run check:structured -- opencode:<model>。--validate-only 仅是静态 Schema 编译，不算 Provider smoke test。
  - **仍未完成**：当前执行环境没有本机 Local Agent 服务、Provider 凭据和可用模型会话，尚未执行上述真实 smoke test，因此不能宣称 SDK / text-JSON fallback / 池化会话的 Provider 兼容性已验证。
  - 跑完整 `check:structured`、Local Agent Service tests、TypeScript typecheck 和仓库 CI。
  - 使用已配置的 Workbuddy 模型执行 opt-in live smoke test；覆盖 SDK、text-JSON fallback、OpenCode 实际路径。
  - 检查 AJV schema 对合法空值/可选 context_delta/动态 IDs/较长译文/多实体关系的兼容性。
  - 对 schema-invalid、semantic-incomplete、provider-rejected 分别定义处理，不要一律重试整批。
  - 验收：静态 schema、真实模型响应、AJV 校验、业务完整性校验均通过；记录尚未覆盖的 Provider。

### P1 — 上下文连续性、调度与修复效率

- [x] **P1.1 为相邻前文补充已采纳中文译文**（PR #51 已合并，merge commit：`668ac03`）
  - 只注入 accepted 且 source revision/hash 与当前源文一致的译文。
  - 排除 provisional、待审、已拒绝、已被人工修改替换的旧版本。
  - 只作为上下文，不增加当前待翻译 segment，不生成新的输出 ID。
  - 设置长度上限并测试跨批人物称谓、叙述人称和语气连续性。

- [ ] **P1.2 精简 TranslationBrief / VoiceContext 重复字段**
  - 第一阶段已通过 PR #54（`ac7d003`）合并：新增根目录 `LOCAL-AGENT-LITERARY-CONTEXT-DATA-DICTIONARY-2026-12-01.md`；TranslationBrief 中 Context Graph 成为原作 Style Guide 正文和章节摘要的唯一投影位置，VoiceContext 不再重复序列化这两部分。人物声音、中文 Editorial Profile、声音锚点、关系声音规则、译例，以及 LiteraryMemory 的实体/关系仍保留。
  - 字段差异矩阵已补入 `LOCAL-AGENT-LITERARY-CONTEXT-DATA-DICTIONARY-2026-12-01.md`：区分原作事实、目标语人物声音、关系事实、关系表达规则、规范译名状态及用户确认来源。
  - 字段矩阵与字符数对照已完成：固定测试样本的完整 Prompt 从 3,580 字符降至 3,153 字符，减少 427 字符（约 11.9%）；测试输出 `[context-dedup-size]` 可在 CI 日志中核对。PR #54 的 Local Agent Service tests、typecheck、离线 Schema 检查、API manifest、book-scan benchmark，以及仓库 fiction quality regression fixtures 均通过。
  - 已准备 npm run benchmark:translation-brief-ab -- --project-id <id> --before-run <runId> --after-run <runId>：从两次真实 Run 读取候选译文、Brief 快照和 Token 事件，生成盲评包、两份评分 CSV、独立保密映射和字符/Token 指标。脚本强制同一 source revision、segment ID/批次边界、provider/model、Prompt revision、LiteraryMemory revision 和审校设置，只允许 TranslationBrief fingerprint 发生变化。
  - **尚未完成**：需要在同一固定长篇小说语料上执行精简前/后的真实 Run，并完成人工双盲评分；当前没有可用的本机项目数据库和模型会话，不能仅凭字符数下降标记完成。
  - 先建立字段级数据字典，区分原作事实、人物关系、原作风格、目标语表达偏好、局部上下文和用户约束。
  - 对 styleGuide、chapterSummaries、entities、relationships、constraints 等重复注入项确定唯一归属。
  - 不得把互补信息误删；Chinese Editorial Profile 不等同于原作 Style Guide，应保留其目标语侧职责。
  - 验收：对同一批次记录精简前后 Prompt 内容与 Token，同时用固定回归语料比较翻译质量。

- [x] **P1.3 优化 Name Dependency Barrier**（既有实现核验 + PR #55 回归覆盖，merge commit：`7bca775`）
  - 用户确认/项目确认译名直接复用。
  - 首次出现未确认名称可形成 provisional decision，但必须明确标记，不得冒充 confirmed。
  - 后续审校确认后再升级；发生冲突时可追踪依赖批次并执行定点修复。
  - 减少无候选批次的 barrier 等待，但不取消必要的一致性约束。
  - PR #55 新增集成回归：首批出现 Tennent 时，首批与无关批次仍可并发，后续再次出现 Tennent 的批次进入下一波；普通/unknown kind 不触发全局屏障。已有代码同时验证首用候选必须在审校后的候选译文中仍存在，用户确认快照优先于 provisional；Run 结束后只回校非用户确认记忆，不改写已采纳正文。

- [x] **P1.4 Quality Repair Run 复用父 Run 快照**（PR #56 已合并，merge commit：`75db1e4`）
  - 现状核查：`createQualityRepairRun` 只传 `parentRunId`；`createRun` 会重新锁定当前 Prompt / LiteraryMemory revision，并未复用父 Run 的 TranslationBrief 快照。已有保护覆盖 source revision、accepted translation snapshot、父 Run 范围和人工采纳不覆盖新手工修改；但“父 Run 快照复用”仍未实现。
  - PR #56 已完成：修复 Run 显式继承父 Run 的 Prompt revision、LiteraryMemory revision（包括显式 null）及 run fingerprint；父 Run 的 TranslationBrief 快照进入子 Run 上下文。
  - 修复片段按父 Brief 批次边界重新分组；当前自适应批次即使变化，也不会跨父快照混批。匹配的批次复用原 Brief 并写入 `translation-brief.inherited` 事件；未覆盖片段明确记录 fallback，再用父 Run 锁定的 Prompt/Memory 和同一 source revision 重建。
  - PR #62（`ce3e1b0`）进一步限制只加载与修复 Run 的 segment IDs 相交的父 Brief，避免单段修复把父 Run 全书所有 Brief JSON 一次性载入内存；回归测试覆盖两个父批次、单段返工只继承相关快照。
  - 回归测试覆盖父 Run 建立后修改当前 Prompt 与 LiteraryMemory，修复 Run 仍使用父版本并读到原 Brief；Local Agent Service tests、typecheck、离线 Schema、API manifest、book-scan benchmark、完整 CI 和 fiction quality regression fixtures 均通过。
  - 保留独立修复 Run、父子关联、来源版本、source hash、修复前后译文、findings 和应用状态。
  - 复用父 Run 已验证的 Context Graph / glossary / brief 快照，只重跑受影响片段及必要邻近上下文。
  - 防止旧结果覆盖用户在父 Run 之后的人工修改。
  - 修复 findings.status / applicationStatus 与真实应用结果不一致的问题。
  - 验收：单段修复不重复全书分析；失败可恢复；审计记录能解释每个状态转换。

- [x] **P1.5 优化 Chinese Editorial Profile 更新**（PR #57、#59、#60 已合并；#60 merge commit：`b02145f`）
  - 保留目标语言侧表达画像。
  - 仅在 accepted 样本达到增量阈值、样本指纹变化或用户明确要求时更新。
  - 小范围质量修复不重复触发全书 Profile 分析；Profile 更新不阻塞翻译采纳。
  - 用户明确修改的 Profile 优先级高于模型自动归纳；PR #60 进一步让同一 source revision 下的 user-confirmed / user-modified / rejected 档案在模型调用前直接跳过，并记录原因，避免先花模型调用再在采纳阶段丢弃。
  - PR #57 增加增量门禁：新选入样本不足 8 条时延后模型重分析；已有样本译文被修改或已采纳语料减少时立即重分析；达到 8 条增量后再刷新。记录 acceptedSegmentCount 与逐样本指纹；旧版 Profile 缺少指纹时沿用原安全更新路径。用户管理的 Profile 不受自动刷新覆盖。新增回归覆盖小增量、样本改写、阈值达到及旧版/用户管理 Profile。
  - 后续核查发现 LiteraryMemory sanitizer 未保留新增的 acceptedSegmentCount / sampleSegmentFingerprints，导致元数据落盘后会被丢弃。PR #59 已修复并合并，新增回归确认元数据经过 sanitizer 后仍然保留。

- [x] **P1.6 核查 strong 中文审校的职责边界**（PR #58 已合并，merge commit：`9d3fa84`）
  - 对 chineseEditorial、styleReview(voice) 和 accuracyReview 的 Prompt、输入、Schema、findings 做职责矩阵。
  - 只有确认职责重叠且回归测试证明无质量损失后，才合并调用。
  - 双语准确性终审不能被中文单语编辑替代；不得为追求调用数而删掉独有检查。
  - PR #58 新增 `LOCAL-AGENT-LITERARY-REVIEW-RESPONSIBILITY-MATRIX-2026-12-01.md`：明确 deterministic、Chinese-only editing、bilingual voice、accuracy final 和 medium combined 的输入、职责、禁止事项与采纳权；新增 Prompt 回归验证中文编辑不接触原文、voice 不做一般润色、accuracy 不接管文风。结论：strong 三阶段职责足够独立，暂不合并调用。

### P2 — 长期清理与成本优化

- [ ] **P2.1 context_delta 精简评估**
  - 现状核查：`translation.context-delta.parsed` 已记录实体候选、实体提及、关系、open questions、conflicts 的逐类 accepted/rejected 数量；`translation.context-delta.saved` 记录最终各类保留数量。
  - PR #61（`641d4cf`）增加候选/校验后 context_delta 的序列化字符数、UTF-8 字节数、字段级字符数和保留比例，并把最终体积写入 Run 事件；只增加观测，不删字段、不改变合并策略。
  - 已准备 npm run analyze:context-delta -- --project-id <id> --output <report.json>：只读本机 SQLite，分别统计模型候选、验证器接受/拒绝/低价值过滤、Run ledger 实际内容、后续 wave 与 Prompt 注入、Memory revision 留存及后续 Run 复用，并汇总输入/输出/缓存 Token。新增候选原始数及拒绝子类事件字段；unchanged 事件也记录沿用的 Memory revision，避免把未新增版本误判为未留存。
  - **尚未完成**：需用真实长篇多个 Run 运行脚本，检查字段分布、接受率、Memory revision 留存和后续批次实际注入率后，才能决定是否缩减字段；当前无法访问本机项目数据库。
  - 保留新术语、别名、实体、人物关系和状态变化等长篇小说必要增量。
  - 依据实际存储利用率、错误率和 Token 占用决定是否缩减字段，不预先退化为仅 new_terms。

- [ ] **P2.2 Prompt Cache 观测与排序优化**
  - 现状核查：Workbuddy usage 已解析并汇总 `cache_read_input_tokens` 与 `cache_creation_input_tokens`，且区分输入总量、缓存命中和缓存写入；`literaryPrompts.ts` 已按稳定前缀优先组织字段。
  - 第一阶段已通过 PR #63 合并（`27721a9`）：增加隐私安全的 Prompt 输入观测，记录 system prompt SHA-256 指纹、system prompt 字符数、user prompt 字符数与 UTF-8 字节数；不记录 Prompt 正文。Runner 的开始/完成日志共享 request ID，可与同次调用的 Provider cache read/write usage 对照。Local Agent Service 440 项测试、typecheck、离线 Schema 检查、API manifest 检查、synthetic bookScan benchmark 均通过。
  - PR #64 已合并（merge commit：`ea7a240`）：复用现有 `batch.prompt.ready` 事件，不另建日志流；按 Prompt builder 的真实字段顺序记录稳定书籍上下文指纹、字符数/UTF-8 字节数，并分别记录 TranslationBrief 动态元数据、前文片段、当前批次片段、规范译名 marker reminder、批次 ID 输出约束和模板长度。动态原文/译文正文不进入新增观测字段。
  - 新增回归验证：只改变批次原文/前文时稳定上下文指纹不变；动态片段长度独立变化；遥测字段不包含 Prompt 或源文内容。Local Agent Service 测试、typecheck、离线 Schema、API manifest 和仓库完整 validate 均通过。
  - **仍未完成**：这些是结构体积/指纹，不是 Provider 实际缓存键；尚未收集真实 Run 样本分析稳定上下文指纹与 cache read/write Token 的关系，也未验证不同批次/模型/缓存 TTL 下的命中差异。Cloudflare `Workers Builds: ss` 检查失败，但本 PR 未改 Worker 源码或配置，且检查未提供可诊断构建日志；不能归因于本次改动。
  - 后续收集多个真实文学 Run 的 `batch.prompt.ready` 与 `model.usage` 事件，按 requestId / model / cacheRetention 分组，比较稳定上下文指纹、动态段体积和 cache read/write Token；证据充分前不调整字段排序或删减上下文。

- [ ] **P2.3 bookScan 索引和存储优化**
  - 现状核查：bookScan 已使用 worker_threads，并有 deterministic synthetic benchmark。仓库另有真实小说来源的回归 fixture `tests/fixtures/alice-adventures-real-novel.json`，但仅 22 段、1,119 个源文字符、覆盖 5 章，适合功能/边界回归，不足以代表长篇索引负载；其中译文示例是人工控制样例，不是模型 Run 数据。
  - 已准备 npm run prepare:book-scan-corpus 下载 Gutenberg ebook 1342《Pride and Prejudice》，严格校验完整文本起止标记、从 Chapter I 开始抽取、保留章节路径与稳定 segment ID，输出 JSONL 和来源/数据 SHA-256 元数据；不把整本小说提交进仓库。随后运行 npm run benchmark:book-scan:real，测量串行/worker 耗时中位数、RSS、索引结果等价性及特征规模。
  - **尚未完成**：本次执行环境无法成功下载 Gutenberg 原文，因此没有生成真实语料或性能数据；该 benchmark 当前只测 bookScan 扫描时间与 worker 开销，不等同于 Context Graph 模型分析、SQLite 导入/查询、存储体积或跨 Run 复用率。
  - 测量索引构建时间、SQLite 查询、存储体积和复用率后再优化。
  - 不为了减少预处理调用而删除对人物/关系/风格有实际贡献的分析。

- [ ] **P2.4 清理遗留 literaryAnalysis / literaryVoiceStabilize**
  - 现状核查：`longTaskRoutes.ts` 仍注册 `POST /api/translate/document/literary/analyze` 并调用 `runLiteraryAnalysis`；`literaryAnalysis.ts` 仍调用 `stabilizeVoiceAnalysis`；`localApiRoutes.ts` 仍输出 literaryAnalysis Prompt preview。
  - 在 `fanyi-extension` 中找到旧 composable 函数和直接调用它的单测，但进一步核对 `App.vue` 后确认：当前 UI 的 Local Agent 模式走 Project Workspace；非 Local Agent 模式下 `useDocumentTranslation.run()` 会拒绝文学模式。因此旧 endpoint 当前没有 main 分支 UI 的可达文学翻译调用路径，测试直接调用 composable 不代表生产调用。
  - 服务端仍注册旧 endpoint，旧扩展版本是否仍会调用尚未通过发布版本/运行日志核实；因此先隔离当前仓库中的不可达调用分支，再决定 endpoint 是保留 deprecated stub 还是删除。不能把“当前 UI 不调用”扩大成“所有已发布客户端都不调用”。
  - 已完成迁移差异分析文档：`LOCAL-AGENT-LITERARY-MEMORY-MIGRATION-ANALYSIS-2026-12-02.md`。逐项比较 entities / relationships / styleGuide / chapterSummaries / characterVoices / relationshipVoiceRules / voiceAnchors / recentExamples / rejectedItems / openQuestions / Chinese Editorial Profile；确认 voiceAnchors 与结构化 relationshipVoiceRules 暂无一等图谱等价项，且阅读器 IndexedDB 快照与 Project Agent source revision 生命周期不同。
  - 进一步核查发现：当前 `fanyi-extension/src/entrypoints/document/App.vue` 在 `documentUseLocalAgent=true` 时始终走 Project Workspace；关闭 Local Agent 时，`useDocumentTranslation.run()` 又会拒绝 `literaryMode=true`。因此旧 endpoint 在当前 App UI 没有可达的文学翻译调用路径，只有 composable 内遗留代码与直接调用它的旧单测仍引用该 API。
  - `sessionStore.ts` 明确限定 IndexedDB 为 non-Local-Agent compatibility path；Local Agent Workspace 的原文、译文、LiteraryMemory、Context Graph 和 reader-session pointer 由服务端拥有。之前拟定的“迁移 Local Agent LiteraryBookMemory IndexedDB 快照”不是当前架构所需工作，已从方案中移除。
  - 修订后的迁移方案分 M0–M4：先隔离/移除 composable 中不可达的旧文学分析分支和更新测试；再核查已发布旧扩展版本兼容承诺，决定旧 endpoint 是保留 deprecated stub 还是删除；最后移除旧分析模块和 preview。voiceAnchors / relationshipVoiceRules 的字段语义差异仍须记录，不能扁平化。
  - 已完成扩展端不可达分支清理：fanyi-extension PR #25（merge commit d103dc2）删除全书/逐章旧分析函数、Run 前预分析和 worker 重复调用，移除专属旧测试，保留独立 Reviewer、LiteraryMemory 和旧快照空字段兼容；Push/PR CI 均通过（TypeScript、测试、Chrome/Firefox builds）。
  - 服务端 `request_history` 已记录旧 endpoint 的成功/失败调用、时间、provider/model、耗时；默认最多保留最近 500 条。已增加 `npm run audit:legacy-literary-endpoint` 只读审计工具，只读取请求元数据并标出记录窗口是否已达上限，不读取请求/响应正文。该表是单机数据，不是全设备 telemetry，也不包含可靠扩展版本号。
  - **仍未完成**：需在实际使用 Local Agent 的设备上运行审计并结合扩展支持窗口/发布版本核查；目前未取得任何设备的真实调用统计。longTaskRoutes.ts 旧 API、literaryAnalysis / literaryVoiceStabilize 模块和 Prompt preview 暂不删除，待确认旧版客户端调用量及停用窗口后再执行。
  - 未完成客户端迁移、旧会话数据兼容和端到端回归前，不做破坏性清理。

## 4. 建议实施顺序与依赖

1. P0.1 与 P0.5 已在当前 main 核对为已有实现，并有对应 schema / policy 回归覆盖。
2. P0.2 专名保护重构单独实施，避免与其他重构混在一起。
3. P0.3 事实/属性/关系级时间边界已通过 PR #49、#52 合并；升级后的 Context Graph 需要重新分析旧项目。
4. P0.4 调用观测已完成；P0.6 已完成离线 Schema 编译 CI，剩余实际 Workbuddy Provider smoke test。
5. 再实施 P1.1–P1.6；先数据快照与版本一致性，再调度优化。
6. 最后实施 P2；只有运行数据证明有收益才做进一步简化。

## 5. 全局回归语料与验收指标

建立固定、可重复的小说回归样本，至少包含：
- 多人物连续对白、说话人切换、代词与零主语；
- 同一人名高频重复、昵称/简称、用户指定规范译名；
- 身份反转、晚揭示亲属关系、别名后置出现；
- 长段叙述、嵌套从句、文学修辞、潜台词；
- 跨批次称谓、人物声音、叙述视角和节奏连续性；
- 已采纳中文前文、人工改写版本与 source revision 变化；
- 审校超时、部分失败、缺失 ID、输出截断、重试和修复 Run 恢复。

每轮改造都比较：
- 准确性：误译、漏译、增译、指代错误；
- 文学性：中文自然度、人物声音、叙述节奏、翻译腔；
- 一致性：专名、称谓、关系和跨批衔接；
- 完整性：review coverage、missing IDs、schema failures；
- 效率：真实调用数、重试数、各阶段耗时、Token 与缓存；
- 可恢复性：中断恢复、部分失败、人工修改保护和审计状态。

质量指标不得只用“调用次数下降”或“Token 下降”代表成功。核心门槛是准确性、文学性和一致性不退化，且完整性与可恢复性保持。

## 6. 暂不采纳的做法

- 不关闭初译 Thinking；当前基线为 enabled / low。
- 不删除 Context Graph 或把人物关系简化成无语义关联。
- 不删除 Chinese Editorial Profile。
- 不取消双语准确性审校。
- 不取消规范译名保护或首次名称决策约束。
- 不把所有审校固定扩大为某个段落数。
- 不将所有失败都通过整批重试解决。
- 不清理遗留分析 API，除非调用方和数据迁移已核实。

## 7. 完成定义

只有同时满足以下条件，相关 Action 才能标记完成：
1. 代码实现已合并到 main。
2. 针对性单元/集成回归测试通过。
3. Local Agent Service typecheck 与必要的仓库 CI 通过。
4. 对需要模型参与的路径，完成真实 Provider smoke test 或明确记录未执行及原因。
5. 运行日志能验证调用数、审校覆盖、失败恢复和关键质量行为。
6. 更新相关架构文档，保证文档描述与实际代码一致。

本计划是待执行清单，不表示 P0/P1/P2 已经实施。
