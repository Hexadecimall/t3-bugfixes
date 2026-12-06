#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: usage-fix.sh [OPTIONS]

Workaround for pingdotgg/t3code#41973 (Antigravity Usage -> Limits stuck on
"Sign in with Google to see Antigravity limits." on agy 1.5.16+ / macOS).

Adds AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 to oauth-personal Antigravity provider
instances in T3 Code's settings.json.

Options:
  --check, --dry-run    Inspect configuration without modifying settings.json
  --undo, --revert      Remove AGY_CLI_FORCE_FILE_TOKEN_STORAGE from settings.json
  --home-dir <dir>      Override T3 Code home directory (default: $T3CODE_HOME or ~/.t3)
  --settings <path>     Override path to settings.json directly
  --dev                 Target <t3Home>/dev/settings.json instead of userdata/settings.json
  --instance <id>       Target a single Antigravity provider instance ID
  --create              Allow creating settings.json if it does not exist yet
  -h, --help            Show this help message and exit
EOF
}

resolve_runtime() {
  local requested="${T3_USAGE_FIX_RUNTIME:-auto}"
  case "$requested" in
    auto)
      if command -v python3 >/dev/null 2>&1; then
        printf '%s\n' "python3"
      elif command -v node >/dev/null 2>&1; then
        printf '%s\n' "node"
      else
        printf 'Error: Either python3 or node is required to edit JSON safely.\n' >&2
        return 1
      fi
      ;;
    python3)
      if ! command -v python3 >/dev/null 2>&1; then
        printf 'Error: T3_USAGE_FIX_RUNTIME=python3 requested, but python3 was not found.\n' >&2
        return 1
      fi
      printf '%s\n' "python3"
      ;;
    node)
      if ! command -v node >/dev/null 2>&1; then
        printf 'Error: T3_USAGE_FIX_RUNTIME=node requested, but node was not found.\n' >&2
        return 1
      fi
      printf '%s\n' "node"
      ;;
    *)
      printf 'Error: Invalid T3_USAGE_FIX_RUNTIME value: %s (expected auto, python3, or node).\n' "$requested" >&2
      return 1
      ;;
  esac
}

