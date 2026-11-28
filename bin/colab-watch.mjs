#!/usr/bin/env node
// ColabWatch unified CLI and detached background watcher entrypoint.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createPythonBridge } from '../core/bridge.mjs';
import { readInstalledManifest, resolveRuntimeConfig } from '../core/config.mjs';
import {
  acquireFileLockSync,
  appendBoundedLogSync,
  atomicWriteJsonSync,
  ensureDirSync,
  isCliEntrypoint,
  readBoundedLogTailSync,
  readJsonSafeSync,
  readLockHolderSync,
  withFileLockSync,
} from '../core/fs-utils.mjs';
import { installAntigravityPlugin } from '../core/installer.mjs';
import { sendDesktopNotification } from '../core/notify.mjs';
import {
  isEligibleByCcuInfo,
  parseStrictInt,
  validateEndpoint,
  validateSessionName,
  validateWatchOptions,
} from '../core/priority.mjs';
import { redactText } from '../core/redact.mjs';
import { isTerminalState, runWatchLoop } from '../core/watch-engine.mjs';

const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'high-mem',
  'allow-existing',
  'no-notify',
  'foreground',
  'confirm',
  'force',
  'dry-run',
  'install-ag',
  'wrapper-doctor',
]);

const VALUE_FLAGS = new Set([
  'gpus',
  'session',
  'interval',
  'step-delay',
  'hold-top',
  'max-wait',
  'min-cu',
  'auto-release-after',
  'lines',
  'target',
  'colab-python',
  'data-dir',
  'endpoint',
  'run-id',
  'bridge-script',
]);

