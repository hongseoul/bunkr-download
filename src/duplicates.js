const BLOCK = 64 * 1024;

export function sampleRanges(size) {
  if (size <= 5 * BLOCK) return [[0, size - 1]];
  return Array.from({ length: 5 }, (_, i) => {
    const start = Math.floor((size - BLOCK) * i / 4);
    return [start, start + BLOCK - 1];
  });
}

async function fingerprint(size, read) {
  const bytes = new Uint8Array(Math.min(size, BLOCK * 5));
  let offset = 0;
  for (const [start, end] of sampleRanges(size)) {
    const chunk = await read(start, end);
    if (chunk.length !== end - start + 1) throw new Error('Short sample');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

// Bound the read even when a CDN ignores Range or sends a malformed response.
export async function readRange(response, start, end, size) {
  const { body, status, headers } = response;
  try {
    const range = headers.get('content-range');
    const encoding = headers.get('content-encoding');
    if (status !== 206 || range !== `bytes ${start}-${end}/${size}` || (encoding && encoding !== 'identity')) {
      throw new Error('Invalid Range response');
    }
    const bytes = new Uint8Array(end - start + 1);
    let offset = 0;
    for await (const chunk of body) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes.subarray(0, offset);
  } finally {
    if (body?.destroy) body.destroy();
    else await body?.cancel().catch(() => {});
  }
}

function sameVersion(a, b) {
  return a && b && a.path === b.path && a.size === b.size && a.modified === b.modified;
}

export function duplicateStats(results) {
  let duplicates = 0;
  let savedBytes = 0;
  let savedTraffic = 0;
  for (const r of results) {
    if (r.duplicate) duplicates++;
    savedBytes += r.savedBytes || 0;
    savedTraffic += (r.savedBytes || 0) - (r.probed || 0);
  }
  return { duplicates, savedBytes, savedTraffic };
}

// Reuse the scan across consecutive albums in a single queue run.
export function createIndexSession(open) {
  let current;
  return async (payload, signal) => {
    if (!payload.globalDuplicates) return;
    const roots = [payload.outputDir, ...(payload.duplicateFolders || [])];
    const key = JSON.stringify([payload.duplicateSession || payload.jobId, roots]);
    if (current?.key !== key) {
      current?.index.close?.();
      const index = await open();
      current = { key, index, ready: index.scan(roots, signal) };
    }
    const session = current;
    await session.ready;
    return session.index;
  };
}

// Only paths discovered in the selected roots are eligible. Persistent hashes are
// a cache, never evidence on their own that a file still exists.
export class DuplicateIndex {
  constructor(io) {
    this.io = io;
    this.warnings = [];
    this.sizes = new Map();
    this.locks = new Map();
  }

  add(entry) {
    if (!entry.size || /(?:\.part|\.crswap|\.tmp|[\\/]errors\.log)$/i.test(entry.path)) return;
    if (!this.sizes.has(entry.size)) this.sizes.set(entry.size, new Map());
    this.sizes.get(entry.size).set(entry.path, entry);
  }

  async scan(roots, signal) {
    for (const root of new Set(roots)) {
      try {
        for await (const entry of this.io.walk(root, signal)) {
          signal?.throwIfAborted();
          this.add(entry);
        }
      } catch (error) {
        if (signal?.aborted) return;
        this.warnings.push(error.message);
      }
    }
  }

  async remoteSize(url, referer, signal) {
    const timeout = AbortSignal.timeout(15000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const size = await this.io.head(url, referer, requestSignal).catch(() => 0);
    return Number.isSafeInteger(size) && size > 0 ? size : 0;
  }

  // Serialize only same-size transfers, including registering the completed file.
  async acquire(size) {
    if (!size) return () => {};
    const previous = this.locks.get(size);
    let unlock;
    const current = new Promise(resolve => { unlock = resolve; });
    this.locks.set(size, current);
    await previous;
    return () => {
      if (this.locks.get(size) === current) this.locks.delete(size);
      unlock();
    };
  }

  async find({ size, fileId, url, referer, signal, progress }) {
    const candidates = this.sizes.get(size);
    if (!candidates) return null;
    const valid = [];
    for (const entry of candidates.values()) {
      signal?.throwIfAborted();
      try {
        const local = await this.io.stat(entry.path);
        if (local.size !== size) continue;
        const cached = await this.io.get(entry.path);
        const row = sameVersion(local, cached) ? cached : local;
        if (fileId && row.fileId === fileId && row.fullHash) return { path: row.path, method: 'ID' };
        valid.push(row);
      } catch (error) {
        signal?.throwIfAborted();
        if (error.code !== 'ENOENT' && error.name !== 'NotFoundError') this.warnings.push(error.message);
      }
    }
    if (!valid.length) return null;
    const remote = await fingerprint(size, async (start, end) => {
      const timeout = AbortSignal.timeout(15000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const bytes = await this.io.range({ url, referer, start, end, size, signal: requestSignal });
      progress.probed += bytes.length;
      return bytes;
    });
    for (const row of valid) {
      signal?.throwIfAborted();
      try {
        if (!row.sample) {
          row.sample = await fingerprint(size, (a, b) => this.io.read(row.path, a, b));
          await this.io.put(row);
        }
        if (remote === row.sample && sameVersion(row, await this.io.stat(row.path))) {
          return { path: row.path, method: size <= 5 * BLOCK ? 'SHA-256' : '5 samples' };
        }
      } catch (error) {
        signal?.throwIfAborted();
        this.warnings.push(error.message);
      }
    }
    return null;
  }

  async record(path, fileId, signal) {
    const row = await this.io.stat(path);
    if (!row.size) return;
    row.fullHash = await this.io.hash(path, signal);
    row.sample = row.size <= 5 * BLOCK ? row.fullHash
      : await fingerprint(row.size, (a, b) => this.io.read(path, a, b));
    if (!sameVersion(row, await this.io.stat(path))) return;
    row.fileId = fileId;
    this.add(row);
    await this.io.put(row);
  }
}
