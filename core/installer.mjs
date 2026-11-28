// Pure-copy Antigravity plugin installer (zero symlinks, zero host config.json edits,
// strict Windows path bypass defense, full preflight with zero partial residue).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  ensureDirSync,
  isFilesystemRoot,
  isSameOrSubpath,
  normalizeComparePath,
  readJsonSafeSync,
  realpathNearestNative,
} from './fs-utils.mjs';
import { deriveColabCliFromPython, getPluginRoot } from './config.mjs';

export const PLUGIN_DIR_NAME = 'colab-watch';

export const BUNDLE_FILES = Object.freeze([
  'plugin.json',
  'package.json',
  'README.md',
  'LICENSE',
  'assets/logo.svg',
  'skills/colab-watch/SKILL.md',
  'bin/colab-watch.mjs',
  'core/fs-utils.mjs',
  'core/redact.mjs',
  'core/priority.mjs',
  'core/config.mjs',
  'core/bridge.mjs',
  'core/notify.mjs',
  'core/watch-engine.mjs',
  'core/installer.mjs',
  'scripts/colab_bridge.py',
  'scripts/notify.ps1',
]);

export function assertSafeLocalPath(rawInput, label) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    throw new Error(`${label} cannot be empty`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawInput)) {
    throw new Error(`${label} contains illegal control characters`);
  }
  if (rawInput !== rawInput.trim()) {
    throw new Error(`Refusing leading or trailing whitespace in ${label}: "${rawInput}"`);
  }
  const trimmed = rawInput;

  // Block UNC / loopback administrative shares (including mixed slashes /\ or \/) and device prefixes
  if (/^[\\/]{2}/.test(trimmed)) {
    throw new Error(`Refusing UNC, loopback share, or device path for ${label}: ${rawInput}`);
  }

  // On Windows, reject NTFS Alternate Data Streams (any ':' other than drive letter at index 1)
  if (process.platform === 'win32') {
    const afterDrive = /^[A-Za-z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
    if (afterDrive.includes(':')) {
      throw new Error(`Refusing NTFS ADS / colon path for ${label}: ${rawInput}`);
    }
    // Reject drive-relative paths like "E:foo" (drive letter without slash)
    if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) {
      throw new Error(`Refusing drive-relative path for ${label}: ${rawInput}`);
    }
  }

  // Reject path segments with trailing dots or trailing spaces (Windows silently strips them, bypassing path comparisons)
  const segments = trimmed.split(/[\\/]+/);
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') continue;
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      throw new Error(`Refusing path segment with trailing dot or space in ${label}: ${rawInput}`);
    }
  }

  const resolved = path.resolve(trimmed);
  if (/^[\\/]{2}/.test(resolved)) {
    throw new Error(`Resolved path for ${label} is a UNC/device path: ${resolved}`);
  }
}

function getProtectedContainerPaths() {
  const home = os.homedir();
  const containers = [
    home,
    path.join(home, '.gemini'),
    path.join(home, '.gemini', 'config'),
    path.join(home, '.gemini', 'config', 'plugins'),
  ];
  const expanded = new Set();
  for (const c of containers) {
    expanded.add(normalizeComparePath(c));
    try {
      expanded.add(normalizeComparePath(realpathNearestNative(c)));
    } catch {}
  }
  return expanded;
}

function assertNotRootOrProtectedContainer(resolvedPath, realPath, label) {
  if (isFilesystemRoot(resolvedPath) || isFilesystemRoot(realPath)) {
    throw new Error(`Refusing filesystem root for ${label}: ${resolvedPath}`);
  }
  const protectedSet = getProtectedContainerPaths();
  if (
    protectedSet.has(normalizeComparePath(resolvedPath)) ||
    protectedSet.has(normalizeComparePath(realPath))
  ) {
    throw new Error(`Refusing protected container directory for ${label}: ${resolvedPath}`);
  }
}