export function parseArgv(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '-h') {
      flags.help = true;
      continue;
    }
    if (raw.startsWith('-') && !raw.startsWith('--')) {
      throw new Error(`Unknown short option: ${raw} (use long --options or --help)`);
    }
    if (!raw.startsWith('--')) {
      positionals.push(raw);
      continue;
    }
    const eqIdx = raw.indexOf('=');
    let key;
    let inlineVal;
    if (eqIdx !== -1) {
      key = raw.slice(2, eqIdx);
      inlineVal = raw.slice(eqIdx + 1);
    } else {
      key = raw.slice(2);
      inlineVal = undefined;
    }

    if (BOOLEAN_FLAGS.has(key)) {
      if (inlineVal !== undefined) {
        if (inlineVal === 'true' || inlineVal === '1') flags[key] = true;
        else if (inlineVal === 'false' || inlineVal === '0') flags[key] = false;
        else throw new Error(`Invalid boolean value for --${key}: ${inlineVal}`);
      } else {
        flags[key] = true;
      }
      continue;
    }

    if (!VALUE_FLAGS.has(key)) {
      throw new Error(`Unknown option: --${key}`);
    }

    let val = inlineVal;
    if (val === undefined) {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for --${key}`);
      }
      const next = argv[i + 1];
      if (next.startsWith('-')) {
        throw new Error(`Missing value for --${key} (got option-like token "${next}")`);
      }
      val = next;
      i += 1;
    }
    if (!val || !val.trim()) {
      throw new Error(`Empty value for --${key}`);
    }
    flags[key] = val;
  }

  return { positionals, flags };
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildHandoverCommands(cfg, sessionName) {
  const cli = cfg.colabCli || 'colab';
  return {
    exec: `"${cli}" exec -s ${sessionName} -f <script.py>`,
    status: `"${cli}" status -s ${sessionName}`,
    url: `"${cli}" url -s ${sessionName}`,
    stop: `"${cli}" stop -s ${sessionName}`,
  };
}

function readWatcherSnapshot(cfg) {
  const state = readJsonSafeSync(cfg.paths.stateFile, null);
  const holder = readLockHolderSync(cfg.paths.daemonLock);
  const running = Boolean(holder && holder.alive);

  let effectiveState = state;
  if (state && !running && !isTerminalState(state.status)) {
    effectiveState = {
      ...state,
      status: 'STALE_CRASHED',
      lastEvent: `Watcher process (pid=${state.pid}) is no longer running.`,
    };
  }

  return {
    running,
    daemonPid: running ? holder.pid : null,
    daemonRunId: running ? holder.runId || state?.runId || null : null,
    state: effectiveState,
    dataDir: cfg.dataDir,
    logFile: cfg.paths.logFile,
    handoverCommands:
      effectiveState?.acquired?.sessionName
        ? buildHandoverCommands(cfg, effectiveState.acquired.sessionName)
        : null,
  };
}

function formatHuman(command, payload) {
  if (command === 'doctor') {
    return [
      `ColabWatch Doctor: ${payload.ok ? 'OK' : 'ISSUES FOUND'}`,
      `  Plugin Root : ${payload.pluginRoot}`,
      `  Python      : ${payload.colabPython || '(unresolved)'} [${payload.pythonSource}]`,
      `  Auth State  : ${payload.bridge?.authState || payload.bridge?.code || 'unknown'}`,
      `  Data Dir    : ${payload.dataDir}`,
      `  Watcher     : ${payload.watcherRunning ? `RUNNING (pid=${payload.daemonPid})` : 'IDLE'}`,
    ].join('\n');
  }
  if (command === 'probe') {
    if (!payload.ok) return `Probe failed [${payload.code}]: ${payload.message}`;
    const ccu = payload.ccuInfo || {};
    const active = payload.activeAssignments || [];
    return [
      'ColabWatch Read-Only Probe (0 CU):',
      `  Balance        : ${ccu.currentBalance ?? 'N/A'} CU (rate: ${ccu.consumptionRateHourly ?? 'N/A'} CU/h)`,
      `  Eligible GPUs  : ${Array.isArray(ccu.eligibleGpus) ? ccu.eligibleGpus.join(', ') : 'N/A'}`,
      `  Active Sessions: ${active.length === 0 ? 'None' : active.map((a) => `${a.accelerator}(${a.localName || a.endpoint})`).join(', ')}`,
    ].join('\n');
  }
  if (command === 'status') {
    const st = payload.state;
    if (!st) return 'ColabWatch Status: IDLE (no watch run recorded yet)';
    const lines = [
      `ColabWatch Status: ${st.status} (${payload.running ? `RUNNING pid=${payload.daemonPid}` : 'NOT RUNNING'})`,
      `  Priority : ${(st.options?.gpus || []).join(' > ')} | Session: ${st.options?.sessionName}`,
      `  Progress : round=${st.round}, attempts=${st.attemptsTotal}, downgradesRejected=${st.downgradesRejected}, 412=${st.outOfStock412Count}, 429=${st.rateLimit429Count}`,
      `  CU       : ${st.lastBalance ?? 'N/A'}`,
      `  Event    : ${st.lastEvent}`,
    ];
    if (st.nextPollAt && payload.running) {
      lines.push(`  Next Poll: ${st.nextPollAt}`);
    }
    if (st.acquired) {
      lines.push(`  Acquired : ${st.acquired.label} as "${st.acquired.sessionName}"`);
      lines.push(`  URL      : ${st.acquired.connectUrl}`);
    }
    return lines.join('\n');
  }
  if (command === 'logs') {
    return (payload.lines || []).join('\n') || '(no logs yet)';
  }
  return JSON.stringify(payload, null, 2);
}

function outputResult(command, payload, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else {
    process.stdout.write(formatHuman(command, payload) + '\n');
  }
}

async function handleDoctor(cfg, flags) {
  const manifest = readInstalledManifest(cfg.pluginRoot);
  const bridge = createPythonBridge({
    colabPython: cfg.colabPython,
    bridgeScript: cfg.bridgeScript,
  });
  const bridgeDoctor = bridge.doctor();
  const snap = readWatcherSnapshot(cfg);
  const ok = Boolean(manifest && manifest.name === 'colab-watch' && bridgeDoctor.ok);
  const payload = {
    ok,
    version: manifest?.version || null,
    pluginName: manifest?.name || null,
    pluginRoot: cfg.pluginRoot,
    pluginRootReal: cfg.pluginRootReal,
    localConfigExists: cfg.localConfigExists,
    localConfigWarning: cfg.localConfigWarning,
    colabPython: cfg.colabPython,
    pythonSource: cfg.pythonSource,
    colabCli: cfg.colabCli,
    dataDir: cfg.dataDir,
    dataDirSource: cfg.dataDirSource,
    watcherRunning: snap.running,
    daemonPid: snap.daemonPid,
    bridge: bridgeDoctor,
  };
  outputResult('doctor', payload, Boolean(flags.json));
  return ok ? 0 : 1;
}

async function handleProbe(cfg, flags) {
  const bridge = createPythonBridge({
    colabPython: cfg.colabPython,
    bridgeScript: cfg.bridgeScript,
  });
  const res = bridge.preflight();
  outputResult('probe', res, Boolean(flags.json));
  return res.ok ? 0 : 1;
}

async function handleStart(cfg, flags) {
  const watchOpts = validateWatchOptions({
    gpus: flags.gpus ?? 'G4,H100,A100',
    sessionName: flags.session ?? 'pro6000',
    intervalSec: flags.interval,
    stepDelaySec: flags['step-delay'],
    holdTopMin: flags['hold-top'],
    maxWaitMin: flags['max-wait'],
    minCu: flags['min-cu'],
    highMem: Boolean(flags['high-mem']),
    allowExisting: Boolean(flags['allow-existing']),
    autoReleaseAfterMin: flags['auto-release-after'],
    notify: !flags['no-notify'],
  });

  ensureDirSync(cfg.dataDir);

  // Serialize concurrent start attempts across processes to eliminate TOCTOU on run-spec.json
  let startLock;
  try {
    startLock = acquireFileLockSync(cfg.paths.startLock, {
      timeoutMs: 300,
      pidBound: true,
      metadata: { action: 'start' },
    });
  } catch (err) {
    if (err && err.code === 'ELOCK_BUSY') {
      const snap = readWatcherSnapshot(cfg);
      const payload = {
        ok: false,
        code: 'ALREADY_RUNNING',
        message: 'Another ColabWatch start operation is already in progress.',
        current: snap.state,
      };
      outputResult('start', payload, Boolean(flags.json));
      return 2;
    }
    throw err;
  }

  let runId = null;
  let preBalance = null;
  try {
    const snap = readWatcherSnapshot(cfg);
    if (snap.running) {
      const payload = {
        ok: false,
        code: 'ALREADY_RUNNING',
        message: `A ColabWatch watcher is already running (pid=${snap.daemonPid}, runId=${snap.daemonRunId}). Run "stop" first.`,
        current: snap.state,
      };
      outputResult('start', payload, Boolean(flags.json));
      return 2;
    }

    // Synchronous preflight before launching watcher so errors surface immediately
    const bridge = createPythonBridge({
      colabPython: cfg.colabPython,
      bridgeScript: cfg.bridgeScript,
    });
    const pre = bridge.preflight();
    if (!pre.ok) {
      const payload = {
        ok: false,
        code: pre.code || 'PREFLIGHT_FAILED',
        message: pre.message || 'Preflight failed before starting watcher',
        preflight: pre,
      };
      outputResult('start', payload, Boolean(flags.json));
      return 1;
    }

    const ccu = pre.ccuInfo || {};
    preBalance = typeof ccu.currentBalance === 'number' ? ccu.currentBalance : null;
    const active = Array.isArray(pre.activeAssignments) ? pre.activeAssignments : [];
    if (active.length > 0 && !watchOpts.allowExisting) {
      const payload = {
        ok: false,
        code: 'BLOCKED_EXISTING_SESSION',
        message: `Account already has active Colab session(s): ${active.map((a) => `${a.accelerator}(${a.localName || a.endpoint})`).join(', ')}. Stop existing session first or pass --allow-existing.`,
        activeAssignments: active,
        ccuInfo: ccu,
      };
      outputResult('start', payload, Boolean(flags.json));
      return 1;
    }

    if (watchOpts.minCu > 0 && preBalance !== null && preBalance < watchOpts.minCu) {
      const payload = {
        ok: false,
        code: 'BLOCKED_LOW_CU',
        message: `Current balance (${preBalance} CU) is below --min-cu ${watchOpts.minCu}.`,
        ccuInfo: ccu,
      };
      outputResult('start', payload, Boolean(flags.json));
      return 1;
    }

    const eligibleAny = watchOpts.gpus.some((g) => isEligibleByCcuInfo(g, ccu));
    if (!eligibleAny) {
      const payload = {
        ok: false,
        code: 'BLOCKED_INELIGIBLE',
        message: `None of [${watchOpts.gpus.join(', ')}] appear in account eligible accelerators.`,
        ccuInfo: ccu,
      };
      outputResult('start', payload, Boolean(flags.json));
      return 1;
    }

    runId = `cw-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

    // Reset stale control signals atomically before writing new run-spec
    withFileLockSync(cfg.paths.stateLock, () => {
      atomicWriteJsonSync(cfg.paths.controlFile, {
        activeRunId: runId,
        resetAt: new Date().toISOString(),
      });
      atomicWriteJsonSync(cfg.paths.specFile, {
        runId,
        createdAt: new Date().toISOString(),
        options: watchOpts,
        colabPython: cfg.colabPython,
        bridgeScript: cfg.bridgeScript,
        dataDir: cfg.dataDir,
      });
    });

    if (flags.foreground) {
      // Hold startLock until executeDaemonRun acquires daemonLock (zero handoff gap)
      const finalState = await executeDaemonRun(cfg, runId, {
        onLockAcquired: () => {
          if (startLock) {
            startLock.release();
            startLock = null;
          }
        },
      });
      const ok = finalState.status === 'ACQUIRED' || finalState.status === 'HANDED_OVER';
      const payload = {
        ok,
        mode: 'foreground',
        state: finalState,
        handoverCommands: finalState.acquired?.sessionName
          ? buildHandoverCommands(cfg, finalState.acquired.sessionName)
          : null,
      };
      outputResult('start', payload, Boolean(flags.json));
      return ok ? 0 : 1;
    }

    // Spawn detached background watcher using shell: false
    const selfScript = fileURLToPath(import.meta.url);
    let spawnErr = null;
    const child = spawn(
      process.execPath,
      [selfScript, '_daemon', '--run-id', runId, '--data-dir', cfg.dataDir],
      {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          ...(cfg.colabPython ? { COLAB_WATCH_PYTHON: cfg.colabPython } : {}),
          ...(cfg.bridgeScript ? { COLAB_WATCH_BRIDGE_SCRIPT: cfg.bridgeScript } : {}),
          COLAB_WATCH_DATA_DIR: cfg.dataDir,
        },
      }
    );
    child.on('error', (err) => {
      spawnErr = err;
    });
    child.unref();

    // Wait up to 3.5s while holding startLock for the daemon to write its first state.json for this runId
    const waitUntil = Date.now() + 3500;
    let startedSnap = null;
    let sawDaemonLock = false;
    while (Date.now() < waitUntil) {
      if (spawnErr) break;
      await sleepAsync(75);
      const cur = readWatcherSnapshot(cfg);
      if (cur.running && cur.daemonRunId === runId) {
        sawDaemonLock = true;
      }
      if (cur.state && cur.state.runId === runId) {
        startedSnap = cur;
        break;
      }
      if (sawDaemonLock && (!cur.running || cur.daemonRunId !== runId)) {
        // Daemon acquired daemon.lock then exited before writing state.json -> confirmed crash
        startedSnap = { ...cur, running: false, state: null };
        break;
      }
    }

    // Brief settle window (up to 450ms) to catch immediate startup crashes / round-1 instant blocks
    if (!spawnErr && startedSnap && startedSnap.running) {
      const settleUntil = Date.now() + 450;
      while (Date.now() < settleUntil) {
        await sleepAsync(75);
        const latest = readWatcherSnapshot(cfg);
        startedSnap = {
          ...latest,
          state: latest.state && latest.state.runId === runId ? latest.state : null,
        };
        if (!latest.running || latest.daemonRunId !== runId) break;
      }
    }

    if (spawnErr || !startedSnap) {
      const payload = {
        ok: false,
        code: 'DAEMON_START_UNCONFIRMED',
        message: spawnErr
          ? `Failed to spawn detached watcher: ${redactText(spawnErr.message, 240)}`
          : 'Detached watcher process did not confirm startup within 3.5s. Check logs.',
        runId,
        spawnedPid: child.pid || null,
        logFile: cfg.paths.logFile,
      };
      outputResult('start', payload, Boolean(flags.json));
      return 1;
    }

    // Never return false-green exit 0 if the daemon already terminated in an error/blocked/stopped state!
    const st = startedSnap.state?.status || 'STARTING';
    const immediateFailure =
      !startedSnap.running && st !== 'ACQUIRED' && st !== 'HANDED_OVER';

    const payload = {
      ok: !immediateFailure,
      mode: 'detached',
      runId,
      pid: startedSnap.daemonPid || child.pid || null,
      running: startedSnap.running,
      status: st,
      priority: watchOpts.gpus,
      sessionName: watchOpts.sessionName,
      balanceAtStart: preBalance,
      autoReleaseAfterMin: watchOpts.autoReleaseAfterMin,
      logFile: cfg.paths.logFile,
      state: startedSnap.state,
    };
    outputResult('start', payload, Boolean(flags.json));
    return immediateFailure ? 1 : 0;
  } finally {
    if (startLock) startLock.release();
  }
}