run_python_engine() {
  python3 - "$@" <<'PY'
import hashlib
import json
import os
import secrets
import signal
import stat
import sys

ENV_NAME = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"
TARGET_ENTRY = {"name": ENV_NAME, "value": "1", "sensitive": False}


def fail(msg: str) -> None:
    print(f"Error: {msg}", file=sys.stderr)
    sys.exit(1)


def is_plain_dict(obj: object) -> bool:
    return isinstance(obj, dict)


def auth_method_of(inst: dict) -> str:
    cfg = inst.get("config")
    if not isinstance(cfg, dict):
        return "oauth-personal"
    raw = cfg.get("authMethod")
    if isinstance(raw, str) and raw.strip() != "":
        return raw.strip()
    return "oauth-personal"


def is_target_env_entry(entry: object) -> bool:
    if not isinstance(entry, dict):
        return False
    name = entry.get("name")
    return isinstance(name, str) and name.upper() == ENV_NAME


def is_exact_target_entry(entry: object) -> bool:
    if not isinstance(entry, dict):
        return False
    return (
        set(entry.keys()) == {"name", "value", "sensitive"}
        and entry.get("name") == ENV_NAME
        and entry.get("value") == "1"
        and entry.get("sensitive") is False
    )


def backup_and_write_json(settings_path: str, data: dict, timestamp: str, existed: bool) -> str:
    parent = os.path.dirname(os.path.abspath(settings_path))
    os.makedirs(parent, mode=0o700, exist_ok=True)
    backup_path = ""
    mode = 0o600

    if existed:
        st = os.stat(settings_path)
        mode = stat.S_IMODE(st.st_mode)
        with open(settings_path, "rb") as rf:
            raw_bytes = rf.read()

        candidate = f"{settings_path}.bak.{timestamp}"
        suffix = 0
        while True:
            try_path = candidate if suffix == 0 else f"{candidate}.{suffix}"
            try:
                fd = os.open(try_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                try:
                    os.fchmod(fd, 0o600)
                    view = memoryview(raw_bytes)
                    written = 0
                    while written < len(raw_bytes):
                        written += os.write(fd, view[written:])
                    os.fsync(fd)
                finally:
                    os.close(fd)
                backup_path = try_path
                break
            except FileExistsError:
                suffix += 1

    payload = (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    tmp_path = os.path.join(parent, f".{os.path.basename(settings_path)}.tmp.{os.getpid()}.{secrets.token_hex(4)}")
    try:
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
        try:
            os.fchmod(fd, mode)
            view = memoryview(payload)
            written = 0
            while written < len(payload):
                written += os.write(fd, view[written:])
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp_path, settings_path)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise

    return backup_path


def check_server_running(state_dir: str):
    runtime_path = os.path.join(state_dir, "server-runtime.json")
    if not os.path.isfile(runtime_path):
        return None
    try:
        with open(runtime_path, "r", encoding="utf-8") as f:
            info = json.load(f)
        pid = info.get("pid") if isinstance(info, dict) else None
        if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
            return None
        os.kill(pid, 0)
        return pid
    except PermissionError:
        return pid
    except (OSError, ValueError, TypeError):
        return None


def read_cache_diagnostics(home_dir: str, instance_id: str):
    cache_path = os.path.join(home_dir, "caches", f"{instance_id}.json")
    if not os.path.isfile(cache_path):
        return None
    try:
        with open(cache_path, "r", encoding="utf-8") as f:
            cache = json.load(f)
        if not isinstance(cache, dict):
            return None
        version = cache.get("version")
        auth = cache.get("auth") if isinstance(cache.get("auth"), dict) else {}
        auth_status = auth.get("status")
        auth_type = auth.get("type")
        limits = cache.get("usageLimits") if isinstance(cache.get("usageLimits"), dict) else {}
        unavailable = limits.get("unavailable") if isinstance(limits.get("unavailable"), dict) else {}
        unavailable_msg = unavailable.get("message")
        windows = limits.get("windows") if isinstance(limits.get("windows"), list) else []
        return {
            "version": version if isinstance(version, str) else None,
            "auth_status": auth_status if isinstance(auth_status, str) else None,
            "auth_type": auth_type if isinstance(auth_type, str) else None,
            "unavailable_message": unavailable_msg if isinstance(unavailable_msg, str) else None,
            "window_count": len(windows),
        }
    except (OSError, ValueError, TypeError):
        return None


def token_file_exists(state_dir: str, instance_id: str) -> bool:
    digest = hashlib.sha256(instance_id.encode("utf-8")).hexdigest()
    token_path = os.path.join(
        state_dir, "providers", "antigravity", digest, "antigravity-acp", "antigravity-oauth-token"
    )
    return os.path.exists(token_path)


def main() -> None:
    if len(sys.argv) != 9:
        fail("Internal argument error.")

    action, dry_run_s, allow_create_s, settings_path, state_dir, home_dir, target_instance, timestamp = sys.argv[1:9]
    dry_run = dry_run_s == "1"
    allow_create = allow_create_s == "1"

    settings_existed = os.path.exists(settings_path)
    if settings_existed:
        if not os.path.isfile(settings_path):
            fail(f"Settings path exists but is not a regular file: {settings_path}")
        try:
            with open(settings_path, "r", encoding="utf-8") as f:
                raw_text = f.read()
        except OSError as exc:
            fail(f"Could not read settings file {settings_path}: {exc}")
        try:
            data = json.loads(raw_text)
        except Exception as exc:
            fail(f"Invalid JSON in {settings_path}: {exc}")
        if not is_plain_dict(data):
            fail(f"Expected top-level JSON object in {settings_path}.")
    else:
        if not os.path.isdir(state_dir) and not allow_create:
            fail(
                f"T3 Code state directory not found ({state_dir}) and {settings_path} does not exist. "
                "Use --home-dir <dir>, --settings <path>, or --create."
            )
        data = {}

    if "providerInstances" in data and data["providerInstances"] is not None:
        if not is_plain_dict(data["providerInstances"]):
            fail(f"Expected providerInstances to be a JSON object in {settings_path}.")
        instances = data["providerInstances"]
    else:
        instances = {}

    personal_targets = []
    skipped_non_personal = []
    created_default_instance = False
    undo_targets = []

    if target_instance:
        if target_instance not in instances or not is_plain_dict(instances[target_instance]):
            fail(f"Antigravity instance '{target_instance}' was not found in {settings_path}.")
        inst = instances[target_instance]
        if inst.get("driver") != "antigravity":
            fail(
                f"Provider instance '{target_instance}' has driver '{inst.get('driver')}', "
                "expected 'antigravity'."
            )
        method = auth_method_of(inst)
        if action == "undo":
            undo_targets.append((target_instance, inst))
        else:
            if method == "oauth-personal":
                personal_targets.append((target_instance, inst))
            else:
                skipped_non_personal.append((target_instance, method))
    else:
        for inst_id, inst in instances.items():
            if not is_plain_dict(inst) or inst.get("driver") != "antigravity":
                continue
            method = auth_method_of(inst)
            if action == "undo":
                undo_targets.append((inst_id, inst))
            else:
                if method == "oauth-personal":
                    personal_targets.append((inst_id, inst))
                else:
                    skipped_non_personal.append((inst_id, method))

        if action == "apply" and not personal_targets and not skipped_non_personal:
            created_default_instance = True
            if not dry_run:
                if "providerInstances" not in data or data["providerInstances"] is None:
                    data["providerInstances"] = instances
                new_inst = {"driver": "antigravity", "environment": [dict(TARGET_ENTRY)]}
                instances["antigravity"] = new_inst
                personal_targets.append(("antigravity", new_inst))

    changed = False
    instance_outcomes = []

    if action == "apply":
        if created_default_instance:
            if dry_run:
                instance_outcomes.append(("antigravity", "would-create", {}))
            else:
                changed = True
                instance_outcomes.append(("antigravity", "created", instances["antigravity"]))
        else:
            for inst_id, inst in personal_targets:
                if "environment" in inst and inst["environment"] is not None:
                    env_list = inst["environment"]
                    if not isinstance(env_list, list):
                        fail(f"Expected environment for instance '{inst_id}' to be an array.")
                else:
                    env_list = []

                matches = [e for e in env_list if is_target_env_entry(e)]
                if len(matches) == 1 and is_exact_target_entry(matches[0]):
                    instance_outcomes.append((inst_id, "already-configured", inst))
                else:
                    filtered = [e for e in env_list if not is_target_env_entry(e)]
                    filtered.append(dict(TARGET_ENTRY))
                    if not dry_run:
                        inst["environment"] = filtered
                        changed = True
                    status = "would-update" if matches else "would-add"
                    if not dry_run:
                        status = "updated" if matches else "added"
                    instance_outcomes.append((inst_id, status, inst))
    else:
        for inst_id, inst in undo_targets:
            if "environment" not in inst or inst["environment"] is None:
                instance_outcomes.append((inst_id, "already-absent", inst))
                continue
            env_list = inst["environment"]
            if not isinstance(env_list, list):
                fail(f"Expected environment for instance '{inst_id}' to be an array.")
            filtered = [e for e in env_list if not is_target_env_entry(e)]
            if len(filtered) == len(env_list):
                instance_outcomes.append((inst_id, "already-absent", inst))
            else:
                if not dry_run:
                    if len(filtered) == 0:
                        del inst["environment"]
                    else:
                        inst["environment"] = filtered
                    changed = True
                instance_outcomes.append((inst_id, "would-remove" if dry_run else "removed", inst))

    backup_path = ""
    if changed and not dry_run:
        backup_path = backup_and_write_json(settings_path, data, timestamp, settings_existed)

    print("T3 Code Antigravity usage-limits fix (pingdotgg/t3code#41973)")
    print(f"Mode: {'check (dry-run)' if dry_run else action}")
    print(f"Settings: {settings_path}" + (" (does not exist yet)" if not settings_existed and not changed else ""))
    if backup_path:
        print(f"Backup: {backup_path}")

    if not settings_existed and dry_run and created_default_instance:
        print("Status: settings.json does not exist yet; running without --check will create providerInstances.antigravity with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1.")
    elif action == "apply" and created_default_instance and dry_run:
        print("Status: No Antigravity provider instance found; running without --check will create providerInstances.antigravity with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1.")
    elif action == "undo" and not undo_targets:
        print("Status: No Antigravity provider instance found; nothing to remove.")

    for inst_id, status, _inst in instance_outcomes:
        print(f"- Instance '{inst_id}': {status}")

    for inst_id, method in skipped_non_personal:
        print(f"- Instance '{inst_id}': skipped (authMethod={method}; only oauth-personal is modified)")

    diag_ids = []
    if action == "apply":
        if created_default_instance and dry_run:
            diag_ids.append(("antigravity", {}))
        else:
            diag_ids.extend((inst_id, inst) for inst_id, _status, inst in instance_outcomes)
    else:
        diag_ids.extend((inst_id, inst) for inst_id, _status, inst in instance_outcomes)

    missing_tokens = []
    present_tokens = []

    if diag_ids:
        print("")
        print("Diagnostics:")
        for inst_id, inst in diag_ids:
            has_token = token_file_exists(state_dir, inst_id)
            if has_token:
                present_tokens.append(inst_id)
            else:
                missing_tokens.append(inst_id)
            print(f"- Instance '{inst_id}' token file: {'present' if has_token else 'missing'}")
            if isinstance(inst, dict) and inst.get("usageAccess") == "denied":
                print(
                    f"  Warning: usageAccess is 'denied' for '{inst_id}'. "
                    "Enable Usage access in Settings -> Providers -> Antigravity for limits to appear."
                )
            cache = read_cache_diagnostics(home_dir, inst_id)
            if cache:
                parts = []
                if cache["version"]:
                    parts.append(f"version={cache['version']}")
                if cache["auth_status"]:
                    auth_desc = cache["auth_status"]
                    if cache["auth_type"]:
                        auth_desc = f"{auth_desc} ({cache['auth_type']})"
                    parts.append(f"auth={auth_desc}")
                if cache["unavailable_message"]:
                    parts.append(f"limits=\"{cache['unavailable_message']}\"")
                elif cache["window_count"] > 0:
                    parts.append(f"limits={cache['window_count']} window(s)")
                if parts:
                    print(f"  Cached status: {', '.join(parts)}")

    running_pid = check_server_running(state_dir)
    if running_pid is not None:
        print(f"- T3 Code server: running (PID {running_pid})")

    if action == "apply" and len(personal_targets) > 1:
        print("")
        print(
            "Note: Multiple oauth-personal Antigravity instances are configured. "
            "See pingdotgg/t3code#49553 for a community report regarding Google account "
            "service-disabled notices when using file-token storage across multiple accounts."
        )

    print("")
    print("Next steps:")
    if action == "undo":
        if changed:
            print("1. Restart T3 Code so the removed environment variable takes effect.")
        elif dry_run and any(s == "would-remove" for _, s, _ in instance_outcomes):
            print("1. Re-run without --check to remove AGY_CLI_FORCE_FILE_TOKEN_STORAGE.")
        else:
            print("No changes were needed.")
    elif not created_default_instance and not personal_targets and skipped_non_personal:
        print("No oauth-personal Antigravity instances to update.")
    else:
        if dry_run:
            step = 1
            if any(s in ("would-add", "would-update", "would-create") for _, s, _ in instance_outcomes):
                print(f"{step}. Re-run without --check to apply the configuration change.")
                step += 1
            if missing_tokens:
                print(f"{step}. Restart T3 Code, then in Settings -> Providers -> Antigravity sign out (if signed in) and Sign in with Google once.")
                step += 1
                print(f"{step}. Open Usage -> Limits to verify your quota bars load.")
            else:
                print(f"{step}. Open Usage -> Limits and refresh.")
        elif missing_tokens:
            step = 1
            if running_pid is not None or changed:
                print(f"{step}. Restart T3 Code so the updated Antigravity environment takes effect.")
                step += 1
            print(f"{step}. Open Settings -> Providers -> Antigravity, click Sign out (if currently signed in), and Sign in with Google once.")
            step += 1
            print(f"{step}. Open Usage -> Limits to view your Antigravity quota.")
        else:
            if running_pid is not None and changed:
                print("1. Restart T3 Code so the updated settings take effect.")
                print("2. Open Usage -> Limits and click Refresh.")
            else:
                print("1. Open Usage -> Limits and click Refresh.")


if __name__ == "__main__":
    main()
PY
}

run_node_engine() {
  node - "$@" <<'JS'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ENV_NAME = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";

function makeTargetEntry() {
  return { name: ENV_NAME, value: "1", sensitive: false };
}

function fail(msg) {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
}

function isPlainObject(obj) {
  return obj !== null && typeof obj === "object" && !Array.isArray(obj);
}

function authMethodOf(inst) {
  const cfg = inst.config;
  if (!isPlainObject(cfg)) return "oauth-personal";
  if (typeof cfg.authMethod === "string" && cfg.authMethod.trim() !== "") {
    return cfg.authMethod.trim();
  }
  return "oauth-personal";
}

function isTargetEnvEntry(entry) {
  return isPlainObject(entry) && typeof entry.name === "string" && entry.name.toUpperCase() === ENV_NAME;
}

function isExactTargetEntry(entry) {
  if (!isPlainObject(entry)) return false;
  const keys = Object.keys(entry);
  return (
    keys.length === 3 &&
    entry.name === ENV_NAME &&
    entry.value === "1" &&
    entry.sensitive === false
  );
}

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    offset += fs.writeSync(fd, buf, offset, buf.length - offset);
  }
}

