// Zero-deletion filesystem primitives:
// - 8-slot bounded atomic writes (write tmp slot + renameSync with Windows transient retries)
// - Kernel openSync('wx') cross-process locks with .done slot release, clock-skew-safe dead-PID reclaim
// - Bounded 2-slot log rotation (watch.log -> watch.prev.log)
// - Native realpath resolution compatible with Windows NTFS junctions and 8.3 short names

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP_SLOT_MASK = 7;
let tmpSeq = 0;
const activeInProcessLocks = new Set();

const EMPTY_LOCK_GRACE_MS = 300;
const DEFAULT_LOCK_TIMEOUT_MS = 8000;
const DEFAULT_LOCK_STALE_MS = 30000;
const MAX_LOG_BYTES = 128 * 1024;
const WINDOWS_TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export function ensureDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function normalizeComparePath(inputPath) {
  const resolved = path.resolve(inputPath);
  const trimmed =
    resolved.length > 1 && !/^[A-Za-z]:\\$/.test(resolved)
      ? resolved.replace(/[\\/]+$/, '')
      : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function realpathNearestNative(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingTail = [];
  let cursor = resolved;
  for (let i = 0; i < 64; i += 1) {
    try {
      const realBase = fs.realpathSync.native(cursor);
      return missingTail.length > 0 ? path.join(realBase, ...missingTail) : realBase;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          return missingTail.length > 0 ? path.join(cursor, ...missingTail) : cursor;
        }
        missingTail.unshift(path.basename(cursor));
        cursor = parent;
        continue;
      }
      throw err;
    }
  }
  return resolved;
}

export function isFilesystemRoot(targetPath) {
  const check = (p) => {
    const resolved = path.resolve(p);
    return path.dirname(resolved) === resolved;
  };
  if (check(targetPath)) return true;
  try {
    return check(realpathNearestNative(targetPath));
  } catch {
    return false;
  }
}

export function isSameOrSubpath(parentPath, candidatePath) {
  const parentNorm = normalizeComparePath(parentPath);
  const candNorm = normalizeComparePath(candidatePath);
  if (parentNorm === candNorm) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = parentNorm.endsWith(sep) ? parentNorm : parentNorm + sep;
  return candNorm.startsWith(prefix);
}