function assertCleanDirectoryCandidate(dirPath, label) {
  // Walk existing ancestors down to dirPath to verify no leaf symlink or non-directory blocker exists
  const resolved = path.resolve(dirPath);
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink/junction for ${label}: ${resolved}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Existing path for ${label} is not a directory: ${resolved}`);
    }
    return;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  // Path does not exist yet: make sure nearest existing ancestor is a real directory, not a file
  let cur = path.dirname(resolved);
  for (let i = 0; i < 64; i += 1) {
    try {
      const st = fs.statSync(cur);
      if (!st.isDirectory()) {
        throw new Error(`Parent path for ${label} is not a directory: ${cur}`);
      }
      return;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const next = path.dirname(cur);
        if (next === cur) return;
        cur = next;
        continue;
      }
      throw err;
    }
  }
}

function assertTargetStructureClean(targetDir, relFiles) {
  assertCleanDirectoryCandidate(targetDir, 'targetDir');

  for (const rel of relFiles) {
    const segments = rel.split('/');
    let cur = targetDir;
    for (let i = 0; i < segments.length; i += 1) {
      cur = path.join(cur, segments[i]);
      const isFinalFile = i === segments.length - 1;
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) {
          throw new Error(`Refusing to overwrite symlink/junction inside target: ${cur}`);
        }
        if (isFinalFile && !st.isFile()) {
          throw new Error(`Target file path exists and is not a regular file: ${cur}`);
        }
        if (!isFinalFile && !st.isDirectory()) {
          throw new Error(`Target parent path exists and is not a directory: ${cur}`);
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }
  }
}

export function installAntigravityPlugin(options = {}) {
  const sourceRoot = path.resolve(options.sourceRoot || getPluginRoot());
  const sourceReal = realpathNearestNative(sourceRoot);

  const rawTarget =
    options.targetDir !== undefined
      ? options.targetDir
      : path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_DIR_NAME);
  assertSafeLocalPath(rawTarget, '--target');
  const targetDir = path.resolve(rawTarget);
  const targetReal = realpathNearestNative(targetDir);

  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);

  // --- Full preflight before creating any directory or writing any byte ---
  assertNotRootOrProtectedContainer(targetDir, targetReal, '--target');

  if (
    isSameOrSubpath(sourceRoot, targetDir) ||
    isSameOrSubpath(targetDir, sourceRoot) ||
    isSameOrSubpath(sourceReal, targetReal) ||
    isSameOrSubpath(targetReal, sourceReal)
  ) {
    throw new Error(`Target directory overlaps plugin source tree: ${targetDir}`);
  }

  const srcManifest = readJsonSafeSync(path.join(sourceRoot, 'plugin.json'), null);
  if (!srcManifest || srcManifest.name !== PLUGIN_DIR_NAME) {
    throw new Error(`Invalid source plugin.json under ${sourceRoot}`);
  }

  for (const rel of BUNDLE_FILES) {
    const srcPath = path.join(sourceRoot, ...rel.split('/'));
    let st;
    try {
      st = fs.statSync(srcPath);
    } catch {
      throw new Error(`Missing required source file: ${rel}`);
    }
    if (!st.isFile()) {
      throw new Error(`Source bundle entry is not a regular file: ${rel}`);
    }
  }

  assertTargetStructureClean(targetDir, [...BUNDLE_FILES, '.local-config.json']);

  if (fs.existsSync(targetDir)) {
    const existingEntries = fs.readdirSync(targetDir);
    if (existingEntries.length > 0 && !force) {
      const existingManifest = readJsonSafeSync(path.join(targetDir, 'plugin.json'), null);
      if (!existingManifest || existingManifest.name !== PLUGIN_DIR_NAME) {
        throw new Error(
          `Target directory is non-empty and does not belong to ${PLUGIN_DIR_NAME}: ${targetDir} (pass --force to override)`
        );
      }
    }
  }

  let colabPython = null;
  if (options.colabPython !== undefined && options.colabPython !== null) {
    assertSafeLocalPath(options.colabPython, '--colab-python');
    colabPython = path.resolve(options.colabPython);
    let st;
    try {
      st = fs.statSync(colabPython);
    } catch {
      throw new Error(`Configured --colab-python does not exist: ${colabPython}`);
    }
    if (!st.isFile()) {
      throw new Error(`Configured --colab-python is not a file: ${colabPython}`);
    }
  }

  const rawDataDir =
    options.dataDir !== undefined ? options.dataDir : path.join(sourceRoot, '.local-data');
  assertSafeLocalPath(rawDataDir, '--data-dir');
  const dataDir = path.resolve(rawDataDir);
  const dataDirReal = realpathNearestNative(dataDir);

  assertNotRootOrProtectedContainer(dataDir, dataDirReal, '--data-dir');
  if (
    normalizeComparePath(dataDir) === normalizeComparePath(sourceRoot) ||
    normalizeComparePath(dataDirReal) === normalizeComparePath(sourceReal)
  ) {
    throw new Error(`Refusing source root directly as --data-dir: ${dataDir}`);
  }
  if (
    isSameOrSubpath(targetDir, dataDir) ||
    isSameOrSubpath(dataDir, targetDir) ||
    isSameOrSubpath(targetReal, dataDirReal) ||
    isSameOrSubpath(dataDirReal, targetReal)
  ) {
    throw new Error(`--data-dir overlaps installed plugin target directory: ${dataDir}`);
  }
  assertCleanDirectoryCandidate(dataDir, '--data-dir');

  const localConfigPayload = {
    ...(colabPython ? { colabPython } : {}),
    ...(colabPython && deriveColabCliFromPython(colabPython)
      ? { colabCli: deriveColabCliFromPython(colabPython) }
      : {}),
    dataDir,
    installedFrom: sourceReal,
    installedAt: new Date().toISOString(),
  };

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      pluginName: PLUGIN_DIR_NAME,
      sourceRoot: sourceReal,
      targetDir,
      targetReal,
      filesCount: BUNDLE_FILES.length,
      localConfig: localConfigPayload,
      symlinksCreated: 0,
      touchedHostConfigJson: false,
    };
  }

  // --- Pure-copy deployment ---
  ensureDirSync(targetDir);
  let totalBytes = 0;
  const copied = [];

  for (const rel of BUNDLE_FILES) {
    const srcPath = path.join(sourceRoot, ...rel.split('/'));
    const dstPath = path.join(targetDir, ...rel.split('/'));
    const buf = fs.readFileSync(srcPath);
    atomicWriteFileSync(dstPath, buf);
    const dstStat = fs.statSync(dstPath);
    if (dstStat.size !== buf.length) {
      throw new Error(`Byte verification mismatch for ${rel}: expected ${buf.length}, got ${dstStat.size}`);
    }
    totalBytes += dstStat.size;
    copied.push({ file: rel, bytes: dstStat.size });
  }

  const localCfgDst = path.join(targetDir, '.local-config.json');
  atomicWriteJsonSync(localCfgDst, localConfigPayload);
  const localCfgBytes = fs.statSync(localCfgDst).size;

  ensureDirSync(dataDir);

  return {
    ok: true,
    dryRun: false,
    pluginName: PLUGIN_DIR_NAME,
    sourceRoot: sourceReal,
    targetDir,
    targetReal,
    filesCount: copied.length,
    totalBytes,
    localConfigBytes: localCfgBytes,
    localConfigPath: localCfgDst,
    dataDir,
    colabPython,
    symlinksCreated: 0,
    touchedHostConfigJson: false,
  };
}
