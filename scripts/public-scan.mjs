#!/usr/bin/env node
// Public repository hygiene & security scanner for ColabWatch.
// Checks all public files for CJK characters, personal paths, leaked credentials,
// production deletion/shell APIs, BOM/CRLF, oversized files, and Antigravity manifest rules.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUNDLE_FILES } from '../core/installer.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const PUBLIC_FILES = [
  '.gitignore',
  '.gitattributes',
  'LICENSE',
  'CHANGELOG.md',
  'README.md',
  'package.json',
  'plugin.json',
  '.github/workflows/ci.yml',
  'assets/logo.svg',
  'assets/workflow-dark.svg',
  'assets/workflow-light.svg',
  'assets/safety-matrix-dark.svg',
  'assets/safety-matrix-light.svg',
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
  'scripts/public-scan.mjs',
  'test/colab-watch.test.mjs',
  'test/mock_bridge.py',
];

const PLUGIN_ALLOWLIST = new Set([
  'name',
  'displayName',
  'description',
  'logo',
  'suggestedPrompts',
  'version',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const PERSONAL_PATH_RE = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/)[A-Za-z0-9._-]+|[A-Za-z]:\\ProgramData\\anaconda3/i;
const SECRET_LEAK_RE = /(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;
const DELETION_API_RE = /\b(?:rmSync|unlinkSync|rmdirSync|fs\.rm\b|fs\.unlink\b|fs\.rmdir\b|os\.remove\b|os\.unlink\b|shutil\.rmtree\b)/;
const UNSAFE_SHELL_RE = /shell\s*:\s*true|\bexecSync\s*\(|cmd\s+\/c/i;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const violations = [];

// Verify all BUNDLE_FILES are covered
for (const rel of BUNDLE_FILES) {
  if (!PUBLIC_FILES.includes(rel)) {
    violations.push(`BUNDLE_FILES entry missing from PUBLIC_FILES: ${rel}`);
  }
}

// Zero-daemon contract: forbid hooks.json and mcp_config.json
for (const forbidden of ['hooks.json', 'mcp_config.json']) {
  if (fs.existsSync(path.join(REPO_ROOT, forbidden))) {
    violations.push(`Forbidden daemon/hook file exists: ${forbidden}`);
  }
}

// Validate plugin.json
const manifestPath = path.join(REPO_ROOT, 'plugin.json');
try {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const key of Object.keys(manifest)) {
    if (!PLUGIN_ALLOWLIST.has(key)) {
      violations.push(`plugin.json has non-allowlisted key: ${key}`);
    }
  }
  if (manifest.name !== 'colab-watch') {
    violations.push(`plugin.json name must be "colab-watch" (got "${manifest.name}")`);
  }
  if (!Array.isArray(manifest.suggestedPrompts) || manifest.suggestedPrompts.length > 3) {
    violations.push('plugin.json suggestedPrompts must be an array with at most 3 items');
  }
} catch (err) {
  violations.push(`Failed to parse plugin.json: ${err.message}`);
}

const bundleSet = new Set(BUNDLE_FILES);

for (const rel of PUBLIC_FILES) {
  const full = path.join(REPO_ROOT, ...rel.split('/'));
  if (!fs.existsSync(full)) {
    violations.push(`Missing public file: ${rel}`);
    continue;
  }
  const buf = fs.readFileSync(full);
  if (buf.length > MAX_FILE_BYTES) {
    violations.push(`File exceeds 5MB limit (${buf.length} bytes): ${rel}`);
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    violations.push(`UTF-8 BOM detected: ${rel}`);
  }
  const text = buf.toString('utf8');
  if (text.includes('\r\n')) {
    violations.push(`CRLF line endings detected (LF required): ${rel}`);
  }
  if (CJK_RE.test(text)) {
    violations.push(`CJK character detected in public file: ${rel}`);
  }
  if (PERSONAL_PATH_RE.test(text)) {
    violations.push(`Hardcoded personal/local path detected: ${rel}`);
  }
  if (SECRET_LEAK_RE.test(text)) {
    violations.push(`Potential credential/secret literal detected: ${rel}`);
  }
  if (bundleSet.has(rel) && (rel.endsWith('.mjs') || rel.endsWith('.py'))) {
    if (DELETION_API_RE.test(text)) {
      violations.push(`Deletion API found in production bundle file: ${rel}`);
    }
    if (UNSAFE_SHELL_RE.test(text)) {
      violations.push(`Unsafe shell execution pattern found in production file: ${rel}`);
    }
  }
}

if (violations.length > 0) {
  process.stderr.write(`PUBLIC_SCAN_FAILED files=${PUBLIC_FILES.length} violations=${violations.length}\n`);
  for (const v of violations) {
    process.stderr.write(`  - ${v}\n`);
  }
  process.exit(1);
}

process.stdout.write(`PUBLIC_SCAN_OK files=${PUBLIC_FILES.length} violations=0\n`);
