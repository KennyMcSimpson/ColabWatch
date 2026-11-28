# Changelog

All notable changes to **ColabWatch** are documented in this file.

## [0.1.0] - 2026-11-29

### Added
- **Priority-Queue Watcher (`core/watch-engine.mjs`, `core/priority.mjs`)**: Supports ordered GPU/TPU priority lists (`G4, H100, A100, L4, T4, V6E1, V5E1`), optional `--hold-top <min>` progressive tier unlocking, hard `>=15s` base interval with `±20%` jitter, `>=300s` HTTP `429` cooldown with `3x` circuit breaker, transient `5xx`/timeout exponential backoff (`8x` breaker), and immediate stops on auth expiry, CAPTCHA, low CU balance, or active-session conflicts.
- **Silent-Downgrade Shield (`scripts/colab_bridge.py`, `core/bridge.mjs`)**: Invokes locally authorized official `google-colab-cli` Python `Client` directly (`COLAB_CLI_ASSIGN_RETRIES=0`), verifies real granted hardware across both `PostAssignmentResponse` and `Assignment` responses, immediately unassigns downgraded VMs without touching `sessions.json`, and guards against orphan VMs on post-assign errors or `StateStore` write failures.
- **Mode-A Handover & Notifications (`core/notify.mjs`, `scripts/notify.ps1`)**: Atomically registers acquired sessions in official `sessions.json`, generates offline browser `connectUrl`, dispatches non-blocking Windows WinRT Toast notifications via environment variables (immune to PowerShell switch injection), defaults to zero-surprise-kill (`--auto-release-after 0`), and provides opt-in idle auto-release with local-first activity verification.
- **Zero-Deletion Storage & Locking (`core/fs-utils.mjs`, `core/redact.mjs`)**: 8-slot bounded atomic writes with Windows `EISDIR`/transient handling, kernel `openSync('wx')` cross-process locks with clock-skew-immune dead-PID reclaim, 2-slot bounded log rotation, and comprehensive credential/Cookie redaction.
- **Antigravity Pure-Copy Installer (`core/installer.mjs`, `plugin.json`, `skills/colab-watch/SKILL.md`)**: Zero-daemon Skill + CLI bundle (`0` hooks, `0` MCP servers), strict 10-field `plugin.json`, Windows UNC/ADS/trailing-dot/trailing-whitespace path defenses, and zero-residue preflight.
- **Verification & Storefront (`test/colab-watch.test.mjs`, `scripts/public-scan.mjs`, `.github/workflows/ci.yml`)**: 15 automated unit, negative-control, stubbed Python bridge, and detached daemon E2E tests, zero-CJK/zero-leak public scan gate, adaptive dark/light SVG diagrams, and cross-platform GitHub Actions CI.
