import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildMediaDownloadArgs, downloadMedia, validateMediaUrl } from '../src/mediaDownloadRoutes.ts';

test('accepts the intended public social-media hosts and resolves platform labels', () => {
  assert.equal(validateMediaUrl('https://x.com/user/status/123').platform, 'x');
  assert.equal(validateMediaUrl('https://www.instagram.com/p/ABC/').platform, 'instagram');
  assert.equal(validateMediaUrl('https://vm.tiktok.com/abc/').platform, 'tiktok');
  assert.equal(validateMediaUrl('https://v.douyin.com/abc/').platform, 'douyin');
});

test('rejects malformed, non-HTTPS, credentialed, custom-port and non-allowlisted URLs', () => {
  for (const value of [
    '', 'not a url', 'file:///etc/passwd', 'http://x.com/user/status/123',
    'https://user:pass@x.com/user/status/123', 'https://x.com:8443/user/status/123',
    'https://x.com.attacker.example/user/status/123', 'https://127.0.0.1/private',
    'https://example.com/video',
  ]) assert.throws(() => validateMediaUrl(value), /URL|链接|支持/);
});

test('builds a fixed downloader argument list with no user-controlled paths or options', () => {
  const args = buildMediaDownloadArgs('https://x.com/user/status/123', '/tmp/media/job');
  assert.ok(args.includes('--no-playlist'));
  assert.ok(args.includes('--write-info-json'));
  assert.ok(args.includes('--no-simulate'));
  assert.equal(args.at(-1), 'https://x.com/user/status/123');
  assert.ok(args.includes('/tmp/media/job/%(id)s.%(ext)s'));
  assert.equal(args.some((arg) => arg.toLowerCase().includes('cookie')), false);
});

test('runs a local process and returns validated relative file metadata', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vocal-saga-media-test-'));
  const fakeDownloader = path.join(root, 'fake-downloader');
  const script = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const index = process.argv.indexOf('--output');
const template = process.argv[index + 1];
const output = template.replace('%(id)s.%(ext)s', 'sample-123.mp4');
mkdirSync(path.dirname(output), { recursive: true });
writeFileSync(output, 'fake-media-content');
writeFileSync(output + '.info.json', JSON.stringify({
  title: 'Test media title', extractor_key: 'ExampleExtractor',
  webpage_url: 'https://x.com/example/status/123', duration: 42
}));
console.log('__MEDIA_FILE__' + output);
`;
  await writeFile(fakeDownloader, script, { mode: 0o700 });
  await chmod(fakeDownloader, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await downloadMedia('https://x.com/example/status/123', {
    downloader: fakeDownloader, downloadRoot: path.join(root, 'downloads'), timeoutMs: 5000,
  });
  assert.equal(result.platform, 'x');
  assert.equal(result.title, 'Test media title');
  assert.equal(result.filePath, result.downloadId + '/sample-123.mp4');
  assert.equal(result.sizeBytes, Buffer.byteLength('fake-media-content'));
  assert.equal(result.durationSeconds, 42);
  assert.equal(result.extractor, 'ExampleExtractor');
  const bytes = await readFile(path.join(root, 'downloads', String(result.filePath)));
  assert.equal(bytes.toString(), 'fake-media-content');
});
