---
name: colab-watch
description: >-
  Priority-queue Google Colab GPU/TPU watcher and handover controller backed by
  the locally authorized official google-colab-cli environment. Activate when
  the user invokes /colab-watch or asks to watch, queue, grab, check status,
  probe Compute Units, claim, or stop an unattended Colab GPU acquisition.
---

# ColabWatch — Priority-Queue Colab GPU Watcher

This skill file lives at `<pluginRoot>/skills/colab-watch/SKILL.md`.
Derive `<pluginRoot>` dynamically as two directories above this file (`../..`).
Never hardcode personal paths; always invoke the wrapper via:

```bash
node "<pluginRoot>/bin/colab-watch.mjs" <subcommand> [options]
```

## Guardrails

1. **Always check before starting**: if unsure whether a watcher or Colab GPU is already active, run `status --json` or `probe --json` first (read-only, 0 CU cost).
2. **Never bypass limits or CAPTCHAs**: if the watcher reports `BLOCKED_AUTH`, `BLOCKED_CAPTCHA`, `BLOCKED_LOW_CU`, `BLOCKED_EXISTING_SESSION`, or `CIRCUIT_OPEN_429`, stop immediately and report the exact reason to the user.
3. **Never force-release a running GPU without confirmation**: only call `release --session <name> --confirm` when the user explicitly asks to release/stop the Colab VM.
4. **Polite intervals only**: minimum poll interval is 15 seconds (default 45s) with jitter and backoff.
5. **Managed runner note**: inside Windows tool runners that enforce Job Object `KILL_ON_JOB_CLOSE`, detached child processes may exit when the short command finishes; check `status --json` afterward, or launch `start --foreground --json` via a host background task / user terminal if persistence across command exit is required.

## Commands

### 1. Environment & Read-Only Probe (0 CU)
```bash
node "<pluginRoot>/bin/colab-watch.mjs" doctor --json
node "<pluginRoot>/bin/colab-watch.mjs" probe --json
```

### 2. Start Priority-Queue Watch (Detached Background)
```bash
node "<pluginRoot>/bin/colab-watch.mjs" start \
  --gpus G4,H100,A100 \
  --session pro6000 \
  --interval 45 \
  --hold-top 0 \
  --max-wait 240 \
  --min-cu 5 \
  --json
```
Key options:
- `--gpus <list>`: comma-separated priority order from `G4,H100,A100,L4,T4,V6E1,V5E1`.
- `--session <name>`: session name written into official `colab-cli` `sessions.json` on acquisition (auto-suffixed if another live remote session already uses that name).
- `--interval <sec>`: base poll interval (min `15`, default `45`).
- `--step-delay <sec>`: delay between candidates within one scan cycle (min `2`, default `3`).
- `--hold-top <min>`: optional minutes to stay strictly on each top tier before unlocking the next priority GPU (default `0`, scan all in priority order every round).
- `--max-wait <min>`: hard total wait timeout (default `240`, max `720`).
- `--min-cu <num>`: minimum Compute Units balance required before polling (default `5`).
- `--high-mem`: request High-RAM shape where supported.
- `--auto-release-after <min>`: optional idle safety release if unclaimed after acquisition (default `0` = off, never auto-releases unless explicitly requested).
- `--no-notify`: disable Windows desktop Toast notification.

### 3. Check Progress, Logs, Handover Claim, or Stop
```bash
node "<pluginRoot>/bin/colab-watch.mjs" status --json
node "<pluginRoot>/bin/colab-watch.mjs" logs --lines 40
node "<pluginRoot>/bin/colab-watch.mjs" claim --json
node "<pluginRoot>/bin/colab-watch.mjs" stop --json
```

### 4. Explicit Remote VM Release (Only When User Requests)
```bash
node "<pluginRoot>/bin/colab-watch.mjs" release --session <name> --confirm --json
```

## Response Formatting

- Summarize concisely in the user's language: current state, priority list, attempts/backoff, CU balance, and when acquired: granted GPU, session name, direct browser `connectUrl`, and ready-to-run `colab exec -s <name>` / `colab stop -s <name>` commands.
