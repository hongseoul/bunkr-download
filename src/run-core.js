/**
 * Platform-neutral download runner shared by the CLI, the Electron app and the Chrome
 * extension. Everything that touches a file system goes through `io`, so each platform
 * plugs in its own writer while the scheduling, retries, maintenance waits, name
 * de-duplication and progress events stay identical.
 */

import pLimit from 'p-limit';
import { resolveMediaUrl, sanitize } from './parser.js';
import { shouldSkipLocal } from './local-core.js';
import { cipherFileName } from './name-cipher.js';
import { abortError, isAbortError, sleep } from './net-core.js';

/**
 * @typedef {object} RunIo
 * @property {(dir: string) => (void | Promise<void>)} ensureDir
 * @property {(...parts: string[]) => string} join
 * @property {(p: string) => string} basename
 * @property {(p: string) => string} extname
 * @property {(dest: string, o: { expectedSize: number, checkMagic: boolean }) => Promise<import('./local-core.js').MatchResult>} checkDestFile
 * @property {(p: object) => Promise<string>} downloadFile  same contract as downloader.js downloadFile
 */

/** Last path segment of a URL, decoded ("" when there is none). */
export function filenameFromUrl(url) {
  let pathname;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = String(url || '').split(/[?#]/)[0];
  }
  const base = pathname.split('/').filter(Boolean).pop();
  if (!base) return '';
  try {
    return decodeURIComponent(base).replace(/\+/g, ' ');
  } catch {
    return base;
  }
}

/**
 * Parallel downloads allowed per CDN server. Bunkr's servers answer 503 to a third
 * connection from the same IP and let it in again as soon as one closes (checked 2026-11-23).
 */
export const PER_HOST_LIMIT = 2;

/** How many files may resolve their links ahead of a free download slot. */
const RESOLVE_AHEAD = 2;

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** True when a signed CDN link (`ex` = expiry, Unix seconds) has less than 10 minutes left. */
function expiresSoon(url) {
  let ex = 0;
  try {
    ex = Number(new URL(url).searchParams.get('ex')) || 0;
  } catch {
    return false;
  }
  return ex > 0 && ex * 1000 - Date.now() < 10 * 60_000;
}

/**
 * Pick a file name that does not collide with another file of the same run.
 * @param {RunIo} io
 * @param {string} albumDir
 * @param {string} name
 * @param {Set<string>} taken  lowercased full paths already used in this run
 */
function uniqueDest(io, albumDir, name, taken) {
  const ext = io.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = name;
  for (let n = 1; taken.has(io.join(albumDir, candidate).toLowerCase()); n++) {
    candidate = `${stem} (${n})${ext}`;
  }
  const full = io.join(albumDir, candidate);
  taken.add(full.toLowerCase());
  return full;
}

/**
 * Shared download engine.
 *
 * Files go through a small resolve pool (Bunkr rate-limits file-page requests hard) and
 * a larger download pool. Progress is reported through `onEvent`; every event carries
 * running counters, so a UI can render it without keeping state.
 *
 * Event stages: resolving | checking | waiting | downloading | chunk | retry | skipped | done | failed
 *
 * @param {object} opts
 * @param {RunIo} opts.io
 * @param {string} opts.albumDir
 * @param {boolean} [opts.flatOutput=false] preserve files in a shared destination folder
 * @param {string} [opts.albumUrl]  used as Referer when resolving
 * @param {Array<{ pageUrl: string, fileName?: string, sizeBytes?: number, direct?: boolean }>} opts.files
 * @param {number} [opts.concurrency=4]
 * @param {(ev: object) => void} [opts.onEvent]
 * @param {AbortSignal} [opts.signal]
 * @param {import('./duplicates.js').DuplicateIndex} [opts.duplicates]
 * @param {boolean} [opts.skipExisting=false]
 * @param {boolean} [opts.checkMagic=true]
 * @param {boolean} [opts.redownloadMismatch=true]
 * @param {import('./name-cipher.js').NameRule[]} [opts.nameRules]
 * @param {number} [opts.maxRetries=5]
 * @param {number} [opts.retryBaseMs=800]
 * @param {'backoff'|'skip'} [opts.maintenanceStrategy='backoff']
 * @param {number[]} [opts.maintenanceDelaysMs]
 * @param {number} [opts.perHostLimit=PER_HOST_LIMIT]  parallel downloads per CDN server
 * @param {(pageUrl: string, referer: string, o: { signal?: AbortSignal }) => Promise<string|{url: string, filename?: string}>} [opts.resolve]
 * @returns {Promise<Array<{ url: string, ok: boolean, dest?: string, skipped?: boolean, stopped?: boolean, error?: string, reason?: string }>>}
 */
export async function runDownloadWith({
  io,
  albumDir,
  flatOutput = false,
  albumUrl = '',
  files,
  concurrency = 4,
  onEvent = () => {},
  signal,
  duplicates,
  skipExisting = false,
  checkMagic = true,
  redownloadMismatch = true,
  nameRules = [],
  maxRetries = 5,
  retryBaseMs = 800,
  maintenanceStrategy = 'backoff',
  maintenanceDelaysMs = [120_000, 300_000, 600_000],
  perHostLimit = PER_HOST_LIMIT,
  resolve = resolveMediaUrl,
}) {
  await io.ensureDir(albumDir);
  const resolveLimit = pLimit(Math.min(2, concurrency));
  const downloadLimit = pLimit(concurrency);
  // Files in progress: downloading, or resolved and waiting for a slot. The extra room lets
  // the next links resolve while the current files download, so there is no pause between them.
  const inFlight = pLimit(concurrency + RESOLVE_AHEAD);
  const hostLimits = new Map();
  const hostLimit = (url) => {
    const host = hostOf(url);
    if (!hostLimits.has(host)) hostLimits.set(host, pLimit(Math.max(1, perHostLimit)));
    return hostLimits.get(host);
  };

  const total = files.length;
  const counters = { completed: 0, failed: 0, skipped: 0 };
  const emit = (index, file, stage, info = {}) =>
    onEvent({ index, pageUrl: file.pageUrl, stage, total, ...counters, ...info });

  // Names known from the listing are de-duplicated in album order, so repeated runs give
  // the same `name (1).ext` to the same file regardless of which request finishes first.
  const taken = new Set();
  const planned = files.map((f) => {
    if (flatOutput || !f.fileName) return null;
    const base = cipherFileName(sanitize(f.fileName), nameRules);
    return { base, dest: uniqueDest(io, albumDir, base, taken) };
  });

  const settle = (index, file, result) => {
    if (result.stopped) return result;
    counters.completed++;
    if (!result.ok) counters.failed++;
    else if (result.skipped) counters.skipped++;
    return result;
  };

  // Each file resolves its link (at most two resolves at once), then waits for a slot on its
  // CDN server and a slot in the overall pool. A link that is close to expiring after the
  // wait is resolved again.
  const tasks = files.map((file, index) =>
    inFlight(async () => {
      if (signal?.aborted) return { url: file.pageUrl, ok: false, stopped: true };

      const resolveNow = () =>
        resolveLimit(() => {
          if (signal?.aborted) throw abortError();
          emit(index, file, 'resolving');
          return resolveWithMaintenance();
        });

      let resolved;
      try {
        resolved = await resolveNow();
      } catch (e) {
        if (signal?.aborted || isAbortError(e)) return { url: file.pageUrl, ok: false, stopped: true };
        const r = settle(index, file, { url: file.pageUrl, ok: false, error: e.message });
        emit(index, file, 'failed', { error: e.message });
        return r;
      }

      async function resolveWithMaintenance() {
        // Direct CDN links are not Bunkr file pages: there is nothing to resolve.
        if (file.direct) return { url: file.pageUrl };
        for (let i = 0; ; i++) {
          try {
            return await resolve(file.pageUrl, albumUrl, { signal });
          } catch (e) {
            if (!e.maintenance) throw e;
            if (maintenanceStrategy === 'skip' || i >= maintenanceDelaysMs.length) {
              throw new Error('Bunkr is under maintenance - try again later');
            }
            emit(index, file, 'waiting', { reason: 'maintenance', delayMs: maintenanceDelaysMs[i] });
            await sleep(maintenanceDelaysMs[i], signal);
          }
        }
      }

      let directUrl = typeof resolved === 'string' ? resolved : resolved.url;
      const resolvedName = typeof resolved === 'object' && resolved.filename ? resolved.filename : '';

      return hostLimit(directUrl)(() => downloadLimit(async () => {
        if (signal?.aborted) return { url: file.pageUrl, ok: false, stopped: true };
        const size = file.sizeBytes || await duplicates?.remoteSize(directUrl, file.pageUrl, signal);
        const release = await duplicates?.acquire(size);
        try {
          signal?.throwIfAborted();
          if (!file.direct && expiresSoon(directUrl)) {
            const again = await resolveNow();
            directUrl = typeof again === 'string' ? again : again.url;
          }
          const wanted = cipherFileName(
            sanitize(resolvedName || file.fileName || filenameFromUrl(directUrl) || 'unknown'),
            nameRules
          );
          const plan = planned[index];
          const dest = flatOutput ? io.join(albumDir, wanted)
            : plan && plan.base === wanted ? plan.dest : uniqueDest(io, albumDir, wanted, taken);
          const name = io.basename(dest);

          // In a shared folder a matching name and size may be a different file.
          // Let the global content check make the skip decision when it is enabled.
          if (skipExisting && !(flatOutput && duplicates)) {
            const match = await io.checkDestFile(dest, { expectedSize: file.sizeBytes || 0, checkMagic });
            if (shouldSkipLocal(match, { skipExisting, redownloadMismatch })) {
              const r = settle(index, file, { url: file.pageUrl, ok: true, dest, skipped: true, reason: match.reason });
              emit(index, file, 'skipped', { fileName: name, dest, reason: match.reason });
              return r;
            }
            if (!flatOutput && match.local && match.status !== 'missing') {
              emit(index, file, 'retry', { fileName: name, reason: `re-download: ${match.reason}` });
            }
          }

          const fileId = resolved?.fileId || '';
          const progress = { probed: 0 };
          if (duplicates && size > 0) {
            emit(index, file, 'checking', { fileName: name });
            const match = await duplicates.find({
              size, fileId, url: directUrl, referer: file.pageUrl, signal, progress,
            }).catch(() => null);
            signal?.throwIfAborted();
            if (match) {
              const info = {
                dest: match.path, duplicate: true, savedBytes: size, ...progress,
                reason: `Global duplicate (${match.method})`,
              };
              const result = settle(index, file, { url: file.pageUrl, ok: true, skipped: true, ...info });
              emit(index, file, 'skipped', { fileName: name, ...info });
              return result;
            }
          }

          emit(index, file, 'downloading', { fileName: name });
          const finalDest = await io.downloadFile({
            url: directUrl,
            referer: file.pageUrl,
            dest,
            flatOutput,
            sourceKey: file.pageUrl,
            expectedSize: file.sizeBytes || 0,
            maxRetries,
            retryBaseMs,
            signal,
            onProgress: (recv, sizeTotal) => emit(index, file, 'chunk', { recv, fileTotal: sizeTotal }),
            onRetry: (err, attempt, delayMs) =>
              emit(index, file, 'retry', { fileName: name, attempt, delayMs, reason: err.message }),
          });
          // A cache failure must not turn a completed download into a failed transfer.
          if (duplicates) {
            try {
              await duplicates.record(finalDest, fileId, signal);
            } catch (error) {
              if (!signal?.aborted) duplicates.warnings.push(error.message);
            }
          }
          const r = settle(index, file, { url: file.pageUrl, ok: true, dest: finalDest, skipped: false, ...progress });
          emit(index, file, 'done', { dest: finalDest });
          return r;
        } catch (e) {
          if (signal?.aborted || isAbortError(e)) return { url: file.pageUrl, ok: false, stopped: true };
          const r = settle(index, file, { url: file.pageUrl, ok: false, error: e.message });
          emit(index, file, 'failed', { error: e.message });
          return r;
        } finally {
          release?.();
        }
      }));
    })
  );

  return Promise.all(tasks);
}
