#!/usr/bin/env python3
"""Run an approved R760 control operation with operation-specific recovery.

Routine internal renewals use one transaction and a scoped recovery journal.
Legacy maintenance/global operations retain verified full-database backups.

The dedicated real-user issuance script remains the only supported command for
creating deliverable cgu_live keys. This wrapper intentionally rejects admin
commands that reveal or return full credentials.
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import secrets
import sys
import time
from pathlib import Path
from typing import Any

from codex_gateway_ops_common import redact_secrets
from gateway_state_sync import (
    DEFAULT_R760_BACKUP_ROOT,
    RemoteGateway,
    create_target_backup,
    default_r760_gateway,
    docker_command,
    install_helper,
    remove_helper_best_effort,
    run_helper_json,
    run_ssh,
    shell_word,
)


GATEWAY_DB_PATH = "/var/lib/codex-gateway/gateway.db"
BULK_USER_RPM_COMMAND = "ensure-user-rpm-minimum"
PLAN_TOKEN_LIMITS_COMMAND = "set-plan-token-limits"
INTERNAL_DAILY_LIMITS_COMMAND = "raise-internal-daily-limits"
INTERNAL_TOKEN_LIMITS_COMMAND = "raise-internal-token-limits"
INTERNAL_REQUEST_FLOOR_COMMAND = "raise-internal-request-floor"
INTERNAL_IMAGE_GRANTS_COMMAND = "grant-internal-image-batch"
PAID_DAILY_LIMITS_COMMAND = "remove-paid-daily-limits"
FREE_TOTAL_RESET_COMMAND = "reset-free-total"
FREE_ALLOWANCE_UPGRADE_COMMAND = "upgrade-free-allowance"
REGISTRATION_RELEASE_COMMAND = "release-registration"
UNIFIED_KEY_EXPIRY_COMMAND = "extend-unified-key-expiry"
EXTRA_GIFT_COMMAND = "grant-extra-gift"
REQUEST_DAY_RESET_COMMAND = "reset-request-day"
ACCOUNT_OPERATION_COMMANDS = {"renew-accounts": "renew", "undo-account-renewal": "undo"}
USER_CREDENTIAL_CLASSES = {"desktop", "unknown"}
SIMPLE_WRITE_COMMANDS = {
    "ensure-account-rpd-minimum",
    "disable-user",
    "enable-user",
    "revoke",
    "update-key",
    "update-user",
}
NESTED_WRITE_COMMANDS = {
    "entitlement": {"bulk-grant", "cancel", "grant", "pause", "renew", "resume"},
    "plan": {"create", "deprecate"},
    "unified-key": {"revoke"},
}


class ManagementError(RuntimeError):
    pass


class VerifiedControlBatch:
    """One in-process, bounded batch; no CLI flag can skip a backup.

    The ordered commands and target are fixed before the backup. A closed,
    failed, expired or differently targeted context cannot authorize a write.
    Global quota rewrites keep their independent backup path.
    """

    def __init__(self, args: argparse.Namespace, commands: list[list[str]]):
        self.endpoint = r760_endpoint(args)
        self.backup_root = args.backup_root
        self.commands = tuple(tuple(command) for command in commands)
        if args.what_if or not self.commands:
            raise ManagementError("A shared backup requires a nonempty apply batch.")
        for command in self.commands:
            head, sub = validate_admin_args(list(command))
            if not (head in {"disable-user", "enable-user", "revoke", "update-key", "update-user"}
                    or (head, sub) in {("plan", "create"), ("plan", "deprecate"),
                        ("unified-key", "revoke"), ("entitlement", "grant"),
                        ("entitlement", "cancel"), ("entitlement", "pause"),
                        ("entitlement", "renew"), ("entitlement", "resume")}):
                raise ManagementError("This operation requires --backup-per-step: " + head)
        self.helper_path = f"/tmp/gateway-control-batch-{secrets.token_hex(6)}.cjs"
        self.active = False
        self.failed = False
        self.next_index = 0
        self.started = 0.0
        self.before: dict[str, Any] = {}
        self.after: dict[str, Any] | None = None
        self.backup: dict[str, Any] = {}

    def __enter__(self):
        if self.started:
            raise ManagementError("A backup batch cannot be reopened.")
        self.started = time.monotonic()
        install_helper(self.endpoint, container_path=self.helper_path)
        try:
            self.before = validate_r760_inspection(run_helper_json(
                self.endpoint, "inspect", helper_container_path=self.helper_path))
            self.backup = create_target_backup(
                self.endpoint, backup_root=self.backup_root,
                backup_label="r760-control-batch", helper_container_path=self.helper_path)
            self.active = True
            return self
        except BaseException:
            remove_helper_best_effort(self.endpoint, container_path=self.helper_path)
            raise

    def claim(self, args: argparse.Namespace) -> None:
        if not self.active or self.failed or time.monotonic() - self.started > 1800:
            raise ManagementError("Shared backup batch is closed, failed or older than 30 minutes.")
        if r760_endpoint(args) != self.endpoint or args.backup_root != self.backup_root:
            raise ManagementError("Shared backup target changed.")
        if (args.what_if or self.next_index >= len(self.commands)
                or tuple(args.admin_args) != self.commands[self.next_index]):
            raise ManagementError("Command differs from the next frozen batch step.")
        self.next_index += 1

    def __exit__(self, exc_type, exc, traceback):
        self.active = False
        try:
            # Also inspect after partial failure; never restore a live full database
            # automatically because unrelated requests may have committed since backup.
            self.after = validate_r760_inspection(run_helper_json(
                self.endpoint, "inspect", helper_container_path=self.helper_path))
            if exc_type is None and (self.failed or self.next_index != len(self.commands)):
                raise ManagementError("Batch did not execute every frozen command successfully.")
        finally:
            remove_helper_best_effort(self.endpoint, container_path=self.helper_path)
        return False


def positive_int(value: str) -> int:
    parsed = int(value)
    if parsed < 1:
        raise argparse.ArgumentTypeError("value must be positive")
    return parsed


def nullable_token_int(value: str) -> int | None:
    if value == "none":
        return None
    parsed = positive_int(value)
    if parsed > 9_007_199_254_740_991:
        raise argparse.ArgumentTypeError("token value exceeds the safe integer range")
    return parsed


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    r760 = default_r760_gateway()
    parser = argparse.ArgumentParser(
        description=(
            "Run an approved user/key/plan write on authoritative R760 after "
            "creating a verified online SQLite backup."
        )
    )
    parser.add_argument("--what-if", action="store_true")
    parser.add_argument("--timeout-seconds", type=positive_int, default=60)
    parser.add_argument("--backup-root", default=DEFAULT_R760_BACKUP_ROOT)
    parser.add_argument("--r760-host", default=r760.host)
    parser.add_argument("--r760-user", default=r760.user)
    parser.add_argument("--r760-port", type=positive_int, default=r760.port)
    parser.add_argument("--r760-ssh-key", default=r760.ssh_key)
    parser.add_argument("--r760-container", default=r760.container)
    parser.add_argument(
        "admin_args",
        nargs=argparse.REMAINDER,
        help=(
            "Admin CLI write after '--', or the wrapper-owned "
            f"'{BULK_USER_RPM_COMMAND} <rpm>' operation."
        ),
    )
    args = parser.parse_args(argv)
    if args.admin_args and args.admin_args[0] == "--":
        args.admin_args = args.admin_args[1:]
    return args


def validate_admin_args(admin_args: list[str]) -> tuple[str, str | None]:
    if not admin_args:
        raise ManagementError("An admin CLI write command is required after '--'.")
    command = admin_args[0]
    if command in ACCOUNT_OPERATION_COMMANDS:
        if len(admin_args) not in (2, 3) or not admin_args[1].strip():
            raise ManagementError(f"{command} requires a JSON manifest and, for apply, its preview revision.")
        if len(admin_args) == 3 and not re.fullmatch(r"[a-f0-9]{64}", admin_args[2]):
            raise ManagementError("Expected the SHA-256 revision from --what-if.")
        return command, None
    if command == REQUEST_DAY_RESET_COMMAND:
        if len(admin_args) != 4 or not all(
            re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) for value in admin_args[1:3]
        ) or not admin_args[3].strip() or len(admin_args[3]) > 500:
            raise ManagementError("reset-request-day requires subject ID, credential ID and reason.")
        return command, None
    if command == INTERNAL_IMAGE_GRANTS_COMMAND:
        if len(admin_args) != 2 or not admin_args[1].strip():
            raise ManagementError("grant-internal-image-batch requires a reviewed JSON plan path.")
        return command, None
    if command in (INTERNAL_DAILY_LIMITS_COMMAND, INTERNAL_TOKEN_LIMITS_COMMAND, INTERNAL_REQUEST_FLOOR_COMMAND):
        if len(admin_args) not in (2, 3) or not admin_args[1].strip() or len(admin_args[1]) > 500:
            raise ManagementError(f"{command} requires a reason and, for apply, the preview revision.")
        if len(admin_args) == 3 and not re.fullmatch(r"[a-f0-9]{64}", admin_args[2]):
            raise ManagementError("Expected the SHA-256 revision from --what-if.")
        return command, None
    if command == PAID_DAILY_LIMITS_COMMAND:
        if len(admin_args) not in (2, 3) or not admin_args[1].strip() or len(admin_args[1]) > 500:
            raise ManagementError("remove-paid-daily-limits requires a reason and, for apply, the preview revision.")
        if len(admin_args) == 3 and not re.fullmatch(r"[a-f0-9]{64}", admin_args[2]):
            raise ManagementError("Expected the SHA-256 revision from --what-if.")
        return command, None
    if command == EXTRA_GIFT_COMMAND:
        if len(admin_args) != 2 or not admin_args[1].strip():
            raise ManagementError("grant-extra-gift requires a reviewed JSON plan path.")
        return command, None
    if command == FREE_ALLOWANCE_UPGRADE_COMMAND:
        if len(admin_args) != 2 or not admin_args[1].strip():
            raise ManagementError("upgrade-free-allowance requires a reviewed JSON plan path.")
        return command, None
    if command == UNIFIED_KEY_EXPIRY_COMMAND:
        if len(admin_args) != 2 or not admin_args[1].strip():
            raise ManagementError("extend-unified-key-expiry requires a local reviewed JSON plan path.")
        return command, None
    if command == REGISTRATION_RELEASE_COMMAND:
        if len(admin_args) not in (5, 6) or not all(
            re.fullmatch(r"[A-Za-z0-9._-]{1,128}", value) for value in admin_args[1:4]
        ) or not admin_args[4].strip() or len(admin_args[4]) > 500:
            raise ManagementError("release-registration requires provider, external ID, actor, reason and optionally the preview revision.")
        if len(admin_args) == 6 and not re.fullmatch(r"[a-f0-9]{64}", admin_args[5]):
            raise ManagementError("Release revision must be the exact SHA-256 revision from --what-if.")
        return command, None
    if command == FREE_TOTAL_RESET_COMMAND:
        if len(admin_args) != 6 or not all(
            re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) for value in admin_args[1:3]
        ):
            raise ManagementError("reset-free-total requires subject ID, entitlement ID, expected used, expected limit and reason.")
        for value in admin_args[3:5]:
            if value == "none":
                raise ManagementError("Free total reset requires finite expected values.")
            nullable_token_int(value)
        if not admin_args[5].strip() or len(admin_args[5]) > 500:
            raise ManagementError("A nonempty reset reason of at most 500 characters is required.")
        return command, None
    if command == PLAN_TOKEN_LIMITS_COMMAND:
        if len(admin_args) not in (4, 6) or not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", admin_args[1]):
            raise ManagementError(
                f"{PLAN_TOKEN_LIMITS_COMMAND} requires plan ID, expected and new monthly values, "
                "and optionally expected and new daily values ('none' means unlimited)."
            )
        for value in admin_args[2:]:
            nullable_token_int(value)
        return command, None
    if command == BULK_USER_RPM_COMMAND:
        if len(admin_args) != 2:
            raise ManagementError(
                f"{BULK_USER_RPM_COMMAND} requires exactly one positive RPM value."
            )
        positive_int(admin_args[1])
        return command, None
    if command in SIMPLE_WRITE_COMMANDS:
        return command, None
    allowed_nested = NESTED_WRITE_COMMANDS.get(command)
    if allowed_nested and len(admin_args) >= 2 and admin_args[1] in allowed_nested:
        return command, admin_args[1]
    raise ManagementError(
        "Command is not in the safe R760 control-write allowlist. Use "
        "issue-real-user-cgu-key.py for issuance; reveal/rotate commands are intentionally rejected."
    )


def run_remote_admin(
    endpoint: RemoteGateway,
    admin_args: list[str],
    *,
    timeout_seconds: int,
) -> dict[str, Any]:
    if admin_args[0] == "ensure-account-rpd-minimum":
        if len(admin_args) != 2 or admin_args[1] != "500":
            raise ManagementError("This operation requires the reviewed 500 RPD floor.")
        completed = run_ssh(endpoint,
            f"{docker_command(endpoint)} exec -i -w /app {shell_word(endpoint.container)} node -",
            stdin=Path(__file__).with_name("gateway-rpd-floor.cjs").read_text(encoding="utf-8"),
            timeout_seconds=timeout_seconds)
        return json.loads(completed.stdout)
    payload = base64.urlsafe_b64encode(
        json.dumps(admin_args, ensure_ascii=False).encode("utf-8")
    ).decode("ascii")
    node_script = (
        'const {spawnSync}=require("node:child_process");'
        'const fs=require("node:fs");'
        'const b=process.env.ADMIN_ARGS_B64||"";'
        'const a=JSON.parse(Buffer.from(b.replace(/-/g,"+").replace(/_/g,"/"),"base64").toString("utf8"));'
        f'const r=spawnSync("node",["apps/admin-cli/dist/index.js","--db","{GATEWAY_DB_PATH}",...a],'
        '{encoding:"utf8",maxBuffer:16777216});'
        'if(r.stdout)fs.writeSync(1,r.stdout);'
        'if(r.stderr)fs.writeSync(2,r.stderr);'
        'process.exitCode=r.status===null?1:r.status;'
    )
    remote_command = (
        f"{docker_command(endpoint)} exec -i -w /app -e ADMIN_ARGS_B64={payload} "
        f"{shell_word(endpoint.container)} node -e {shell_word(node_script)}"
    )
    completed = run_ssh(endpoint, remote_command, timeout_seconds=timeout_seconds)
    try:
        result = json.loads(completed.stdout) if completed.stdout.strip() else {}
    except json.JSONDecodeError as exc:
        raise ManagementError("R760 admin CLI returned invalid JSON.") from exc
    if not isinstance(result, dict):
        raise ManagementError("R760 admin CLI returned an unexpected result.")
    return result


def active_or_reenableable_user_credentials(value: dict[str, Any]) -> list[dict[str, Any]]:
    credentials = value.get("credentials")
    if not isinstance(credentials, list):
        raise ManagementError("R760 credential inventory returned an unexpected result.")
    return [
        credential
        for credential in credentials
        if isinstance(credential, dict)
        and credential.get("credential_class") in USER_CREDENTIAL_CLASSES
        and credential.get("revoked_at") is None
        and credential.get("status") != "expired"
    ]


def credential_rpm(credential: dict[str, Any]) -> int:
    rate = credential.get("rate")
    rpm = rate.get("requestsPerMinute") if isinstance(rate, dict) else None
    if not isinstance(rpm, int) or rpm < 1:
        raise ManagementError("R760 credential inventory contains an invalid RPM value.")
    return rpm


def user_rpm_plan(value: dict[str, Any], minimum_rpm: int) -> tuple[dict[str, Any], list[str]]:
    credentials = active_or_reenableable_user_credentials(value)
    distribution: dict[str, int] = {}
    prefixes: list[str] = []
    for credential in credentials:
        rpm = credential_rpm(credential)
        distribution[str(rpm)] = distribution.get(str(rpm), 0) + 1
        if rpm < minimum_rpm:
            prefix = credential.get("prefix")
            if not isinstance(prefix, str) or not prefix:
                raise ManagementError("R760 credential inventory contains a missing prefix.")
            prefixes.append(prefix)
    return (
        {
            "minimum_rpm": minimum_rpm,
            "eligible_user_credentials": len(credentials),
            "credentials_below_minimum": len(prefixes),
            "credentials_unchanged": len(credentials) - len(prefixes),
            "before_rpm_distribution": dict(
                sorted(distribution.items(), key=lambda item: int(item[0]))
            ),
        },
        prefixes,
    )


def validate_r760_inspection(value: dict[str, Any]) -> dict[str, Any]:
    integrity = value.get("integrity") if isinstance(value.get("integrity"), dict) else {}
    if integrity.get("quick_check") != "ok" or integrity.get("foreign_key_violations") != 0:
        raise ManagementError("R760 SQLite integrity or foreign-key validation failed.")
    return {
        "schema_version": value.get("migration"),
        "quick_check": integrity.get("quick_check"),
        "foreign_key_violations": integrity.get("foreign_key_violations"),
    }


def r760_endpoint(args: argparse.Namespace) -> RemoteGateway:
    return RemoteGateway(
        name="r760",
        host=args.r760_host,
        user=args.r760_user,
        ssh_key=args.r760_ssh_key,
        container=args.r760_container,
        port=args.r760_port,
    )


def run_plan_token_policy(endpoint: RemoteGateway, args: argparse.Namespace, *, apply: bool) -> dict[str, Any]:
    operation: dict[str, Any] = {
        "planId": args.admin_args[1],
        "expected": nullable_token_int(args.admin_args[2]),
        "monthly": nullable_token_int(args.admin_args[3]),
        "apply": apply,
    }
    if len(args.admin_args) == 6:
        operation["expectedDaily"] = nullable_token_int(args.admin_args[4])
        operation["daily"] = nullable_token_int(args.admin_args[5])
    payload = base64.b64encode(json.dumps(operation).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e R760_PLAN_OPERATION_B64={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-plan-token-policy.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def run_internal_image_grants(endpoint: RemoteGateway, args: argparse.Namespace, operation: dict[str, Any], *, apply: bool) -> dict[str, Any]:
    payload = base64.b64encode(json.dumps({**operation, "apply": apply}).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e R760_INTERNAL_IMAGE_GRANTS_B64={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-internal-image-grants.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def run_internal_daily_limits(endpoint: RemoteGateway, args: argparse.Namespace, *, apply: bool) -> dict[str, Any]:
    variable = "R760_INTERNAL_TOKEN_LIMITS_B64" if args.admin_args[0] == INTERNAL_TOKEN_LIMITS_COMMAND else "R760_INTERNAL_DAILY_LIMITS_B64"
    operation = {"reason": args.admin_args[1], "apply": apply}
    if len(args.admin_args) == 3:
        operation["expectedRevision"] = args.admin_args[2]
    payload = base64.b64encode(json.dumps(operation).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e {variable}={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-internal-daily-limits.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def run_internal_request_floor(endpoint: RemoteGateway, args: argparse.Namespace, *, apply: bool) -> dict[str, Any]:
    operation = {"reason": args.admin_args[1], "apply": apply}
    if len(args.admin_args) == 3:
        operation["expectedRevision"] = args.admin_args[2]
    payload = base64.b64encode(json.dumps(operation).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e R760_INTERNAL_REQUEST_FLOOR_B64={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-internal-request-floor.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def run_account_operation(endpoint: RemoteGateway, args: argparse.Namespace) -> dict[str, Any]:
    # Load once; stdin avoids both shell quoting and Windows' command-line size limit.
    manifest_path = Path(args.admin_args[1])
    if manifest_path.stat().st_size > 262144:
        raise ManagementError("Account manifest exceeds 256 KiB.")
    operation = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    if not isinstance(operation, dict) or any(key in operation for key in ("apply", "kind", "expectedRevision")):
        raise ManagementError("Manifest must be an object without execution-control fields.")
    if not args.what_if and len(args.admin_args) != 3:
        raise ManagementError("Apply requires the revision returned by --what-if.")
    operation = {**operation, "kind": ACCOUNT_OPERATION_COMMANDS[args.admin_args[0]], "apply": not args.what_if}
    if len(args.admin_args) == 3:
        operation["expectedRevision"] = args.admin_args[2]
    script = "globalThis.R760_ACCOUNT_OPERATION=" + json.dumps(operation, ensure_ascii=True) + ";\n"
    script += Path(__file__).with_name("gateway-account-renewal.cjs").read_text(encoding="utf-8")
    completed = run_ssh(endpoint,
        f"{docker_command(endpoint)} exec -i -w /app {shell_word(endpoint.container)} node -",
        stdin=script, timeout_seconds=args.timeout_seconds)
    result = json.loads(completed.stdout)
    if not isinstance(result, dict) or result.get("operation_id") != operation.get("operationId") or result.get("kind") != operation["kind"]:
        raise ManagementError("Unexpected account-operation receipt.")
    if not args.what_if and result.get("applied") is not True:
        raise ManagementError("Account operation did not commit.")
    return {"what_if": args.what_if, "authority": "r760", "authority_mode": "r760_only",
        "command": args.admin_args[0], "protection": "transaction_and_scoped_journal",
        ("plan" if args.what_if else "authority_result"): result, **({} if args.what_if else {"status": "ok"})}


def execute(args: argparse.Namespace, *, batch: VerifiedControlBatch | None = None) -> dict[str, Any]:
    command, subcommand = validate_admin_args(args.admin_args)
    r760 = r760_endpoint(args)
    if command in ACCOUNT_OPERATION_COMMANDS:
        if batch is not None:
            raise ManagementError("An account manifest is already one atomic batch; run it directly.")
        return run_account_operation(r760, args)
    request_day_reset = run_request_day_reset(r760, args, apply=False) if command == REQUEST_DAY_RESET_COMMAND else None
    bulk_minimum_rpm = (
        int(args.admin_args[1]) if command == BULK_USER_RPM_COMMAND else None
    )
    bulk_plan: dict[str, Any] | None = None
    internal_grants = None
    internal_grants_preview = None
    if command == INTERNAL_IMAGE_GRANTS_COMMAND:
        internal_grants = json.loads(Path(args.admin_args[1]).read_text(encoding="utf-8"))
        if not isinstance(internal_grants, dict):
            raise ManagementError("Internal image grants plan must be an object.")
        internal_grants_preview = run_internal_image_grants(r760, args, internal_grants, apply=False)
        if not args.what_if and internal_grants.get("expectedRevision") != internal_grants_preview["revision"]:
            raise ManagementError("Apply requires the unchanged revision from --what-if.")
    internal_daily = None
    if command in (INTERNAL_DAILY_LIMITS_COMMAND, INTERNAL_TOKEN_LIMITS_COMMAND):
        internal_daily = run_internal_daily_limits(r760, args, apply=False)
        if not args.what_if and (len(args.admin_args) != 3 or args.admin_args[2] != internal_daily["revision"]):
            raise ManagementError("Apply requires the unchanged revision from --what-if.")
    internal_request_floor = None
    if command == INTERNAL_REQUEST_FLOOR_COMMAND:
        internal_request_floor = run_internal_request_floor(r760, args, apply=False)
        if not args.what_if and (len(args.admin_args) != 3 or args.admin_args[2] != internal_request_floor["revision"]):
            raise ManagementError("Apply requires the unchanged revision from --what-if.")
    plan_policy = run_plan_token_policy(r760, args, apply=False) if command == PLAN_TOKEN_LIMITS_COMMAND else None
    paid_daily = None
    if command == PAID_DAILY_LIMITS_COMMAND:
        paid_daily = run_paid_daily_limits(r760, args, apply=False)
        if not args.what_if and (len(args.admin_args) != 3 or args.admin_args[2] != paid_daily["revision"]):
            raise ManagementError("Apply requires the unchanged revision from --what-if.")
    extra_gift = None
    extra_gift_preview = None
    if command == EXTRA_GIFT_COMMAND:
        extra_gift = json.loads(Path(args.admin_args[1]).read_text(encoding="utf-8"))
        if not isinstance(extra_gift, dict):
            raise ManagementError("Extra gift plan must be a JSON object.")
        extra_gift_preview = run_extra_gift(r760, args, extra_gift, apply=False)
    free_reset = run_free_total_reset(r760, args, apply=False) if command == FREE_TOTAL_RESET_COMMAND else None
    free_upgrade = None
    free_upgrade_preview = None
    if command == FREE_ALLOWANCE_UPGRADE_COMMAND:
        free_upgrade = json.loads(Path(args.admin_args[1]).read_text(encoding="utf-8"))
        if not isinstance(free_upgrade, dict):
            raise ManagementError("Free allowance upgrade plan must be an object.")
        free_upgrade_preview = run_free_allowance_upgrade(r760, args, free_upgrade, apply=False)
    unified_operation = None
    unified_preview = None
    if command == UNIFIED_KEY_EXPIRY_COMMAND:
        # Read once: the same plan is previewed and applied even if its file changes.
        unified_operation = json.loads(Path(args.admin_args[1]).read_text(encoding="utf-8"))
        if not isinstance(unified_operation, dict):
            raise ManagementError("Unified key expiry plan must be a JSON object.")
        unified_preview = run_unified_key_expiry(r760, args, unified_operation, apply=False)
    release_plan = None
    release_args = None
    if command == REGISTRATION_RELEASE_COMMAND:
        release_args = [command, *args.admin_args[1:3], "--actor", args.admin_args[3], "--reason", args.admin_args[4]]
        release_plan = run_remote_admin(r760, [*release_args, "--dry-run"], timeout_seconds=args.timeout_seconds)
        if not args.what_if and (len(args.admin_args) != 6 or args.admin_args[5] != release_plan.get("revision")):
            raise ManagementError("Release requires the unchanged revision from --what-if; preview again before applying.")
    if bulk_minimum_rpm is not None:
        inventory = run_remote_admin(r760, ["list"], timeout_seconds=args.timeout_seconds)
        bulk_plan, _ = user_rpm_plan(inventory, bulk_minimum_rpm)
    if args.what_if:
        return {
            "what_if": True,
            "authority": "r760",
            "authority_mode": "r760_only",
            "command": command,
            "subcommand": subcommand,
            "argument_count": len(args.admin_args),
            **({"plan": bulk_plan} if bulk_plan is not None else {}),
            **({"plan": internal_grants_preview} if internal_grants_preview is not None else {}),
            **({"plan": internal_daily} if internal_daily is not None else {}),
            **({"plan": internal_request_floor} if internal_request_floor is not None else {}),
            **({"plan": plan_policy} if plan_policy is not None else {}),
            **({"plan": paid_daily} if paid_daily is not None else {}),
            **({"plan": extra_gift_preview} if extra_gift_preview is not None else {}),
            **({"plan": free_reset} if free_reset is not None else {}),
            **({"plan": free_upgrade_preview} if free_upgrade_preview is not None else {}),
            **({"plan": unified_preview} if unified_preview is not None else {}),
            **({"plan": release_plan} if release_plan is not None else {}),
            **({"plan": request_day_reset} if request_day_reset is not None else {}),
        }

    if batch is not None:
        batch.claim(args)
    helper_path = batch.helper_path if batch else f"/tmp/gateway-control-state-transfer-{secrets.token_hex(6)}.cjs"
    if batch is None:
        install_helper(r760, container_path=helper_path)
    try:
        before = batch.before if batch else validate_r760_inspection(
            run_helper_json(r760, "inspect", helper_container_path=helper_path)
        )
        backup = batch.backup if batch else create_target_backup(
            r760,
            backup_root=args.backup_root,
            backup_label="user-rpm" if bulk_minimum_rpm is not None else "r760-control",
            helper_container_path=helper_path,
        )
        if command == REQUEST_DAY_RESET_COMMAND:
            authority_result = run_request_day_reset(r760, args, apply=True)
        elif internal_grants is not None:
            authority_result = run_internal_image_grants(r760, args, internal_grants, apply=True)
        elif command in (INTERNAL_DAILY_LIMITS_COMMAND, INTERNAL_TOKEN_LIMITS_COMMAND):
            authority_result = run_internal_daily_limits(r760, args, apply=True)
        elif command == INTERNAL_REQUEST_FLOOR_COMMAND:
            authority_result = run_internal_request_floor(r760, args, apply=True)
        elif command == PLAN_TOKEN_LIMITS_COMMAND:
            authority_result = run_plan_token_policy(r760, args, apply=True)
        elif command == PAID_DAILY_LIMITS_COMMAND:
            authority_result = run_paid_daily_limits(r760, args, apply=True)
        elif extra_gift is not None:
            authority_result = run_extra_gift(r760, args, extra_gift, apply=True)
        elif command == FREE_TOTAL_RESET_COMMAND:
            authority_result = run_free_total_reset(r760, args, apply=True)
        elif free_upgrade is not None:
            authority_result = run_free_allowance_upgrade(r760, args, free_upgrade, apply=True)
        elif unified_operation is not None:
            authority_result = run_unified_key_expiry(r760, args, unified_operation, apply=True)
        elif release_args is not None:
            authority_result = run_remote_admin(
                r760, [*release_args, "--apply", "--expected-revision", args.admin_args[5]],
                timeout_seconds=args.timeout_seconds,
            )
        elif bulk_minimum_rpm is not None:
            authority_result = run_remote_admin(
                r760,
                [BULK_USER_RPM_COMMAND, str(bulk_minimum_rpm)],
                timeout_seconds=max(args.timeout_seconds, 600),
            )
        else:
            authority_result = run_remote_admin(
                r760,
                args.admin_args,
                timeout_seconds=args.timeout_seconds,
            )
        after = {"status": "pending_batch_final_check"} if batch else validate_r760_inspection(
            run_helper_json(r760, "inspect", helper_container_path=helper_path)
        )
        result: dict[str, Any] = {
            "status": "ok",
            "authority": "r760",
            "authority_mode": "r760_only",
            "command": command,
            "subcommand": subcommand,
            "backup": backup,
            "integrity_before": before,
            "integrity_after": after,
        }
        if bulk_minimum_rpm is None:
            result["authority_result"] = authority_result
            return result

        final_inventory = run_remote_admin(
            r760, ["list"], timeout_seconds=args.timeout_seconds
        )
        final_plan, _ = user_rpm_plan(final_inventory, bulk_minimum_rpm)
        if final_plan["credentials_below_minimum"] != 0:
            raise ManagementError(
                "R760 user RPM update completed, but post-write verification still found "
                f"{final_plan['credentials_below_minimum']} credentials below the minimum."
            )
        result["plan"] = bulk_plan
        result["updated_credentials"] = authority_result.get("updated_credentials")
        result["post_write"] = final_plan
        return result
    except BaseException:
        if batch is not None:
            batch.failed = True
        raise
    finally:
        if batch is None:
            remove_helper_best_effort(r760, container_path=helper_path)


def run_request_day_reset(endpoint: RemoteGateway, args: argparse.Namespace, *, apply: bool) -> dict[str, Any]:
    operation = {
        "subjectId": args.admin_args[1], "credentialId": args.admin_args[2],
        "reason": args.admin_args[3], "apply": apply,
    }
    payload = base64.b64encode(json.dumps(operation).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e R760_REQUEST_DAY_RESET_B64={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-request-day-reset.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def run_paid_daily_limits(endpoint: RemoteGateway, args: argparse.Namespace, *, apply: bool) -> dict[str, Any]:
    operation = {"reason": args.admin_args[1], "apply": apply}
    if len(args.admin_args) == 3:
        operation["expectedRevision"] = args.admin_args[2]
    payload = base64.b64encode(json.dumps(operation).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e R760_PAID_DAILY_LIMITS_B64={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-paid-daily-limits.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def run_free_allowance_upgrade(
    endpoint: RemoteGateway, args: argparse.Namespace, operation: dict[str, Any], *, apply: bool
) -> dict[str, Any]:
    payload = base64.b64encode(json.dumps({**operation, "apply": apply}).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e R760_FREE_UPGRADE_B64={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-free-allowance-upgrade.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def run_extra_gift(endpoint: RemoteGateway, args: argparse.Namespace, plan: dict[str, Any], *, apply: bool) -> dict[str, Any]:
    payload = base64.b64encode(json.dumps({**plan, "apply": apply}).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e R760_EXTRA_GIFT_B64={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-extra-gift.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def run_free_total_reset(endpoint: RemoteGateway, args: argparse.Namespace, *, apply: bool) -> dict[str, Any]:
    operation = {
        "subjectId": args.admin_args[1], "entitlementId": args.admin_args[2],
        "expectedUsed": int(args.admin_args[3]), "expectedLimit": int(args.admin_args[4]),
        "reason": args.admin_args[5], "apply": apply,
    }
    payload = base64.b64encode(json.dumps(operation).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e R760_FREE_RESET_B64={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-free-total-reset.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def run_unified_key_expiry(
    endpoint: RemoteGateway, args: argparse.Namespace, operation: dict[str, Any], *, apply: bool
) -> dict[str, Any]:
    payload = base64.b64encode(json.dumps({**operation, "apply": apply}).encode("utf-8")).decode("ascii")
    completed = run_ssh(
        endpoint,
        f"{docker_command(endpoint)} exec -i -w /app -e R760_UNIFIED_EXPIRY_B64={payload} "
        f"{shell_word(endpoint.container)} node -",
        stdin=Path(__file__).with_name("gateway-unified-key-expiry.cjs").read_text(encoding="utf-8"),
        timeout_seconds=args.timeout_seconds,
    )
    return json.loads(completed.stdout)


def main() -> int:
    args = parse_args()
    try:
        result = execute(args)
        print(redact_secrets(json.dumps(result, ensure_ascii=False, indent=2)))
        return 0
    except Exception as exc:
        print(redact_secrets(f"error: {exc}"), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
