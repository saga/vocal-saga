# Local Agent 文学管线真实验收操作手册

日期：2026-12-02

本手册对应 Action Plan 中仍未完成的 P0.6、P1.2、P2.1、P2.3，以及 P2.4 服务端兼容退场。工具准备不等于真实验收完成：必须保留真实 Run、Provider、模型、数据指纹和盲评结果。

## 环境要求

在 local-agent-service/ 目录运行。需要 Node.js >=22.13、已安装 npm 依赖、有效 .env、本机 Local Agent 服务和实际 Provider 登录。P2.1 / P1.2 读取本机 SQLite；P2.3 需要访问 Project Gutenberg；P0.6 会执行真实模型请求并消耗 Provider 额度。

## P2.1：context_delta 接受与记忆留存

    npm run analyze:context-delta -- --project-id <project-id> --output /tmp/context-delta-report.json

不传 --project-id 时分析未归档项目最近的文学 Runs。报告不包含原文、译文、实体名称或 Prompt 正文，只输出数量、比例、Run ID 和 revision ID。

重点检查：
- validator.categories.*.acceptanceRate：逐类证据校验结果。实体候选分母包含接受、拒绝和按低价值规则过滤的映射；复合名拆分可能产生多条映射，因此另列原始模型候选数。
- runLedger：真正落入 Run ledger 的 delta 条数、字段规模和 UTF-8 字节。
- laterBatchVisibility：后续 wave 看见的先前增量，以及翻译 Prompt 实际注入的记忆计数；可见不代表每个候选都进入 Prompt。
- longTermMemory：Run 完成后经过 accepted source evidence 核验并合并到的确切 Memory revision；留存比例是快照存在性，不意味着未来模型必然使用每条记忆。
- crossRunMemoryReuse：后续 Run 是否引用同一 Memory revision，以及后续 Prompt 的记忆注入计数。
- laterBatchVisibility.translationUsage：翻译阶段真实输入、输出及缓存 Token；缓存读写不重复加入输入总量。

至少选取同一长篇项目的多个 completed/partial 文学 Run；把失败、取消、source revision 变化和 memory merge skipped 分开看。没有数据时保留 null，不用 0 伪装成 0% 接受率。

## P2.3：真实长篇 bookScan benchmark

先生成可复现语料：

    npm run prepare:book-scan-corpus

默认下载 Project Gutenberg ebook 1342（Jane Austen, Pride and Prejudice），将完整正文拆成章内段落/对话 segment，输出：
- benchmarks/book-scan/pride-and-prejudice/segments.jsonl
- benchmarks/book-scan/pride-and-prejudice/metadata.json

metadata 包含源文本 SHA-256、输出数据 SHA-256、来源 URL、解析参数和段落/章节计数。语料正文不会写进 Git。下载脚本会检查 Gutenberg START/END 标记和至少 100 个正文片段，避免把网页包装、目录或短摘录当成完整小说。

随后运行：

    npm run benchmark:book-scan:real

输出比较串行和 worker_threads 扫描，记录 warm-up、各次耗时中位数、速度比、RSS 变化、扫描结果特征及串并行输出等价性。这个测试只衡量 bookScan 纯扫描和 worker 开销；不代表 Context Graph 模型调用、SQLite 导入/查询、数据库大小或跨 Run 索引复用。要决定索引/存储优化，仍须追加这些独立指标。

## P1.2：TranslationBrief 精简前后 A/B 盲测

先准备同一固定长篇小说和完全相同的 segment 范围。在精简前版本执行一次 Run，在精简后版本执行另一次 Run。两次必须使用相同 provider/model、source revision、Prompt revision、LiteraryMemory revision、源/目标语言、审校设置及 segment/batch 边界；唯一有意变化是 TranslationBrief 投影。

    npm run benchmark:translation-brief-ab -- --project-id <project-id> --before-run <pre-dedup-run-id> --after-run <post-dedup-run-id> --seed fixed-literary-brief-ab --output-dir benchmarks/results/translation-brief-ab

脚本不会调用模型，而是读取两次真实 Run 的候选译文、Brief snapshot 和翻译阶段 Token 事件。它会拒绝不匹配的源文、段落、Prompt/Memory revision 或模型配置；Brief fingerprint 必须实际发生变化。输出：
- blind-review-packet.json：只有 Candidate A/B、原文和评分标准。
- reviewer-1.csv、reviewer-2.csv：两份独立评分表。
- blind-mapping.private.json：A/B 与前后版本的映射，评审结束前不得交给评审者。
- brief-ab-metrics.json：Brief/Prompt 字符数及真实输入、输出、缓存 Token 对照。

两位评审者独立评分准确性、中文自然度、叙述声音、人物声音、文学节奏和过度改写；先完成评分，再打开 private mapping。需要保留分歧和具体段落理由，不能只看总分。脚本生成盲测包不代表人工盲评已完成。

## P0.6：Workbuddy / OpenCode Provider smoke test

确认 .env 已配置实际 Provider 和可调用模型，启动本机服务。先验证 Workbuddy SDK/CLI 和会话池：

    npm run check:codebuddy

再验证 Workbuddy 的 Local Agent 结构化输出、审校和 Context Graph Schema，以及池化会话两轮复用：

    npm run check:structured -- workbuddy:<实际模型 ID>

切换/配置 OpenCode Provider 后，用实际 OpenCode 模型执行：

    npm run check:structured -- opencode:<实际模型 ID>

命令不应添加 --validate-only。该参数只编译 AJV Schema，不发真实请求。也不要用 --skip-pool，除非只想排查非池化请求；正式验收必须保留池化首轮和复用轮。

分别保存命令完整输出、时间、provider/model、CLI/SDK 版本、实际模型调用证据、池化 session 证据和通过/失败 Schema 场景。Workbuddy check:codebuddy 成功不能代替 OpenCode smoke test，静态 schema 通过也不能代替任一 Provider 实测。

## P2.4：服务端旧文学分析接口退场

扩展端清理已合并到 fanyi-extension/main（PR #25）；当前 main 的 composable 和测试已无旧 analyze endpoint 引用。服务端旧 POST /api/translate/document/literary/analyze 仍暂时保留。先在每台实际使用 Local Agent 的设备运行：

    npm run audit:legacy-literary-endpoint -- --since 2026-11-01 --output /tmp/legacy-literary-endpoint.json

命令只读取通用 SQLite 的 request_history 元数据，不读取 request_json/response_text。它会报告旧 endpoint 调用数量、首次/最后时间、成功/失败、provider/model 与每日计数。默认记录上限由 LOCAL_AGENT_MAX_HISTORY 控制（默认 500）；达到上限时，零调用不能证明历史上从未被调用。request_history 是单机记录，不是全设备集中 telemetry，也没有可靠的扩展版本字段。

退场前需核实：
1. 最低仍支持的扩展发行版本是否调用该接口；
2. 生产/本机服务日志和 endpoint telemetry 的真实调用量与最近调用时间；
3. 是否有外部脚本或其它客户端使用该 endpoint；
4. Deprecated stub 的响应/错误兼容周期与正式删除版本；
5. 在支持的多个用户设备上采样，而不是只查看单台安装的 history；
6. 确认旧版扩展的发布/自动更新窗口和企业侧固定版本分布。

上述证据缺失时保留旧入口，不因当前 main UI 不调用而推断旧版本无调用。

## 运行后更新

把真实报告、模型响应、盲评 CSV、语料 metadata 和命令日志放到项目受控目录；不要把原始私有小说或含原文/译文的 A/B 包提交到公开仓库。完成验收后再更新 Action Plan 对应 checkbox 和结果摘要。
