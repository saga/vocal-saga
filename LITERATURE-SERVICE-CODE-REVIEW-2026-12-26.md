# Literature Service 代码审查与修复报告（2026-12-26）

审查对象：`literature-service/`（Node.js 22 + Express 5 + `node:sqlite` + `@tencent-ai/agent-sdk`）。
审查方式：源码逐模块审读 + 静态类型检查 + 契约校验 + 测试实测 + 最小复现脚本验证；本次已同步落地代码修复与回归测试（仅改 `literature-service/` 与本报告，未改扩展与 Cloudflare Worker 代码）。

---

## 一、验证基线与最终结果

| 校验项 | 审查前 | 修复后 |
|---|---|---|
| `npm run typecheck` | **失败**（`bookScan.ts:659` TS2322） | **通过**（0 错误） |
| `npm test` | 307/307 通过，但**写入真实 `~/.vocal-saga-local-agent`** | **311/311 通过**，全部写入独立临时目录 |
| `npm run check:api-contract` | 62 条路由通过 | 63 条路由通过（新增 `context-graph/cancel`），OpenAPI 55 paths 引用完整 |

---

## 二、测试污染真实数据目录事件（重要披露）

- **发现与实测**：14 个测试文件未隔离 `LOCAL_AGENT_DATA_DIR`，或先用静态 `import` 加载 `config.ts` 再设置 `process.env`（模块求值时已定死 `DATA_DIR`），导致 `getDocumentProjectStore()` 连到默认的 `~/.vocal-saga-local-agent`。
- **存量影响**：审查时读取真实 `documents/catalog.sqlite`，发现其中已累计 **2,560 行 `document_projects`（绝大多数为历次测试运行写入的假项目）** 及对应项目子目录。审查初期的基线测试（14:01）也向该目录写过一批测试项目。
- **本次处理边界**：
  - **代码侧已彻底止血**：新增 `tests/helpers/isolated-env.mjs` 预加载脚本（在加载任何 `src` 模块前强制注入独立临时 `LOCAL_AGENT_DATA_DIR`、`LOCAL_AGENT_DATABASE`、`LOCAL_AGENT_LOG_FILE`），并改到 `package.json` 的 `test` 脚本通过 `node --import` 预加载。实测修复后连续跑多轮全套测试，真实 `catalog.sqlite` 行数保持 **2,560** 不变。
  - **存量测试残留已清理（2026-12-26 15:56，经用户指令确认）**：将 2,560 行精确拆分为 **2,549 个测试残留**（36 个毫秒级连发测试批次、76 个测试标题）与 **11 本真实 EPUB 书籍**（保留清单含 King Rat、Shogun、Proust 两版、The Republic of Memory、pg1342、殺し屋の営業術 等，其中后者为当前活跃会话所在书籍）。先完整备份至 `~/.vocal-saga-test-cleanup-backup-20261226/`（2,549 个目录克隆 + catalog 快照）并逐项验证后，单事务从 `catalog.sqlite` 删除 2,549 行（复核恰剩 11 行），再用 `/usr/bin/trash` 分 255 批（每批 10 个）移入废纸篓并逐批核验原路径消失。完整清单备份于 `temp/test-residue-cleanup-manifest.json`；`local-agent.sqlite` 与 11 本真实书籍未做任何改动。

---

## 三、P0：数据安全与严重运行风险（均已修复）

### 1. 测试写入真实用户库（已修复）
- **原问题**：见第二节。
- **修复**：`tests/helpers/isolated-env.mjs` + `package.json` `test` 脚本预加载隔离。