async function executeDaemonRun(cfg, runId, hooks = {}) {
  ensureDirSync(cfg.dataDir);
  const appendLog = (line) => appendBoundedLogSync(cfg.paths.logFile, line);
  const writeState = (nextState) => {
    withFileLockSync(cfg.paths.stateLock, () => {
      atomicWriteJsonSync(cfg.paths.stateFile, nextState);
    });
  };

  let daemonLock = null;
  try {
    const spec = readJsonSafeSync(cfg.paths.specFile, null);
    if (!spec || spec.runId !== runId) {
      throw new Error(`Run specification not found or mismatched for runId=${runId}`);
    }

    daemonLock = acquireFileLockSync(cfg.paths.daemonLock, {
      timeoutMs: 1000,
      pidBound: true,
      metadata: { runId },
    });
    if (typeof hooks.onLockAcquired === 'function') {
      hooks.onLockAcquired();
    }

    const bridge = createPythonBridge({
      colabPython: spec.colabPython || cfg.colabPython,
      bridgeScript: spec.bridgeScript || cfg.bridgeScript,
    });

    const readControl = () => readJsonSafeSync(cfg.paths.controlFile, {});
    const notify = ({ title, body }) =>
      sendDesktopNotification({
        title,
        body,
        notifyScript: cfg.notifyScript,
        enabled: spec.options.notify !== false,
      });

    return await runWatchLoop(spec.options, {
      runId,
      pid: process.pid,
      bridge,
      notify,
      readControl,
      writeState,
      log: appendLog,
    });
  } catch (err) {
    const errMsg = redactText(err?.message || String(err), 300);
    const failedState = {
      runId,
      pid: process.pid,
      status: 'FAILED',
      lastEvent: `Unexpected daemon exception: ${errMsg}`,
      lastError: errMsg,
      finishedAt: new Date().toISOString(),
    };
    try {
      appendLog(`[${new Date().toISOString()}] [${runId}] [ERROR] ${errMsg}`);
    } catch {}
    try {
      // Only overwrite state.json if no other live watcher holds daemonLock
      const holder = readLockHolderSync(cfg.paths.daemonLock);
      if (!holder || !holder.alive || holder.runId === runId) {
        writeState(failedState);
      }
    } catch {}
    return failedState;
  } finally {
    if (daemonLock) daemonLock.release();
  }
}

