# Literature Service 审核包 — 2026-12-18

## 用途

供外部审阅本次《殺し屋の営業術》日语→中文文学翻译任务中「32 段未完成」的原因、
译文质量与修复方案。所有数据取自本机 Literature Service 的 SQLite 与日志快照，
未做任何手工改写；日志与 JSON 均为原文导出。

## 关键标识

| 项 | 值 |
|---|---|
| 项目 ID | `00bbab58-f5eb-4908-865d-2fbf3344c4af` |
| 书名 | 殺し屋の営業術 (野宮 有) |
| 运行 ID | `b4455a89-8dd7-4f69-9088-03e0ac1a5b03` |
| 语言 | ja → zh |
| 范围 | 全书 3284 段中的第 6–85 段（本页 48/80） |
| 运行时间 | 2026-12-18 12:34:54 → 12:37:27（153 秒） |
| 结果 | 80 段中 48 段完成、32 段失败（batch 1 与 batch 3 各 16 段全部失败） |

## 问题与根因（供核对）

**现象**：客户端显示「本次运行有 32 个片段未能完成」。
`run_segments` 里 32 行的 `error` 全部是 `Workbuddy 返回内容不是有效 JSON`。

**日志证据**：`logs/run-b4455a89.log`（原始日志 14760–14890 行）
- 12:35:25 batch1 首次调用：`StructuredOutput.data 为字符串但不是有效 JSON` → 失败
- 12:35:58 batch1 第二次调用：同样失败 → `batch=1/5 · failed=16/16`
- 12:36:21 / 12:36:50 batch3 两次调用同样失败 → `batch=3/5 · failed=16/16`
- 12:37:27 `run finished · counts={"total":80,"candidate":48,"failed":32}`

**根因**：项目保存的 prompt 配置（`runs/prompt_revisions.json`）里：

```json
"taskProfiles": {
  "translation": { "model": "minimax-m4", "fallbackModel": "hy4flash-free", ... }
}
```

`maxModelAttempts=2` 的重试循环里，两次调用都用同一个 `minimax-m4`。
`fallbackModel` 原本只透传给 SDK，SDK 仅在模型不可用时切换，
结构化 JSON 格式错误不触发它 —— 于是同一模型连续失败两次。
对照：batch2/4/5 用同一个 `minimax-m4` 成功，审校用 `deepseek-v4.1-flash` 全部成功，
说明是该模型对结构化输出的间歇性不稳定，不是内容或提示词问题。

**已提交修复**（不在本包内，代码在 vocal-saga 仓库 commit `3010d7cf`）：
重试时（attempt>0）把 `fallbackModel` 作为模型覆盖传给批次调用，审计与 Provider
调用共用同一份覆盖后的快照。typecheck 干净，491/491 测试通过。

## 数据导航

| 路径 | 内容 |
|---|---|
| `db/project.sqlite` | 项目完整数据库一致性快照（`VACUUM INTO` 生成，含 WAL） |
| `db/schema.sql` | 全部表结构 |
| `runs/translation_runs.json` | 本项目 2 次运行的元数据 |
| `runs/run_segments.json` | 本次 run 80 段的逐段状态、重试次数、错误信息 |
| `runs/failed_segments_detail.json` | 32 个失败段的源文、错误、已采纳译文（**含正文**） |
| `runs/project_events.json` | 本次 run 的 101 条事件（含完整 payload：提示指纹、审计输入输出、模型调用记录） |
| `runs/prompt_revisions.json` | 提示词版本与任务档案配置（含模型参数） |
| `runs/translation_briefs.json` | 5 个批次的 TranslationBrief 快照 |
| `runs/review_findings.json` | 45 条审校发现 |
| `runs/translation_results.json` | 54 条译文候选的元信息（不含正文，正文在 sqlite） |
| `runs/source_revisions.json` | 原文版本指纹 |
| `logs/run-b4455a89.log` | 本次运行的完整日志切片 |
| `logs/run-request-ids.txt` | 本次 run 相关日志行在原日志中的行号 |
| `logs/error-lines.txt` | 日志中的失败/错误行汇总 |
| `manifest.json` | 文件清单、大小、SHA-256 |

## 关于 sqlite 快照

- 源文件：`~/.vocal-saga-local-agent/documents/<项目ID>/project.sqlite`（含 `-wal`）
- 生成方式：`sqlite3 project.sqlite "VACUUM INTO 'db/project.sqlite'"`
- 快照时点：2026-12-18 13:15（run 结束后约 38 分钟）
- 可以直接用 sqlite3 打开查询，无需附件

常用查询：

```sql
-- 32 个失败段
SELECT segment_id, attempts, error FROM run_segments
WHERE run_id='b4455a89-8dd7-4f69-9088-03e0ac1a5b03' AND status='failed';

-- 主模型与 fallback 配置
SELECT config_json FROM prompt_revisions ORDER BY created_at DESC LIMIT 1;

-- 模型调用失败事件
SELECT created_at, payload_json FROM project_events
WHERE run_id='b4455a89-8dd7-4f69-9088-03e0ac1a5b03' AND event_type='model.call.failed';
```

## 审阅建议

1. 先读 `logs/error-lines.txt` 与 `runs/run_segments.json` 确认失败分布。
2. 用 `runs/failed_segments_detail.json` 看失败段的原文与是否已有可接受的译文。
3. 用 `runs/project_events.json` 里的 `batch.prompt.ready` / `model.call.failed` 核对
   每次调用实际使用的模型、提示指纹和错误。
4. 用 sqlite 查 `translation_results` / `review_findings` 审核译文质量与审校发现。

## 隐私与版权说明

- 日志、事件与提示词快照**不含 API key / Bearer token / 密钥**（已检查）。
- `failed_segments_detail.json`、`translation_briefs.json`、`project_events.json` 与
  `project.sqlite` **包含书籍正文、译文、提示词全文**，属于用户数据与作品内容。
  仅用于本次审核目的；请勿公开转发或用于训练。
- 原始 EPUB 文件未打包（位于 `sources/`），但全部原文段落已在 sqlite 的
  `source_segments` 表中。
