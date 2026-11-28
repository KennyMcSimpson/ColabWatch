// Safe zero-shell bridge to scripts/colab_bridge.py running inside official colab-cli Python venv.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { redactObject, redactText } from './redact.mjs';

const JSON_MARKER = '__COLAB_WATCH_JSON__';

export function parseMarkedJson(stdout) {
  const raw = String(stdout || '');
  const idx = raw.lastIndexOf(JSON_MARKER);
  if (idx !== -1) {
    const rest = raw.slice(idx + JSON_MARKER.length);
    const nl = rest.search(/\r?\n/);
    const payload = (nl === -1 ? rest : rest.slice(0, nl)).trim();
    return JSON.parse(payload);
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return JSON.parse(trimmed);
  }
  return null;
}

export function createPythonBridge({ colabPython, bridgeScript, env = process.env, defaultTimeoutMs = 150000 }) {
  function invoke(subcommand, args = [], timeoutMs = defaultTimeoutMs) {
    if (!colabPython) {
      return {
        ok: false,
        code: 'BRIDGE_NOT_CONFIGURED',
        retryable: false,
        message: 'Official colab-cli Python executable is not configured. Run doctor or --install-ag --colab-python <path>.',
      };
    }
    if (!fs.existsSync(colabPython)) {
      return {
        ok: false,
        code: 'BRIDGE_PYTHON_MISSING',
        retryable: false,
        message: `Configured Python executable does not exist: ${colabPython}`,
      };
    }
    if (!bridgeScript || !fs.existsSync(bridgeScript)) {
      return {
        ok: false,
        code: 'BRIDGE_SCRIPT_MISSING',
        retryable: false,
        message: `Bridge script does not exist: ${bridgeScript}`,
      };
    }

    const childEnv = {
      ...env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONDONTWRITEBYTECODE: '1',
      COLAB_CLI_ASSIGN_RETRIES: '0',
      COLAB_CLI_RETRY_BACKOFF: '0',
      COLAB_CLI_REQUEST_TIMEOUT: String(Math.max(30, Math.floor((timeoutMs - 10000) / 1000))),
    };

    const res = spawnSync(colabPython, [bridgeScript, subcommand, ...args], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      env: childEnv,
      maxBuffer: 2 * 1024 * 1024,
    });

    if (res.error) {
      if (res.error.code === 'ETIMEDOUT') {
        return {
          ok: false,
          code: 'NETWORK_TIMEOUT',
          retryable: true,
          message: `Bridge subcommand "${subcommand}" timed out after ${timeoutMs}ms`,
        };
      }
      return {
        ok: false,
        code: 'BRIDGE_SPAWN_ERROR',
        retryable: false,
        message: redactText(res.error.message, 300),
      };
    }

    try {
      const parsed = parseMarkedJson(res.stdout);
      if (parsed && typeof parsed === 'object') {
        return redactObject(parsed);
      }
    } catch (parseErr) {
      return {
        ok: false,
        code: 'BRIDGE_BAD_JSON',
        retryable: false,
        exitCode: res.status,
        message: redactText(`Malformed JSON from bridge: ${parseErr.message}`, 300),
        stderr: redactText(res.stderr, 300),
      };
    }

    return {
      ok: false,
      code: 'BRIDGE_CRASH',
      retryable: false,
      exitCode: res.status,
      message: redactText(res.stderr || res.stdout || `Bridge exited with status ${res.status}`, 300),
    };
  }

  return {
    doctor() {
      return invoke('doctor', [], 30000);
    },
    preflight() {
      return invoke('preflight', [], 45000);
    },
    tryAcquire({ gpu, sessionName, highMem = false, allowExisting = false }) {
      const args = ['--gpu', gpu, '--session', sessionName];
      if (highMem) args.push('--high-mem');
      if (allowExisting) args.push('--allow-existing');
      return invoke('try-acquire', args, 150000);
    },
    release({ sessionName, endpoint, confirm = false }) {
      const args = [];
      if (sessionName) args.push('--session', sessionName);
      if (endpoint) args.push('--endpoint', endpoint);
      if (confirm) args.push('--confirm');
      return invoke('release', args, 45000);
    },
    sessionActivity({ sessionName, endpoint }) {
      const args = ['--session', sessionName];
      if (endpoint) args.push('--endpoint', endpoint);
      return invoke('session-activity', args, 30000);
    },
  };
}