export function isCliEntrypoint(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const selfReal = normalizeComparePath(fs.realpathSync.native(fileURLToPath(metaUrl)));
    const argReal = normalizeComparePath(fs.realpathSync.native(path.resolve(argv1)));
    return selfReal === argReal;
  } catch {
    return normalizeComparePath(fileURLToPath(metaUrl)) === normalizeComparePath(argv1);
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function sleepSyncMs(ms) {
  const clamped = Math.max(1, Math.min(5000, Math.floor(ms)));
  const sab = new SharedArrayBuffer(4);
  const arr = new Int32Array(sab);
  Atomics.wait(arr, 0, 0, clamped);
}

export function renameWithRetrySync(srcPath, dstPath, maxAttempts = 8) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.renameSync(srcPath, dstPath);
      return true;
    } catch (err) {
      lastErr = err;
      if (err && err.code === 'ENOENT') {
        return false;
      }
      if (err && WINDOWS_TRANSIENT_CODES.has(err.code) && attempt + 1 < maxAttempts) {
        sleepSyncMs(15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;
  return false;
}

export function atomicWriteFileSync(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDirSync(dir);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    tmpSeq = (tmpSeq + 1) & 0xffff;
    const slot = (process.pid ^ Date.now() ^ tmpSeq ^ attempt) & TMP_SLOT_MASK;
    const tmpPath = `${filePath}.tmp.${slot}`;
    try {
      fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && WINDOWS_TRANSIENT_CODES.has(err.code)) {
        try {
          if (fs.lstatSync(filePath).isDirectory()) {
            const dirErr = new Error(`Target file path is a directory: ${filePath}`);
            dirErr.code = 'EISDIR';
            throw dirErr;
          }
        } catch (stErr) {
          if (stErr && stErr.code === 'EISDIR') throw stErr;
        }
      }
      if (
        err &&
        (WINDOWS_TRANSIENT_CODES.has(err.code) || err.code === 'ENOENT') &&
        attempt < 7
      ) {
        sleepSyncMs(15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export function atomicWriteJsonSync(filePath, obj) {
  atomicWriteFileSync(filePath, JSON.stringify(obj, null, 2) + '\n');
}

export function readJsonSafeSync(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return JSON.parse(clean);
  } catch {
    return fallback;
  }
}

function parseLockRecord(heldPath) {
  try {
    const stat = fs.statSync(heldPath);
    const raw = fs.readFileSync(heldPath, 'utf8').trim();
    if (!raw) {
      return { empty: true, ageMs: Math.max(0, Date.now() - stat.mtimeMs), data: null };
    }
    const parsed = JSON.parse(raw);
    const ts = typeof parsed.ts === 'number' ? parsed.ts : stat.mtimeMs;
    return { empty: false, ageMs: Math.max(0, Date.now() - ts), data: parsed };
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    try {
      const stat = fs.statSync(heldPath);
      return { empty: true, ageMs: Math.max(0, Date.now() - stat.mtimeMs), data: null };
    } catch {
      return null;
    }
  }
}

function tryReclaimStaleLock(lockPath, opts) {
  const heldPath = `${lockPath}.held`;
  const donePath = `${lockPath}.done`;
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimDonePath = `${lockPath}.reclaim.done`;
  const rec = parseLockRecord(heldPath);
  if (!rec) return false;

  // Dead PID with valid parsed JSON is immediately reclaimable (immune to NTP clock skew).
  const holderPid = rec.data?.pid;
  const deadPid = !rec.empty && Number.isInteger(holderPid) && !isPidAlive(holderPid);
  const isStale = rec.empty
    ? rec.ageMs >= EMPTY_LOCK_GRACE_MS
    : opts.pidBound
      ? deadPid
      : deadPid || rec.ageMs >= opts.staleMs;

  if (!isStale) return false;

  let rfd = null;
  try {
    rfd = fs.openSync(reclaimPath, 'wx', 0o600);
    fs.writeSync(rfd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    fs.closeSync(rfd);
    rfd = null;
  } catch (err) {
    if (rfd !== null) {
      try {
        fs.closeSync(rfd);
      } catch {}
    }
    if (err && err.code === 'EEXIST') {
      const rrec = parseLockRecord(reclaimPath);
      const rDead = rrec && !rrec.empty && Number.isInteger(rrec.data?.pid) && !isPidAlive(rrec.data.pid);
      if (rrec && (rDead || rrec.ageMs >= Math.max(2000, EMPTY_LOCK_GRACE_MS * 4))) {
        try {
          renameWithRetrySync(reclaimPath, reclaimDonePath);
        } catch {}
      }
      return false;
    }
    return false;
  }

  try {
    const confirm = parseLockRecord(heldPath);
    if (!confirm) return true;
    const sameHolder =
      (rec.empty && confirm.empty) ||
      (rec.data?.token && confirm.data?.token === rec.data.token);
    if (sameHolder) {
      try {
        renameWithRetrySync(heldPath, donePath);
      } catch {}
      return true;
    }
    return false;
  } finally {
    try {
      renameWithRetrySync(reclaimPath, reclaimDonePath);
    } catch {}
  }
}

export function acquireFileLockSync(lockPath, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const pidBound = Boolean(options.pidBound);
  const metadata = options.metadata && typeof options.metadata === 'object' ? options.metadata : {};

  const normKey = normalizeComparePath(lockPath);
  if (activeInProcessLocks.has(normKey)) {
    const err = new Error(`Reentrant lock acquisition rejected for ${lockPath}`);
    err.code = 'ELOCK_REENTRANT';
    throw err;
  }

  ensureDirSync(path.dirname(lockPath));
  const heldPath = `${lockPath}.held`;
  const donePath = `${lockPath}.done`;
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + Math.max(0, timeoutMs);

  while (true) {
    let fd = null;
    try {
      fd = fs.openSync(heldPath, 'wx', 0o600);
      const payload = JSON.stringify({
        pid: process.pid,
        ts: Date.now(),
        token,
        ...metadata,
      });
      fs.writeSync(fd, payload);
      fs.closeSync(fd);
      fd = null;
      activeInProcessLocks.add(normKey);

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        activeInProcessLocks.delete(normKey);
        try {
          const cur = parseLockRecord(heldPath);
          if (cur && cur.data?.token === token) {
            renameWithRetrySync(heldPath, donePath, 10);
          }
        } catch {}
      };
      return { token, heldPath, release };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      if (!err || (err.code !== 'EEXIST' && !WINDOWS_TRANSIENT_CODES.has(err.code))) {
        throw err;
      }
      tryReclaimStaleLock(lockPath, { staleMs, pidBound });
      if (Date.now() >= deadline) {
        const holder = parseLockRecord(heldPath)?.data || null;
        const lockErr = new Error(`Failed to acquire lock ${lockPath}`);
        lockErr.code = 'ELOCK_BUSY';
        lockErr.holder = holder;
        throw lockErr;
      }
      sleepSyncMs(35);
    }
  }
}

export function readLockHolderSync(lockPath) {
  const heldPath = `${lockPath}.held`;
  const rec = parseLockRecord(heldPath);
  if (!rec || rec.empty || !rec.data) return null;
  return {
    ...rec.data,
    alive: isPidAlive(rec.data.pid),
    ageMs: rec.ageMs,
  };
}

export function withFileLockSync(lockPath, fn, options = {}) {
  const handle = acquireFileLockSync(lockPath, options);
  try {
    return fn();
  } finally {
    handle.release();
  }
}

export function appendBoundedLogSync(logPath, line, maxBytes = MAX_LOG_BYTES) {
  ensureDirSync(path.dirname(logPath));
  const prevPath = logPath.endsWith('.log')
    ? logPath.slice(0, -4) + '.prev.log'
    : `${logPath}.prev`;
  const entry = line.endsWith('\n') ? line : line + '\n';
  try {
    const stat = fs.statSync(logPath);
    if (stat.size + Buffer.byteLength(entry, 'utf8') > maxBytes) {
      try {
        renameWithRetrySync(logPath, prevPath, 6);
      } catch {}
    }
  } catch {}
  fs.appendFileSync(logPath, entry, { encoding: 'utf8', mode: 0o600 });
}

export function readBoundedLogTailSync(logPath, maxLines = 40) {
  const limit = Math.max(1, Math.min(500, Number(maxLines) || 40));
  const prevPath = logPath.endsWith('.log')
    ? logPath.slice(0, -4) + '.prev.log'
    : `${logPath}.prev`;

  const chunks = [];
  for (const p of [prevPath, logPath]) {
    try {
      const content = fs.readFileSync(p, 'utf8');
      if (content) chunks.push(content);
    } catch {}
  }
  if (chunks.length === 0) return [];
  const allLines = chunks.join('').split(/\r?\n/).filter((l) => l.length > 0);
  return allLines.slice(-limit);
}
