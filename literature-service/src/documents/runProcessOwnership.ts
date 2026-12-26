/**
 * 跨进程 Run / Context Graph 执行所有权判定。
 *
 * 本机服务（npm start）与 CLI（npm run doc）共享同一批 SQLite 文件。
 * 如果只用「进程内 activeRuns / activeAnalyses 集合」判断一个 queued/running 记录是否还在执行，
 * CLI 启动时的恢复逻辑会把服务器进程正在跑的任务误判成孤儿并改判 failed。
 *
 * 这里用「owner_pid + heartbeat_at」作为 SQLite 里的存活租约：
 * - 执行进程在启动任务时写入自己的 pid，并每 5s 刷新一次心跳；
 * - 只有「owner_pid 是另一个进程、该进程在本机仍存活、且心跳未超时（30s）」才视为他人持有；
 * - owner_pid 等于当前进程（本进程启动恢复 / 同进程测试 Store）或为空时，由启动恢复按既有规则收敛。
 */

export const OWNER_HEARTBEAT_INTERVAL_MS = 5_000;
export const OWNER_HEARTBEAT_TIMEOUT_MS = 30_000;

/** 判断本机指定 PID 的进程是否存在（ESRCH 表示不存在，EPERM 表示存在但无信号权限）。 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/** 心跳距现在是否未超过超时上限；缺失或非法时间戳一律视为心跳失效。 */
export function isHeartbeatFresh(heartbeatAt: unknown, now = Date.now()): boolean {
  if (typeof heartbeatAt !== 'string' || !heartbeatAt.trim()) return false;
  const parsed = Date.parse(heartbeatAt);
  if (!Number.isFinite(parsed)) return false;
  return now - parsed <= OWNER_HEARTBEAT_TIMEOUT_MS;
}

/** 是否由「另一个仍存活的本机进程」持有执行所有权。 */
export function isOwnedByOtherLiveProcess(
  ownerPid: unknown,
  heartbeatAt: unknown,
  now = Date.now(),
): boolean {
  const pid = Number(ownerPid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (!isHeartbeatFresh(heartbeatAt, now)) return false;
  return isProcessAlive(pid);
}
