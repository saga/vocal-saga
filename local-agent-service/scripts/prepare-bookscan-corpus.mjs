#!/usr/bin/env node
/**
 * Download a complete Project Gutenberg plain-text book and convert its body
 * into stable JSONL paragraphs suitable for real bookScan measurements.
 * No novel text is committed; metadata records the source URL and SHA-256.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SOURCE_URL = 'https://www.gutenberg.org/files/1342/1342-0.txt';
export const DEFAULT_OUTPUT_DIR = 'benchmarks/book-scan/pride-and-prejudice';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function splitAtWhitespace(value, maximum) {
  const output = [];
  let remaining = value.trim();
  while (remaining.length > maximum) {
    let cut = remaining.lastIndexOf(' ', maximum);
    if (cut < Math.floor(maximum * 0.6)) cut = remaining.indexOf(' ', maximum);
    if (cut < 1) cut = maximum;
    output.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) output.push(remaining);
  return output;
}

function splitLongParagraph(value, maximum) {
  if (value.length <= maximum) return [value];
  const sentences = value.split(/(?<=[.!?])\s+(?=[A-Z“'"(])/u).filter(Boolean);
  if (sentences.length <= 1) return splitAtWhitespace(value, maximum);
  const output = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > maximum) {
      if (current) output.push(current), current = '';
      output.push(...splitAtWhitespace(sentence, maximum));
    } else if (current && current.length + sentence.length + 1 > maximum) {
      output.push(current);
      current = sentence;
    } else {
      current = current ? current + ' ' + sentence : sentence;
    }
  }
  if (current) output.push(current);
  return output;
}

export function extractGutenbergBody(rawText) {
  const normalized = String(rawText || '').replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  const start = normalized.match(/^\s*\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*\s*$/imu);
  const end = normalized.match(/^\s*\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*\s*$/imu);
  if (!start || !end || end.index <= start.index) {
    throw new Error('Project Gutenberg start/end markers were not found; refusing to benchmark a partial or wrapped text file.');
  }
  return normalized.slice(start.index + start[0].length, end.index).trim();
}

export function parseGutenbergBook(rawText, options = {}) {
  const maximum = Number.isInteger(options.maxSegmentChars) ? options.maxSegmentChars : 3000;
  const minimumSegments = Number.isInteger(options.minimumSegments) ? options.minimumSegments : 100;
  if (maximum < 500 || maximum > 12000) throw new Error('maxSegmentChars must be between 500 and 12000.');
  if (minimumSegments < 1 || minimumSegments > 100) throw new Error('minimumSegments must be between 1 and 100.');
  const body = extractGutenbergBody(rawText);
  const blocks = body.split(/\n\s*\n/u).map((block) =>
    block.replace(/\s*\n\s*/gu, ' ').replace(/\s{2,}/gu, ' ').trim()).filter(Boolean);
  const chapterPattern = /^CHAPTER\s+([IVXLCDM]+)\.?\s*$/iu;
  const firstChapter = blocks.findIndex((block) => /^CHAPTER\s+I\.?\s*$/iu.test(block));
  if (firstChapter < 0) throw new Error('Could not locate CHAPTER I; refusing to include a contents page or partial book.');
  let chapter = '';
  const segments = [];
  let paragraphNumber = 0;
  for (const block of blocks.slice(firstChapter)) {
    const heading = block.match(chapterPattern);
    if (heading) {
      chapter = 'Chapter ' + heading[1].toUpperCase();
      continue;
    }
    if (!chapter || block.length < 2) continue;
    const pieces = splitLongParagraph(block, maximum);
    for (const piece of pieces) {
      paragraphNumber++;
      const dialogue = /[“”"]/.test(piece);
      segments.push({
        id: 'pp-' + String(paragraphNumber).padStart(5, '0'),
        ordinal: segments.length,
        kind: dialogue ? 'dialogue' : 'paragraph',
        contextPath: chapter,
        text: piece,
        paragraphNumber,
        ...(pieces.length > 1 ? { pieceCount: pieces.length } : {}),
      });
    }
  }
  if (segments.length < minimumSegments) {
    throw new Error('Parsed only ' + segments.length + ' body segments; expected a complete long-form novel with at least ' + minimumSegments + ' segments.');
  }
  return {
    segments,
    stats: {
      segmentCount: segments.length,
      chapterCount: new Set(segments.map((segment) => segment.contextPath)).size,
      sourceChars: segments.reduce((sum, segment) => sum + segment.text.length, 0),
      dialogueSegmentCount: segments.filter((segment) => segment.kind === 'dialogue').length,
      maximumSegmentChars: segments.reduce((maximumLength, segment) => Math.max(maximumLength, segment.text.length), 0),
    },
  };
}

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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sourceUrl = String(args.url || DEFAULT_SOURCE_URL);
  const outputDir = path.resolve(String(args['output-dir'] || DEFAULT_OUTPUT_DIR));
  const maximum = Number(args['max-segment-chars'] || 3000);
  const response = await fetch(sourceUrl, {
    headers: { 'user-agent': 'vocal-saga-bookscan-benchmark/1.0 (public-domain research corpus)' },
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new Error('Download failed: HTTP ' + response.status + ' from ' + sourceUrl);
  const rawText = await response.text();
  const parsed = parseGutenbergBook(rawText, { maxSegmentChars: maximum });
  await mkdir(outputDir, { recursive: true });
  const datasetPath = path.join(outputDir, 'segments.jsonl');
  const metadataPath = path.join(outputDir, 'metadata.json');
  const dataset = parsed.segments.map((segment) => JSON.stringify(segment)).join('\n') + '\n';
  const metadata = {
    title: 'Pride and Prejudice',
    author: 'Jane Austen',
    sourceUrl,
    sourceSha256: sha256(rawText),
    datasetSha256: sha256(dataset),
    downloadedAt: new Date().toISOString(),
    rights: {
      basis: 'public-domain',
      jurisdiction: 'United States',
      reference: 'Project Gutenberg ebook 1342',
      note: 'Project Gutenberg identifies this work as public domain in the United States. Verify local jurisdiction before redistribution.',
    },
    parser: { name: 'prepare-bookscan-corpus.mjs', maxSegmentChars: maximum, paragraphSegmentation: true },
    stats: parsed.stats,
  };
  await Promise.all([
    writeFile(datasetPath, dataset, 'utf8'),
    writeFile(metadataPath, JSON.stringify(metadata, null, 2) + '\n', 'utf8'),
  ]);
  process.stdout.write(JSON.stringify({ ...metadata, datasetPath, metadataPath }, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  });
}
