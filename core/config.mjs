// Local configuration resolution (zero hardcoded personal paths).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafeSync, realpathNearestNative } from './fs-utils.mjs';

export function getPluginRoot() {
  const coreDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(coreDir, '..');
}

function getPathEnv(env = process.env) {
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') {
      return env[key] || '';
    }
  }
  return '';
}

function findExecutableInPath(names, env = process.env) {
  const pathEnv = getPathEnv(env);
  if (!pathEnv) return null;
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const rawDir of pathEnv.split(sep)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {}
    }
  }
  return null;
}

export function derivePythonFromColabCli(colabCliPath) {
  if (!colabCliPath) return null;
  const dir = path.dirname(colabCliPath);
  const candidates =
    process.platform === 'win32'
      ? [path.join(dir, 'python.exe')]
      : [path.join(dir, 'python3'), path.join(dir, 'python')];
  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return null;
}

export function deriveColabCliFromPython(pythonPath) {
  if (!pythonPath) return null;
  const dir = path.dirname(pythonPath);
  const candidates =
    process.platform === 'win32'
      ? [path.join(dir, 'colab.exe')]
      : [path.join(dir, 'colab')];
  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return null;
}

function isFileExisting(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function nonEmptyTrimmed(val) {
  if (typeof val !== 'string') return null;
  const t = val.trim();
  return t.length > 0 ? t : null;
}

export function loadLocalConfig(pluginRoot = getPluginRoot()) {
  const configPath = path.join(pluginRoot, '.local-config.json');
  const exists = isFileExisting(configPath);
  if (!exists) {
    return { configPath, exists: false, data: {}, warning: null };
  }
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const data = JSON.parse(clean);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { configPath, exists: true, data: {}, warning: '.local-config.json is not a JSON object' };
    }
    return { configPath, exists: true, data, warning: null };
  } catch (err) {
    return {
      configPath,
      exists: true,
      data: {},
      warning: `Failed to parse .local-config.json: ${err.message}`,
    };
  }
}

export function resolveRuntimeConfig(options = {}) {
  const pluginRoot = options.pluginRoot || getPluginRoot();
  const env = options.env || process.env;
  const local = loadLocalConfig(pluginRoot);
  const cfg = local.data;

  // 1. Bridge script path (fail closed if explicitly supplied and missing)
  let bridgeScript = path.join(pluginRoot, 'scripts', 'colab_bridge.py');
  let bridgeSource = 'bundled';
  const optBridge = nonEmptyTrimmed(options.bridgeScript);
  const envBridge = nonEmptyTrimmed(env.COLAB_WATCH_BRIDGE_SCRIPT);
  if (optBridge) {
    bridgeScript = path.resolve(optBridge);
    bridgeSource = 'option';
    if (!isFileExisting(bridgeScript)) {
      throw new Error(`Explicit --bridge-script does not exist: ${bridgeScript}`);
    }
  } else if (envBridge) {
    bridgeScript = path.resolve(envBridge);
    bridgeSource = 'env:COLAB_WATCH_BRIDGE_SCRIPT';
    if (!isFileExisting(bridgeScript)) {
      throw new Error(`COLAB_WATCH_BRIDGE_SCRIPT does not exist: ${bridgeScript}`);
    }
  }

  // 2. Python executable belonging to official google-colab-cli environment
  let colabPython = null;
  let pythonSource = 'unresolved';
  const optPython = nonEmptyTrimmed(options.colabPython);
  const envPython = nonEmptyTrimmed(env.COLAB_WATCH_PYTHON);
  if (optPython) {
    const p = path.resolve(optPython);
    if (!isFileExisting(p)) {
      throw new Error(`Explicit --colab-python not found: ${p}`);
    }
    colabPython = p;
    pythonSource = 'option';
  } else if (envPython) {
    const p = path.resolve(envPython);
    if (!isFileExisting(p)) {
      throw new Error(`COLAB_WATCH_PYTHON does not exist: ${p}`);
    }
    colabPython = p;
    pythonSource = 'env:COLAB_WATCH_PYTHON';
  } else if (nonEmptyTrimmed(cfg.colabPython)) {
    const p = path.resolve(pluginRoot, cfg.colabPython.trim());
    if (isFileExisting(p)) {
      colabPython = p;
      pythonSource = 'local-config';
    } else {
      pythonSource = `local-config-missing:${p}`;
    }
  } else if (nonEmptyTrimmed(cfg.colabCli)) {
    const derived = derivePythonFromColabCli(path.resolve(pluginRoot, cfg.colabCli.trim()));
    if (derived) {
      colabPython = derived;
      pythonSource = 'local-config:derived-from-colabCli';
    }
  }

  if (!colabPython) {
    const foundCli = findExecutableInPath(
      process.platform === 'win32' ? ['colab.exe', 'colab'] : ['colab'],
      env
    );
    const derived = derivePythonFromColabCli(foundCli);
    if (derived) {
      colabPython = derived;
      pythonSource = 'path:derived-from-colab';
    }
  }

  // 3. Optional colab CLI path (for display hints in handover messages)
  let colabCli = null;
  if (nonEmptyTrimmed(cfg.colabCli)) {
    const p = path.resolve(pluginRoot, cfg.colabCli.trim());
    if (isFileExisting(p)) colabCli = p;
  }
  if (!colabCli && colabPython) {
    colabCli = deriveColabCliFromPython(colabPython);
  }

  // 4. Data directory (state.json, control.json, daemon.lock, start.lock, watch.log)
  let dataDir;
  let dataDirSource;
  const optData = nonEmptyTrimmed(options.dataDir);
  const envData = nonEmptyTrimmed(env.COLAB_WATCH_DATA_DIR);
  const cfgData = nonEmptyTrimmed(cfg.dataDir);
  const envPluginData = nonEmptyTrimmed(env.PLUGIN_DATA);

  if (optData) {
    dataDir = path.resolve(optData);
    dataDirSource = 'option';
  } else if (envData) {
    dataDir = path.resolve(envData);
    dataDirSource = 'env:COLAB_WATCH_DATA_DIR';
  } else if (cfgData) {
    dataDir = path.resolve(pluginRoot, cfgData);
    dataDirSource = 'local-config';
  } else if (envPluginData) {
    dataDir = path.join(path.resolve(envPluginData), 'colab-watch');
    dataDirSource = 'env:PLUGIN_DATA';
  } else {
    dataDir = path.join(os.homedir(), '.colab-watch');
    dataDirSource = 'default-home';
  }

  return {
    pluginRoot,
    pluginRootReal: realpathNearestNative(pluginRoot),
    localConfigPath: local.configPath,
    localConfigExists: local.exists,
    localConfigWarning: local.warning,
    bridgeScript,
    bridgeSource,
    notifyScript: path.join(pluginRoot, 'scripts', 'notify.ps1'),
    colabPython,
    pythonSource,
    colabCli,
    dataDir,
    dataDirSource,
    paths: {
      stateFile: path.join(dataDir, 'state.json'),
      controlFile: path.join(dataDir, 'control.json'),
      specFile: path.join(dataDir, 'run-spec.json'),
      stateLock: path.join(dataDir, 'state.lock'),
      startLock: path.join(dataDir, 'start.lock'),
      daemonLock: path.join(dataDir, 'daemon.lock'),
      logFile: path.join(dataDir, 'watch.log'),
    },
  };
}

export function readInstalledManifest(pluginRoot = getPluginRoot()) {
  return readJsonSafeSync(path.join(pluginRoot, 'plugin.json'), null);
}
