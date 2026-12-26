import { parentPort, workerData } from 'node:worker_threads';

if (!parentPort) throw new Error('Book scan worker must run in a worker thread.');

try {
  // Worker 默认继承父进程的 execArgv（npm start / tsx 已加载 tsx loader），直接动态 import TS 即可，
  // 不依赖 tsx/esm/api 子路径导出，避免包 exports 限制导致 worker 启动失败。
  const { scanBookSegmentFeatures } = await import('./bookScan.ts');
  const segments = Array.isArray(workerData?.segments) ? workerData.segments : [];
  const sourceLang = typeof workerData?.sourceLang === 'string' ? workerData.sourceLang : 'en';
  const japaneseOrganismNames = Array.isArray(workerData?.japaneseOrganismNames)
    ? workerData.japaneseOrganismNames.filter((item) => typeof item === 'string')
    : undefined;
  const features = scanBookSegmentFeatures(segments, sourceLang, japaneseOrganismNames);
  parentPort.postMessage({ ok: true, features });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  });
} finally {
  parentPort.close();
}
