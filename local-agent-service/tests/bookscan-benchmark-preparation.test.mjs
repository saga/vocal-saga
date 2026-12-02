import test from 'node:test';
import assert from 'node:assert/strict';
import { extractGutenbergBody, parseGutenbergBook } from '../scripts/prepare-bookscan-corpus.mjs';
import { parseBenchmarkJsonl, runBookScanBenchmark } from '../scripts/benchmark-book-scan.mjs';

const gutenbergText = [
  'Project header',
  '*** START OF THE PROJECT GUTENBERG EBOOK SAMPLE ***',
  'Contents',
  '',
  'CHAPTER I.',
  '',
  'Alice entered the room and looked at the clock.',
  '',
  '“You are late,” said Bob.',
  '',
  'CHAPTER II.',
  '',
  'Bob returned the key to Alice.',
  '',
  '*** END OF THE PROJECT GUTENBERG EBOOK SAMPLE ***',
  'Footer',
].join('\n');

test('Gutenberg corpus parser strips wrapper and contents then emits stable chapter-aware segments', () => {
  assert.match(extractGutenbergBody(gutenbergText), /CHAPTER I/u);
  const parsed = parseGutenbergBook(gutenbergText, { minimumSegments: 1 });
  assert.equal(parsed.stats.chapterCount, 2);
  assert.equal(parsed.stats.segmentCount, 3);
  assert.equal(parsed.segments[0].id, 'pp-00001');
  assert.equal(parsed.segments[0].contextPath, 'Chapter I');
  assert.equal(parsed.segments[1].kind, 'dialogue');
  assert.equal(parsed.segments[2].contextPath, 'Chapter II');
  assert.ok(parsed.segments.every((segment, index) => segment.ordinal === index));
});

test('Gutenberg corpus parser refuses missing markers and truncated short extracts', () => {
  assert.throws(() => extractGutenbergBody('not a Gutenberg file'), /markers were not found/u);
  assert.throws(() => parseGutenbergBook([
    '*** START OF THE PROJECT GUTENBERG EBOOK SAMPLE ***',
    'CHAPTER I.',
    '',
    'A short extract.',
    '*** END OF THE PROJECT GUTENBERG EBOOK SAMPLE ***',
  ].join('\n')), /complete long-form novel/u);
});

test('long paragraphs are split without losing source text', () => {
  const sentence = 'Alice watched the distant clock and waited for the train. ';
  const text = sentence.repeat(35).trim();
  const raw = [
    '*** START OF THE PROJECT GUTENBERG EBOOK SAMPLE ***',
    'CHAPTER I.',
    '',
    text,
    '',
    '*** END OF THE PROJECT GUTENBERG EBOOK SAMPLE ***',
  ].join('\n');
  const parsed = parseGutenbergBook(raw, { maxSegmentChars: 500, minimumSegments: 1 });
  assert.ok(parsed.segments.length > 1);
  assert.ok(parsed.segments.every((segment) => segment.text.length <= 500));
  assert.equal(parsed.segments.map((segment) => segment.text).join(' ').replace(/\s+/gu, ' '), text);
});

test('bookScan benchmark accepts JSONL data and verifies serial/concurrent equivalence', async () => {
  const dataset = parseBenchmarkJsonl([
    JSON.stringify({ id: 'a', ordinal: 0, text: 'Mara spoke to Iven before the western gate.', contextPath: 'Chapter I' }),
    JSON.stringify({ id: 'b', ordinal: 1, text: 'Mara spoke again before the western gate.', contextPath: 'Chapter II' }),
  ].join('\n'));
  assert.equal(dataset.length, 2);
  const result = await runBookScanBenchmark(dataset, { workers: 2, iterations: 1 });
  assert.equal(result.dataset.segmentCount, 2);
  assert.equal(result.resultEquivalent, true);
});
