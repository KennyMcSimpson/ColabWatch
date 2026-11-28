// Priority list parsing, hold-top tier unlocking, polite throttling, and circuit-breaker policy.

export const SUPPORTED_ACCELERATORS = Object.freeze([
  'G4',
  'H100',
  'A100',
  'L4',
  'T4',
  'V6E1',
  'V5E1',
]);

export const ACCELERATOR_LABELS = Object.freeze({
  G4: 'G4 (RTX PRO 6000 96GB)',
  H100: 'H100 (80GB)',
  A100: 'A100',
  L4: 'L4 (24GB)',
  T4: 'T4 (16GB)',
  V6E1: 'TPU v6e-1',
  V5E1: 'TPU v5e-1',
});

export const TPU_ACCELERATORS = new Set(['V6E1', 'V5E1']);
const SUPPORTED_SET = new Set(SUPPORTED_ACCELERATORS);

export const LIMITS = Object.freeze({
  MIN_INTERVAL_SEC: 15,
  DEFAULT_INTERVAL_SEC: 45,
  MAX_INTERVAL_SEC: 600,
  MIN_STEP_DELAY_SEC: 2,
  DEFAULT_STEP_DELAY_SEC: 3,
  MAX_STEP_DELAY_SEC: 60,
  DEFAULT_MAX_WAIT_MIN: 240,
  MAX_WAIT_MIN: 720,
  DEFAULT_MIN_CU: 5,
  MAX_AUTO_RELEASE_MIN: 240,
  MAX_CONSECUTIVE_429: 3,
  MAX_CONSECUTIVE_ERRORS: 8,
  RATE_LIMIT_MIN_COOLDOWN_SEC: 300,
  MAX_BACKOFF_SEC: 300,
});

const STRICT_NUM_RE = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;

export function parseStrictNumber(raw, defaultValue, optionLabel) {
  if (raw === undefined || raw === null) return defaultValue;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new Error(`${optionLabel} must be a finite number`);
    }
    return raw;
  }
  if (typeof raw !== 'string') {
    throw new Error(`${optionLabel} must be a valid number`);
  }
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_NUM_RE.test(trimmed)) {
    throw new Error(`${optionLabel} must be a valid number (got "${raw}")`);
  }
  const val = Number(trimmed);
  if (!Number.isFinite(val)) {
    throw new Error(`${optionLabel} must be a finite number`);
  }
  return val;
}