function backupAndWriteJson(settingsPath, data, timestamp, existed) {
  const parent = path.dirname(path.resolve(settingsPath));
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  let backupPath = "";
  let mode = 0o600;

  if (existed) {
    const st = fs.statSync(settingsPath);
    mode = st.mode & 0o777;
    const rawBytes = fs.readFileSync(settingsPath);
    const candidate = `${settingsPath}.bak.${timestamp}`;
    let suffix = 0;
    while (true) {
      const tryPath = suffix === 0 ? candidate : `${candidate}.${suffix}`;
      try {
        const fd = fs.openSync(tryPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        try {
          fs.fchmodSync(fd, 0o600);
          writeAllSync(fd, rawBytes);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        backupPath = tryPath;
        break;
      } catch (err) {
        if (err && err.code === "EEXIST") {
          suffix += 1;
          continue;
        }
        throw err;
      }
    }
  }

  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8");
  const tmpPath = path.join(
    parent,
    `.${path.basename(settingsPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
    try {
      fs.fchmodSync(fd, mode);
      writeAllSync(fd, payload);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, settingsPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }

  return backupPath;
}

function checkServerRunning(stateDir) {
  const runtimePath = path.join(stateDir, "server-runtime.json");
  try {
    if (!fs.statSync(runtimePath).isFile()) return null;
    const info = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    const pid = isPlainObject(info) ? info.pid : null;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    return pid;
  } catch (err) {
    if (err && err.code === "EPERM") {
      try {
        const info = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
        return typeof info.pid === "number" ? info.pid : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function readCacheDiagnostics(homeDir, instanceId) {
  const cachePath = path.join(homeDir, "caches", `${instanceId}.json`);
  try {
    if (!fs.statSync(cachePath).isFile()) return null;
    const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!isPlainObject(cache)) return null;
    const auth = isPlainObject(cache.auth) ? cache.auth : {};
    const limits = isPlainObject(cache.usageLimits) ? cache.usageLimits : {};
    const unavailable = isPlainObject(limits.unavailable) ? limits.unavailable : {};
    const windows = Array.isArray(limits.windows) ? limits.windows : [];
    return {
      version: typeof cache.version === "string" ? cache.version : null,
      auth_status: typeof auth.status === "string" ? auth.status : null,
      auth_type: typeof auth.type === "string" ? auth.type : null,
      unavailable_message: typeof unavailable.message === "string" ? unavailable.message : null,
      window_count: windows.length,
    };
  } catch {
    return null;
  }
}

function tokenFileExists(stateDir, instanceId) {
  const digest = crypto.createHash("sha256").update(instanceId, "utf8").digest("hex");
  const tokenPath = path.join(
    stateDir,
    "providers",
    "antigravity",
    digest,
    "antigravity-acp",
    "antigravity-oauth-token",
  );
  return fs.existsSync(tokenPath);
}

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 8) {
    fail("Internal argument error.");
  }
  const [action, dryRunS, allowCreateS, settingsPath, stateDir, homeDir, targetInstance, timestamp] = args;
  const dryRun = dryRunS === "1";
  const allowCreate = allowCreateS === "1";

  const settingsExisted = fs.existsSync(settingsPath);
  let data;
  if (settingsExisted) {
    let st;
    try {
      st = fs.statSync(settingsPath);
    } catch (err) {
      fail(`Could not inspect settings file ${settingsPath}: ${err.message}`);
    }
    if (!st.isFile()) {
      fail(`Settings path exists but is not a regular file: ${settingsPath}`);
    }
    let rawText;
    try {
      rawText = fs.readFileSync(settingsPath, "utf8");
    } catch (err) {
      fail(`Could not read settings file ${settingsPath}: ${err.message}`);
    }
    try {
      data = JSON.parse(rawText);
    } catch (err) {
      fail(`Invalid JSON in ${settingsPath}: ${err.message}`);
    }
    if (!isPlainObject(data)) {
      fail(`Expected top-level JSON object in ${settingsPath}.`);
    }
  } else {
    let stateExists = false;
    try {
      stateExists = fs.statSync(stateDir).isDirectory();
    } catch {}
    if (!stateExists && !allowCreate) {
      fail(
        `T3 Code state directory not found (${stateDir}) and ${settingsPath} does not exist. ` +
          "Use --home-dir <dir>, --settings <path>, or --create.",
      );
    }
    data = {};
  }

  let instances;
  if ("providerInstances" in data && data.providerInstances !== null && data.providerInstances !== undefined) {
    if (!isPlainObject(data.providerInstances)) {
      fail(`Expected providerInstances to be a JSON object in ${settingsPath}.`);
    }
    instances = data.providerInstances;
  } else {
    instances = {};
  }

  const personalTargets = [];
  const skippedNonPersonal = [];
  let createdDefaultInstance = false;
  const undoTargets = [];

  if (targetInstance) {
    if (!Object.prototype.hasOwnProperty.call(instances, targetInstance) || !isPlainObject(instances[targetInstance])) {
      fail(`Antigravity instance '${targetInstance}' was not found in ${settingsPath}.`);
    }
    const inst = instances[targetInstance];
    if (inst.driver !== "antigravity") {
      fail(`Provider instance '${targetInstance}' has driver '${inst.driver}', expected 'antigravity'.`);
    }
    const method = authMethodOf(inst);
    if (action === "undo") {
      undoTargets.push([targetInstance, inst]);
    } else if (method === "oauth-personal") {
      personalTargets.push([targetInstance, inst]);
    } else {
      skippedNonPersonal.push([targetInstance, method]);
    }
  } else {
    for (const [instId, inst] of Object.entries(instances)) {
      if (!isPlainObject(inst) || inst.driver !== "antigravity") continue;
      const method = authMethodOf(inst);
      if (action === "undo") {
        undoTargets.push([instId, inst]);
      } else if (method === "oauth-personal") {
        personalTargets.push([instId, inst]);
      } else {
        skippedNonPersonal.push([instId, method]);
      }
    }

    if (action === "apply" && personalTargets.length === 0 && skippedNonPersonal.length === 0) {
      createdDefaultInstance = true;
      if (!dryRun) {
        if (!("providerInstances" in data) || data.providerInstances === null || data.providerInstances === undefined) {
          data.providerInstances = instances;
        }
        const newInst = { driver: "antigravity", environment: [makeTargetEntry()] };
        instances.antigravity = newInst;
        personalTargets.push(["antigravity", newInst]);
      }
    }
  }

  let changed = false;
  const instanceOutcomes = [];

  if (action === "apply") {
    if (createdDefaultInstance) {
      if (dryRun) {
        instanceOutcomes.push(["antigravity", "would-create", {}]);
      } else {
        changed = true;
        instanceOutcomes.push(["antigravity", "created", instances.antigravity]);
      }
    } else {
      for (const [instId, inst] of personalTargets) {
        let envList;
        if ("environment" in inst && inst.environment !== null && inst.environment !== undefined) {
          if (!Array.isArray(inst.environment)) {
            fail(`Expected environment for instance '${instId}' to be an array.`);
          }
          envList = inst.environment;
        } else {
          envList = [];
        }

        const matches = envList.filter(isTargetEnvEntry);
        if (matches.length === 1 && isExactTargetEntry(matches[0])) {
          instanceOutcomes.push([instId, "already-configured", inst]);
        } else {
          const filtered = envList.filter((e) => !isTargetEnvEntry(e));
          filtered.push(makeTargetEntry());
          if (!dryRun) {
            inst.environment = filtered;
            changed = true;
          }
          let status = matches.length > 0 ? "would-update" : "would-add";
          if (!dryRun) {
            status = matches.length > 0 ? "updated" : "added";
          }
          instanceOutcomes.push([instId, status, inst]);
        }
      }
    }
  } else {
    for (const [instId, inst] of undoTargets) {
      if (!("environment" in inst) || inst.environment === null || inst.environment === undefined) {
        instanceOutcomes.push([instId, "already-absent", inst]);
        continue;
      }
      if (!Array.isArray(inst.environment)) {
        fail(`Expected environment for instance '${instId}' to be an array.`);
      }
      const envList = inst.environment;
      const filtered = envList.filter((e) => !isTargetEnvEntry(e));
      if (filtered.length === envList.length) {
        instanceOutcomes.push([instId, "already-absent", inst]);
      } else {
        if (!dryRun) {
          if (filtered.length === 0) {
            delete inst.environment;
          } else {
            inst.environment = filtered;
          }
          changed = true;
        }
        instanceOutcomes.push([instId, dryRun ? "would-remove" : "removed", inst]);
      }
    }
  }

  let backupPath = "";
  if (changed && !dryRun) {
    backupPath = backupAndWriteJson(settingsPath, data, timestamp, settingsExisted);
  }

  console.log("T3 Code Antigravity usage-limits fix (pingdotgg/t3code#41973)");
  console.log(`Mode: ${dryRun ? "check (dry-run)" : action}`);
  console.log(
    `Settings: ${settingsPath}${!settingsExisted && !changed ? " (does not exist yet)" : ""}`,
  );
  if (backupPath) {
    console.log(`Backup: ${backupPath}`);
  }

  if (!settingsExisted && dryRun && createdDefaultInstance) {
    console.log(
      "Status: settings.json does not exist yet; running without --check will create providerInstances.antigravity with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1.",
    );
  } else if (action === "apply" && createdDefaultInstance && dryRun) {
    console.log(
      "Status: No Antigravity provider instance found; running without --check will create providerInstances.antigravity with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1.",
    );
  } else if (action === "undo" && undoTargets.length === 0) {
    console.log("Status: No Antigravity provider instance found; nothing to remove.");
  }

  for (const [instId, status] of instanceOutcomes) {
    console.log(`- Instance '${instId}': ${status}`);
  }
  for (const [instId, method] of skippedNonPersonal) {
    console.log(`- Instance '${instId}': skipped (authMethod=${method}; only oauth-personal is modified)`);
  }

  const diagIds = [];
  if (action === "apply") {
    if (createdDefaultInstance && dryRun) {
      diagIds.push(["antigravity", {}]);
    } else {
      for (const [instId, _status, inst] of instanceOutcomes) {
        diagIds.push([instId, inst]);
      }
    }
  } else {
    for (const [instId, _status, inst] of instanceOutcomes) {
      diagIds.push([instId, inst]);
    }
  }

  const missingTokens = [];
  const presentTokens = [];

  if (diagIds.length > 0) {
    console.log("");
    console.log("Diagnostics:");
    for (const [instId, inst] of diagIds) {
      const hasToken = tokenFileExists(stateDir, instId);
      if (hasToken) presentTokens.push(instId);
      else missingTokens.push(instId);
      console.log(`- Instance '${instId}' token file: ${hasToken ? "present" : "missing"}`);
      if (isPlainObject(inst) && inst.usageAccess === "denied") {
        console.log(
          `  Warning: usageAccess is 'denied' for '${instId}'. Enable Usage access in Settings -> Providers -> Antigravity for limits to appear.`,
        );
      }
      const cache = readCacheDiagnostics(homeDir, instId);
      if (cache) {
        const parts = [];
        if (cache.version) parts.push(`version=${cache.version}`);
        if (cache.auth_status) {
          parts.push(`auth=${cache.auth_type ? `${cache.auth_status} (${cache.auth_type})` : cache.auth_status}`);
        }
        if (cache.unavailable_message) {
          parts.push(`limits="${cache.unavailable_message}"`);
        } else if (cache.window_count > 0) {
          parts.push(`limits=${cache.window_count} window(s)`);
        }
        if (parts.length > 0) {
          console.log(`  Cached status: ${parts.join(", ")}`);
        }
      }
    }
  }

  const runningPid = checkServerRunning(stateDir);
  if (runningPid !== null) {
    console.log(`- T3 Code server: running (PID ${runningPid})`);
  }

  if (action === "apply" && personalTargets.length > 1) {
    console.log("");
    console.log(
      "Note: Multiple oauth-personal Antigravity instances are configured. " +
        "See pingdotgg/t3code#49553 for a community report regarding Google account " +
        "service-disabled notices when using file-token storage across multiple accounts.",
    );
  }

  console.log("");
  console.log("Next steps:");
  if (action === "undo") {
    if (changed) {
      console.log("1. Restart T3 Code so the removed environment variable takes effect.");
    } else if (dryRun && instanceOutcomes.some(([, s]) => s === "would-remove")) {
      console.log("1. Re-run without --check to remove AGY_CLI_FORCE_FILE_TOKEN_STORAGE.");
    } else {
      console.log("No changes were needed.");
    }
  } else if (!createdDefaultInstance && personalTargets.length === 0 && skippedNonPersonal.length > 0) {
    console.log("No oauth-personal Antigravity instances to update.");
  } else if (dryRun) {
    let step = 1;
    if (instanceOutcomes.some(([, s]) => s === "would-add" || s === "would-update" || s === "would-create")) {
      console.log(`${step}. Re-run without --check to apply the configuration change.`);
      step += 1;
    }
    if (missingTokens.length > 0) {
      console.log(
        `${step}. Restart T3 Code, then in Settings -> Providers -> Antigravity sign out (if signed in) and Sign in with Google once.`,
      );
      step += 1;
      console.log(`${step}. Open Usage -> Limits to verify your quota bars load.`);
    } else {
      console.log(`${step}. Open Usage -> Limits and refresh.`);
    }
  } else if (missingTokens.length > 0) {
    let step = 1;
    if (runningPid !== null || changed) {
      console.log(`${step}. Restart T3 Code so the updated Antigravity environment takes effect.`);
      step += 1;
    }
    console.log(
      `${step}. Open Settings -> Providers -> Antigravity, click Sign out (if currently signed in), and Sign in with Google once.`,
    );
    step += 1;
    console.log(`${step}. Open Usage -> Limits to view your Antigravity quota.`);
  } else if (runningPid !== null && changed) {
    console.log("1. Restart T3 Code so the updated settings take effect.");
    console.log("2. Open Usage -> Limits and click Refresh.");
  } else {
    console.log("1. Open Usage -> Limits and click Refresh.");
  }
}

main();
JS
}

main() {
  local action="apply"
  local dry_run="0"
  local allow_create="0"
  local custom_home=""
  local custom_settings=""
  local use_dev="0"
  local target_instance=""

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --check|--dry-run)
        dry_run="1"
        shift
        ;;
      --undo|--revert)
        action="undo"
        shift
        ;;
      --home-dir)
        if [ "$#" -lt 2 ] || [ -z "$2" ]; then
          printf 'Error: --home-dir requires a directory argument.\n' >&2
          return 1
        fi
        custom_home="$2"
        shift 2
        ;;
      --home-dir=*)
        custom_home="${1#*=}"
        if [ -z "$custom_home" ]; then
          printf 'Error: --home-dir requires a directory argument.\n' >&2
          return 1
        fi
        shift
        ;;
      --settings)
        if [ "$#" -lt 2 ] || [ -z "$2" ]; then
          printf 'Error: --settings requires a file path argument.\n' >&2
          return 1
        fi
        custom_settings="$2"
        shift 2
        ;;
      --settings=*)
        custom_settings="${1#*=}"
        if [ -z "$custom_settings" ]; then
          printf 'Error: --settings requires a file path argument.\n' >&2
          return 1
        fi
        shift
        ;;
      --dev)
        use_dev="1"
        shift
        ;;
      --instance)
        if [ "$#" -lt 2 ] || [ -z "$2" ]; then
          printf 'Error: --instance requires an instance ID argument.\n' >&2
          return 1
        fi
        target_instance="$2"
        shift 2
        ;;
      --instance=*)
        target_instance="${1#*=}"
        if [ -z "$target_instance" ]; then
          printf 'Error: --instance requires an instance ID argument.\n' >&2
          return 1
        fi
        shift
        ;;
      --create)
        allow_create="1"
        shift
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        printf 'Error: Unknown option: %s\n' "$1" >&2
        usage >&2
        return 1
        ;;
    esac
  done

  local home_dir
  if [ -n "$custom_home" ]; then
    home_dir="$custom_home"
  elif [ -n "${T3CODE_HOME:-}" ]; then
    home_dir="$T3CODE_HOME"
  else
    home_dir="${HOME}/.t3"
  fi
  home_dir="${home_dir%/}"
  if [ -z "$home_dir" ]; then
    home_dir="/"
  fi

  local channel="userdata"
  if [ "$use_dev" = "1" ]; then
    channel="dev"
  fi

  local state_dir
  local settings_path
  if [ -n "$custom_settings" ]; then
    settings_path="$custom_settings"
    state_dir="$(dirname "$settings_path")"
    if [ -z "$custom_home" ] && [ -z "${T3CODE_HOME:-}" ]; then
      home_dir="$(dirname "$state_dir")"
    fi
  else
    state_dir="${home_dir}/${channel}"
    settings_path="${state_dir}/settings.json"
  fi

  local runtime
  runtime="$(resolve_runtime)"

  local timestamp
  timestamp="$(date +%Y%m%d-%H%M%S)"

  if [ "$runtime" = "python3" ]; then
    run_python_engine "$action" "$dry_run" "$allow_create" "$settings_path" "$state_dir" "$home_dir" "$target_instance" "$timestamp"
  else
    run_node_engine "$action" "$dry_run" "$allow_create" "$settings_path" "$state_dir" "$home_dir" "$target_instance" "$timestamp"
  fi
}

main "$@"
