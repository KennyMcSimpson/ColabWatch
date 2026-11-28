# -*- coding: utf-8 -*-
"""Thin official google-colab-cli bridge for ColabWatch.

Runs strictly under the locally installed official google-colab-cli Python
virtual environment. Never opens interactive prompts, never prints OAuth or
runtime proxy tokens, immediately unassigns silent GPU downgrades without
touching sessions.json, and guards against orphan VMs on post-assign errors.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.parse
import uuid

# Disable internal assign retries so the outer watcher controls polite pacing & backoff.
os.environ["COLAB_CLI_ASSIGN_RETRIES"] = "0"
os.environ["COLAB_CLI_RETRY_BACKOFF"] = "0"
os.environ.setdefault("COLAB_CLI_REQUEST_TIMEOUT", "90")
os.environ.setdefault("OAUTHLIB_RELAX_TOKEN_SCOPE", "1")

JSON_MARKER = "__COLAB_WATCH_JSON__"

CAPTCHA_MARKERS = (
    "recaptcha",
    "g-recaptcha",
    "captcha",
    "verify you are human",
    "unusual traffic",
    "sorry/index",
)

TOKEN_SCRUB_PATTERNS = (
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*", re.I), r"\1[REDACTED]"),
    (re.compile(r"ya29\.[A-Za-z0-9._-]{16,}"), "[REDACTED_OAUTH]"),
    (re.compile(r"1//[A-Za-z0-9._-]{16,}"), "[REDACTED_REFRESH]"),
    (re.compile(r"GOCSPX-[A-Za-z0-9_-]{12,}"), "[REDACTED_CLIENT_SECRET]"),
    (re.compile(r"(['\"](?:set-)?cookie['\"]\s*:\s*['\"])([^'\"]+)(['\"])", re.I), r"\1[REDACTED]\3"),
    (re.compile(r"((?:^|[\r\n])\s*(?:set-)?cookie\s*[:=]\s*)([^\r\n]+)", re.I), r"\1[REDACTED]"),
    (re.compile(r"(\b(?:set-)?cookie\s*[:=]\s*)([^}\r\n]+)", re.I), r"\1[REDACTED]"),
    (re.compile(r"((?:['\"]?(?:x-goog-colab-token|x-colab-runtime-proxy-token|authorization)['\"]?)\s*[:=]\s*['\"]?)([^\s\"',;}{]+)", re.I), r"\1[REDACTED]"),
    (re.compile(r"(['\"](?:access_token|accessToken|refresh_token|refreshToken|client_secret|clientSecret|proxy_token|proxyToken|xsrf|xsrf_token|xsrfToken|token)['\"]\s*:\s*['\"])([^'\"]{4,})(['\"])", re.I), r"\1[REDACTED]\3"),
)

SAFE_SESSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SAFE_ENDPOINT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def sanitize_msg(text: object, limit: int = 240) -> str:
    s = str(text or "").replace("\r", " ").replace("\n", " ").strip()
    for pat, repl in TOKEN_SCRUB_PATTERNS:
        s = pat.sub(repl, s)
    if len(s) > limit:
        s = s[:limit] + "...[truncated]"
    return s


def emit(payload: dict) -> int:
    # Leading newline prevents stray library stdout without newline from corrupting marker framing
    sys.stdout.write("\n" + JSON_MARKER + json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


def build_connect_url(endpoint: str, host: str = "https://colab.research.google.com") -> str:
    dbu_path = f"/tun/m/{endpoint}"
    encoded_dbu = urllib.parse.quote(dbu_path, safe="")
    return f"{host}/notebooks/empty.ipynb?dbu={encoded_dbu}#datalabBackendUrl={host}{dbu_path}"


def detect_captcha(body: object) -> bool:
    if not body:
        return False
    low = str(body).lower()
    return any(m in low for m in CAPTCHA_MARKERS)


def safe_enum_value(val: object) -> str | None:
    if val is None:
        return None
    if hasattr(val, "value"):
        return str(val.value)
    if hasattr(val, "name"):
        return str(val.name)
    s = str(val).strip()
    return s if s else None


def safe_enum_name(val: object) -> str | None:
    if val is None:
        return None
    if hasattr(val, "name"):
        return str(val.name)
    if hasattr(val, "value"):
        return str(val.value)
    s = str(val).strip()
    return s if s else None


def load_colab_modules():
    from google.auth.transport.requests import AuthorizedSession
    from google.auth.transport.requests import Request as GoogleAuthRequest
    from google.oauth2.credentials import Credentials
    import requests as req_lib

    from colab_cli.auth import _get_token_from_keyring, _save_token_to_keyring
    from colab_cli.client import (
        Accelerator,
        Client,
        ColabRequestError,
        HIGH_MEM_ONLY_ACCELERATORS,
        PostAssignmentResponse,
        Prod,
        Shape,
        TooManyAssignmentsError,
        Variant,
        resolve_assign_shape,
    )
    from colab_cli.history import HistoryLogger
    from colab_cli.state import SessionState, StateStore
    from colab_cli.utils import get_status_code

    return {
        "AuthorizedSession": AuthorizedSession,
        "GoogleAuthRequest": GoogleAuthRequest,
        "Credentials": Credentials,
        "requests": req_lib,
        "_get_token_from_keyring": _get_token_from_keyring,
        "_save_token_to_keyring": _save_token_to_keyring,
        "Accelerator": Accelerator,
        "Client": Client,
        "ColabRequestError": ColabRequestError,
        "HIGH_MEM_ONLY_ACCELERATORS": HIGH_MEM_ONLY_ACCELERATORS,
        "PostAssignmentResponse": PostAssignmentResponse,
        "Prod": Prod,
        "Shape": Shape,
        "TooManyAssignmentsError": TooManyAssignmentsError,
        "Variant": Variant,
        "resolve_assign_shape": resolve_assign_shape,
        "HistoryLogger": HistoryLogger,
        "SessionState": SessionState,
        "StateStore": StateStore,
        "get_status_code": get_status_code,
    }


def get_noninteractive_session(mods: dict):
    """Return (AuthorizedSession, None) or (None, error_payload). Never prompts stdin."""
    try:
        tok_str = mods["_get_token_from_keyring"]()
    except Exception as exc:
        return None, {
            "ok": False,
            "code": "AUTH_REQUIRED",
            "retryable": False,
            "message": f"Failed to read Colab OAuth keyring: {sanitize_msg(exc)}",
        }

    if not tok_str:
        return None, {
            "ok": False,
            "code": "AUTH_REQUIRED",
            "retryable": False,
            "message": "No saved Google Colab OAuth token in system keyring. Authenticate colab-cli first.",
        }

    try:
        creds = mods["Credentials"].from_authorized_user_info(json.loads(tok_str))
    except Exception as exc:
        return None, {
            "ok": False,
            "code": "AUTH_REQUIRED",
            "retryable": False,
            "message": f"Saved OAuth credentials could not be parsed: {sanitize_msg(exc)}",
        }

    if not creds.valid:
        if creds.expired and creds.refresh_token:
            try:
                creds.refresh(mods["GoogleAuthRequest"]())
                mods["_save_token_to_keyring"](creds.to_json())
            except Exception as exc:
                return None, {
                    "ok": False,
                    "code": "AUTH_REQUIRED",
                    "retryable": False,
                    "message": f"OAuth token refresh failed: {sanitize_msg(exc)}",
                }
        else:
            return None, {
                "ok": False,
                "code": "AUTH_REQUIRED",
                "retryable": False,
                "message": "Saved OAuth token is invalid and has no refresh token.",
            }

    return mods["AuthorizedSession"](creds), None


def classify_http_error(mods: dict, exc: Exception) -> dict:
    if isinstance(exc, mods["TooManyAssignmentsError"]):
        return {
            "ok": False,
            "code": "OUT_OF_STOCK_412",
            "retryable": True,
            "message": sanitize_msg(exc),
        }

    if isinstance(exc, mods["ColabRequestError"]):
        status = mods["get_status_code"](exc)
        body = getattr(exc, "response_body", "")
        if detect_captcha(body):
            return {
                "ok": False,
                "code": "CAPTCHA_REQUIRED",
                "retryable": False,
                "httpStatus": status,
                "message": "Colab returned a human verification / CAPTCHA challenge.",
            }
        if status == 412:
            return {
                "ok": False,
                "code": "OUT_OF_STOCK_412",
                "retryable": True,
                "httpStatus": 412,
                "message": sanitize_msg(exc),
            }
        if status == 429:
            return {
                "ok": False,
                "code": "RATE_LIMITED_429",
                "retryable": True,
                "httpStatus": 429,
                "message": sanitize_msg(exc),
            }
        if status in (401, 403):
            return {
                "ok": False,
                "code": "AUTH_OR_FORBIDDEN",
                "retryable": False,
                "httpStatus": status,
                "message": sanitize_msg(exc),
            }
        if status == 400:
            return {
                "ok": False,
                "code": "BAD_REQUEST_400",
                "retryable": False,
                "httpStatus": 400,
                "message": sanitize_msg(exc),
            }
        if status in (500, 502, 503, 504):
            return {
                "ok": False,
                "code": "TRANSIENT_5XX",
                "retryable": True,
                "httpStatus": status,
                "message": sanitize_msg(exc),
            }
        return {
            "ok": False,
            "code": "HTTP_ERROR",
            "retryable": False,
            "httpStatus": status,
            "message": sanitize_msg(exc),
        }

    req_exc = mods["requests"].exceptions
    if isinstance(exc, req_exc.Timeout):
        return {
            "ok": False,
            "code": "NETWORK_TIMEOUT",
            "retryable": True,
            "message": sanitize_msg(exc),
        }
    if isinstance(exc, req_exc.RequestException):
        return {
            "ok": False,
            "code": "NETWORK_ERROR",
            "retryable": True,
            "message": sanitize_msg(exc),
        }

    return {
        "ok": False,
        "code": "UNEXPECTED_ERROR",
        "retryable": False,
        "message": f"{type(exc).__name__}: {sanitize_msg(exc)}",
    }


def fetch_raw_ccu_info(mods: dict, session) -> dict:
    resp = session.get(
        "https://colab.research.google.com/tun/m/ccu-info",
        params={"get_work_meters": "1", "authuser": "0"},
        headers={"Accept": "application/json", "X-Colab-Client-Agent": "colab-cli"},
        timeout=20,
    )
    if not resp.ok:
        raise mods["ColabRequestError"](
            f"ccu-info HTTP {resp.status_code}: {resp.reason}",
            request=resp.request,
            response=resp,
            response_body=resp.text,
        )
    text = resp.text or ""
    if detect_captcha(text):
        raise mods["ColabRequestError"](
            "CAPTCHA detected on ccu-info",
            request=resp.request,
            response=resp,
            response_body=text,
        )
    if text.startswith(")]}'\n"):
        text = text[5:]
    if not text.strip():
        return {}
    data = json.loads(text)
    if not isinstance(data, dict):
        return {}
    safe_keys = (
        "currentBalance",
        "consumptionRateHourly",
        "assignmentsCount",
        "eligibleGpus",
        "eligibleTpus",
        "proTier",
        "subscriptionTier",
    )
    return {k: data[k] for k in safe_keys if k in data}


def serialize_assignment(a) -> dict:
    return {
        "endpoint": getattr(a, "endpoint", None),
        "accelerator": safe_enum_value(getattr(a, "accelerator", None)) or "UNKNOWN",
        "variant": safe_enum_name(getattr(a, "variant", None)) or "DEFAULT",
        "machineShape": safe_enum_name(getattr(a, "machine_shape", None)) or "STANDARD",
    }


def cmd_doctor(mods: dict) -> int:
    store = mods["StateStore"]()
    token_present = False
    token_valid = False
    auth_note = "missing"
    try:
        tok_str = mods["_get_token_from_keyring"]()
        if tok_str:
            token_present = True
            creds = mods["Credentials"].from_authorized_user_info(json.loads(tok_str))
            if creds.valid:
                token_valid = True
                auth_note = "valid"
            elif creds.expired and creds.refresh_token:
                token_valid = True
                auth_note = "refreshable"
            else:
                auth_note = "invalid-no-refresh"
    except Exception as exc:
        auth_note = f"keyring-error:{sanitize_msg(exc, 120)}"

    local_sessions = []
    try:
        for name, sess in store.list().items():
            local_sessions.append(
                {
                    "name": name,
                    "accelerator": sess.accelerator,
                    "variant": sess.variant,
                    "endpoint": sess.endpoint,
                }
            )
    except Exception:
        pass

    return emit(
        {
            "ok": token_present and token_valid,
            "code": "DOCTOR_OK" if (token_present and token_valid) else "AUTH_REQUIRED",
            "pythonVersion": sys.version.split()[0],
            "stateFile": str(store.path),
            "tokenPresent": token_present,
            "tokenUsable": token_valid,
            "authState": auth_note,
            "localSessionCount": len(local_sessions),
            "localSessions": local_sessions,
        }
    )


def cmd_preflight(mods: dict) -> int:
    session, err = get_noninteractive_session(mods)
    if err:
        return emit(err)

    client = mods["Client"](mods["Prod"](), session)
    try:
        assignments = client.list_assignments()
        ccu = fetch_raw_ccu_info(mods, session)
    except Exception as exc:
        return emit(classify_http_error(mods, exc))

    store = mods["StateStore"]()
    local_map = {}
    try:
        for name, s in store.list().items():
            local_map[s.endpoint] = name
    except Exception:
        pass

    active_out = []
    for a in assignments:
        item = serialize_assignment(a)
        item["localName"] = local_map.get(a.endpoint)
        active_out.append(item)

    return emit(
        {
            "ok": True,
            "code": "PREFLIGHT_OK",
            "activeAssignments": active_out,
            "ccuInfo": ccu,
        }
    )


def pick_non_conflicting_session_name(store, desired: str, pre_endpoints: set[str]) -> str:
    existing = store.get(desired)
    if not existing or existing.endpoint not in pre_endpoints:
        return desired
    for idx in range(2, 100):
        cand = f"{desired}-{idx}"
        if len(cand) > 64:
            cand = f"{desired[:58]}-{idx}"
        cur = store.get(cand)
        if not cur or cur.endpoint not in pre_endpoints:
            return cand
    return f"{desired[:52]}-{uuid.uuid4().hex[:8]}"


def safe_unassign_with_retry(client, endpoint: str) -> tuple[bool, str | None]:
    last_err = None
    for attempt in range(2):
        try:
            client.unassign(endpoint)
            return True, None
        except Exception as exc:
            last_err = sanitize_msg(exc)
            if attempt == 0:
                time.sleep(1.0)
    return False, last_err


def cmd_try_acquire(mods: dict, args: argparse.Namespace) -> int:
    gpu_str = str(args.gpu or "").strip().upper()
    if not SAFE_SESSION_RE.match(args.session or ""):
        return emit(
            {
                "ok": False,
                "code": "INVALID_SESSION_NAME",
                "retryable": False,
                "message": "Invalid session name",
            }
        )

    Accelerator = mods["Accelerator"]
    Variant = mods["Variant"]
    Shape = mods["Shape"]
    PostAssignmentResponse = mods["PostAssignmentResponse"]

    try:
        req_acc = Accelerator(gpu_str)
    except ValueError:
        return emit(
            {
                "ok": False,
                "code": "INVALID_ACCELERATOR",
                "retryable": False,
                "message": f"Unsupported accelerator: {gpu_str}",
            }
        )

    if req_acc == Accelerator.NONE:
        return emit(
            {
                "ok": False,
                "code": "INVALID_ACCELERATOR",
                "retryable": False,
                "message": "Accelerator NONE is not valid for GPU/TPU watch",
            }
        )

    variant = Variant.TPU if req_acc in (Accelerator.V5E1, Accelerator.V6E1) else Variant.GPU
    req_shape = mods["resolve_assign_shape"](req_acc, high_mem=bool(args.high_mem))

    session, err = get_noninteractive_session(mods)
    if err:
        return emit(err)

    client = mods["Client"](mods["Prod"](), session)

    try:
        existing_assignments = client.list_assignments()
    except Exception as exc:
        return emit(classify_http_error(mods, exc))

    pre_endpoints = {a.endpoint for a in existing_assignments}
    if existing_assignments and not args.allow_existing:
        return emit(
            {
                "ok": False,
                "code": "EXISTING_ACTIVE_SESSION",
                "retryable": False,
                "activeAssignments": [serialize_assignment(a) for a in existing_assignments],
                "message": "Account already has an active Colab assignment.",
            }
        )

    t0 = time.monotonic()
    try:
        res = client.assign(
            uuid.uuid4(),
            variant=variant,
            accelerator=req_acc,
            shape=req_shape,
        )
    except Exception as exc:
        return emit(classify_http_error(mods, exc))

    elapsed = round(time.monotonic() - t0, 2)
    endpoint = getattr(res, "endpoint", None)
    if not endpoint:
        return emit(
            {
                "ok": False,
                "code": "UNEXPECTED_ERROR",
                "retryable": False,
                "message": "Assign response did not contain an endpoint.",
            }
        )

    # Guard: never hijack or re-register a pre-existing endpoint returned by Colab under --allow-existing
    if endpoint in pre_endpoints:
        return emit(
            {
                "ok": False,
                "code": "REUSED_EXISTING_ENDPOINT",
                "retryable": False,
                "endpoint": endpoint,
                "allocSec": elapsed,
                "message": "Colab returned an already-active pre-existing endpoint instead of allocating a new runtime.",
            }
        )

    # Guarded hardware verification: ANY exception here MUST unassign the freshly allocated VM to avoid orphan burn.
    try:
        granted_acc = None
        granted_variant = None
        granted_shape = (
            Shape.HIGH_RAM.name if req_shape == Shape.HIGH_RAM else Shape.STANDARD.name
        )
        proxy_info = getattr(res, "runtime_proxy_info", None)

        if isinstance(res, PostAssignmentResponse):
            granted_acc = safe_enum_value(getattr(res, "accelerator", None))
            granted_variant = safe_enum_name(getattr(res, "variant", None))

        if not granted_acc or proxy_info is None:
            # Fallback Assignment or incomplete response: query live assignments to verify true hardware.
            for item in client.list_assignments():
                if getattr(item, "endpoint", None) == endpoint:
                    granted_acc = safe_enum_value(getattr(item, "accelerator", None))
                    granted_variant = safe_enum_name(getattr(item, "variant", None))
                    granted_shape = safe_enum_name(getattr(item, "machine_shape", None)) or granted_shape
                    proxy_info = getattr(item, "runtime_proxy_info", proxy_info)
                    break
    except Exception as verify_exc:
        unassigned, clean_err = safe_unassign_with_retry(client, endpoint)
        if not unassigned:
            return emit(
                {
                    "ok": False,
                    "code": "DOWNGRADED_RELEASE_FAILED",
                    "retryable": False,
                    "requested": req_acc.value,
                    "granted": "UNKNOWN",
                    "released": False,
                    "orphanEndpoint": endpoint,
                    "allocSec": elapsed,
                    "message": f"Hardware verification crashed ({sanitize_msg(verify_exc)}) and unassign failed: {clean_err}",
                }
            )
        return emit(
            {
                "ok": False,
                "code": "UNVERIFIED_RELEASED",
                "retryable": True,
                "requested": req_acc.value,
                "allocSec": elapsed,
                "message": f"Hardware verification failed ({sanitize_msg(verify_exc)}); VM safely unassigned.",
            }
        )

    if not granted_acc or proxy_info is None or not getattr(proxy_info, "token", None) or not getattr(proxy_info, "url", None):
        unassigned, clean_err = safe_unassign_with_retry(client, endpoint)
        if not unassigned:
            return emit(
                {
                    "ok": False,
                    "code": "DOWNGRADED_RELEASE_FAILED",
                    "retryable": False,
                    "requested": req_acc.value,
                    "granted": "UNKNOWN",
                    "released": False,
                    "orphanEndpoint": endpoint,
                    "allocSec": elapsed,
                    "message": f"Could not verify hardware/proxy info and failed to unassign: {clean_err}",
                }
            )
        return emit(
            {
                "ok": False,
                "code": "UNVERIFIED_RELEASED",
                "retryable": True,
                "requested": req_acc.value,
                "allocSec": elapsed,
                "message": "Assigned runtime hardware could not be verified and was safely unassigned.",
            }
        )

    # Strict silent-downgrade rejection: never pollute StateStore!
    if granted_acc != req_acc.value:
        unassigned, clean_err = safe_unassign_with_retry(client, endpoint)
        if not unassigned:
            return emit(
                {
                    "ok": False,
                    "code": "DOWNGRADED_RELEASE_FAILED",
                    "retryable": False,
                    "requested": req_acc.value,
                    "granted": granted_acc,
                    "released": False,
                    "orphanEndpoint": endpoint,
                    "allocSec": elapsed,
                    "message": f"Downgraded to {granted_acc} and unassign failed: {clean_err}",
                }
            )
        return emit(
            {
                "ok": False,
                "code": "DOWNGRADED_RELEASED",
                "retryable": True,
                "requested": req_acc.value,
                "granted": granted_acc,
                "released": True,
                "allocSec": elapsed,
                "message": f"Requested {req_acc.value}, Colab silently downgraded to {granted_acc}; unassigned immediately.",
            }
        )

    # Exact target accelerator granted! Register atomically via official StateStore.
    connect_url = build_connect_url(endpoint)
    if req_acc in mods["HIGH_MEM_ONLY_ACCELERATORS"]:
        granted_shape = Shape.STANDARD.name
    final_variant = granted_variant or variant.value
    final_name = args.session

    try:
        store = mods["StateStore"]()
        final_name = pick_non_conflicting_session_name(store, args.session, pre_endpoints)
        sess_state = mods["SessionState"](
            name=final_name,
            token=proxy_info.token,
            url=proxy_info.url,
            endpoint=endpoint,
            token_expires_at=(
                proxy_info.expires_at() if hasattr(proxy_info, "expires_at") else None
            ),
            variant=final_variant,
            accelerator=granted_acc,
            machine_shape=granted_shape,
        )
        store.add(sess_state)
    except Exception as save_exc:
        # Target GPU IS live remotely — never swallow its endpoint or crash without reporting!
        return emit(
            {
                "ok": False,
                "code": "STATE_SAVE_FAILED_VM_LIVE",
                "retryable": False,
                "requested": req_acc.value,
                "granted": granted_acc,
                "variant": final_variant,
                "machineShape": granted_shape,
                "sessionName": final_name,
                "endpoint": endpoint,
                "connectUrl": connect_url,
                "allocSec": elapsed,
                "message": f"Target {granted_acc} is live remotely, but saving sessions.json failed: {sanitize_msg(save_exc)}",
            }
        )

    try:
        mods["HistoryLogger"]().log_event(
            final_name,
            "session_created",
            {
                "endpoint": endpoint,
                "variant": final_variant,
                "accelerator": granted_acc,
                "machine_shape": granted_shape,
            },
        )
    except Exception:
        pass

    return emit(
        {
            "ok": True,
            "code": "ACQUIRED",
            "requested": req_acc.value,
            "granted": granted_acc,
            "variant": final_variant,
            "machineShape": granted_shape,
            "sessionName": final_name,
            "endpoint": endpoint,
            "connectUrl": connect_url,
            "allocSec": elapsed,
        }
    )


def cmd_release(mods: dict, args: argparse.Namespace) -> int:
    if not args.confirm:
        return emit(
            {
                "ok": False,
                "code": "CONFIRM_REQUIRED",
                "retryable": False,
                "message": "Explicit --confirm is required to release a Colab runtime.",
            }
        )
    if not args.session and not args.endpoint:
        return emit(
            {
                "ok": False,
                "code": "INVALID_ARGS",
                "retryable": False,
                "message": "Specify --session or --endpoint.",
            }
        )
    if args.session and not SAFE_SESSION_RE.match(args.session):
        return emit({"ok": False, "code": "INVALID_ARGS", "retryable": False, "message": "Invalid session name."})
    if args.endpoint and not SAFE_ENDPOINT_RE.match(args.endpoint):
        return emit({"ok": False, "code": "INVALID_ARGS", "retryable": False, "message": "Invalid endpoint."})

    session, err = get_noninteractive_session(mods)
    if err:
        return emit(err)

    client = mods["Client"](mods["Prod"](), session)
    store = mods["StateStore"]()

    target_endpoint = args.endpoint
    session_name = args.session
    local = store.get(session_name) if session_name else None
    if session_name and not target_endpoint and local is not None:
        target_endpoint = local.endpoint

    if not target_endpoint:
        return emit(
            {
                "ok": False,
                "code": "SESSION_NOT_FOUND",
                "retryable": False,
                "message": f"Session '{session_name}' not found in StateStore.",
            }
        )

    already_gone = False
    try:
        live_eps = {a.endpoint for a in client.list_assignments()}
        if target_endpoint not in live_eps:
            already_gone = True
    except Exception:
        pass

    if not already_gone:
        ok_unassign, clean_err = safe_unassign_with_retry(client, target_endpoint)
        if not ok_unassign:
            return emit(
                {
                    "ok": False,
                    "code": "RELEASE_FAILED",
                    "retryable": False,
                    "endpoint": target_endpoint,
                    "message": f"Failed to unassign {target_endpoint}: {clean_err}",
                }
            )

    removed_local = False
    if session_name:
        try:
            # Verify local session STILL points to target_endpoint before removing (never clobber a newer session!)
            latest_local = store.get(session_name)
            if latest_local is not None and latest_local.endpoint == target_endpoint:
                store.remove(session_name)
                removed_local = True
                mods["HistoryLogger"]().log_event(
                    session_name,
                    "session_terminated",
                    {"endpoint": target_endpoint},
                )
        except Exception:
            pass

    return emit(
        {
            "ok": True,
            "code": "RELEASED",
            "sessionName": session_name,
            "endpoint": target_endpoint,
            "alreadyGone": already_gone,
            "removedLocal": removed_local,
        }
    )


def cmd_session_activity(mods: dict, args: argparse.Namespace) -> int:
    # Step 1: Read local StateStore activity FIRST so transient network errors never blind local activity checks.
    try:
        store = mods["StateStore"]()
        local = store.get(args.session)
    except Exception as exc:
        return emit(
            {
                "ok": False,
                "code": "LOCAL_STATE_READ_ERROR",
                "retryable": True,
                "sessionName": args.session,
                "endpoint": args.endpoint,
                "message": f"Failed to read local sessions.json: {sanitize_msg(exc)}",
            }
        )
    target_endpoint = args.endpoint or (local.endpoint if local else None)
    local_matches = bool(local is not None and (not target_endpoint or local.endpoint == target_endpoint))
    has_kernel = bool(local_matches and local.kernel_id)
    has_execution = bool(local_matches and (local.last_execution or local.running))

    session, err = get_noninteractive_session(mods)
    if err:
        return emit(
            {
                "ok": True,
                "code": "ACTIVITY_LOCAL_ONLY",
                "remoteCheckFailed": True,
                "remoteAlive": None,
                "localPresent": local is not None,
                "localMatchesEndpoint": local_matches,
                "hasKernel": has_kernel,
                "hasExecution": has_execution,
                "endpoint": target_endpoint,
                "error": err.get("message"),
            }
        )

    client = mods["Client"](mods["Prod"](), session)
    try:
        assignments = client.list_assignments()
    except Exception as exc:
        classified = classify_http_error(mods, exc)
        return emit(
            {
                "ok": True,
                "code": "ACTIVITY_LOCAL_ONLY",
                "remoteCheckFailed": True,
                "remoteAlive": None,
                "localPresent": local is not None,
                "localMatchesEndpoint": local_matches,
                "hasKernel": has_kernel,
                "hasExecution": has_execution,
                "endpoint": target_endpoint,
                "error": classified.get("message"),
            }
        )

    live_by_ep = {a.endpoint: a for a in assignments}
    remote_alive = bool(target_endpoint and target_endpoint in live_by_ep)

    return emit(
        {
            "ok": True,
            "code": "ACTIVITY_OK",
            "remoteCheckFailed": False,
            "sessionName": args.session,
            "localPresent": local is not None,
            "localMatchesEndpoint": local_matches,
            "remoteAlive": remote_alive,
            "hasKernel": has_kernel,
            "hasExecution": has_execution,
            "endpoint": target_endpoint,
        }
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="ColabWatch official colab-cli bridge")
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

    try:
        mods = load_colab_modules()
    except Exception as exc:
        return emit(
            {
                "ok": False,
                "code": "COLAB_CLI_IMPORT_ERROR",
                "retryable": False,
                "message": f"Failed to import colab_cli: {sanitize_msg(exc)}",
            }
        )

    if args.cmd == "doctor":
        return cmd_doctor(mods)
    if args.cmd == "preflight":
        return cmd_preflight(mods)
    if args.cmd == "try-acquire":
        return cmd_try_acquire(mods, args)
    if args.cmd == "release":
        return cmd_release(mods, args)
    if args.cmd == "session-activity":
        return cmd_session_activity(mods, args)
    return emit({"ok": False, "code": "UNKNOWN_CMD", "retryable": False, "message": args.cmd})


if __name__ == "__main__":
    sys.exit(main())
