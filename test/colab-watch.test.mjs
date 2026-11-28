import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseMarkedJson } from '../core/bridge.mjs';
import { resolveRuntimeConfig } from '../core/config.mjs';
import {
  acquireFileLockSync,
  appendBoundedLogSync,
  atomicWriteJsonSync,
  readBoundedLogTailSync,
  readJsonSafeSync,
  withFileLockSync,
} from '../core/fs-utils.mjs';
import { BUNDLE_FILES, installAntigravityPlugin } from '../core/installer.mjs';
import { sendDesktopNotification } from '../core/notify.mjs';
import {
  computeNextDelaySec,
  isEligibleByCcuInfo,
  parsePriorityList,
  validateEndpoint,
  validateSessionName,
  validateWatchOptions,
  selectActiveCandidates,
} from '../core/priority.mjs';
import { redactObject, redactText } from '../core/redact.mjs';
import { runWatchLoop } from '../core/watch-engine.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, '..');
const CLI_PATH = path.join(PLUGIN_ROOT, 'bin', 'colab-watch.mjs');
const MOCK_BRIDGE = path.join(TEST_DIR, 'mock_bridge.py');
const REAL_BRIDGE = path.join(PLUGIN_ROOT, 'scripts', 'colab_bridge.py');
const NOTIFY_PS1 = path.join(PLUGIN_ROOT, 'scripts', 'notify.ps1');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `colabwatch-${prefix}-`));
}

function findTestPython() {
  const candidates = [
    process.env.COLAB_WATCH_TEST_PYTHON,
    process.env.COLAB_WATCH_PYTHON,
    'python3',
    'python',
  ].filter(Boolean);

  for (const cand of candidates) {
    const res = spawnSync(cand, ['-c', 'import sys; print(sys.executable)'], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
    });
    if (res.status === 0 && (res.stdout || '').trim()) {
      return (res.stdout || '').trim();
    }
  }
  return null;
}

const TEST_PYTHON = findTestPython();

function spawnCliAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      shell: false,
      windowsHide: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => {
      let json = null;
      try {
        if (stdout.trim().startsWith('{')) json = JSON.parse(stdout);
      } catch {}
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Manifest, Skill, Privacy & Static Hygiene Contracts (Full Repo)
// ---------------------------------------------------------------------------

test('plugin.json adheres strictly to Antigravity 10-field allowlist and zero-daemon design', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
  const allowed = new Set([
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
  for (const key of Object.keys(manifest)) {
    assert.ok(allowed.has(key), `Unexpected plugin.json key: ${key}`);
  }
  assert.equal(manifest.name, 'colab-watch');
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, manifest.logo)), true);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, 'hooks.json')), false, 'Zero-daemon plugin must not ship hooks.json');
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, 'mcp_config.json')), false, 'Zero-daemon plugin must not ship mcp_config.json');

  const logoSvg = fs.readFileSync(path.join(PLUGIN_ROOT, manifest.logo), 'utf8');
  assert.match(logoSvg, /viewBox="0 0 128 128"/);
});

