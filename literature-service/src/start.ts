/**
 * 服务入口。
 *
 * 要在动态导入 server.ts 之前先加载 .env，因为运行时配置
 * 是在那个模块求值时读取的。没有 .env 是支持的默认情况。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logError, logInfo } from './log.ts';

const serviceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = process.env.LOCAL_AGENT_ENV_FILE?.trim()
  ? path.resolve(process.env.LOCAL_AGENT_ENV_FILE)
  : path.join(serviceDir, '.env');

if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

// 进程级兜底：记录完整错误上下文，绝不静默退出。
process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
  logError('local-agent', '未处理的 Promise 拒绝：' + message);
});
process.on('uncaughtException', (error) => {
  // Node 官方约定：uncaughtException 后进程可能处于不一致状态，继续运行风险远大于重启。
  // 记录完整堆栈后显式退出；中断的 Run 有 SQLite 检查点与下次启动的所有权恢复兜底。
  logError('local-agent', '未捕获的异常，进程退出以避免状态损坏（重启后可恢复任务）：' + (error?.stack || String(error)));
  process.exit(1);
});

const { startLocalAgentServer } = await import('./server.ts');
const { closeDocumentProjectStoreForShutdown } = await import('./documents/projectStore.ts');
const { closeDatabaseForShutdown } = await import('./db.ts');
const server = startLocalAgentServer();

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logInfo('local-agent', '收到 ' + signal + '，停止监听并释放 SQLite 连接后退出');
    try { server.close(); } catch { /* 忽略重复 close */ }
    try { server.closeAllConnections?.(); } catch { /* 旧版本兼容 */ }
    try { closeDocumentProjectStoreForShutdown(); } catch { /* 尽力释放 */ }
    try { closeDatabaseForShutdown(); } catch { /* 尽力释放 */ }
    // 注册信号监听会覆盖 Node 默认终止行为，清理完成后必须显式退出。
    process.exit(0);
  });
}
