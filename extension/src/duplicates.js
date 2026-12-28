import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { DuplicateIndex, readRange } from '../../src/duplicates.js';
import { applyRequestHeaders } from './header-rules.js';
import { idbGet, idbPut, idbPartials } from './idb.js';
import { folderHandle } from './folders.js';

export function browserDuplicateIndex(getRoot = folderHandle, partials = idbPartials) {
  const handles = new Map();

  async function* walk(root, signal) {
    const dir = await getRoot(root);
    yield* visit(dir, root, signal);
  }

  async function* visit(dir, prefix, signal) {
    for await (const [name, handle] of dir.entries()) {
      signal?.throwIfAborted();
      if (name.startsWith('.') || name.endsWith('.crswap')) continue;
      const path = prefix + '/' + name;
      try {
        if (handle.kind === 'directory') yield* visit(handle, path, signal);
        else {
          handles.set(path, handle);
          yield await stat(path);
        }
      } catch {
        signal?.throwIfAborted();
      }
    }
  }

  async function open(path) {
    if (!handles.has(path)) {
      const [label, ...parts] = path.split('/');
      const name = parts.pop();
      let dir = await getRoot(label);
      for (const part of parts) dir = await dir.getDirectoryHandle(part);
      handles.set(path, await dir.getFileHandle(name));
    }
    return handles.get(path).getFile();
  }

  async function stat(path) {
    if (await partials.has(path)) throw new Error('Partial download');
    const file = await open(path);
    return { path, size: file.size, modified: file.lastModified };
  }

  async function hash(path, signal) {
    const digest = sha256.create();
    for await (const chunk of (await open(path)).stream()) {
      signal?.throwIfAborted();
      digest.update(chunk);
    }
    return bytesToHex(digest.digest());
  }

  async function head(url, referer, signal) {
    if (referer) await applyRequestHeaders(url, { referer });
    const response = await fetch(url, { method: 'HEAD', signal, cache: 'no-store' });
    return response.ok ? Number(response.headers.get('content-length')) : 0;
  }

  async function range({ url, referer, start, end, size, signal }) {
    if (referer) await applyRequestHeaders(url, { referer });
    const response = await fetch(url, {
      headers: { Range: `bytes=${start}-${end}` }, signal, cache: 'no-store',
    });
    return readRange(response, start, end, size);
  }

  return new DuplicateIndex({
    walk, stat, hash, range, head,
    read: async (path, a, b) => new Uint8Array(await (await open(path)).slice(a, b + 1).arrayBuffer()),
    get: path => idbGet('duplicates', path),
    put: row => idbPut('duplicates', row.path, row),
  });
}