async function handleStatus(cfg, flags) {
  const snap = readWatcherSnapshot(cfg);
  outputResult('status', { ok: true, ...snap }, Boolean(flags.json));
  return 0;
}

async function handleLogs(cfg, flags) {
  const linesCount = parseStrictInt(flags.lines, 40, '--lines', 1, 500);
  const lines = readBoundedLogTailSync(cfg.paths.logFile, linesCount);
  outputResult('logs', { ok: true, logFile: cfg.paths.logFile, count: lines.length, lines }, Boolean(flags.json));
  return 0;
}

async function handleClaim(cfg, flags) {
  ensureDirSync(cfg.dataDir);
  let decision;
  withFileLockSync(cfg.paths.stateLock, () => {
    const snap = readWatcherSnapshot(cfg);
    if (!snap.state) {
      decision = { ok: false, code: 'NO_STATE', message: 'No watch run found to claim.' };
      return;
    }
    const st = snap.state.status;
    if (st === 'ACQUIRED_GUARDING') {
      const runId = snap.daemonRunId || snap.state.runId;
      const cur = readJsonSafeSync(cfg.paths.controlFile, {}) || {};
      atomicWriteJsonSync(cfg.paths.controlFile, {
        ...cur,
        claimRunId: runId,
        claimedAt: new Date().toISOString(),
      });
      decision = { ok: true, pendingWait: snap.running, runId };
      return;
    }
    if (st === 'ACQUIRED' || st === 'HANDED_OVER') {
      decision = {
        ok: true,
        alreadyHandedOver: true,
        runId: snap.state.runId,
        status: st,
        acquired: snap.state.acquired,
        handoverCommands: snap.handoverCommands,
      };
      return;
    }
    if (st === 'AUTO_RELEASED_IDLE' || st === 'REMOTE_GONE') {
      decision = {
        ok: false,
        code: 'SESSION_NO_LONGER_ACTIVE',
        status: st,
        message: `Cannot claim: session is no longer active (status="${st}").`,
        acquired: snap.state.acquired || null,
      };
      return;
    }
    if (
      st === 'AUTO_RELEASE_FAILED' ||
      st === 'HANDOVER_CHECK_FAILED_KEPT_VM' ||
      st === 'STATE_SAVE_FAILED_VM_LIVE' ||
      st === 'STALE_CRASHED'
    ) {
      decision = {
        ok: false,
        code: 'MANUAL_INTERVENTION_REQUIRED',
        status: st,
        message: `Watcher ended in "${st}"; check Colab runtime directly instead of claiming.`,
        acquired: snap.state.acquired || null,
      };
      return;
    }
    decision = {
      ok: false,
      code: 'NOT_ACQUIRED_YET',
      status: st,
      message: `Cannot claim while watcher status is "${st}" (no GPU has been acquired yet).`,
    };
  });

  if (!decision.ok) {
    outputResult('claim', decision, Boolean(flags.json));
    return 1;
  }
  if (decision.alreadyHandedOver) {
    outputResult('claim', decision, Boolean(flags.json));
    return 0;
  }

  if (decision.pendingWait) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await sleepAsync(150);
      if (!readWatcherSnapshot(cfg).running) break;
    }
  }
  const after = readWatcherSnapshot(cfg);
  outputResult(
    'claim',
    {
      ok: true,
      runId: decision.runId,
      stillRunning: after.running,
      status: after.state?.status || null,
      acquired: after.state?.acquired || null,
      handoverCommands: after.handoverCommands,
    },
    Boolean(flags.json)
  );
  return 0;
}

