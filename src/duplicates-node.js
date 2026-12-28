import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { downloadClient } from './net.js';
import { DuplicateIndex, readRange } from './duplicates.js';

async function stat(file) {
  const info = await fs.lstat(file);
  if (!info.isFile()) throw new Error('Not a regular file');
  return { path: file, size: info.size, modified: `${info.mtimeMs}:${info.ctimeMs}:${info.ino}` };
}

async function* walk(root, signal) {
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const file = path.join(root, entry.name);
    try {
      if (entry.isDirectory()) yield* walk(file, signal);
      else if (entry.isFile()) yield await stat(file);
    } catch {
      signal?.throwIfAborted();
    }
  }
}

async function read(file, start, end) {
  const handle = await fs.open(file, 'r');
  try {
    const bytes = Buffer.alloc(end - start + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function hash(file, signal) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) digest.update(chunk);
  return digest.digest('hex');
}

async function head(url, referer, signal) {
  const response = await downloadClient.head(url, {
    signal, timeout: 15000, headers: { 'Accept-Encoding': 'identity', Referer: referer },
  });
  return Number(response.headers['content-length']);
}

async function range({ url, referer, start, end, size, signal }) {
  const response = await downloadClient.get(url, {
    signal, responseType: 'stream', decompress: false, validateStatus: () => true,
    headers: { 'Accept-Encoding': 'identity', Referer: referer, Range: `bytes=${start}-${end}` },
  });
  return readRange({ status: response.status, headers: response.headers, body: response.data }, start, end, size);
}

export async function openDuplicateIndex(database) {
  const { DatabaseSync } = await import('node:sqlite').catch(() => {
    throw new Error('Global duplicates requires Node.js 22.13 or newer with SQLite support');
  });
  const db = new DatabaseSync(database);
  db.exec('CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, metadata TEXT NOT NULL)');
  const lookup = db.prepare('SELECT metadata FROM files WHERE path = ?');
  const save = db.prepare('INSERT OR REPLACE INTO files VALUES (?, ?)');
  const index = new DuplicateIndex({
    stat, walk, read, hash, range, head,
    get: file => JSON.parse(lookup.get(file)?.metadata || 'null'),
    put: row => save.run(row.path, JSON.stringify(row)),
  });
  index.close = () => db.close();
  return index;
}