test('all repo files (including tests) contain zero hardcoded personal paths, zero CJK, and production files have zero deletion/shell APIs', () => {
  const skillPath = path.join(PLUGIN_ROOT, 'skills', 'colab-watch', 'SKILL.md');
  const skillText = fs.readFileSync(skillPath, 'utf8');
  assert.match(skillText, /^---\r?\nname:\s*colab-watch\r?\ndescription:/);
  assert.match(skillText, /<pluginRoot>/);

  const personalPathRe = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/)[A-Za-z0-9._-]+|[A-Za-z]:\\ProgramData\\anaconda3/i;
  const cjkRe = /[\u4e00-\u9fff]/;
  const deletionApiRe = /\b(?:rmSync|unlinkSync|rmdirSync|fs\.rm\b|fs\.unlink\b|fs\.rmdir\b|os\.remove\b|os\.unlink\b|shutil\.rmtree\b)/;
  const shellExecRe = /shell\s*:\s*true|\bexecSync\s*\(|cmd\s+\/c/i;

  const allFiles = [
    ...BUNDLE_FILES,
    'test/colab-watch.test.mjs',
    'test/mock_bridge.py',
  ];

  for (const rel of allFiles) {
    const full = path.join(PLUGIN_ROOT, ...rel.split('/'));
    const text = fs.readFileSync(full, 'utf8');
    assert.equal(personalPathRe.test(text), false, `Personal path leaked in ${rel}`);
    assert.equal(cjkRe.test(text), false, `CJK character found in ${rel}`);
    if (BUNDLE_FILES.includes(rel) && (rel.endsWith('.mjs') || rel.endsWith('.py'))) {
      assert.equal(deletionApiRe.test(text), false, `Deletion API found in production file ${rel}`);
      assert.equal(shellExecRe.test(text), false, `Unsafe shell execution pattern found in ${rel}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Priority Parsing, Strict Numbers, CLI Argv & Negative Controls
// ---------------------------------------------------------------------------

test('priority list parsing, deduplication, and invalid input rejection', () => {
  assert.deepEqual(parsePriorityList('g4, h100 > A100, g4'), ['G4', 'H100', 'A100']);
  assert.deepEqual(parsePriorityList(['v6e1', 'L4']), ['V6E1', 'L4']);

  assert.throws(() => parsePriorityList(''), /cannot be empty/i);
  assert.throws(() => parsePriorityList('RTX4090'), /Unsupported accelerator/i);
  assert.throws(() => parsePriorityList('NONE'), /Unsupported accelerator/i);
});

test('watch option validation enforces strict numbers, polite minimums, and safe names/endpoints', () => {
  assert.throws(() => validateWatchOptions({ gpus: 'G4', intervalSec: 5 }), /between 15 and 600/);
  assert.throws(() => validateWatchOptions({ gpus: 'G4', intervalSec: '   ' }), /must be a valid number/);
  assert.throws(() => validateWatchOptions({ gpus: 'G4', minCu: '   ' }), /must be a valid number/);
  assert.throws(() => validateWatchOptions({ gpus: 'G4', minCu: '' }), /must be a valid number/);
  assert.throws(() => validateWatchOptions({ gpus: 'G4', stepDelaySec: 1 }), /between 2 and 60/);
  assert.throws(() => validateWatchOptions({ gpus: 'G4', maxWaitMin: 1000 }), /between 1 and 720/);
  assert.throws(() => validateSessionName('../evil'), /Session name must start/);
  assert.throws(() => validateSessionName('bad name'), /Session name must start/);
  assert.throws(() => validateEndpoint('-evil'), /Endpoint must start/);
  assert.equal(validateEndpoint('m-s-abc123_4'), 'm-s-abc123_4');

  const valid = validateWatchOptions({
    gpus: 'G4,H100,A100',
    sessionName: 'pro6000',
    intervalSec: 45,
    holdTopMin: 15,
  });
  assert.deepEqual(valid.gpus, ['G4', 'H100', 'A100']);
  assert.equal(valid.autoReleaseAfterMin, 0);
});

test('CLI rejects short options, extra positionals, invalid --lines, and invalid --endpoint', () => {
  const runBad = (args) =>
    spawnSync(process.execPath, [CLI_PATH, ...args], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
    });

  // Short flag -g rejected instead of silently ignored
  const rShort = runBad(['start', '-g', 'T4', '--json=true']);
  assert.equal(rShort.status, 1);
  assert.equal(JSON.parse(rShort.stdout).code, 'CLI_ERROR');

  // Whitespace --min-cu rejected
  const rMinCu = runBad(['start', '--min-cu', '   ', '--json']);
  assert.equal(rMinCu.status, 1);
  assert.equal(JSON.parse(rMinCu.stdout).code, 'CLI_ERROR');

  // Invalid --lines rejected
  for (const badLines of ['abc', '0', '-5', '1.5']) {
    const r = runBad(['logs', '--lines', badLines, '--json']);
    assert.equal(r.status, 1, `Expected --lines ${badLines} to fail`);
  }

  // Option-like --endpoint rejected
  const rEp = runBad(['release', '--endpoint', '-foo', '--confirm', '--json']);
  assert.equal(rEp.status, 1);

  // Explicit nonexistent bridgeScript option fails closed
  assert.throws(
    () => resolveRuntimeConfig({ bridgeScript: path.join(makeTempDir('cfg'), 'missing.py') }),
    /does not exist/i
  );
});

test('hold-top progressive tier unlocking, backoff math, and stray-stdout JSON parsing', () => {
  const skipped = new Map();
  const t0 = selectActiveCandidates(['G4', 'H100', 'A100'], skipped, 0, 10);
  assert.deepEqual(t0.active, ['G4']);
  assert.equal(t0.nextUnlockInMs, 600000);

  const t11 = selectActiveCandidates(['G4', 'H100', 'A100'], skipped, 11 * 60000, 10);
  assert.deepEqual(t11.active, ['G4', 'H100']);

  skipped.set('G4', '400');
  const tSkip = selectActiveCandidates(['G4', 'H100', 'A100'], skipped, 0, 10);
  assert.deepEqual(tSkip.active, ['H100']);

  assert.equal(computeNextDelaySec({ kind: 'OUT_OF_STOCK', baseIntervalSec: 40, emptyRounds: 1, randomFn: () => 0.5 }), 40);
  assert.equal(computeNextDelaySec({ kind: 'OUT_OF_STOCK', baseIntervalSec: 40, emptyRounds: 12, randomFn: () => 0.5 }), 60);
  assert.ok(computeNextDelaySec({ kind: 'RATE_LIMITED_429', baseIntervalSec: 30, consecutive429: 1, randomFn: () => 0.5 }) >= 300);

  assert.equal(isEligibleByCcuInfo('G4', { eligibleGpus: ['T4', 'L4'] }), false);
  assert.equal(isEligibleByCcuInfo('G4', { eligibleGpus: ['G4', 'H100'] }), true);

  // Stray library stdout without newline before marker still parses cleanly
  const parsed = parseMarkedJson('WARNING: noisy library__COLAB_WATCH_JSON__{"ok":true,"code":"ACQUIRED"}\n');
  assert.deepEqual(parsed, { ok: true, code: 'ACQUIRED' });
});

// ---------------------------------------------------------------------------
// 3. Redaction, Notifications & Zero-Deletion FS Utilities
// ---------------------------------------------------------------------------

test('redaction covers multi-value Cookie, RFC 6265 quoted Cookie, Python single-quoted dict, GOCSPX, quoted headers, xsrf, and camelCase keys', () => {
  const sample = [
    'Authorization: Bearer ya29.a0ARrdaM1234567890abcdefg',
    'Cookie: SID=SECRET_S1; HSID=SECRET_S2; SSID=SECRET_S3',
    'Cookie: SID="SECRET_Q1"; HSID="SECRET_Q2"',
    "{'X-Goog-Colab-Token': 'XSRF_PY_SECRET', 'client_secret': 'GOCSPX-AbCdEf123456789', 'proxy_token': 'PY_PROXY_999'}",
    'X-Colab-Runtime-Proxy-Token: "QUOTED_PROXY_SECRET_123"',
    '{"xsrf": "XSRF_JSON_SECRET"}',
  ].join('\n');

  const cleaned = redactText(sample);
  for (const secret of [
    'ya29.',
    'SECRET_S1',
    'SECRET_S2',
    'SECRET_S3',
    'SECRET_Q1',
    'SECRET_Q2',
    'XSRF_PY_SECRET',
    'GOCSPX-AbCdEf123456789',
    'PY_PROXY_999',
    'QUOTED_PROXY_SECRET_123',
    'XSRF_JSON_SECRET',
  ]) {
    assert.equal(cleaned.includes(secret), false, `Secret leaked after redaction: ${secret}`);
  }

  const obj = redactObject({
    token: 's1',
    accessToken: 's2',
    proxyToken: 's3',
    xsrfToken: 's4',
    refreshToken: 's5',
    clientSecret: 's6',
    tokenPresent: true,
    tokenUsable: true,
    gpu: 'G4',
  });
  assert.equal(obj.token, '[REDACTED]');
  assert.equal(obj.accessToken, '[REDACTED]');
  assert.equal(obj.proxyToken, '[REDACTED]');
  assert.equal(obj.xsrfToken, '[REDACTED]');
  assert.equal(obj.refreshToken, '[REDACTED]');
  assert.equal(obj.clientSecret, '[REDACTED]');
  assert.equal(obj.tokenPresent, true);
  assert.equal(obj.tokenUsable, true);
  assert.equal(obj.gpu, 'G4');
});

test('desktop notification script safely handles whitespace title and switch-like payloads without CLI injection', { skip: process.platform !== 'win32' }, () => {
  const rEmpty = sendDesktopNotification({
    title: '   ',
    body: '-Body -Title -ErrorAction Stop <xml>&"test"',
    notifyScript: NOTIFY_PS1,
    enabled: true,
  });
  assert.equal(rEmpty.sent, true, `Notify failed: ${JSON.stringify(rEmpty)}`);

  const rSwitch = sendDesktopNotification({
    title: '-Title -ErrorAction Stop',
    body: '-Body $(whoami)',
    notifyScript: NOTIFY_PS1,
    enabled: true,
  });
  assert.equal(rSwitch.sent, true, `Switch-like notify failed: ${JSON.stringify(rSwitch)}`);
});

test('zero-deletion atomic JSON, clock-skew-immune dead-PID lock reclaim, and 2-slot log rotation', () => {
  const dir = makeTempDir('fsutils');
  const jsonFile = path.join(dir, 'state.json');
  atomicWriteJsonSync(jsonFile, { ok: true, count: 42 });
  assert.deepEqual(readJsonSafeSync(jsonFile), { ok: true, count: 42 });

  const lockPath = path.join(dir, 'test.lock');
  withFileLockSync(lockPath, () => {
    assert.throws(() => acquireFileLockSync(lockPath, { timeoutMs: 100 }), (err) => err.code === 'ELOCK_REENTRANT');
  });

  // Dead PID with FUTURE timestamp (+60s clock skew) must still reclaim immediately without ELOCK_BUSY
  fs.writeFileSync(
    `${lockPath}.held`,
    JSON.stringify({ pid: 999999, ts: Date.now() + 60000, token: 'dead-future-holder' }),
    'utf8'
  );
  const handle = acquireFileLockSync(lockPath, { timeoutMs: 1000, pidBound: true });
  handle.release();
  assert.equal(fs.existsSync(`${lockPath}.done`), true);
  assert.equal(fs.existsSync(`${lockPath}.reclaim.done`), true);

  const logFile = path.join(dir, 'watch.log');
  for (let i = 0; i < 40; i += 1) {
    appendBoundedLogSync(logFile, `line-${i}-` + 'x'.repeat(40), 512);
  }
  assert.equal(fs.existsSync(path.join(dir, 'watch.prev.log')), true);
  const tail = readBoundedLogTailSync(logFile, 5);
  assert.equal(tail.length, 5);
  assert.match(tail[4], /^line-39-/);
});

// ---------------------------------------------------------------------------
// 4. Watch Engine State Machine & All Red-Team Regression Controls
// ---------------------------------------------------------------------------

test('watch engine persists ACQUIRED state BEFORE invoking notify and skips auto-release by default', async () => {
  let fakeNow = 1_700_000_000_000;
  const calls = [];
  let stateSeenDuringNotify = null;
  let lastPersisted = null;
  let releaseCalls = 0;

  const bridge = {
    async preflight() {
      return {
        ok: true,
        activeAssignments: [],
        ccuInfo: { currentBalance: 150, consumptionRateHourly: 0, eligibleGpus: ['G4', 'H100', 'A100'] },
      };
    },
    async tryAcquire({ gpu, sessionName }) {
      calls.push(gpu);
      if (gpu === 'G4') {
        return { ok: false, code: 'DOWNGRADED_RELEASED', retryable: true, requested: 'G4', granted: 'T4', released: true };
      }
      if (gpu === 'H100') {
        return { ok: false, code: 'OUT_OF_STOCK_412', retryable: true, message: 'No H100 stock' };
      }
      return {
        ok: true,
        code: 'ACQUIRED',
        requested: 'A100',
        granted: 'A100',
        variant: 'GPU',
        machineShape: 'STANDARD',
        sessionName,
        endpoint: 'm-s-a100-test',
        connectUrl: 'https://colab.research.google.com/notebooks/empty.ipynb?dbu=test',
      };
    },
    async release() {
      releaseCalls += 1;
      return { ok: true, code: 'RELEASED' };
    },
  };

  const finalState = await runWatchLoop(
    { gpus: 'G4,H100,A100', sessionName: 'pro6000', intervalSec: 20, stepDelaySec: 2 },
    {
      runId: 'test-scan-1',
      bridge,
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms; },
      sleepSliceMs: 10000,
      random: () => 0.5,
      writeState: (s) => { lastPersisted = s; },
      notify: () => { stateSeenDuringNotify = lastPersisted; },
    }
  );

  assert.deepEqual(calls, ['G4', 'H100', 'A100']);
  assert.equal(finalState.status, 'ACQUIRED');
  assert.equal(stateSeenDuringNotify?.status, 'ACQUIRED', 'State must be persisted BEFORE notification runs');
  assert.equal(stateSeenDuringNotify?.acquired?.granted, 'A100');
  assert.equal(releaseCalls, 0);
});

test('watch engine clamps preflight 429 cooldown to remaining maxWait and circuit-breaks UNVERIFIED_RELEASED', async () => {
  // Preflight 429 must not sleep past maxWaitMin=1 (60s)
  {
    const start = 1_700_000_000_000;
    let fakeNow = start;
    const state = await runWatchLoop(
      { gpus: 'G4', sessionName: 's1', intervalSec: 30, maxWaitMin: 1, notify: false },
      {
        runId: 'test-429-clamp',
        now: () => fakeNow,
        sleep: async (ms) => { fakeNow += ms; },
        sleepSliceMs: 60000,
        random: () => 0.5,
        bridge: {
          async preflight() { return { ok: false, code: 'RATE_LIMITED_429', retryable: true, message: '429' }; },
        },
      }
    );
    assert.equal(state.status, 'TIMED_OUT');
    assert.equal(fakeNow - start, 60000, 'Preflight 429 sleep must be clamped to maxWaitMs');
  }

  // Repeated UNVERIFIED_RELEASED must trip CIRCUIT_OPEN_ERRORS
  {
    let fakeNow = 1_700_000_000_000;
    let attempts = 0;
    const state = await runWatchLoop(
      { gpus: 'G4', sessionName: 's1', intervalSec: 15, maxWaitMin: 120, notify: false },
      {
        runId: 'test-unverified-cb',
        now: () => fakeNow,
        sleep: async (ms) => { fakeNow += ms; },
        sleepSliceMs: 60000,
        random: () => 0.5,
        bridge: {
          async preflight() { return { ok: true, activeAssignments: [], ccuInfo: { currentBalance: 50 } }; },
          async tryAcquire() {
            attempts += 1;
            return { ok: false, code: 'UNVERIFIED_RELEASED', retryable: true };
          },
        },
      }
    );
    assert.equal(state.status, 'CIRCUIT_OPEN_ERRORS');
    assert.equal(attempts, 8);
  }
});

test('watch engine handover never kills blindly on sessionActivity errors and reports AUTO_RELEASE_FAILED honestly', async () => {
  // Case A: sessionActivity fails -> keeps VM safely instead of blind kill
  {
    let fakeNow = 1_700_000_000_000;
    let releaseCalls = 0;
    const state = await runWatchLoop(
      { gpus: 'G4', sessionName: 'pro6000', intervalSec: 20, autoReleaseAfterMin: 1, notify: false },
      {
        runId: 'run-act-err',
        now: () => fakeNow,
        sleep: async (ms) => { fakeNow += ms; },
        sleepSliceMs: 15000,
        handoverPollMs: 15000,
        bridge: {
          async preflight() { return { ok: true, activeAssignments: [], ccuInfo: { currentBalance: 100 } }; },
          async tryAcquire() {
            return { ok: true, code: 'ACQUIRED', granted: 'G4', sessionName: 'pro6000', endpoint: 'm-s-g4', connectUrl: 'https://colab.research.google.com/' };
          },
          async sessionActivity() {
            return { ok: false, code: 'BRIDGE_CRASH', message: 'bridge failed' };
          },
          async release() {
            releaseCalls += 1;
            return { ok: true, code: 'RELEASED' };
          },
        },
      }
    );
    assert.equal(state.status, 'HANDOVER_CHECK_FAILED_KEPT_VM');
    assert.equal(releaseCalls, 0);
  }

  // Case B: sessionActivity ok & idle, but release FAILS -> AUTO_RELEASE_FAILED + alarming Toast
  {
    let fakeNow = 1_700_000_000_000;
    const toasts = [];
    const state = await runWatchLoop(
      { gpus: 'G4', sessionName: 'pro6000', intervalSec: 20, autoReleaseAfterMin: 1, notify: true },
      {
        runId: 'run-rel-fail',
        now: () => fakeNow,
        sleep: async (ms) => { fakeNow += ms; },
        sleepSliceMs: 15000,
        handoverPollMs: 15000,
        notify: (n) => toasts.push(n),
        bridge: {
          async preflight() { return { ok: true, activeAssignments: [], ccuInfo: { currentBalance: 100 } }; },
          async tryAcquire() {
            return { ok: true, code: 'ACQUIRED', granted: 'G4', sessionName: 'pro6000', endpoint: 'm-s-g4', connectUrl: 'https://colab.research.google.com/' };
          },
          async sessionActivity() {
            return { ok: true, remoteAlive: true, hasKernel: false, hasExecution: false };
          },
          async release() {
            return { ok: false, code: 'RELEASE_FAILED', message: 'HTTP 503' };
          },
        },
      }
    );
    assert.equal(state.status, 'AUTO_RELEASE_FAILED');
    assert.equal(toasts.length, 2);
    assert.match(toasts[1].title, /FAILED/i);
  }

  // Case C: STATE_SAVE_FAILED_VM_LIVE surfaces live endpoint & connectUrl
  {
    let fakeNow = 1_700_000_000_000;
    const state = await runWatchLoop(
      { gpus: 'G4', sessionName: 'pro6000', intervalSec: 20, notify: false },
      {
        runId: 'run-save-fail',
        now: () => fakeNow,
        sleep: async (ms) => { fakeNow += ms; },
        bridge: {
          async preflight() { return { ok: true, activeAssignments: [], ccuInfo: { currentBalance: 100 } }; },
          async tryAcquire() {
            return {
              ok: false,
              code: 'STATE_SAVE_FAILED_VM_LIVE',
              granted: 'G4',
              sessionName: 'pro6000',
              endpoint: 'm-s-live-orphan',
              connectUrl: 'https://colab.research.google.com/notebooks/empty.ipynb?dbu=live',
              message: 'Disk full',
            };
          },
        },
      }
    );
    assert.equal(state.status, 'STATE_SAVE_FAILED_VM_LIVE');
    assert.equal(state.acquired.endpoint, 'm-s-live-orphan');
  }
});

// ---------------------------------------------------------------------------
// 5. Real Python scripts/colab_bridge.py Orphan-Safety & Consistency Suite
// ---------------------------------------------------------------------------

test('scripts/colab_bridge.py guards orphan VMs, StateStore failures, pre-existing endpoints, safe release, and activity checks', { skip: !TEST_PYTHON }, () => {
  const dir = makeTempDir('pybridge');
  const stubRoot = path.join(dir, 'stubs');
  const statePath = path.join(dir, 'stub-state.json');
  const unassignLogPath = path.join(dir, 'unassign.log');

  fs.mkdirSync(path.join(stubRoot, 'google', 'auth', 'transport'), { recursive: true });
  fs.mkdirSync(path.join(stubRoot, 'google', 'oauth2'), { recursive: true });
  fs.mkdirSync(path.join(stubRoot, 'colab_cli'), { recursive: true });
  fs.mkdirSync(path.join(stubRoot, 'requests'), { recursive: true });

  fs.writeFileSync(path.join(stubRoot, 'google', '__init__.py'), '');
  fs.writeFileSync(path.join(stubRoot, 'google', 'auth', '__init__.py'), '');
  fs.writeFileSync(
    path.join(stubRoot, 'google', 'auth', 'transport', 'requests.py'),
    'class Request: pass\nclass AuthorizedSession:\n  def __init__(self, creds): self.creds = creds\n'
  );
  fs.writeFileSync(path.join(stubRoot, 'google', 'oauth2', '__init__.py'), '');
  fs.writeFileSync(
    path.join(stubRoot, 'google', 'oauth2', 'credentials.py'),
    'class Credentials:\n  def __init__(self, d): self.valid = d.get("valid", True); self.expired = False; self.refresh_token = "r"\n  @classmethod\n  def from_authorized_user_info(cls, d): return cls(d)\n  def to_json(self): return "{}"\n'
  );
  fs.writeFileSync(
    path.join(stubRoot, 'requests', '__init__.py'),
    'class exceptions:\n  class Timeout(Exception): pass\n  class RequestException(Exception): pass\n'
  );
  fs.writeFileSync(path.join(stubRoot, 'colab_cli', '__init__.py'), '');
  fs.writeFileSync(
    path.join(stubRoot, 'colab_cli', 'auth.py'),
    'import os, json\ndef _get_token_from_keyring():\n  if os.environ.get("STUB_NO_TOKEN") == "1": return None\n  return json.dumps({"valid": True})\ndef _save_token_to_keyring(v): pass\n'
  );
  fs.writeFileSync(
    path.join(stubRoot, 'colab_cli', 'utils.py'),
    'def get_status_code(exc): return getattr(exc, "status", None)\n'
  );
  fs.writeFileSync(
    path.join(stubRoot, 'colab_cli', 'history.py'),
    'class HistoryLogger:\n  def log_event(self, *a, **k): pass\n'
  );
  fs.writeFileSync(
    path.join(stubRoot, 'colab_cli', 'state.py'),
    `import json, os, pathlib
STATE_P = pathlib.Path(${JSON.stringify(statePath)})
class SessionState:
  def __init__(self, **kw):
    self.kernel_id = None
    self.last_execution = None
    self.running = None
    self.__dict__.update(kw)
class StateStore:
  def __init__(self): self.path = STATE_P
  def _read(self):
    if not STATE_P.exists(): return {}
    return json.loads(STATE_P.read_text(encoding="utf-8"))
  def _write(self, d):
    STATE_P.write_text(json.dumps(d), encoding="utf-8")
  def list(self):
    return {k: SessionState(**v) for k, v in self._read().items()}
  def get(self, name):
    d = self._read()
    return SessionState(**d[name]) if name in d else None
  def add(self, s):
    if os.environ.get("STUB_STATE_ADD_FAIL") == "1":
      raise OSError("Simulated disk full")
    d = self._read()
    d[s.name] = {"name": s.name, "endpoint": s.endpoint, "accelerator": s.accelerator, "variant": s.variant, "machine_shape": s.machine_shape, "token": s.token, "url": s.url, "kernel_id": s.kernel_id, "last_execution": s.last_execution, "running": s.running}
    self._write(d)
  def remove(self, name):
    d = self._read()
    d.pop(name, None)
    self._write(d)
`
  );

  fs.writeFileSync(
    path.join(stubRoot, 'colab_cli', 'client.py'),
    `import os, pathlib, sys
from enum import Enum
UNASSIGN_LOG = pathlib.Path(${JSON.stringify(unassignLogPath)})
class Accelerator(str, Enum):
  NONE = "NONE"; G4 = "G4"; T4 = "T4"; L4 = "L4"; A100 = "A100"; H100 = "H100"; V5E1 = "V5E1"; V6E1 = "V6E1"
class Variant(str, Enum):
  DEFAULT = "DEFAULT"; GPU = "GPU"; TPU = "TPU"
class AssignmentVariant(int, Enum):
  DEFAULT = 0; GPU = 1; TPU = 2
class Shape(int, Enum):
  STANDARD = 0; HIGH_RAM = 1
HIGH_MEM_ONLY_ACCELERATORS = frozenset({Accelerator.L4, Accelerator.V5E1, Accelerator.V6E1})
def resolve_assign_shape(acc, *, high_mem=False):
  if not high_mem or acc in HIGH_MEM_ONLY_ACCELERATORS: return None
  return Shape.HIGH_RAM
class ColabRequestError(Exception):
  def __init__(self, msg, status=None, response_body=""):
    super().__init__(msg); self.status = status; self.response_body = response_body
class TooManyAssignmentsError(Exception): pass
class Prod: pass
class ProxyInfo:
  def __init__(self):
    self.token = "SUPER_SECRET_PROXY_TOKEN_DO_NOT_LEAK_999"
    self.url = "https://mock-proxy.example.com"
  def expires_at(self): return None
class PostAssignmentResponse:
  def __init__(self, acc, ep):
    self.accelerator = acc; self.endpoint = ep; self.variant = AssignmentVariant.GPU; self.runtime_proxy_info = ProxyInfo()
class Listed:
  def __init__(self, acc, ep):
    self.accelerator = acc; self.endpoint = ep; self.variant = AssignmentVariant.GPU; self.machine_shape = Shape.STANDARD; self.runtime_proxy_info = ProxyInfo()
class Client:
  def __init__(self, env, session): pass
  def list_assignments(self):
    raw = os.environ.get("STUB_LIVE_EPS", "").strip()
    if not raw: return []
    return [Listed(Accelerator.G4, ep) for ep in raw.split(",") if ep]
  def assign(self, nbh, variant=None, accelerator=None, shape=None):
    if os.environ.get("STUB_STRAY_STDOUT") == "1":
      sys.stdout.write("NOISY_NO_NEWLINE")
    mode = os.environ.get("STUB_ASSIGN_MODE", "DOWNGRADE")
    if mode == "NONE_ACC":
      return PostAssignmentResponse(None, "m-s-orphan-none")
    if mode == "REUSE_OLD":
      return PostAssignmentResponse(Accelerator.G4, "m-s-existing-1")
    if mode == "DOWNGRADE":
      return PostAssignmentResponse(Accelerator.T4, "m-s-downgraded-t4")
    return PostAssignmentResponse(accelerator, "m-s-real-g4")
  def unassign(self, ep):
    with UNASSIGN_LOG.open("a", encoding="utf-8") as f:
      f.write(ep + "\\n")
`
  );

  const runPy = (args, extraEnv = {}) => {
    const res = spawnSync(TEST_PYTHON, [REAL_BRIDGE, ...args], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: stubRoot, ...extraEnv },
    });
    assert.equal(res.status, 0, `bridge failed: ${res.stderr} ${res.stdout}`);
    return { raw: res.stdout, json: parseMarkedJson(res.stdout) };
  };

  // 1. Missing token -> AUTH_REQUIRED without hanging
  assert.equal(runPy(['try-acquire', '--gpu', 'G4', '--session', 'pro6000'], { STUB_NO_TOKEN: '1' }).json.code, 'AUTH_REQUIRED');

  // 2. PostAssignmentResponse(accelerator=None) -> safely unassigned, NO orphan leak
  const noneAcc = runPy(['try-acquire', '--gpu', 'G4', '--session', 'pro6000'], { STUB_ASSIGN_MODE: 'NONE_ACC' });
  assert.equal(noneAcc.json.code, 'UNVERIFIED_RELEASED');
  assert.match(fs.readFileSync(unassignLogPath, 'utf8'), /m-s-orphan-none/);

  // 3. --allow-existing returning pre-existing endpoint -> refused as REUSED_EXISTING_ENDPOINT
  const reused = runPy(
    ['try-acquire', '--gpu', 'G4', '--session', 'pro6000', '--allow-existing'],
    { STUB_ASSIGN_MODE: 'REUSE_OLD', STUB_LIVE_EPS: 'm-s-existing-1' }
  );
  assert.equal(reused.json.code, 'REUSED_EXISTING_ENDPOINT');

  // 4. Silent downgrade G4 -> T4: immediately unassigned, StateStore untouched
  const dg = runPy(['try-acquire', '--gpu', 'G4', '--session', 'pro6000'], { STUB_ASSIGN_MODE: 'DOWNGRADE' });
  assert.equal(dg.json.code, 'DOWNGRADED_RELEASED');
  assert.equal(fs.existsSync(statePath), false);

  // 5. StateStore.add failure after exact acquire -> returns STATE_SAVE_FAILED_VM_LIVE with endpoint & connectUrl
  const saveFail = runPy(
    ['try-acquire', '--gpu', 'G4', '--session', 'pro6000'],
    { STUB_ASSIGN_MODE: 'EXACT', STUB_STATE_ADD_FAIL: '1' }
  );
  assert.equal(saveFail.json.code, 'STATE_SAVE_FAILED_VM_LIVE');
  assert.equal(saveFail.json.endpoint, 'm-s-real-g4');
  assert.ok(saveFail.json.connectUrl.includes('m-s-real-g4'));

  // 6. Exact G4 acquired with stray stdout without newline -> parses cleanly, never leaks proxy token
  const acq = runPy(
    ['try-acquire', '--gpu', 'G4', '--session', 'pro6000'],
    { STUB_ASSIGN_MODE: 'EXACT', STUB_STRAY_STDOUT: '1' }
  );
  assert.equal(acq.json.ok, true);
  assert.equal(acq.json.code, 'ACQUIRED');
  assert.equal(acq.raw.includes('SUPER_SECRET_PROXY_TOKEN'), false);

  // 7. session-activity --endpoint detects remoteAlive=true even when local session was removed
  const actMissingLocal = runPy(
    ['session-activity', '--session', 'missing-name', '--endpoint', 'm-s-real-g4'],
    { STUB_LIVE_EPS: 'm-s-real-g4' }
  );
  assert.equal(actMissingLocal.json.remoteAlive, true);

  // 8. release --session pro6000 --endpoint m-s-old-ep must NOT remove local pro6000 pointing to m-s-real-g4!
  const relOld = runPy(
    ['release', '--session', 'pro6000', '--endpoint', 'm-s-old-ep', '--confirm'],
    { STUB_LIVE_EPS: 'm-s-real-g4' }
  );
  assert.equal(relOld.json.ok, true);
  assert.equal(relOld.json.removedLocal, false);
  const stillSaved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(stillSaved.pro6000.endpoint, 'm-s-real-g4', 'Releasing an old endpoint must never clobber a newer session of the same name');
});

// ---------------------------------------------------------------------------
// 6. Full Detached Daemon E2E: Concurrency, Early Claim, Control Reset & Acquire
// ---------------------------------------------------------------------------

test('detached daemon E2E: concurrent start race, early claim rejected, stale control reset, clean stop', { skip: !TEST_PYTHON }, async () => {
  const dir = makeTempDir('e2e');
  const dataDir = path.join(dir, 'data');
  const scenarioFile = path.join(dir, 'scenario.json');
  fs.mkdirSync(dataDir, { recursive: true });

  const env = {
    ...process.env,
    COLAB_WATCH_PYTHON: TEST_PYTHON,
    COLAB_WATCH_BRIDGE_SCRIPT: MOCK_BRIDGE,
    COLAB_WATCH_DATA_DIR: dataDir,
    COLAB_WATCH_MOCK_SCENARIO: scenarioFile,
  };

  // Pre-seed stale control.json with future stopAllBefore to prove new start resets control cleanly
  fs.writeFileSync(
    path.join(dataDir, 'control.json'),
    JSON.stringify({ stopRunId: 'old-run', stopAllBefore: Date.now() + 3600000 }),
    'utf8'
  );

  // Concurrent start race with 400ms preflight latency: exactly 1 succeeds (exit 0), 1 rejected ALREADY_RUNNING (exit 2)
  fs.writeFileSync(
    scenarioFile,
    JSON.stringify({
      preflightDelayMs: 400,
      acquireSequence: [
        { ok: false, code: 'OUT_OF_STOCK_412', retryable: true, message: 'No G4' },
      ],
    }),
    'utf8'
  );

  const [r1, r2] = await Promise.all([
    spawnCliAsync(['start', '--gpus', 'G4', '--session', 'sess1', '--interval', '20', '--no-notify', '--json'], env),
    spawnCliAsync(['start', '--gpus', 'H100', '--session', 'sess2', '--interval', '20', '--no-notify', '--json'], env),
  ]);

  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [0, 2], `Expected exactly one 0 and one 2, got r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`);
  const rejected = r1.status === 2 ? r1 : r2;
  assert.equal(rejected.json.code, 'ALREADY_RUNNING');

  // Negative control: calling claim while still WATCHING must be rejected with NOT_ACQUIRED_YET
  const earlyClaim = await spawnCliAsync(['claim', '--json'], env);
  assert.equal(earlyClaim.status, 1);
  assert.equal(earlyClaim.json.code, 'NOT_ACQUIRED_YET');

  const stStop = await spawnCliAsync(['stop', '--json'], env);
  assert.equal(stStop.status, 0);
  assert.equal(stStop.json.stopped, true);

  // Immediate daemon failure after preflight passes must NOT return false-green exit 0
  fs.writeFileSync(
    scenarioFile,
    JSON.stringify({
      preflightSequence: [
        { ok: true, code: 'PREFLIGHT_OK', activeAssignments: [], ccuInfo: { currentBalance: 100 } },
        { ok: false, code: 'CAPTCHA_REQUIRED', retryable: false, message: 'captcha triggered' },
      ],
    }),
    'utf8'
  );
  const immediateFail = await spawnCliAsync(
    ['start', '--gpus', 'G4', '--session', 'pro6000', '--interval', '20', '--no-notify', '--json'],
    env
  );
  assert.equal(immediateFail.status, 1, `Immediate daemon failure must exit 1: ${JSON.stringify(immediateFail)}`);
  assert.equal(immediateFail.json.ok, false);

  // Claim negative controls on inactive/failed terminal states with non-null acquired field
  const claimDataDir = makeTempDir('claim-neg');
  const claimEnv = { ...env, COLAB_WATCH_DATA_DIR: claimDataDir };
  for (const [terminalStatus, expectedCode] of [
    ['AUTO_RELEASED_IDLE', 'SESSION_NO_LONGER_ACTIVE'],
    ['REMOTE_GONE', 'SESSION_NO_LONGER_ACTIVE'],
    ['AUTO_RELEASE_FAILED', 'MANUAL_INTERVENTION_REQUIRED'],
    ['STATE_SAVE_FAILED_VM_LIVE', 'MANUAL_INTERVENTION_REQUIRED'],
  ]) {
    fs.writeFileSync(
      path.join(claimDataDir, 'state.json'),
      JSON.stringify({
        runId: `run-${terminalStatus}`,
        status: terminalStatus,
        acquired: { granted: 'G4', sessionName: 'pro6000', endpoint: 'm-s-1' },
      }),
      'utf8'
    );
    const rClaim = await spawnCliAsync(['claim', '--json'], claimEnv);
    assert.equal(rClaim.status, 1, `claim on ${terminalStatus} must exit 1`);
    assert.equal(rClaim.json.ok, false);
    assert.equal(rClaim.json.code, expectedCode);
    assert.equal(fs.existsSync(path.join(claimDataDir, 'control.json')), false, `claim on ${terminalStatus} must not write control.json`);
  }

  // Daemon exits before writing state.json (e.g. state.json path is an unwritable directory) -> start must exit 1
  const brokenDataDir = makeTempDir('broken-state');
  fs.mkdirSync(path.join(brokenDataDir, 'state.json'), { recursive: true });
  fs.writeFileSync(
    scenarioFile,
    JSON.stringify({
      preflight: { ok: true, code: 'PREFLIGHT_OK', activeAssignments: [], ccuInfo: { currentBalance: 100 } },
    }),
    'utf8'
  );
  const brokenStart = await spawnCliAsync(
    ['start', '--gpus', 'G4', '--session', 'pro6000', '--interval', '20', '--no-notify', '--json'],
    { ...env, COLAB_WATCH_DATA_DIR: brokenDataDir }
  );
  assert.equal(brokenStart.status, 1, `Unwritable state.json daemon crash must exit 1: ${JSON.stringify(brokenStart)}`);
  assert.equal(brokenStart.json.ok, false);
});

// ---------------------------------------------------------------------------
// 7. Pure-Copy Installer Tests & Windows Path Attack Negative Controls
// ---------------------------------------------------------------------------

test('installer performs pure-copy and blocks Windows bypass paths, protected containers, and partial-failure residue', () => {
  const dir = makeTempDir('install');
  const targetDir = path.join(dir, 'plugins', 'colab-watch');
  const dataDir = path.join(dir, 'data');

  const dry = installAntigravityPlugin({
    sourceRoot: PLUGIN_ROOT,
    targetDir,
    dataDir,
    dryRun: true,
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(fs.existsSync(targetDir), false);

  const res = installAntigravityPlugin({
    sourceRoot: PLUGIN_ROOT,
    targetDir,
    dataDir,
  });
  assert.equal(res.ok, true);
  assert.equal(res.filesCount, BUNDLE_FILES.length);
  assert.equal(res.symlinksCreated, 0);
  assert.equal(res.touchedHostConfigJson, false);

  for (const rel of BUNDLE_FILES) {
    const src = path.join(PLUGIN_ROOT, ...rel.split('/'));
    const dst = path.join(targetDir, ...rel.split('/'));
    assert.equal(fs.lstatSync(dst).isSymbolicLink(), false);
    assert.equal(fs.statSync(dst).size, fs.statSync(src).size);
  }

  // Negative controls: root, source overlap, trailing dot/space, mixed-slash UNC loopback, ADS, protected containers
  assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: path.parse(PLUGIN_ROOT).root }), /filesystem root/i);
  assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: path.join(PLUGIN_ROOT, 'sub') }), /overlaps plugin source/i);
  assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: `${PLUGIN_ROOT}.` }), /trailing dot/i);
  assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: `${PLUGIN_ROOT} ` }), /whitespace/i);
  assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: path.join(dir, 'ok-t'), dataDir: `${PLUGIN_ROOT} ` }), /whitespace/i);
  assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: '\\\\127.0.0.1\\e$\\bad-target' }), /UNC/i);
  assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: '/\\127.0.0.1\\e$\\bad-target' }), /UNC/i);
  assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: '\\/127.0.0.1/e$/bad-target' }), /UNC/i);
  if (process.platform === 'win32') {
    assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: `${targetDir}:ads` }), /ADS|colon/i);
    assert.throws(() => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: 'E:relative-bad' }), /drive-relative/i);
  }
  // Positive control: internal spaces in path segments are allowed
  const spacedTarget = path.join(dir, 'my plugins', 'colab watch');
  const spacedDry = installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: spacedTarget, dataDir: path.join(dir, 'my data'), dryRun: true });
  assert.equal(spacedDry.ok, true);
  assert.throws(
    () => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: os.homedir(), force: true }),
    /protected container/i
  );
  assert.throws(
    () => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: path.join(os.homedir(), '.gemini', 'config', 'plugins'), force: true }),
    /protected container/i
  );

  // Partial-failure zero-residue checks: --data-dir is existing regular file
  const blockerFile = path.join(dir, 'not-a-dir.txt');
  fs.writeFileSync(blockerFile, 'blocker', 'utf8');
  const freshTarget = path.join(dir, 'zero-residue-1');
  assert.throws(
    () => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: freshTarget, dataDir: blockerFile }),
    /not a directory/i
  );
  assert.equal(fs.existsSync(freshTarget), false, 'Failed dataDir preflight must leave zero residue');

  // Target internal conflict: target/core is an existing file
  const conflictTarget = path.join(dir, 'conflict-target');
  fs.mkdirSync(conflictTarget, { recursive: true });
  fs.writeFileSync(path.join(conflictTarget, 'core'), 'file-blocker', 'utf8');
  assert.throws(
    () => installAntigravityPlugin({ sourceRoot: PLUGIN_ROOT, targetDir: conflictTarget, dataDir: path.join(dir, 'd2'), force: true }),
    /not a directory/i
  );
  assert.equal(fs.existsSync(path.join(conflictTarget, 'plugin.json')), false, 'Preflight must fail before copying any file');
});
