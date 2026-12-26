/**
 * 测试进程预加载环境隔离（必须通过 `node --import` 在加载任何 src 模块之前执行）。
 *
 * 背景：config.ts 在模块求值时读取 process.env 计算 DATA_DIR / DATABASE_PATH。
 * 若测试文件先用静态 import 引入 src 模块、再设置 process.env，或根本不设置，
 * getDocumentProjectStore() 会默认连到真实用户目录 ~/.vocal-saga-local-agent，
 * 既污染真实 catalog，又会在 initialize() 时把真实运行中的 Run 误判为中断。
 *
 * 这里在预加载阶段强制指定独立临时目录；个别测试后续自行覆盖为自己的 mkdtemp 目录
 * 仍然允许（它们的临时目录同样在测试结束后清理）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const testRoot = mkdtempSync(path.join(os.tmpdir(), 'vocal-saga-test-isolated-'));
process.env.LOCAL_AGENT_DATA_DIR = testRoot;
process.env.LOCAL_AGENT_DATABASE = path.join(testRoot, 'service.sqlite');
process.env.LOCAL_AGENT_LOG_FILE = path.join(testRoot, 'logs', 'local-agent.log');
// 测试不触发真实模型目录探测之外的副作用，也避免外部 kill switch 干扰断言。
delete process.env.LOCAL_AGENT_ALLOWED_HOSTS;

process.once('exit', () => {
  try {
    rmSync(testRoot, { recursive: true, force: true });
  } catch {
    // 退出阶段清理失败交给系统 tmp 回收，绝不能改变测试退出码。
  }
});