async function handleStop(cfg, flags) {
  ensureDirSync(cfg.dataDir);
  let targetRunId = null;
  let initialSnap = null;

  withFileLockSync(cfg.paths.stateLock, () => {
    initialSnap = readWatcherSnapshot(cfg);
    if (!initialSnap.running) return;
    targetRunId = initialSnap.daemonRunId || initialSnap.state?.runId;
    if (!targetRunId) return;
    const cur = readJsonSafeSync(cfg.paths.controlFile, {}) || {};
    atomicWriteJsonSync(cfg.paths.controlFile, {
      ...cur,
      stopRunId: targetRunId,
      stopRequestedAt: new Date().toISOString(),
    });
  });

  if (!initialSnap.running) {
    outputResult(
      'stop',
      {
        ok: true,
        alreadyStopped: true,
        status: initialSnap.state?.status || 'IDLE',
        message: 'No active ColabWatch watcher is running.',
      },
      Boolean(flags.json)
    );
    return 0;
  }

  const deadline = Date.now() + 3500;
  let stopped = false;
  while (Date.now() < deadline) {
    await sleepAsync(150);
    const cur = readWatcherSnapshot(cfg);
    if (!cur.running || cur.daemonRunId !== targetRunId) {
      stopped = true;
      break;
    }
  }

  const after = readWatcherSnapshot(cfg);
  outputResult(
    'stop',
    {
      ok: true,
      runId: targetRunId,
      stopped,
      stillRunning: after.running && after.daemonRunId === targetRunId,
      status: after.state?.status || null,
      message: stopped
        ? 'Watcher stopped cleanly.'
        : 'Stop signal sent; watcher will exit cleanly as soon as the current API request finishes (avoiding orphan Colab VMs).',
    },
    Boolean(flags.json)
  );
  return 0;
}