export function parseStrictInt(raw, defaultValue, optionLabel, min, max) {
  const num = parseStrictNumber(raw, defaultValue, optionLabel);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${optionLabel} must be an integer between ${min} and ${max}`);
  }
  return num;
}

export function parsePriorityList(rawInput) {
  const rawList = Array.isArray(rawInput)
    ? rawInput.flatMap((x) => String(x).split(/[,\s>]+/))
    : String(rawInput ?? '').split(/[,\s>]+/);

  const seen = new Set();
  const out = [];
  for (const part of rawList) {
    const cleaned = part.trim().toUpperCase();
    if (!cleaned) continue;
    if (!SUPPORTED_SET.has(cleaned)) {
      throw new Error(
        `Unsupported accelerator "${cleaned}". Supported: ${SUPPORTED_ACCELERATORS.join(', ')}`
      );
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  if (out.length === 0) {
    throw new Error(
      `Priority list cannot be empty. Supported: ${SUPPORTED_ACCELERATORS.join(', ')}`
    );
  }
  return out;
}

export function validateSessionName(rawName) {
  const name = String(rawName ?? '').trim();
  if (!name) {
    throw new Error('Session name cannot be empty');
  }
  if (name.length > 64) {
    throw new Error('Session name must be at most 64 characters');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(
      'Session name must start with an alphanumeric character and contain only letters, digits, ".", "_", or "-"'
    );
  }
  return name;
}

export function validateEndpoint(rawEndpoint) {
  const ep = String(rawEndpoint ?? '').trim();
  if (!ep) {
    throw new Error('Endpoint cannot be empty');
  }
  if (ep.length > 128) {
    throw new Error('Endpoint must be at most 128 characters');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ep)) {
    throw new Error(
      'Endpoint must start with an alphanumeric character and contain only letters, digits, ".", "_", or "-"'
    );
  }
  return ep;
}

export function validateWatchOptions(raw = {}) {
  const gpus = parsePriorityList(raw.gpus ?? 'G4,H100,A100');
  const sessionName = validateSessionName(raw.sessionName ?? raw.session ?? 'colab-watch');

  const intervalSec = parseStrictNumber(
    raw.intervalSec ?? raw.interval,
    LIMITS.DEFAULT_INTERVAL_SEC,
    '--interval'
  );
  if (intervalSec < LIMITS.MIN_INTERVAL_SEC || intervalSec > LIMITS.MAX_INTERVAL_SEC) {
    throw new Error(
      `--interval must be between ${LIMITS.MIN_INTERVAL_SEC} and ${LIMITS.MAX_INTERVAL_SEC} seconds (protects account from rate limits)`
    );
  }

  const stepDelaySec = parseStrictNumber(
    raw.stepDelaySec ?? raw.stepDelay,
    LIMITS.DEFAULT_STEP_DELAY_SEC,
    '--step-delay'
  );
  if (stepDelaySec < LIMITS.MIN_STEP_DELAY_SEC || stepDelaySec > LIMITS.MAX_STEP_DELAY_SEC) {
    throw new Error(
      `--step-delay must be between ${LIMITS.MIN_STEP_DELAY_SEC} and ${LIMITS.MAX_STEP_DELAY_SEC} seconds`
    );
  }

  const holdTopMin = parseStrictNumber(
    raw.holdTopMin ?? raw.holdTop,
    0,
    '--hold-top'
  );
  if (holdTopMin < 0 || holdTopMin > LIMITS.MAX_WAIT_MIN) {
    throw new Error(`--hold-top must be between 0 and ${LIMITS.MAX_WAIT_MIN} minutes`);
  }

  const maxWaitMin = parseStrictNumber(
    raw.maxWaitMin ?? raw.maxWait,
    LIMITS.DEFAULT_MAX_WAIT_MIN,
    '--max-wait'
  );
  if (maxWaitMin < 1 || maxWaitMin > LIMITS.MAX_WAIT_MIN) {
    throw new Error(`--max-wait must be between 1 and ${LIMITS.MAX_WAIT_MIN} minutes`);
  }

  const minCu = parseStrictNumber(
    raw.minCu,
    LIMITS.DEFAULT_MIN_CU,
    '--min-cu'
  );
  if (minCu < 0 || minCu > 100000) {
    throw new Error('--min-cu must be between 0 and 100000');
  }

  const autoReleaseAfterMin = parseStrictNumber(
    raw.autoReleaseAfterMin ?? raw.autoReleaseAfter,
    0,
    '--auto-release-after'
  );
  if (autoReleaseAfterMin < 0 || autoReleaseAfterMin > LIMITS.MAX_AUTO_RELEASE_MIN) {
    throw new Error(
      `--auto-release-after must be between 0 and ${LIMITS.MAX_AUTO_RELEASE_MIN} minutes`
    );
  }

  return {
    gpus,
    sessionName,
    intervalSec,
    stepDelaySec,
    holdTopMin,
    maxWaitMin,
    minCu,
    highMem: Boolean(raw.highMem),
    allowExisting: Boolean(raw.allowExisting),
    autoReleaseAfterMin,
    notify: raw.notify !== false,
  };
}

export function selectActiveCandidates(gpus, skippedSet, elapsedMs, holdTopMin) {
  const eligible = gpus.filter((g) => !skippedSet.has(g));
  if (eligible.length === 0) {
    return { active: [], nextUnlockInMs: null, unlockedTierCount: 0 };
  }
  if (!holdTopMin || holdTopMin <= 0) {
    return { active: eligible, nextUnlockInMs: null, unlockedTierCount: eligible.length };
  }
  const tierMs = holdTopMin * 60 * 1000;
  const unlockedTierCount = Math.min(eligible.length, Math.floor(Math.max(0, elapsedMs) / tierMs) + 1);
  const active = eligible.slice(0, unlockedTierCount);
  const nextUnlockInMs =
    unlockedTierCount < eligible.length ? Math.max(0, unlockedTierCount * tierMs - elapsedMs) : null;
  return { active, nextUnlockInMs, unlockedTierCount };
}

export function applyJitter(seconds, randomFn = Math.random, spread = 0.2) {
  const base = Math.max(1, Number(seconds) || 1);
  const r = Math.min(1, Math.max(0, Number(randomFn())));
  const factor = 1 + (r * 2 - 1) * spread;
  return Math.max(1, Math.round(base * factor * 10) / 10);
}

export function computeNextDelaySec({
  kind,
  baseIntervalSec,
  emptyRounds = 0,
  consecutiveTransient = 0,
  consecutive429 = 0,
  randomFn = Math.random,
}) {
  if (kind === 'RATE_LIMITED_429') {
    const exp = Math.min(4, Math.max(0, consecutive429 - 1));
    const raw = Math.max(LIMITS.RATE_LIMIT_MIN_COOLDOWN_SEC, baseIntervalSec * 4) * (1 + exp * 0.5);
    return applyJitter(Math.min(900, raw), randomFn, 0.15);
  }
  if (kind === 'TRANSIENT_ERROR') {
    const exp = Math.min(5, Math.max(0, consecutiveTransient - 1));
    const raw = Math.min(LIMITS.MAX_BACKOFF_SEC, baseIntervalSec * Math.pow(2, exp));
    return applyJitter(raw, randomFn, 0.2);
  }
  const relaxFactor = emptyRounds >= 10 ? 1.5 : 1.0;
  const raw = Math.min(180, baseIntervalSec * relaxFactor);
  return applyJitter(raw, randomFn, 0.2);
}

export function isEligibleByCcuInfo(accelerator, ccuInfo) {
  if (!ccuInfo || typeof ccuInfo !== 'object') return true;
  if (TPU_ACCELERATORS.has(accelerator)) {
    const list = ccuInfo.eligibleTpus;
    if (!Array.isArray(list) || list.length === 0) return true;
    return list.map((x) => String(x).toUpperCase()).includes(accelerator);
  }
  const list = ccuInfo.eligibleGpus;
  if (!Array.isArray(list) || list.length === 0) return true;
  return list.map((x) => String(x).toUpperCase()).includes(accelerator);
}