### 2. CLI 直连 SQLite，启动即把服务器正在运行的 Run 判为失败（已修复）
- **原问题**：`cli.ts` 不走 HTTP，进程内 `getDocumentProjectStore().initialize()` 触发 `recoverInterruptedRuns()`，把没有终态事件的 `queued/running` Run 和 Context Graph 直接改成 `failed`（`projectStoreMemory.ts` 报错文案还主动引导用户跑 `npm run doc -- context-analyze`）；`recoverInterruptedRuns` 还无条件把所有 `running` 片段重置为 `pending`。`getContextGraphStatus` / 孤儿回收只看进程内 `activeAnalyses`，跨进程同样误杀。
- **修复**：新增跨进程执行租约（`runProcessOwnership.ts`）：
  - `translation_runs` 与 `context_graph_runs` 新增 `owner_pid`、`heartbeat_at` 列（含增量迁移）；
  - 执行期间写入本进程 PID，每 5s 心跳（30s 超时，`unref` 定时器不拖进程退出），结束/退出时释放；
  - 所有启动恢复、状态轮询收敛和孤儿回收遇到「`owner_pid` 是**另一个仍存活的本机进程**且心跳未超时」一律跳过；`run_segments` 只重置本次真正恢复的那个 Run；
  - Run 执行前在 `BEGIN IMMEDIATE` 内原子 `claimRunOwnership` 认领，已属他人或已进入终态/`awaiting_acceptance` 则直接放弃不改状态；`/resume` 在改 `queued` 前调用 `assertRunNotOwnedByOtherProcess`（冲突返回 409）。

### 3. Run 收尾与重启恢复顺序不一致、记忆合并口径分裂、`awaiting_acceptance` 永久死锁（已修复）
- **原问题**：
  - 前台先 `finishRun`、先自动采纳，最后才合并 context memory；进程若在采纳后、记忆合并前崩溃，Run 已是 `completed`，重启恢复只看 `awaiting_acceptance`，记忆增量永久丢失。
  - 重启恢复路径合并未经 `retainAcceptedEvidenceDeltas` 过滤的原始 delta（未采纳/未过审候选也能进长期记忆），且放在 `acceptCandidates` 之前合并。
  - 审校门禁未通过时 Run 永久停在 `awaiting_acceptance`，阻塞后续新建 Run、Context Graph 审阅与原文版本更新。
- **修复**：
  - 新建统一模块 `translationContextMemoryCommit.ts`（含 `retainAcceptedEvidenceDeltas` + `commitRunContextMemory`），前台收尾与重启恢复共用同一实现、同一已采纳证据过滤；
  - 顺序统一为：`finishRun` → 门禁判定（未通过自动采纳则转入 `partial`，候选保留可手动 `/accept` 或 `/resume`）→ `acceptCandidates` → 在同一 SQLite 写事务内合并记忆并置 `context_memory_committed = 1`；
  - `context_memory_committed` 新 Run 默认 0、历史迁移行默认 1（不追溯改老 Run）；重启时对 `completed/partial` 且标记为 0 的 Run 自动补做记忆合并；
  - 审校门未通过的恢复分支同样转为 `partial` 并写明原因，不再永久锁死工作区。

### 4. 取消只改数据库、不中断在飞模型流；Context Graph 无取消入口；HTTP 断开继续烧钱（已修复）
- **修复**：
  - `AbortSignal` 全链路贯通：`runner.ts` → `workbuddy.ts`（`queryWorkbuddyRaw` 监听 `abort`，立即 `query.interrupt()` 并让 Promise.race 拒绝）、`opencode.ts`（非 win32 `detached: true` 独立进程组，超时/取消杀整个进程组 SIGTERM→3s 后 SIGKILL）、初译/审校/分析调用层；
  - `translationRun.ts` 按 `runId` 维护 `runAbortControllers`，`POST /runs/:id/cancel` 在落库 `cancelled` 后立刻 `cancelProjectTranslationRun` 中断在飞模型请求；主动取消记录为 `model.call.cancelled`（不污染 Provider 失败/超时统计）；
  - 新增 `POST /api/documents/projects/:projectId/context-graph/cancel`（`cancelContextGraphAnalysis` + `api-route-manifest.json` + `openapi.json` 同步）：在同一事务置 `status='failed', phase='cancelled'` 并只写一次 `context-graph.failed`（`reason='user-cancelled'`），同时 abort 本进程 `analysisAbortControllers`；波次边界检查取消信号，`persistAnalysisGraph` 在写事务内二次校验 Run 仍处活动态，拒绝迟到结果覆盖图谱；
  - HTTP 客户端提前断开中断：新增 `middleware.ts` `createDisconnectAbortSignal(res)`（监听 `res` `close` 且检查 `!res.writableEnded`，避免请求体读完后的 `req` close 误触发），接入 `/v1/chat/completions`、`/analyze`、`/review` 和 `/api/agent/chat`。取消后模型流立即中断，OpenCode/媒体下载相关孤儿子进程问题中 OpenCode 部分已按进程组处理。