async function handleRelease(cfg, flags) {
  if (!flags.confirm) {
    const payload = {
      ok: false,
      code: 'CONFIRM_REQUIRED',
      message: 'Pass --confirm to release a remote Colab runtime (prevents accidental termination).',
    };
    outputResult('release', payload, Boolean(flags.json));
    return 2;
  }
  const sessionName = flags.session ? validateSessionName(flags.session) : null;
  const endpoint = flags.endpoint ? validateEndpoint(flags.endpoint) : null;
  if (!sessionName && !endpoint) {
    const payload = {
      ok: false,
      code: 'INVALID_ARGS',
      message: 'Specify --session <name> or --endpoint <id>.',
    };
    outputResult('release', payload, Boolean(flags.json));
    return 2;
  }
  const bridge = createPythonBridge({
    colabPython: cfg.colabPython,
    bridgeScript: cfg.bridgeScript,
  });
  const res = bridge.release({ sessionName, endpoint, confirm: true });
  outputResult('release', res, Boolean(flags.json));
  return res.ok ? 0 : 1;
}

function printHelp() {
  process.stdout.write(`ColabWatch — Priority-queue watcher for official Google Colab CLI runtimes

Usage:
  colab-watch doctor [--json]
  colab-watch probe [--json]
  colab-watch start [--gpus G4,H100,A100] [--session pro6000] [--interval 45]
                    [--step-delay 3] [--hold-top 0] [--max-wait 240] [--min-cu 5]
                    [--high-mem] [--allow-existing] [--auto-release-after 0]
                    [--no-notify] [--foreground] [--json]
  colab-watch status [--json]
  colab-watch logs [--lines 40] [--json]
  colab-watch claim [--json]
  colab-watch stop [--json]
  colab-watch release --session <name> --confirm [--json]
  colab-watch --install-ag [--target <dir>] [--colab-python <path>] [--data-dir <dir>] [--dry-run] [--force] [--json]
`);
}

