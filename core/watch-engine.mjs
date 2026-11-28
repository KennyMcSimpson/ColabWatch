// Core priority-queue watch & handover state machine.

import {
  ACCELERATOR_LABELS,
  LIMITS,
  computeNextDelaySec,
  isEligibleByCcuInfo,
  selectActiveCandidates,
  validateWatchOptions,
} from './priority.mjs';
import { redactText } from './redact.mjs';

export const TERMINAL_STATES = new Set([
  'ACQUIRED',
  'HANDED_OVER',
  'AUTO_RELEASED_IDLE',
  'AUTO_RELEASE_FAILED',
  'HANDOVER_CHECK_FAILED_KEPT_VM',
  'STATE_SAVE_FAILED_VM_LIVE',
  'REMOTE_GONE',
  'STOPPED',
  'TIMED_OUT',
  'BLOCKED_AUTH',
  'BLOCKED_CAPTCHA',
  'BLOCKED_EXISTING_SESSION',
  'BLOCKED_LOW_CU',
  'BLOCKED_INELIGIBLE',
  'BLOCKED_ORPHAN_CLEANUP',
  'CIRCUIT_OPEN_429',
  'CIRCUIT_OPEN_ERRORS',
  'FAILED',
]);

export function isTerminalState(status) {
  return TERMINAL_STATES.has(status);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function interruptibleSleep(totalMs, { sleepFn, checkInterrupt, sliceMs = 500, onTick }) {
  const clamped = Math.max(0, Math.floor(totalMs));
  if (clamped === 0) return checkInterrupt ? checkInterrupt() : null;
  let remaining = clamped;
  while (remaining > 0) {
    const step = Math.min(remaining, sliceMs);
    await sleepFn(step);
    remaining -= step;
    if (onTick) onTick();
    if (checkInterrupt) {
      const sig = checkInterrupt();
      if (sig) return sig;
    }
  }
  return checkInterrupt ? checkInterrupt() : null;
}

export async function runWatchLoop(rawOptions, deps) {
  const opts = validateWatchOptions(rawOptions);
  const runId = deps.runId || `run-${Date.now()}`;
  const nowFn = deps.now || (() => Date.now());
  const randomFn = deps.random || Math.random;
  const sleepFn = deps.sleep || defaultSleep;
  const sleepSliceMs = deps.sleepSliceMs ?? 500;
  const handoverPollMs = deps.handoverPollMs ?? 30000;
  const notifyFn = deps.notify || (() => ({ sent: false, skipped: true }));
  const readControlFn = deps.readControl || (() => ({}));
  const writeStateFn = deps.writeState || (() => {});
  const logFn = deps.log || (() => {});
  const bridge = deps.bridge;

  const startedAtMs = nowFn();
  const maxWaitMs = opts.maxWaitMin * 60 * 1000;
  const skippedGpus = new Map();

  const state = {
    runId,
    pid: deps.pid ?? process.pid,
    status: 'STARTING',
    startedAt: new Date(startedAtMs).toISOString(),
    updatedAt: new Date(startedAtMs).toISOString(),
    deadlineAt: new Date(startedAtMs + maxWaitMs).toISOString(),
    options: {
      gpus: opts.gpus,
      sessionName: opts.sessionName,
      intervalSec: opts.intervalSec,
      stepDelaySec: opts.stepDelaySec,
      holdTopMin: opts.holdTopMin,
      maxWaitMin: opts.maxWaitMin,
      minCu: opts.minCu,
      highMem: opts.highMem,
      allowExisting: opts.allowExisting,
      autoReleaseAfterMin: opts.autoReleaseAfterMin,
      notify: opts.notify,
    },
    round: 0,
    attemptsTotal: 0,
    downgradesRejected: 0,
    outOfStock412Count: 0,
    rateLimit429Count: 0,
    transientErrorCount: 0,
    activeCandidates: opts.gpus.slice(),
    skippedGpus: {},
    nextUnlockAt: null,
    nextPollAt: null,
    lastBalance: null,
    lastRateHourly: null,
    lastEvent: 'Watcher initialized',
    lastError: null,
    acquired: null,
    handover: null,
    finishedAt: null,
  };

  function persist(patch = {}) {
    Object.assign(state, patch);
    state.updatedAt = new Date(nowFn()).toISOString();
    state.skippedGpus = Object.fromEntries(skippedGpus.entries());
    writeStateFn({ ...state });
  }

  function log(level, message) {
    const line = `[${new Date(nowFn()).toISOString()}] [${runId}] [${level}] ${redactText(message, 400)}`;
    logFn(line);
  }

  function safeNotify(payload) {
    if (!payload || !opts.notify) return;
    try {
      notifyFn(payload);
    } catch (err) {
      log('WARN', `Notification dispatch error (non-fatal): ${err?.message || String(err)}`);
    }
  }

  function checkStopSignal() {
    const ctrl = readControlFn() || {};
    if (ctrl.stopRunId === runId) {
      return 'STOP';
    }
    return null;
  }

  function checkClaimOrStopSignal() {
    const ctrl = readControlFn() || {};
    if (ctrl.stopRunId === runId) {
      return 'STOP';
    }
    if (ctrl.claimRunId === runId) {
      return 'CLAIM';
    }
    return null;
  }

  function finalize(status, eventMessage, notifyPayload = null) {
    const finishedAt = new Date(nowFn()).toISOString();
    persist({
      status,
      lastEvent: eventMessage,
      nextPollAt: null,
      finishedAt,
    });
    log(
      status === 'ACQUIRED' || status === 'HANDED_OVER' ? 'INFO' : 'WARN',
      `${status}: ${eventMessage}`
    );
    safeNotify(notifyPayload);
    return { ...state };
  }

  function remainingWaitMs() {
    return Math.max(0, startedAtMs + maxWaitMs - nowFn());
  }

  let consecutive429 = 0;
  let consecutiveTransient = 0;
  let emptyRounds = 0;

  persist({ status: 'WATCHING', lastEvent: `Watching priority list: ${opts.gpus.join(' > ')}` });
  log(
    'INFO',
    `Started watching priority=[${opts.gpus.join(' > ')}] session=${opts.sessionName} interval=${opts.intervalSec}s holdTop=${opts.holdTopMin}m maxWait=${opts.maxWaitMin}m minCu=${opts.minCu}`
  );

  while (true) {
    if (checkStopSignal() === 'STOP') {
      return finalize('STOPPED', 'Stopped by user request');
    }

    const elapsedMs = nowFn() - startedAtMs;
    if (elapsedMs >= maxWaitMs) {
      return finalize(
        'TIMED_OUT',
        `Reached max wait limit (${opts.maxWaitMin} min) after ${state.round} rounds`,
        {
          title: 'ColabWatch: Wait Timed Out',
          body: `No target GPU (${opts.gpus.join(' > ')}) acquired within ${opts.maxWaitMin} min.`,
        }
      );
    }

    state.round += 1;

    // Step 1: Read-only preflight before attempting any allocation in this round.
    const pre = await bridge.preflight();
    if (!pre || !pre.ok) {
      const code = pre?.code || 'BRIDGE_CRASH';
      const msg = redactText(pre?.message || 'Preflight failed', 260);
      if (code === 'AUTH_REQUIRED' || code === 'AUTH_OR_FORBIDDEN') {
        return finalize('BLOCKED_AUTH', `Authentication required: ${msg}`, {
          title: 'ColabWatch: Auth Required',
          body: 'Google Colab OAuth credentials need re-authorization. Watcher stopped.',
        });
      }
      if (code === 'CAPTCHA_REQUIRED') {
        return finalize('BLOCKED_CAPTCHA', `Human verification/CAPTCHA encountered: ${msg}`, {
          title: 'ColabWatch: Verification Required',
          body: 'Colab returned a challenge/CAPTCHA. Watcher paused immediately.',
        });
      }
      if (code === 'RATE_LIMITED_429') {
        state.rateLimit429Count += 1;
        consecutive429 += 1;
        if (consecutive429 >= LIMITS.MAX_CONSECUTIVE_429) {
          return finalize('CIRCUIT_OPEN_429', `Repeated HTTP 429 rate limits (${consecutive429}x): ${msg}`, {
            title: 'ColabWatch: Rate Limit Circuit Breaker',
            body: 'Repeated 429 responses from Colab. Watcher stopped to protect your account.',
          });
        }
        const delaySec = computeNextDelaySec({
          kind: 'RATE_LIMITED_429',
          baseIntervalSec: opts.intervalSec,
          consecutive429,
          randomFn,
        });
        const sleepMs = Math.min(delaySec * 1000, remainingWaitMs());
        persist({
          lastError: msg,
          lastEvent: `Rate limited (429) on preflight; cooling down ${Math.round(sleepMs / 1000)}s`,
          nextPollAt: new Date(nowFn() + sleepMs).toISOString(),
        });
        log('WARN', `Preflight 429 (#${consecutive429}); sleeping ${Math.round(sleepMs / 1000)}s`);
        if (sleepMs > 0) {
          const sig = await interruptibleSleep(sleepMs, {
            sleepFn,
            checkInterrupt: checkStopSignal,
            sliceMs: sleepSliceMs,
          });
          if (sig === 'STOP') return finalize('STOPPED', 'Stopped during 429 cooldown');
        }
        continue;
      }

      if (pre?.retryable) {
        state.transientErrorCount += 1;
        consecutiveTransient += 1;
        if (consecutiveTransient >= LIMITS.MAX_CONSECUTIVE_ERRORS) {
          return finalize('CIRCUIT_OPEN_ERRORS', `Too many consecutive errors (${consecutiveTransient}x): ${msg}`, {
            title: 'ColabWatch: Stopped on Repeated Errors',
            body: msg,
          });
        }
        const delaySec = computeNextDelaySec({
          kind: 'TRANSIENT_ERROR',
          baseIntervalSec: opts.intervalSec,
          consecutiveTransient,
          randomFn,
        });
        const sleepMs = Math.min(delaySec * 1000, remainingWaitMs());
        persist({
          lastError: msg,
          lastEvent: `Transient preflight error (${code}); retrying in ${Math.round(sleepMs / 1000)}s`,
          nextPollAt: new Date(nowFn() + sleepMs).toISOString(),
        });
        log('WARN', `Preflight transient error ${code}: ${msg}; backoff ${Math.round(sleepMs / 1000)}s`);
        if (sleepMs > 0) {
          const sig = await interruptibleSleep(sleepMs, {
            sleepFn,
            checkInterrupt: checkStopSignal,
            sliceMs: sleepSliceMs,
          });
          if (sig === 'STOP') return finalize('STOPPED', 'Stopped during error backoff');
        }
        continue;
      }

      return finalize('FAILED', `Unrecoverable preflight failure (${code}): ${msg}`, {
        title: 'ColabWatch: Preflight Error',
        body: msg,
      });
    }

    // Preflight succeeded
    const ccu = pre.ccuInfo || {};
    const balance = typeof ccu.currentBalance === 'number' ? ccu.currentBalance : null;
    const rateHourly = typeof ccu.consumptionRateHourly === 'number' ? ccu.consumptionRateHourly : null;
    const activeAssignments = Array.isArray(pre.activeAssignments) ? pre.activeAssignments : [];

    persist({ lastBalance: balance, lastRateHourly: rateHourly, lastError: null });

    if (activeAssignments.length > 0 && !opts.allowExisting) {
      const desc = activeAssignments.map((a) => `${a.accelerator}(${a.endpoint})`).join(', ');
      return finalize(
        'BLOCKED_EXISTING_SESSION',
        `Existing active Colab assignment detected: ${desc}. Stop it first or pass --allow-existing.`,
        {
          title: 'ColabWatch: Active Session Already Exists',
          body: `Found existing ${desc}. Watcher stopped to avoid hitting concurrency limits.`,
        }
      );
    }

    if (opts.minCu > 0 && balance !== null && balance < opts.minCu) {
      return finalize(
        'BLOCKED_LOW_CU',
        `Compute Units balance (${balance.toFixed(2)} CU) is below safety floor (--min-cu ${opts.minCu}).`,
        {
          title: 'ColabWatch: Low CU Balance',
          body: `Balance ${balance.toFixed(2)} CU < floor ${opts.minCu} CU. Watcher stopped.`,
        }
      );
    }

    // Filter out targets explicitly missing from non-empty eligibleGpus/eligibleTpus
    for (const acc of opts.gpus) {
      if (!skippedGpus.has(acc) && !isEligibleByCcuInfo(acc, ccu)) {
        skippedGpus.set(acc, 'Not listed in account eligible accelerators');
        log('WARN', `Skipping ${acc}: not in account eligible accelerators`);
      }
    }

    const { active: candidates, nextUnlockInMs } = selectActiveCandidates(
      opts.gpus,
      skippedGpus,
      nowFn() - startedAtMs,
      opts.holdTopMin
    );

    if (candidates.length === 0) {
      return finalize(
        'BLOCKED_INELIGIBLE',
        'No eligible accelerators remain in priority list.',
        {
          title: 'ColabWatch: No Eligible Accelerators',
          body: 'All accelerators in your priority list are ineligible or rejected (HTTP 400).',
        }
      );
    }

    persist({
      activeCandidates: candidates,
      nextUnlockAt: nextUnlockInMs !== null ? new Date(nowFn() + nextUnlockInMs).toISOString() : null,
      lastEvent: `Round ${state.round}: scanning [${candidates.join(' > ')}]`,
      nextPollAt: null,
    });

    // Step 2: Try each active candidate in strict priority order
    let roundOutcome = 'OUT_OF_STOCK';
    let roundReason = '';

    for (let idx = 0; idx < candidates.length; idx += 1) {
      if (checkStopSignal() === 'STOP') {
        return finalize('STOPPED', 'Stopped by user request');
      }

      const targetGpu = candidates[idx];
      state.attemptsTotal += 1;
      persist({ lastEvent: `Round ${state.round}: requesting ${targetGpu}` });
      log('INFO', `Round ${state.round}: requesting ${targetGpu} (attempt #${state.attemptsTotal})`);

      const acq = await bridge.tryAcquire({
        gpu: targetGpu,
        sessionName: opts.sessionName,
        highMem: opts.highMem,
        allowExisting: opts.allowExisting,
      });

      // Special high-priority case: target GPU IS live remotely, but local StateStore save failed
      if (acq && acq.code === 'STATE_SAVE_FAILED_VM_LIVE') {
        const liveInfo = {
          requested: acq.requested || targetGpu,
          granted: acq.granted || targetGpu,
          label: ACCELERATOR_LABELS[acq.granted || targetGpu] || acq.granted || targetGpu,
          variant: acq.variant || 'GPU',
          machineShape: acq.machineShape || 'STANDARD',
          sessionName: acq.sessionName || opts.sessionName,
          endpoint: acq.endpoint,
          connectUrl: acq.connectUrl,
          acquiredAt: new Date(nowFn()).toISOString(),
          balanceAtAcquire: balance,
          stateStoreSaveFailed: true,
        };
        persist({ acquired: liveInfo, lastError: acq.message || 'StateStore save failed' });
        return finalize(
          'STATE_SAVE_FAILED_VM_LIVE',
          `LIVE VM WARNING: ${liveInfo.granted} was allocated (endpoint=${liveInfo.endpoint}) but local sessions.json save failed: ${acq.message || 'disk error'}. Open connectUrl or release --endpoint ${liveInfo.endpoint} --confirm.`,
          {
            title: `ColabWatch: ${liveInfo.granted} LIVE (State Save Failed!)`,
            body: `Endpoint ${liveInfo.endpoint} is running remotely! Check status for connectUrl or release manually.`,
          }
        );
      }

      if (acq && acq.ok && acq.code === 'ACQUIRED') {
        consecutive429 = 0;
        consecutiveTransient = 0;
        const acquiredInfo = {
          requested: acq.requested || targetGpu,
          granted: acq.granted || targetGpu,
          label: ACCELERATOR_LABELS[acq.granted || targetGpu] || acq.granted || targetGpu,
          variant: acq.variant || 'GPU',
          machineShape: acq.machineShape || 'STANDARD',
          sessionName: acq.sessionName || opts.sessionName,
          endpoint: acq.endpoint,
          connectUrl: acq.connectUrl,
          acquiredAt: new Date(nowFn()).toISOString(),
          balanceAtAcquire: balance,
        };

        const autoReleaseMin = opts.autoReleaseAfterMin;
        const toastPayload = {
          title: `ColabWatch: ${acquiredInfo.granted} Acquired (${acquiredInfo.sessionName})`,
          body:
            autoReleaseMin > 0
              ? `${acquiredInfo.label} ready as "${acquiredInfo.sessionName}". Run "colab-watch claim" within ${autoReleaseMin}m or it auto-releases.`
              : `${acquiredInfo.label} ready as "${acquiredInfo.sessionName}". Use colab exec -s ${acquiredInfo.sessionName} or open connectUrl.`,
        };

        if (autoReleaseMin <= 0) {
          // Persist state FIRST so status immediately reflects ACQUIRED before Toast displays
          persist({ acquired: acquiredInfo });
          return finalize(
            'ACQUIRED',
            `Acquired ${acquiredInfo.label} as session "${acquiredInfo.sessionName}"`,
            toastPayload
          );
        }

        // Optional Mode-A handover guard: persist ACQUIRED_GUARDING FIRST, then send Toast
        const guardStartMs = nowFn();
        const releaseAtMs = guardStartMs + autoReleaseMin * 60 * 1000;
        persist({
          status: 'ACQUIRED_GUARDING',
          acquired: acquiredInfo,
          handover: {
            autoReleaseAfterMin: autoReleaseMin,
            autoReleaseAt: new Date(releaseAtMs).toISOString(),
            claimed: false,
            activityCheckFailures: 0,
          },
          lastEvent: `Acquired ${acquiredInfo.granted} ("${acquiredInfo.sessionName}"); awaiting claim until ${new Date(releaseAtMs).toISOString()}`,
          nextPollAt: null,
        });
        log('INFO', `Acquired ${acquiredInfo.granted} as "${acquiredInfo.sessionName}"; handover guard active for ${autoReleaseMin}m`);
        safeNotify(toastPayload);

        let lastLocalActivityOk = false;
        let activityFailures = 0;

        while (true) {
          const sig = checkClaimOrStopSignal();
          if (sig === 'CLAIM' || sig === 'STOP') {
            persist({
              handover: {
                ...state.handover,
                claimed: sig === 'CLAIM',
                handoffReason: sig === 'CLAIM' ? 'claimed_by_user' : 'watcher_stopped_kept_vm',
              },
            });
            return finalize(
              'HANDED_OVER',
              sig === 'CLAIM'
                ? `Session "${acquiredInfo.sessionName}" claimed by user; watcher exited safely.`
                : `Watcher stopped; acquired session "${acquiredInfo.sessionName}" left running.`
            );
          }

          // Check session activity & remote liveness by exact endpoint + sessionName
          const act = await bridge.sessionActivity({
            sessionName: acquiredInfo.sessionName,
            endpoint: acquiredInfo.endpoint,
          });
          if (act && act.ok) {
            lastLocalActivityOk = true;
            if (act.remoteCheckFailed) {
              activityFailures += 1;
              persist({
                handover: { ...state.handover, activityCheckFailures: activityFailures },
              });
              log('WARN', `Handover remote liveness check failed (local activity checked ok): ${act.error || 'network'}`);
            }
            if (act.hasKernel || act.hasExecution) {
              persist({
                handover: { ...state.handover, claimed: true, handoffReason: 'colab_cli_activity_detected' },
              });
              return finalize(
                'HANDED_OVER',
                `Detected activity on "${acquiredInfo.sessionName}"; handed over and exited safely.`
              );
            }
            if (act.remoteAlive === false) {
              return finalize(
                'REMOTE_GONE',
                `Acquired session "${acquiredInfo.sessionName}" (endpoint=${acquiredInfo.endpoint}) is no longer present remotely.`
              );
            }
          } else {
            lastLocalActivityOk = false;
            activityFailures += 1;
            const errMsg = redactText(act?.message || act?.code || 'activity check failed', 200);
            persist({
              handover: { ...state.handover, activityCheckFailures: activityFailures },
              lastError: errMsg,
            });
            log('WARN', `Handover sessionActivity error (#${activityFailures}): ${errMsg}`);
          }

          if (nowFn() >= releaseAtMs) {
            // Conservative guard: if we could NOT even verify local session activity, refuse blind termination!
            if (!lastLocalActivityOk) {
              persist({
                handover: {
                  ...state.handover,
                  claimed: false,
                  autoReleased: false,
                  releaseSkippedReason: 'activity_check_unverified',
                },
              });
              return finalize(
                'HANDOVER_CHECK_FAILED_KEPT_VM',
                `Handover timeout (${autoReleaseMin}m) reached, but session activity check failed; kept "${acquiredInfo.sessionName}" running to prevent accidental job kill. Verify manually.`,
                {
                  title: `ColabWatch: Manual Check Needed (${acquiredInfo.granted})`,
                  body: `Could not verify if "${acquiredInfo.sessionName}" is idle after ${autoReleaseMin}m. VM kept running; check or release manually.`,
                }
              );
            }

            log('WARN', `Handover timeout (${autoReleaseMin}m) reached with no claim; releasing "${acquiredInfo.sessionName}" to save CU`);
            const rel = await bridge.release({
              sessionName: acquiredInfo.sessionName,
              endpoint: acquiredInfo.endpoint,
              confirm: true,
            });
            const releasedOk = Boolean(rel && rel.ok);
            persist({
              handover: {
                ...state.handover,
                claimed: false,
                autoReleased: releasedOk,
                releaseResult: rel?.code || 'UNKNOWN',
              },
            });
            if (releasedOk) {
              return finalize(
                'AUTO_RELEASED_IDLE',
                `No claim within ${autoReleaseMin}m; auto-released "${acquiredInfo.sessionName}" to avoid idle CU burn.`,
                {
                  title: `ColabWatch: Auto-Released ${acquiredInfo.granted}`,
                  body: `Unclaimed after ${autoReleaseMin}m. Released "${acquiredInfo.sessionName}" to protect CU balance.`,
                }
              );
            }
            const relErr = redactText(rel?.message || rel?.code || 'unknown release error', 200);
            return finalize(
              'AUTO_RELEASE_FAILED',
              `AUTO-RELEASE FAILED for "${acquiredInfo.sessionName}" (endpoint=${acquiredInfo.endpoint}): ${relErr}. Stop manually immediately to avoid CU burn!`,
              {
                title: `ColabWatch: AUTO-RELEASE FAILED (${acquiredInfo.granted})`,
                body: `Failed to release "${acquiredInfo.sessionName}" (${acquiredInfo.endpoint}). Stop manually NOW!`,
              }
            );
          }

          const remainingGuardMs = Math.max(0, releaseAtMs - nowFn());
          const waitStepMs = Math.min(handoverPollMs, remainingGuardMs);
          const wakeSig = await interruptibleSleep(waitStepMs, {
            sleepFn,
            checkInterrupt: checkClaimOrStopSignal,
            sliceMs: sleepSliceMs,
          });
          if (wakeSig === 'CLAIM' || wakeSig === 'STOP') {
            persist({
              handover: {
                ...state.handover,
                claimed: wakeSig === 'CLAIM',
                handoffReason: wakeSig === 'CLAIM' ? 'claimed_by_user' : 'watcher_stopped_kept_vm',
              },
            });
            return finalize(
              'HANDED_OVER',
              wakeSig === 'CLAIM'
                ? `Session "${acquiredInfo.sessionName}" claimed by user; watcher exited safely.`
                : `Watcher stopped; acquired session "${acquiredInfo.sessionName}" left running.`
            );
          }
        }
      }

      // Not acquired — classify response
      const code = acq?.code || 'BRIDGE_CRASH';
      const msg = redactText(acq?.message || code, 260);

      if (code === 'DOWNGRADED_RELEASED') {
        consecutive429 = 0;
        consecutiveTransient = 0;
        state.downgradesRejected += 1;
        roundReason = `Requested ${targetGpu} but Colab downgraded to ${acq.granted}; immediately unassigned (0 CU leaked)`;
        log('INFO', roundReason);
      } else if (code === 'DOWNGRADED_RELEASE_FAILED') {
        return finalize(
          'BLOCKED_ORPHAN_CLEANUP',
          `Downgraded VM (${acq.granted}, endpoint=${acq.orphanEndpoint || 'unknown'}) failed to unassign: ${msg}`,
          {
            title: 'ColabWatch: Manual Cleanup Needed',
            body: `Failed to unassign downgraded ${acq.granted}. Check colab sessions immediately.`,
          }
        );
      } else if (code === 'REUSED_EXISTING_ENDPOINT') {
        return finalize(
          'BLOCKED_EXISTING_SESSION',
          `Colab returned pre-existing active endpoint (${acq.endpoint || 'unknown'}); refused to overwrite or manage existing VM.`,
          {
            title: 'ColabWatch: Existing VM Returned',
            body: 'Colab returned an already-active VM instead of allocating a new GPU. Watcher stopped.',
          }
        );
      } else if (code === 'OUT_OF_STOCK_412') {
        consecutive429 = 0;
        consecutiveTransient = 0;
        state.outOfStock412Count += 1;
        roundReason = `${targetGpu} unavailable (HTTP 412 capacity/quota)`;
        log('INFO', roundReason);
      } else if (code === 'UNVERIFIED_RELEASED') {
        consecutive429 = 0;
        state.transientErrorCount += 1;
        consecutiveTransient += 1;
        roundOutcome = 'TRANSIENT_ERROR';
        roundReason = `${targetGpu} assignment could not be verified and was safely unassigned`;
        log('WARN', `${roundReason} (consecutive=${consecutiveTransient})`);
        if (consecutiveTransient >= LIMITS.MAX_CONSECUTIVE_ERRORS) {
          return finalize('CIRCUIT_OPEN_ERRORS', `Repeated unverified assignments (${consecutiveTransient}x): ${roundReason}`, {
            title: 'ColabWatch: Stopped on Unverified Responses',
            body: roundReason,
          });
        }
        break;
      } else if (code === 'BAD_REQUEST_400') {
        skippedGpus.set(targetGpu, `Rejected by Colab (HTTP 400): ${msg}`);
        log('WARN', `Removing ${targetGpu} from priority list (HTTP 400): ${msg}`);
      } else if (code === 'EXISTING_ACTIVE_SESSION') {
        return finalize('BLOCKED_EXISTING_SESSION', `Active session conflict: ${msg}`, {
          title: 'ColabWatch: Active Session Conflict',
          body: 'An active Colab session already exists. Watcher stopped.',
        });
      } else if (code === 'AUTH_REQUIRED' || code === 'AUTH_OR_FORBIDDEN') {
        return finalize('BLOCKED_AUTH', `Authentication required: ${msg}`, {
          title: 'ColabWatch: Auth Required',
          body: 'Colab OAuth token expired or forbidden. Re-authorize colab-cli.',
        });
      } else if (code === 'CAPTCHA_REQUIRED') {
        return finalize('BLOCKED_CAPTCHA', `CAPTCHA/challenge detected: ${msg}`, {
          title: 'ColabWatch: Verification Required',
          body: 'Colab returned a human verification challenge. Watcher stopped.',
        });
      } else if (code === 'RATE_LIMITED_429') {
        state.rateLimit429Count += 1;
        consecutive429 += 1;
        roundOutcome = 'RATE_LIMITED_429';
        roundReason = msg;
        if (consecutive429 >= LIMITS.MAX_CONSECUTIVE_429) {
          return finalize('CIRCUIT_OPEN_429', `Repeated HTTP 429 (${consecutive429}x): ${msg}`, {
            title: 'ColabWatch: Rate Limit Circuit Breaker',
            body: 'Stopped watching after repeated 429 rate limits.',
          });
        }
        break;
      } else if (acq?.retryable || code === 'TRANSIENT_5XX' || code === 'NETWORK_TIMEOUT' || code === 'NETWORK_ERROR') {
        state.transientErrorCount += 1;
        consecutiveTransient += 1;
        roundOutcome = 'TRANSIENT_ERROR';
        roundReason = `${code}: ${msg}`;
        if (consecutiveTransient >= LIMITS.MAX_CONSECUTIVE_ERRORS) {
          return finalize('CIRCUIT_OPEN_ERRORS', `Consecutive errors (${consecutiveTransient}x): ${roundReason}`, {
            title: 'ColabWatch: Stopped on Errors',
            body: roundReason,
          });
        }
        break;
      } else {
        return finalize('FAILED', `Unrecoverable error on ${targetGpu} (${code}): ${msg}`, {
          title: 'ColabWatch: Failed',
          body: `${code}: ${msg}`,
        });
      }

      // Polite pause between different candidates within the same round
      if (idx + 1 < candidates.length) {
        const stepMs = Math.min(opts.stepDelaySec * 1000, remainingWaitMs());
        if (stepMs > 0) {
          const sig = await interruptibleSleep(stepMs, {
            sleepFn,
            checkInterrupt: checkStopSignal,
            sliceMs: sleepSliceMs,
          });
          if (sig === 'STOP') return finalize('STOPPED', 'Stopped by user request');
        }
      }
    }

    // Check if every GPU got skipped via HTTP 400
    if (opts.gpus.every((g) => skippedGpus.has(g))) {
      return finalize('BLOCKED_INELIGIBLE', 'All target accelerators were rejected or ineligible.', {
        title: 'ColabWatch: No Eligible Accelerators',
        body: 'All target GPUs were rejected by Colab.',
      });
    }

    if (roundOutcome === 'OUT_OF_STOCK') {
      emptyRounds += 1;
    }

    const delaySec = computeNextDelaySec({
      kind: roundOutcome,
      baseIntervalSec: opts.intervalSec,
      emptyRounds,
      consecutiveTransient,
      consecutive429,
      randomFn,
    });

    const sleepMs = Math.min(delaySec * 1000, remainingWaitMs());
    persist({
      lastEvent: `${roundReason || 'No target GPU available'}; next poll in ${Math.round(sleepMs / 1000)}s`,
      lastError: roundOutcome === 'OUT_OF_STOCK' ? null : roundReason,
      nextPollAt: new Date(nowFn() + sleepMs).toISOString(),
    });

    if (sleepMs <= 0) {
      continue;
    }

    const sig = await interruptibleSleep(sleepMs, {
      sleepFn,
      checkInterrupt: checkStopSignal,
      sliceMs: sleepSliceMs,
    });
    if (sig === 'STOP') {
      return finalize('STOPPED', 'Stopped by user request');
    }
  }
}