### 5. 进程异常与信号处理（已修复）
- **原问题**：`start.ts` 捕获 `uncaughtException` 后打日志继续运行（状态可能已损坏）；`SIGINT/SIGTERM` 直接 `process.exit(0)` 不关 SQLite。
- **修复**：`uncaughtException` 记录完整堆栈后 `process.exit(1)`（由下次启动的租约/检查点恢复任务）；`SIGINT/SIGTERM` 执行受控退出：`server.close()` + `closeAllConnections()`、关闭项目库与通用库连接（新增 `closeDocumentProjectStoreForShutdown` / `closeDatabaseForShutdown`）后 `process.exit(0)`；`server.ts` 每次调用创建独立 Express `app` 并返回 `server`，避免重复启动叠加中间件。

---

## 四、P1：已确认的逻辑与契约 Bug（均已修复）

| 编号 | 问题与影响 | 修复内容与测试 |
|---|---|---|
| 1 | **`parseJsonValue` 的 `jsonrepair` 兜底失效**（`json.ts`）：`containerItemCount` 只数带 `id` 的对象，非 `id` 结构（`characters`/`name` 数组、`findings` 等）即使修复成功计数也是 0，输给截断扫描出的内层残缺对象（实测返回单个内层对象而非修复后的数组）。 | 改为统计对象元素（识别 `translations/findings/results/characters/...` 列表或普通对象记 1，忽略散文残片）。实测 `name` 数组和 `segmentId` findings 截断均正确返回完整修复结果。 |
| 2 | **Reviewer 漏译修复被静默丢弃**（`literaryReviewRun.ts`）：漏译缺陷没有 `draftExcerpt`，`isMustFixRepairGrounded` 因 `!before` 必判 false，初译保留。 | 支持漏译证据规则：允许 `draftExcerpt` 为空，但要求 `sourceExcerpt` 规范化后在原文可定位（>=2 字符）且提供非空 `revisedExcerpt`（>=2 字符）逐字出现在修订译文里；通过后以 `automatic-bilingual-review-omission-evidence` 应用。保留既有插入证据保护（有测试覆盖无证据时仍不替换初译）。*注：初稿审查中关于“非 must_fix 修订一律应放行”的建议经核对既有测试（明确要求无逐字插入证据的改写不得自动替换）后未采纳，只补齐了漏译这一类证据模型。* |
| 3 | **`taskProfiles` 常量与归一化默认值分裂**：`DEFAULT_CODEBUDDY_TASK_PROFILES` 写死 `hy4flash`/`hy3`，`normalizeCodeBuddyTaskProfile` 却返回 `model:''`、`fallbackModel:''`，单测只断言常量导致漏检；`text()` 会把模板里的 `"auto"` 清空。 | 统一为「默认继承 Run/项目模型（`model:''`），显式 `taskProfiles.<task>.model` 才覆盖；fallback 需显式配置」——保护用户自选模型不被硬编码覆盖。常量表与 `normalizeCodeBuddyTaskProfile` 默认值一致，更新单测覆盖继承、显式覆盖与 `' auto '` 处理；Prompt 模板/附录只做 trim 不清空 `'auto'`。 |
| 4 | **缓存 TTL=0 被钳成 60s、sessionId 长度不一致、清空译文提示矛盾** | `db.ts` 支持 `ttlMs===0` 立即过期、正数上限对齐路由的 365 天；`saveDocumentSession` 上限对齐 500；人工译文路由报错文案改为明确非空（不在未建模清空语义的表结构里硬塞空字符串 accepted 结果）。 |
| 5 | **`acceptCandidates` 指针不一致**：遇人工/更新已采纳结果时只把 `run_segments.status` 改成 `accepted`，`candidate_result_id` 仍指被跳过的候选，`runSummary` 详情展示错误文本。 | 同步把 `candidate_result_id` 更新为实际保留的已采纳 `result_id`，保证详情视图与正文一致。 |
| 6 | **图谱单条拒绝不写记忆墓碑**：单条 `/context-graph/review`（不带 `memory`）只改图谱状态，`LiteraryMemory` 活动实体仍在，后续 delta 也可能复活。 | `reviewContextGraphItems` 从服务端真实图谱记录派生拒绝墓碑（实体含规范化 `kind` 与别名，关系含主谓宾），合并进 `memory` 或当前持久化记忆快照，在同一事务内 `saveLiteraryMemory`（由 sanitize 清除活动投影）。同时把 `isRejectedGraphNode` 的实体 kind 比较两侧统一过 `normalizeCanonicalEntityKind`（`location`/`place`、`human`/`person` 对齐）。保留 `kind='other'` 防复活通配（避免模型漏填 kind 导致已删实体复活），并把注释改准确。 |
| 7 | **路由前缀边界**：`startsWith('/api/documents/projects')` 会把 `/api/documents/projectsXYZ` 当项目集合路由。 | 改为精确匹配 `/api/documents/projects` 或其 `/` 子路径（有测试）。 |
| 8 | **审校补审合并集合问题复核** | 初稿曾怀疑 `mergeLiteraryReviewRetryResults` 的 `reviewed` 并集可能误收补审回退项；完整追踪后确认 `retrySegments` 严格取自初轮 `missingIds`（与 `initial.reviewedIds` 不相交），模型返回又被 `runLiteraryReview` 的 `byId.has(raw.id)` 限定在 `retrySegments` 内，**不构成可达缺陷，未做多余改动**。 |