export async function runCli(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseArgv(argv);

  if (flags.help || (positionals.length === 0 && !flags['install-ag'] && !flags['wrapper-doctor'])) {
    printHelp();
    return 0;
  }

  if (flags['install-ag']) {
    if (positionals.length > 0) {
      throw new Error(`Unexpected positional arguments for --install-ag: ${positionals.join(' ')}`);
    }
    const receipt = installAntigravityPlugin({
      targetDir: flags.target,
      colabPython: flags['colab-python'],
      dataDir: flags['data-dir'],
      dryRun: Boolean(flags['dry-run']),
      force: Boolean(flags.force),
    });
    outputResult('install-ag', receipt, Boolean(flags.json));
    return 0;
  }

  const cfg = resolveRuntimeConfig({
    colabPython: flags['colab-python'],
    dataDir: flags['data-dir'],
    bridgeScript: flags['bridge-script'],
  });

  if (flags['wrapper-doctor']) {
    if (positionals.length > 0) {
      throw new Error(`Unexpected positional arguments for --wrapper-doctor: ${positionals.join(' ')}`);
    }
    return handleDoctor(cfg, flags);
  }

  if (positionals.length > 1) {
    throw new Error(`Unexpected extra positional arguments: ${positionals.slice(1).join(' ')}`);
  }

  const cmd = positionals[0];
  if (cmd === 'doctor') return handleDoctor(cfg, flags);
  if (cmd === 'probe') return handleProbe(cfg, flags);
  if (cmd === 'start') return handleStart(cfg, flags);
  if (cmd === 'status') return handleStatus(cfg, flags);
  if (cmd === 'logs') return handleLogs(cfg, flags);
  if (cmd === 'claim') return handleClaim(cfg, flags);
  if (cmd === 'stop') return handleStop(cfg, flags);
  if (cmd === 'release') return handleRelease(cfg, flags);
  if (cmd === '_daemon') {
    if (!flags['run-id']) {
      throw new Error('_daemon requires --run-id');
    }
    await executeDaemonRun(cfg, flags['run-id']);
    return 0;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

if (isCliEntrypoint(import.meta.url)) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = redactText(err?.message || String(err), 400);
      const wantJson = process.argv.some((a) => a === '--json' || a === '--json=true' || a === '--json=1');
      if (wantJson) {
        process.stdout.write(JSON.stringify({ ok: false, code: 'CLI_ERROR', message: msg }, null, 2) + '\n');
      } else {
        process.stderr.write(`Error: ${msg}\n`);
      }
      process.exitCode = 1;
    }
  );
}
