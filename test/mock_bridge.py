# -*- coding: utf-8 -*-
"""Deterministic offline mock bridge for ColabWatch E2E tests."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys
import time

JSON_MARKER = "__COLAB_WATCH_JSON__"


def emit(payload: dict) -> int:
    sys.stdout.write("\n" + JSON_MARKER + json.dumps(payload) + "\n")
    sys.stdout.flush()
    return 0


def load_scenario() -> tuple[pathlib.Path, dict]:
    scenario_path = pathlib.Path(os.environ["COLAB_WATCH_MOCK_SCENARIO"])
    data = json.loads(scenario_path.read_text(encoding="utf-8"))
    return scenario_path, data


def save_scenario(path: pathlib.Path, data: dict) -> None:
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("doctor")
    sub.add_parser("preflight")
    p_acq = sub.add_parser("try-acquire")
    p_acq.add_argument("--gpu", required=True)
    p_acq.add_argument("--session", required=True)
    p_acq.add_argument("--high-mem", action="store_true")
    p_acq.add_argument("--allow-existing", action="store_true")
    p_rel = sub.add_parser("release")
    p_rel.add_argument("--session", default=None)
    p_rel.add_argument("--endpoint", default=None)
    p_rel.add_argument("--confirm", action="store_true")
    p_act = sub.add_parser("session-activity")
    p_act.add_argument("--session", required=True)
    p_act.add_argument("--endpoint", default=None)

    args = parser.parse_args()
    spath, sc = load_scenario()

    if args.cmd == "doctor":
        return emit(
            sc.get(
                "doctor",
                {
                    "ok": True,
                    "code": "DOCTOR_OK",
                    "pythonVersion": sys.version.split()[0],
                    "stateFile": str(spath.parent / "mock-sessions.json"),
                    "tokenPresent": True,
                    "tokenUsable": True,
                    "authState": "valid",
                    "localSessionCount": 0,
                    "localSessions": [],
                },
            )
        )

    if args.cmd == "preflight":
        delay_ms = int(sc.get("preflightDelayMs", 0))
        if delay_ms > 0:
            time.sleep(delay_ms / 1000.0)
        seq = sc.get("preflightSequence")
        if isinstance(seq, list) and seq:
            idx = int(sc.get("preflightIndex", 0))
            if idx < len(seq):
                resp = seq[idx]
                sc["preflightIndex"] = idx + 1
                save_scenario(spath, sc)
                return emit(resp)
        return emit(
            sc.get(
                "preflight",
                {
                    "ok": True,
                    "code": "PREFLIGHT_OK",
                    "activeAssignments": [],
                    "ccuInfo": {
                        "currentBalance": 120.5,
                        "consumptionRateHourly": 0.0,
                        "assignmentsCount": 0,
                        "eligibleGpus": ["G4", "H100", "A100", "L4", "T4"],
                    },
                },
            )
        )

    if args.cmd == "try-acquire":
        seq = sc.setdefault("acquireSequence", [])
        idx = int(sc.get("acquireIndex", 0))
        if idx < len(seq):
            resp = seq[idx]
            sc["acquireIndex"] = idx + 1
            save_scenario(spath, sc)
            return emit(resp)
        return emit(
            {
                "ok": False,
                "code": "OUT_OF_STOCK_412",
                "retryable": True,
                "message": f"Mock {args.gpu} out of stock",
            }
        )

    if args.cmd == "release":
        if not args.confirm:
            return emit({"ok": False, "code": "CONFIRM_REQUIRED", "retryable": False})
        sc["released"] = True
        save_scenario(spath, sc)
        return emit(
            {
                "ok": True,
                "code": "RELEASED",
                "sessionName": args.session,
                "endpoint": args.endpoint or "m-s-mock",
                "alreadyGone": False,
            }
        )

    if args.cmd == "session-activity":
        return emit(
            sc.get(
                "activity",
                {
                    "ok": True,
                    "code": "ACTIVITY_OK",
                    "remoteCheckFailed": False,
                    "sessionName": args.session,
                    "localPresent": True,
                    "localMatchesEndpoint": True,
                    "remoteAlive": True,
                    "hasKernel": False,
                    "hasExecution": False,
                    "endpoint": args.endpoint or "m-s-mock",
                },
            )
        )

    return emit({"ok": False, "code": "UNKNOWN_CMD"})


if __name__ == "__main__":
    sys.exit(main())