---

## 五、P2：审计、性能、存储与解析安全（部分已修复，剩余见第六节）

### 已修复
1. **Context Graph 模型调用无审计账本与 token 用量事件**（违反 ADR-0002）：
   - `contextGraphModelRuns.ts` 的整本单发分析与文风补全、`contextGraphStagedRun.ts` 的分阶段调用（含紧凑重试）现均落盘 `context-graph.audit.input`（完整 `systemPrompt`/`userPrompt`/`schema`）、`context-graph.audit.output`（响应结果与耗时）或 `context-graph.audit.failed`，并写入带 `summarizeTurnUsage` 的 `model.usage` 事件。
   - 初译阶段因 `validateStructuredOutput` 失败抛错丢失用量的问题保留现状记录（SDK 抛错对象未携带 usage，宿主无法凭空拿到 token 数；已在审计失败事件中记录错误与耗时）。
2. **日志文件无限增长**（`log.ts`）：实现有界滚动——默认单文件上限 10 MiB，超过则滚动为 `.1`（覆盖旧 `.1`，最多保留 2 份），大小检查每 100 行摊销一次 `statSync`，不增加每行 IO。导出 `rotateLogFileIfNeeded` 并有单测。
3. **Brief 构造 CPU 热点**：`contextGraphBundle.ts` `selectVisibleNodes` 把源文分词 haystack 提前到循环外只算一次，不再对每个候选别名重复正则替换整段源文。
4. **进程内遥测 Map 内存泄漏**（`translationRunUsage.ts`）：新增 `clearRunTelemetry(runId)`，在 `executeRun` 的 `finally` 无条件执行（覆盖取消、暂停、预处理提前返回与异常全部分支），清理 `runUsageTotals`/`runCallStats`/`runReviewAdaptiveState`。
5. **文档解析安全与质量**（`ingest.ts`）：
   - ZIP 单条目 `inflateRawSync` 的 `maxOutputLength` 收紧为声明的 `entry.size`（不超过总上限，0 大小给 1 字节兜底）——中央目录虚报小 `size` 时解压超出即抛错中止，不再先撑大内存再校验；STORED 条目先比对压缩/解压大小一致。
   - EPUB `normalizePath` 的 `decodeURIComponent` 捕获 `URIError` 并转为带 `status: 400` 的业务错误，不再变未处理 500。
   - DOCX 解析按顺序识别 `<w:t>` 与 `<w:tab/>`、`<w:br/>`，将 tab/br 转为分隔空格，修复前后单词粘连（如 `helloworld`）。
