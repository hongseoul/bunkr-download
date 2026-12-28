import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runDownload } from '../src/downloader.js';
import { runDownloadWith } from '../src/run-core.js';
import { createFsIo } from '../extension/src/fs-io.js';
import { openDuplicateIndex } from '../src/duplicates-node.js';
import { createIndexSession, duplicateStats, sampleRanges } from '../src/duplicates.js';
import { browserDuplicateIndex } from '../extension/src/duplicates.js';
import { FakeDir, fakePartials } from '../test-support/fake-fs-access.js';
import { serve, tmpDir, rmDir, bytes } from '../test-support/helpers.js';

const body = bytes(900001);
const sqlite = Number(process.versions.node.split('.')[0]) >= 22;

async function fixture(t) {
  const requests = [];
  const server = await serve((req, res) => {
    const range = req.headers.range;
    requests.push(range || 'full');
    if (range && req.url !== '/ignore') {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
      const total = req.url === '/invalid' ? body.length + 1 : body.length;
      res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${total}` });
      res.end(body.subarray(a, b + 1));
    } else res.end(body);
  });
  const root = tmpDir();
  const db = path.join(root, '.index.sqlite');
  const albumDir = path.join(root, 'album');
  const index = await openDuplicateIndex(db);
  t.after(async () => {
    await server.close();
    index.close();
    rmDir(root);
  });
  function run(names, duplicates = index, fileId = '') {
    return runDownload({
      albumDir, duplicates,
      files: names.map(fileName => ({ pageUrl: server.base + '/' + fileName, fileName, sizeBytes: body.length })),
      resolve: async url => ({ url, fileId }),
    });
  }
  return { root, db, albumDir, requests, run, index, server };
}

test('renamed duplicate: checks five bounded ranges, validates changes and deletion', { skip: !sqlite }, async t => {
  const { root, index, run, requests, albumDir } = await fixture(t);
  const original = path.join(root, 'archive', 'nested', 'original.bin');
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, body);
  await index.scan([root]);
  const results = await run(['renamed']);
  assert.equal(results[0].duplicate, true);
  assert.equal(results[0].dest, original);
  assert.equal(fs.existsSync(path.join(albumDir, 'renamed')), false);
  assert.deepEqual(requests, sampleRanges(body.length).map(([a, b]) => `bytes=${a}-${b}`));
  assert.deepEqual(duplicateStats(results), {
    duplicates: 1, savedBytes: body.length, savedTraffic: body.length - 5 * 65536,
  });
  const changed = Buffer.from(body);
  changed[450000] ^= 1;
  fs.writeFileSync(original, changed);
  const [different] = await run(['different']);
  assert.equal(different.skipped, false);
  assert.deepEqual(fs.readFileSync(different.dest), body);
  fs.unlinkSync(different.dest);
  fs.unlinkSync(original);
  assert.equal((await run(['deleted']))[0].skipped, false);
});

test('same-size concurrent transfers share a completed copy, SQLite preserves ID and hash', { skip: !sqlite }, async t => {
  const { index, run, requests, db, root } = await fixture(t);
  const results = await run(['one', 'two'], index, '123');
  assert.deepEqual(requests, ['full']);
  assert.equal(results.filter(r => r.duplicate).length, 1);
  const next = await openDuplicateIndex(db);
  try {
    await next.scan([root]);
    const [hit] = await run(['three'], next, '123');
    assert.equal(hit.duplicate, true);
    assert.equal(next.io.get(hit.dest).fullHash, createHash('sha256').update(body).digest('hex'));
    assert.deepEqual(requests, ['full']);
    await run(['ignore', 'invalid'], next);
    assert.deepEqual(requests.slice(1), ['bytes=0-65535', 'full', 'bytes=0-65535', 'full']);
  } finally {
    next.close();
  }
});

test('flat output verifies same-name, same-size files and preserves different content', { skip: !sqlite }, async t => {
  const { root, index, server } = await fixture(t);
  const original = path.join(root, 'same.bin');
  const other = Buffer.from(body);
  other[0] ^= 1;
  fs.writeFileSync(original, other);
  // A part file from a different album must not be resumed into the new file.
  const oldPartial = original + '.part';
  fs.writeFileSync(oldPartial, other.subarray(0, 512));
  await index.scan([root]);
  const options = {
    albumDir: root, flatOutput: true, duplicates: index, skipExisting: true, checkMagic: false,
    files: [{ pageUrl: `${server.base}/same.bin`, fileName: 'same.bin', sizeBytes: body.length, direct: true }],
  };
  const [downloaded] = await runDownload(options);
  assert.equal(downloaded.ok, true, downloaded.error);
  assert.equal(downloaded.dest, path.join(root, 'same (1).bin'));
  assert.deepEqual(fs.readFileSync(original), other);
  assert.deepEqual(fs.readFileSync(downloaded.dest), body);
  assert.deepEqual(fs.readFileSync(oldPartial), other.subarray(0, 512));
  const [duplicate] = await runDownload(options);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.dest, downloaded.dest);
  assert.equal(fs.existsSync(path.join(root, 'same (2).bin')), false);
});

test('one queue scan covers renamed files in later albums and ignores partial downloads', { skip: !sqlite }, async t => {
  const { root, index, run, requests } = await fixture(t);
  fs.writeFileSync(path.join(root, 'unfinished.part'), body);
  const session = createIndexSession(async () => index);
  const payload = { outputDir: root, globalDuplicates: true, duplicateSession: 'queue' };
  assert.equal(await session({ ...payload, globalDuplicates: false }), undefined);
  const first = await session({ ...payload, jobId: 'a' });
  await run(['first'], first);
  const second = await session({ ...payload, jobId: 'b' });
  assert.equal(first, second);
  const [hit] = await run(['renamed'], second);
  assert.equal(hit.duplicate, true);
  assert.equal(requests[0], 'full');
  assert.equal(requests.length, 6);
});

test('extension excludes unfinished files and hashes small files in one request', async t => {
  const root = new FakeDir();
  const partials = fakePartials();
  const data = Buffer.from('hello');
  root.write('a/file', data);
  root.write('a/temp', data);
  await partials.set('root/a/temp');
  const index = browserDuplicateIndex(async () => root, partials);
  const rows = new Map();
  index.io.get = key => rows.get(key);
  index.io.put = row => rows.set(row.path, row);
  const server = await serve((req, res) => {
    assert.equal(req.headers.range, 'bytes=0-4');
    res.writeHead(206, { 'Content-Range': 'bytes 0-4/5' });
    res.end(data);
  });
  t.after(server.close);
  await index.scan(['root']);
  assert.equal(index.sizes.get(5).size, 1);
  const match = await index.find({ size: 5, url: server.base, progress: { probed: 0 } });
  assert.equal(match.path, 'root/a/file');
  await index.record(match.path, '42');
  assert.equal(rows.get(match.path).fullHash, createHash('sha256').update(data).digest('hex'));
});

test('extension flat output preserves same-name files and still skips global duplicates', async t => {
  const root = new FakeDir('root');
  const partials = fakePartials();
  const io = createFsIo({ getRoot: async () => root, partials });
  const data = Buffer.from('new content');
  const existing = Buffer.from('old content');
  root.write('clip.bin', existing);
  root.write('clip (1).bin', Buffer.from('other partial'));
  await partials.set('root/clip (1).bin', 'different source');
  const index = browserDuplicateIndex(async () => root, partials);
  const rows = new Map();
  index.io.get = key => rows.get(key);
  index.io.put = row => rows.set(row.path, row);
  const server = await serve((req, res) => {
    if (req.headers.range) res.writeHead(206, { 'Content-Range': `bytes 0-${data.length - 1}/${data.length}` });
    else res.writeHead(200, { 'Content-Length': data.length });
    res.end(data);
  });
  t.after(server.close);
  await index.scan(['root']);
  const options = {
    io, albumDir: 'root', flatOutput: true, duplicates: index, skipExisting: true, checkMagic: false,
    files: [{ pageUrl: `${server.base}/clip.bin`, fileName: 'clip.bin', sizeBytes: data.length, direct: true }],
  };
  const [downloaded] = await runDownloadWith(options);
  assert.equal(downloaded.ok, true, downloaded.error);
  assert.equal(downloaded.dest, 'root/clip (2).bin');
  assert.deepEqual(root.read('clip.bin'), existing);
  assert.deepEqual(root.read('clip (1).bin'), Buffer.from('other partial'));
  assert.deepEqual(root.read('clip (2).bin'), data);
  const [duplicate] = await runDownloadWith(options);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.dest, downloaded.dest);
  assert.equal(root.read('clip (3).bin'), null);
});
