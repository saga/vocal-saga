#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { scanBookSegments, scanBookSegmentsConcurrent } from '../src/documents/bookScan.ts';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const raw = argv[index];
    if (!raw.startsWith('--')) continue;
    const split = raw.indexOf('=');
    if (split > 0) args[raw.slice(2, split)] = raw.slice(split + 1);
    else args[raw.slice(2)] = argv[++index];
  }
  return args;
}

export function parseBenchmarkJsonl(content) {
  const seen = new Set();
  return String(content || '').split(/\r?\n/u).flatMap((line, index) => {
    if (!line.trim()) return [];
    let value;
    try { value = JSON.parse(line); }
    catch (error) { throw new Error('JSONL line ' + (index + 1) + ': ' + (error instanceof Error ? error.message : String(error))); }
    if (!value || typeof value.id !== 'string' || typeof value.text !== 'string' || !value.text.trim()) {
      throw new Error('JSONL line ' + (index + 1) + ' must contain non-empty id and text fields.');
    }
    if (seen.has(value.id)) throw new Error('Duplicate segment id: ' + value.id);
    seen.add(value.id);
    return [{
      id: value.id,
      ordinal: Number.isFinite(Number(value.ordinal)) ? Number(value.ordinal) : index,
      text: value.text,
      kind: typeof value.kind === 'string' ? value.kind : 'paragraph',
      contextPath: typeof value.contextPath === 'string' ? value.contextPath : '',
    }];
  });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(values) {
  return {
    minMs: Number(Math.min(...values).toFixed(2)),
    medianMs: Number(median(values).toFixed(2)),
    maxMs: Number(Math.max(...values).toFixed(2)),
  };
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function makeSyntheticSegments(count) {
  return Array.from({ length: count }, (_, index) => {
    const chapter = Math.floor(index / 40) + 1;
    const text = index % 7 === 0
      ? 'Mara Voss said: “Keep the western lamp burning for twelve hours.” Captain Vale watched the doorway.'
      : index % 5 === 0
        ? 'Iven crossed the archive hall and asked Mara whether the western lamp was still burning.'
        : 'The old archive grew quiet while the travellers moved past the brass door before midnight.';
    return {
      id: 'benchmark-' + String(index + 1).padStart(5, '0'),
      ordinal: index,
      kind: index % 7 === 0 ? 'dialogue' : 'paragraph',
      contextPath: 'Chapter ' + chapter,
      text,
    };
  });
}

export async function runBookScanBenchmark(segments, options = {}) {
  const workers = Number(options.workers || 4);
  const iterations = Number(options.iterations || 5);
  if (!Number.isInteger(workers) || workers < 2 || workers > 4) throw new Error('workers must be between 2 and 4.');
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 20) throw new Error('iterations must be between 1 and 20.');
  if (!Array.isArray(segments) || !segments.length) throw new Error('Benchmark dataset is empty.');
  const sourceChars = segments.reduce((sum, segment) => sum + segment.text.length, 0);
  const serialTimes = [];
  const parallelTimes = [];
  let serial;
  let parallel;
  const warmupSerialStart = performance.now();
  serial = scanBookSegments(segments);
  const warmupSerialMs = performance.now() - warmupSerialStart;
  const warmupParallelStart = performance.now();
  parallel = await scanBookSegmentsConcurrent(segments, {}, workers);
  const warmupParallelMs = performance.now() - warmupParallelStart;
  if (!isDeepStrictEqual(parallel, serial)) throw new Error('Serial and concurrent scan output differ during warmup.');
  const rssBefore = process.memoryUsage().rss;
  for (let iteration = 0; iteration < iterations; iteration++) {
    const serialStart = performance.now();
    serial = scanBookSegments(segments);
    serialTimes.push(performance.now() - serialStart);
    const parallelStart = performance.now();
    parallel = await scanBookSegmentsConcurrent(segments, {}, workers);
    parallelTimes.push(performance.now() - parallelStart);
    if (!isDeepStrictEqual(parallel, serial)) throw new Error('Serial and concurrent scan output differ at iteration ' + (iteration + 1) + '.');
  }
  const rssAfter = process.memoryUsage().rss;
  return {
    node: process.version,
    runtime: process.platform + '/' + process.arch,
    dataset: {
      segmentCount: segments.length,
      sourceChars,
      sourceSha256: sha256(JSON.stringify(segments)),
      chapterCount: new Set(segments.map((segment) => segment.contextPath).filter(Boolean)).size,
    },
    workers,
    iterations,
    warmup: { serialMs: Number(warmupSerialMs.toFixed(2)), concurrentMs: Number(warmupParallelMs.toFixed(2)) },
    serial: summarize(serialTimes),
    concurrent: summarize(parallelTimes),
    medianSpeedup: parallelTimes.length ? Number((median(serialTimes) / median(parallelTimes)).toFixed(2)) : null,
    rssBeforeBytes: rssBefore,
    rssAfterBytes: rssAfter,
    rssDeltaBytes: rssAfter - rssBefore,
    resultEquivalent: true,
    resultFeatures: {
      scannedSegments: serial.segmentCount,
      chapters: serial.chapterCount,
      nameCandidates: serial.nameCandidates.length,
      repeatedPhrases: serial.repeatedPhrases.length,
      dialogueSegments: serial.dialogueSegmentCount,
      quantityMentions: serial.quantityMentions.length,
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const positional = process.argv.slice(2).filter((item) => !item.startsWith('--'));
  let segments;
  let datasetPath = null;
  if (args.dataset) {
    datasetPath = args.dataset;
    segments = parseBenchmarkJsonl(await readFile(datasetPath, 'utf8'));
  } else {
    const count = Number(positional[0] || 20000);
    if (!Number.isInteger(count) || count < 1) throw new Error('Synthetic segment count must be >= 1.');
    segments = makeSyntheticSegments(count);
  }
  const result = await runBookScanBenchmark(segments, {
    workers: Number(args.workers || positional[1] || 4),
    iterations: Number(args.iterations || 5),
  });
  if (datasetPath) {
    result.dataset.path = datasetPath;
    try { result.dataset.fileBytes = (await stat(datasetPath)).size; } catch { /* optional metadata */ }
  }
  process.stdout.write(JSON.stringify({
    ...result,
    note: datasetPath
      ? 'Real corpus scan benchmark. This measures bookScan scan time and worker overhead, not Context Graph model analysis or SQLite import/query cost.'
      : 'Synthetic regression benchmark only; use --dataset with a full novel export for representative measurements.',
  }, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  });
}