6. **`bookScan.ts` typecheck 报错与 worker 加载**：`bookScan.ts:659` `error` 显式按 `unknown` 收窄为 `Error`；`bookScanWorker.mjs` 去掉 `tsx/esm/api` 的 `tsImport`，直接用 `await import('./bookScan.ts')`（Worker 继承父进程 `--import tsx` 的 `execArgv`，已用独立 Worker 实测返回正确扫描结果）。
7. **归档项目不停活动 Run**：`DELETE /api/documents/projects/:id` 在归档前先取消 `queued/running/paused/awaiting_acceptance` 的 Run、标记未完成片段并触发本地 `AbortController`，不再让后台模型继续跑或反复写库 404。

---

## 六、未在本次改动的高价值遗留风险（建议后续单独排期）

为避免破坏扩展契约或违反 ADR-0002，以下项本次**有意未直接改行为**，记录供决策：

1. **`GET /runs/:id` 轮询负载重**（`projectStoreRuns.ts` `runSummary(..., true)`）：每次返回全部 `run_segments` + 全部 `review_findings` + 候选正文，扩展 1–2s 轮询一次。修复需要扩展同步改用轻量投影（或新增 `?projection=status` 参数并确认扩展切流），本次未单方面砍字段。
2. **`project_events` 与 `translation_results` 审计历史体积持续增长**：`batch.prompt.ready` / `review.audit.*` 把完整输入输出写进事件表是 ADR-0002 明确要求的「逐次调用账本、不得覆盖历史证据」，因此**不能靠代码静默清理审计记录**。建议后续设计「按项目导出离线审计归档包 → 用户确认后显式归档清理」的产品级策略。`projectStoreRecovery`/`finalizeRunExecution` 读最多 10 万事件的内存分页检查在大书上仍偏重，可后续改为 SQL 侧聚合审校证据（`readPersistedLiteraryReviewEvidence` 已部分覆盖）。
3. **图谱节点/关系注入的「时间边界」口径**：实现采用「名称在本批前出现过 + 注入引文与属性逐条有本批前证据」的细粒度规则，而原 AGENTS.md 写的是「所有存储证据都早于首段」。本次已把 AGENTS.md 规则文本更新为与实现一致（代码的逐字段证据方案更符合可用性，且自由文本属性已要求独立早期证据）；若产品希望绝对严格的全证据截断，需改 `contextGraphBundle.ts` 的 `HAVING MIN(...)` 为 `MAX(...) <= boundary` 并评估人物卡可用性。
4. **正则解析 HTML/EPUB 的覆盖面**：`ingest.ts` 纯正则只认 `p/h1-6/blockquote/li/pre`，对 `<div class="p">` 型 EPUB 走退化换行切分；EPUB segment ID 依赖全局序号（换版本靠不可变 `source_revision_id` 隔离，不跨版本串译文，但旧 Run 重映射成本高）。若需高质量长期维护，建议后续引入轻量 HTML DOM（如服务端 `linkedom`，注意它当前在 Worker `lib/` 使用，本机包需独立声明依赖）。
5. **升级部署注意（跨进程租约灰度）**：旧版本进程（本次升级前启动的 server / CLI）写的 Run 没有 `owner_pid` 或不会刷心跳，升级后的恢复逻辑会把它们视为「无人持有」并按原规则收敛为 `failed`（可在 UI `/resume` 恢复，不会丢已保存候选）。**升级后请重启所有本机服务实例，避免新旧 CLI 混跑**。心跳超时 30s 内极端负载下若主线程被同步任务卡满 30s，理论上可能被其他进程误判心跳过期（本机单书 Brief 构造通常远低于 30s，风险较低）。
6. **媒体下载子进程组**：`opencode.ts` 已改为进程组杀死；`mediaDownloadRoutes.ts` 的 `yt-dlp` 本次未加 `detached` 进程组杀死（若你使用 yt-dlp 合并音视频并拉起 ffmpeg，建议后续同样加 `detached: process.platform !== 'win32'` + 进程组信号，并补媒体路由测试）。媒体下载的 `stdoutBuffer` 分块循环每次对最多 128KB 反复 split，属于小热点，可顺手优化。

