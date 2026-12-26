import { spawn } from 'node:child_process';
import { REQUEST_TIMEOUT_MS, WORK_DIR } from '../config.ts';

/**
 * 构造 OpenCode CLI 的配置 JSON：在现有配置基础上注册/覆盖 "fanyi-local-translation" Agent，
 * 禁用其工具与权限（仅允许纯文本回答），避免本地翻译触发额外工具调用。
 */
export function buildOpenCodeConfig() {
  let existing: Record<string, any> = {};
  if (process.env.OPENCODE_CONFIG_CONTENT?.trim()) {
    try { existing = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT); }
    catch { throw new Error('OPENCODE_CONFIG_CONTENT 不是合法 JSON'); }
  }
  const agents = existing.agent && typeof existing.agent === 'object' && !Array.isArray(existing.agent) ? existing.agent : {};
  const prior = agents['fanyi-local-translation'] && typeof agents['fanyi-local-translation'] === 'object'
    ? agents['fanyi-local-translation'] : {};
  return JSON.stringify({
    ...existing,
    agent: {
      ...agents,
      'fanyi-local-translation': {
        ...prior,
        mode: 'primary',
        tools: { ...(prior.tools || {}), '*': false },
        permission: { ...(prior.permission || {}), '*': 'deny' },
      },
    },
  });
}

/**
 * 通过 spawn 调用 opencode CLI 执行一次翻译请求，解析其 JSON 事件流提取文本答案。
 * 超时/非零退出/无输出时 reject；stderr 保留末尾 8000 字符用于错误诊断。
 */
export function runOpenCode(agent: { provider: string; model: string }, prompt: string, systemPrompt: string, timeoutMs = REQUEST_TIMEOUT_MS, variant?: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const fullPrompt = [
      systemPrompt ? 'SYSTEM INSTRUCTIONS:\n' + systemPrompt : '',
      'USER REQUEST:\n' + prompt,
    ].filter(Boolean).join('\n\n');
    const args = ['run', '--format', 'json'];
    if (agent.model) args.push('--model', agent.model);
    if (variant && /^[a-zA-Z0-9_-]{1,40}$/.test(variant)) args.push('--variant', variant);
    args.push('--dir', WORK_DIR, '--agent', 'fanyi-local-translation', '--auto', fullPrompt);
    // 非 win32 下让 opencode 独立成进程组：超时/取消时杀整个进程组，避免 CLI 拉起的子进程残留继续跑。
    const child = spawn('opencode', args, {
      cwd: WORK_DIR,
      env: { ...process.env, OPENCODE_CONFIG_CONTENT: buildOpenCodeConfig() },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const killProcessTree = (sig: 'SIGTERM' | 'SIGKILL') => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try { child.kill(sig); } catch { /* 进程已退出 */ }
      }
    };
    let buffer = '';
    let answer = '';
    let stdoutFallback = '';
    let stderr = '';
    let finished = false;
    let timedOut = false;
    let aborted = signal?.aborted === true;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      if (finished || aborted) return;
      timedOut = true;
      killProcessTree('SIGTERM');
      killTimer = setTimeout(() => { if (!finished) killProcessTree('SIGKILL'); }, 3000);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();
    const onAbort = () => {
      if (finished || aborted) return;
      aborted = true;
      killProcessTree('SIGTERM');
      killTimer = setTimeout(() => { if (!finished) killProcessTree('SIGKILL'); }, 3000);
      killTimer.unref();
      if (!child.stdout?.readableEnded) {
        // 若子进程忽略信号也不关闭管道，close 事件终会触发；同时立即中断 stdout 读取避免悬挂。
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      let event: any;
      try { event = JSON.parse(line); }
      catch { stdoutFallback += (stdoutFallback ? '\n' : '') + line; return; }
      if (event.type === 'text' && typeof event.part?.text === 'string') answer += event.part.text;
      if (event.type === 'error') stderr += '\n' + String(event.error?.message || event.message || 'OpenCode 调用失败');
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) handleLine(line);
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    child.on('error', (error) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (aborted) reject(new Error('OpenCode 调用已取消（任务被取消或客户端已断开）'));
      else reject(new Error('无法启动 OpenCode CLI。请确认 opencode 命令和登录状态：' + error.message));
    });
    child.on('close', (code, closeSignal) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (buffer.trim()) handleLine(buffer);
      const output = answer.trim() || stdoutFallback.trim();
      if (aborted) {
        reject(new Error('OpenCode 调用已取消（任务被取消或客户端已断开）'));
        return;
      }
      if (timedOut) {
        reject(new Error('OpenCode 调用超时（' + timeoutMs + ' ms）'));
        return;
      }
      if (closeSignal || code !== 0) {
        reject(new Error('OpenCode 执行失败（exit=' + code + (closeSignal ? ', signal=' + closeSignal : '') + '）：' + (stderr.trim() || output.slice(-1000) || '无详细错误')));
        return;
      }
      if (!output) {
        reject(new Error('OpenCode 已退出，但没有输出译文。' + (stderr.trim() ? ' ' + stderr.trim().slice(-1000) : '')));
        return;
      }
      resolve(output);
    });
  });
}