---

## 七、死代码清理与文档同步

- 按仓库 AGENTS 原则 2（没用的功能直接删掉，不做 fallback design）删除生产零引用的 `src/agents/workbuddyPool.ts`（753 行），移除 `config.ts` 的 `WORKBUDDY_POOL_SIZE`/`WORKBUDDY_POOL_MAX_USES`，新增语义准确的 `RUN_CONCURRENCY_BUDGET`（环境变量 `LOCAL_AGENT_RUN_CONCURRENCY_BUDGET`，默认 6）替代 `LOCAL_AGENT_POOL_SIZE`；同步清理 `.env.example`（含无代码引用的 `LOCAL_AGENT_PREWARM`）、`README.md` 与 `tests/server.test.mjs` 中针对旧池的测试。
- 重写 `scripts/check-codebuddy-connectivity.mjs` 第 5 步：不再测已废弃的 `unstable_v2_createSession` 池，改为直接调用生产适配层 `runWorkbuddyStructured`（`sdk.query` + StructuredOutput），使自检脚本验证的正是线上路径。
- 修正 `longTaskRoutes.ts` 中“复用同一文档会话对话历史”的误导注释（生产均为独立 `query()`，scope 仅作日志分类标记）；`agentChatRoutes.ts` 合并全部 `system` 消息（原只取第一条，其余静默丢弃），错误响应在 socket 已销毁时不重复写并统一返回 502（对齐 `longTaskRoutes`）。
- 同步更新 `literature-service/AGENTS.md`：新增跨进程租约、Run 最终化序列与 `partial` 门禁收敛、`context_memory_committed`、立即取消与 HTTP 断连中断、`/context-graph/cancel` 契约，并校正时间边界规则文本与实现对齐。

---

## 八、新增与更新的测试

新增测试文件 `literature-service/tests/reliability-and-lifecycle.test.mjs`（16 个用例，全部通过）：
1. 非 `id` 结构 `jsonrepair` 修复选取（数组 / findings / 纯文本边界）。
2. `taskProfile` 默认继承、显式覆盖与模板 `'auto'` 保留。
3. Reviewer 漏译补齐生效、缺补入引文拒绝、既有插入证据保护。
4. 缓存 `ttlMs=0` 立即失效、200 天 TTL 生效、500 字 `sessionId` 写入成功。
5. `acceptCandidates` 保留人工译文时详情视图不串回候选 + 空白人工译文拒绝。
6. 单条图谱 review 拒绝自动写 `rejectedItems` 墓碑并清除活动记忆实体。
7. 跨进程所有权租约：真实外部存活子进程持有的 Run/预处理不被第二个 Store 恢复逻辑误杀、不被重置 `running` 片段；外部进程死后恢复正常收敛为可恢复 `failed`/`pending`。
8. 重启恢复先采纳后合并已采纳证据 delta；`completed` 但 `context_memory_committed=0` 的 Run 重启自动补齐记忆合并并置 1。
9. Context Graph cancel 原子落终态、触发 AbortController、只写一次终态事件、不被孤儿回收复活、幂等返回。
10. HTTP 路由 `/runs/:id/cancel` 立即 abort 控制器 + `/context-graph/cancel` 路由分发 + `/projectsXYZ` 路径边界拒绝。
11. `createDisconnectAbortSignal` 只在响应未正常结束时触发取消。
12. DOCX `<w:tab/>`、`<w:br/>` 空格分隔测试。
13. ZIP 虚报小 `size` 条目按声明大小截停解压并拒绝测试。
14. EPUB 链接裸 `%` 返回 400 而非 500 测试。
15. 日志滚动只保留单份 `.1` 备份测试。
16. 归档项目自动取消活动 Run 并触发中断测试。

同时调整：`tests/taskProfiles.test.mjs` 对齐常量与归一化默认值断言，`tests/server.test.mjs` 移除旧会话池测试。全套 `npm test` **311/311 通过**、`npm run typecheck` **通过**、`npm run check:api-contract` **通过**。
