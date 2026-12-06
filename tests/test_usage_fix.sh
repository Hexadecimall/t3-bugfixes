#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_SCRIPT="${REPO_DIR}/usage-fix.sh"

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

PASS_COUNT=0
FAIL_COUNT=0

assert_eq() {
  local expected="$1"
  local actual="$2"
  local msg="$3"
  if [ "$expected" != "$actual" ]; then
    printf 'FAIL: %s (expected=%s actual=%s)\n' "$msg" "$expected" "$actual" >&2
    FAIL_COUNT=$((FAIL_COUNT + 1))
    return 1
  fi
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local msg="$3"
  if ! printf '%s' "$haystack" | grep -Fq "$needle"; then
    printf 'FAIL: %s (missing: %s)\n' "$msg" "$needle" >&2
    FAIL_COUNT=$((FAIL_COUNT + 1))
    return 1
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  local msg="$3"
  if printf '%s' "$haystack" | grep -Fq "$needle"; then
    printf 'FAIL: %s (unexpected: %s)\n' "$msg" "$needle" >&2
    FAIL_COUNT=$((FAIL_COUNT + 1))
    return 1
  fi
}

file_mode() {
  python3 - "$1" <<'PY'
import os, stat, sys
print(oct(stat.S_IMODE(os.stat(sys.argv[1]).st_mode)))
PY
}

sha256_hex() {
  python3 - "$1" <<'PY'
import hashlib, sys
print(hashlib.sha256(sys.argv[1].encode("utf-8")).hexdigest())
PY
}

pass_test() {
  local name="$1"
  PASS_COUNT=$((PASS_COUNT + 1))
  printf 'PASS: %s\n' "$name"
}

# 1. Syntax check with /bin/bash (Bash 3.2 on macOS)
/bin/bash -n "$TARGET_SCRIPT"
pass_test "syntax check (/bin/bash -n)"

run_suite_for_runtime() {
  local runtime="$1"
  local rt_dir="${TMP_ROOT}/${runtime}"
  mkdir -p "$rt_dir"

  # 2. Standard single oauth-personal instance
  local t2="${rt_dir}/t2"
  mkdir -p "${t2}/userdata"
  cat >"${t2}/userdata/settings.json" <<'JSON'
{
  "defaultModelSelection": {
    "instanceId": "antigravity",
    "model": "gemini-pro-orchestrator-neon"
  },
  "providerInstances": {
    "antigravity": {
      "driver": "antigravity",
      "displayName": "Antigravity",
      "enabled": true,
      "usageAccess": "allowed"
    },
    "codex": {
      "driver": "codex",
      "usageAccess": "allowed"
    }
  }
}
JSON
  chmod 0600 "${t2}/userdata/settings.json"
  local out2
  out2="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t2")"
  assert_contains "$out2" "Instance 'antigravity': added" "[$runtime] standard add status"
  assert_contains "$out2" "Backup: " "[$runtime] backup printed"
  local bak_count2
  bak_count2="$(find "${t2}/userdata" -maxdepth 1 -name 'settings.json.bak.*' | wc -l | tr -d ' ')"
  assert_eq "1" "$bak_count2" "[$runtime] one backup file created"
  local bak_file2
  bak_file2="$(find "${t2}/userdata" -maxdepth 1 -name 'settings.json.bak.*' | head -n 1)"
  assert_eq "0o600" "$(file_mode "$bak_file2")" "[$runtime] backup file mode is 0600"
  assert_eq "0o600" "$(file_mode "${t2}/userdata/settings.json")" "[$runtime] settings file mode preserved"
  python3 - "${t2}/userdata/settings.json" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    d = json.load(f)
assert d["defaultModelSelection"]["model"] == "gemini-pro-orchestrator-neon"
ag = d["providerInstances"]["antigravity"]
assert ag["driver"] == "antigravity"
assert ag["displayName"] == "Antigravity"
assert ag["enabled"] is True
assert ag["usageAccess"] == "allowed"
assert ag["environment"] == [{"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": False}]
assert d["providerInstances"]["codex"] == {"driver": "codex", "usageAccess": "allowed"}
PY
  pass_test "[$runtime] standard single oauth-personal instance"

  # 3. Idempotency
  local before3 after3 out3 bak_count3
  before3="$(cat "${t2}/userdata/settings.json")"
  out3="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t2")"
  after3="$(cat "${t2}/userdata/settings.json")"
  assert_contains "$out3" "Instance 'antigravity': already-configured" "[$runtime] idempotent status"
  assert_not_contains "$out3" "Backup: " "[$runtime] idempotent creates no backup"
  assert_eq "$before3" "$after3" "[$runtime] idempotent leaves file untouched"
  bak_count3="$(find "${t2}/userdata" -maxdepth 1 -name 'settings.json.bak.*' | wc -l | tr -d ' ')"
  assert_eq "1" "$bak_count3" "[$runtime] still only one backup file"
  pass_test "[$runtime] idempotency"

  # 4. Preserves existing env vars and replaces/normalizes stale or lowercase entries
  local t4="${rt_dir}/t4"
  mkdir -p "${t4}/userdata"
  cat >"${t4}/userdata/settings.json" <<'JSON'
{
  "providerInstances": {
    "antigravity": {
      "driver": "antigravity",
      "environment": [
        { "name": "CUSTOM_VAR", "value": "keep", "sensitive": false },
        { "name": "agy_cli_force_file_token_storage", "value": "0", "sensitive": true },
        { "name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": false, "secret": { "id": "x" } },
        { "name": "ANOTHER_VAR", "value": "also-keep", "sensitive": false }
      ]
    }
  }
}
JSON
  local out4
  out4="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t4")"
  assert_contains "$out4" "Instance 'antigravity': updated" "[$runtime] stale entry updated"
  python3 - "${t4}/userdata/settings.json" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    d = json.load(f)
env = d["providerInstances"]["antigravity"]["environment"]
assert env == [
    {"name": "CUSTOM_VAR", "value": "keep", "sensitive": False},
    {"name": "ANOTHER_VAR", "value": "also-keep", "sensitive": False},
    {"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": False},
], f"Unexpected env: {env}"
PY
  pass_test "[$runtime] preserves other env vars and normalizes stale entries"

  # 5. Multiple Antigravity instances (oauth-personal patched; oauth-business, gemini-api-key, agent-platform skipped)
  local t5="${rt_dir}/t5"
  mkdir -p "${t5}/userdata"
  cat >"${t5}/userdata/settings.json" <<'JSON'
{
  "providerInstances": {
    "ag-default": {
      "driver": "antigravity"
    },
    "ag-personal": {
      "driver": "antigravity",
      "config": { "authMethod": "oauth-personal" }
    },
    "ag-empty-auth": {
      "driver": "antigravity",
      "config": { "authMethod": "" }
    },
    "ag-business": {
      "driver": "antigravity",
      "config": { "authMethod": "oauth-business", "gcpProject": "p", "gcpLocation": "us" }
    },
    "ag-apikey": {
      "driver": "antigravity",
      "config": { "authMethod": "gemini-api-key" }
    },
    "ag-platform": {
      "driver": "antigravity",
      "config": { "authMethod": "agent-platform" }
    }
  }
}
JSON
  local out5
  out5="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t5")"
  assert_contains "$out5" "Instance 'ag-default': added" "[$runtime] ag-default patched"
  assert_contains "$out5" "Instance 'ag-personal': added" "[$runtime] ag-personal patched"
  assert_contains "$out5" "Instance 'ag-empty-auth': added" "[$runtime] ag-empty-auth patched"
  assert_contains "$out5" "Instance 'ag-business': skipped (authMethod=oauth-business" "[$runtime] ag-business skipped"
  assert_contains "$out5" "Instance 'ag-apikey': skipped (authMethod=gemini-api-key" "[$runtime] ag-apikey skipped"
  assert_contains "$out5" "Instance 'ag-platform': skipped (authMethod=agent-platform" "[$runtime] ag-platform skipped"
  assert_contains "$out5" "pingdotgg/t3code#49553" "[$runtime] multi-account note displayed"
  python3 - "${t5}/userdata/settings.json" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    p = json.load(f)["providerInstances"]
for k in ("ag-default", "ag-personal", "ag-empty-auth"):
    assert p[k]["environment"] == [{"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": False}]
for k in ("ag-business", "ag-apikey", "ag-platform"):
    assert "environment" not in p[k], f"{k} should not have environment"
PY
  pass_test "[$runtime] multiple Antigravity instances filtering"

  # 6. --instance <id> targets only that instance and rejects unknown/non-antigravity IDs
  local t6="${rt_dir}/t6"
  mkdir -p "${t6}/userdata"
  cat >"${t6}/userdata/settings.json" <<'JSON'
{
  "providerInstances": {
    "ag-one": { "driver": "antigravity" },
    "ag-two": { "driver": "antigravity" },
    "codex": { "driver": "codex" }
  }
}
JSON
  local out6
  out6="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t6" --instance ag-two)"
  assert_contains "$out6" "Instance 'ag-two': added" "[$runtime] targeted instance added"
  assert_not_contains "$out6" "ag-one" "[$runtime] non-targeted instance untouched"
  python3 - "${t6}/userdata/settings.json" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    p = json.load(f)["providerInstances"]
assert "environment" not in p["ag-one"]
assert p["ag-two"]["environment"] == [{"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": False}]
PY
  if T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t6" --instance missing-id >/dev/null 2>&1; then
    printf 'FAIL: [%s] expected non-zero for missing instance id\n' "$runtime" >&2
    return 1
  fi
  if T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t6" --instance codex >/dev/null 2>&1; then
    printf 'FAIL: [%s] expected non-zero for non-antigravity instance id\n' "$runtime" >&2
    return 1
  fi
  pass_test "[$runtime] --instance targeting and validation"

  # 7. Missing providerInstances.antigravity creates minimal valid entry without forcing enabled
  local t7="${rt_dir}/t7"
  mkdir -p "${t7}/userdata"
  printf '{}\n' >"${t7}/userdata/settings.json"
  local out7
  out7="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t7")"
  assert_contains "$out7" "Instance 'antigravity': created" "[$runtime] default antigravity created"
  python3 - "${t7}/userdata/settings.json" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    d = json.load(f)
ag = d["providerInstances"]["antigravity"]
assert ag == {
    "driver": "antigravity",
    "environment": [{"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": False}],
}, f"Unexpected created entry: {ag}"
assert "enabled" not in ag
PY
  pass_test "[$runtime] missing providerInstances.antigravity creation"

  # 8. --check / --dry-run does not modify settings.json and creates no backup
  local t8="${rt_dir}/t8"
  mkdir -p "${t8}/userdata"
  cat >"${t8}/userdata/settings.json" <<'JSON'
{
  "providerInstances": {
    "antigravity": { "driver": "antigravity", "enabled": true }
  }
}
JSON
  local before8 after8 out8 bak_count8
  before8="$(cat "${t8}/userdata/settings.json")"
  out8="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t8" --check)"
  after8="$(cat "${t8}/userdata/settings.json")"
  assert_eq "$before8" "$after8" "[$runtime] --check does not modify settings.json"
  assert_contains "$out8" "Mode: check (dry-run)" "[$runtime] --check mode header"
  assert_contains "$out8" "Instance 'antigravity': would-add" "[$runtime] --check status"
  bak_count8="$(find "${t8}/userdata" -maxdepth 1 -name 'settings.json.bak.*' | wc -l | tr -d ' ')"
  assert_eq "0" "$bak_count8" "[$runtime] --check creates no backup"
  local out8_dry
  out8_dry="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t8" --dry-run)"
  assert_contains "$out8_dry" "Instance 'antigravity': would-add" "[$runtime] --dry-run alias works"
  pass_test "[$runtime] --check / --dry-run"

  # 9. --undo removes entry, deletes empty environment key, preserves other env vars, and is idempotent
  local t9="${rt_dir}/t9"
  mkdir -p "${t9}/userdata"
  cat >"${t9}/userdata/settings.json" <<'JSON'
{
  "providerInstances": {
    "ag-only": {
      "driver": "antigravity",
      "environment": [
        { "name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": false }
      ]
    },
    "ag-mixed": {
      "driver": "antigravity",
      "environment": [
        { "name": "FOO", "value": "bar", "sensitive": false },
        { "name": "agy_cli_force_file_token_storage", "value": "1", "sensitive": false }
      ]
    }
  }
}
JSON
  local out9
  out9="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t9" --undo)"
  assert_contains "$out9" "Instance 'ag-only': removed" "[$runtime] ag-only removed"
  assert_contains "$out9" "Instance 'ag-mixed': removed" "[$runtime] ag-mixed removed"
  python3 - "${t9}/userdata/settings.json" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    p = json.load(f)["providerInstances"]
assert "environment" not in p["ag-only"]
assert p["ag-mixed"]["environment"] == [{"name": "FOO", "value": "bar", "sensitive": False}]
PY
  local before9_2 after9_2 out9_2
  before9_2="$(cat "${t9}/userdata/settings.json")"
  out9_2="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t9" --revert)"
  after9_2="$(cat "${t9}/userdata/settings.json")"
  assert_eq "$before9_2" "$after9_2" "[$runtime] second undo is idempotent"
  assert_contains "$out9_2" "Instance 'ag-only': already-absent" "[$runtime] second undo reports already-absent"
  pass_test "[$runtime] --undo / --revert and idempotency"

  # 10. Token file detection & diagnostics (missing vs present, usageAccess denied, cache)
  local t10="${rt_dir}/t10"
  mkdir -p "${t10}/userdata" "${t10}/caches"
  cat >"${t10}/userdata/settings.json" <<'JSON'
{
  "providerInstances": {
    "antigravity": {
      "driver": "antigravity",
      "usageAccess": "denied"
    }
  }
}
JSON
  cat >"${t10}/caches/antigravity.json" <<'JSON'
{
  "version": "1.5.25",
  "auth": { "status": "authenticated", "type": "oauth-personal" },
  "usageLimits": { "unavailable": { "message": "Sign in with Google to see Antigravity limits." } }
}
JSON
  local out10_missing
  out10_missing="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t10" --check)"
  assert_contains "$out10_missing" "Instance 'antigravity' token file: missing" "[$runtime] missing token reported"
  assert_contains "$out10_missing" "usageAccess is 'denied'" "[$runtime] usageAccess denied warning"
  assert_contains "$out10_missing" "version=1.5.25" "[$runtime] cached version reported"

  local hash10
  hash10="$(sha256_hex "antigravity")"
  mkdir -p "${t10}/userdata/providers/antigravity/${hash10}/antigravity-acp"
  printf 'dummy-not-read\n' >"${t10}/userdata/providers/antigravity/${hash10}/antigravity-acp/antigravity-oauth-token"
  local out10_present
  out10_present="$(T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t10" --check)"
  assert_contains "$out10_present" "Instance 'antigravity' token file: present" "[$runtime] present token reported"
  pass_test "[$runtime] token file & cache diagnostics"

  # 11. Invalid JSON and missing T3 home dir fail non-zero without corrupting files
  local t11="${rt_dir}/t11"
  mkdir -p "${t11}/userdata"
  printf '{broken json' >"${t11}/userdata/settings.json"
  if T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "$t11" >/dev/null 2>&1; then
    printf 'FAIL: [%s] expected non-zero on invalid JSON\n' "$runtime" >&2
    return 1
  fi
  assert_eq '{broken json' "$(cat "${t11}/userdata/settings.json")" "[$runtime] invalid JSON file uncorrupted"
  if T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "${rt_dir}/nonexistent" >/dev/null 2>&1; then
    printf 'FAIL: [%s] expected non-zero on missing home dir without --create\n' "$runtime" >&2
    return 1
  fi
  # --create creates new settings.json cleanly
  T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --home-dir "${rt_dir}/created" --create >/dev/null
  if [ ! -f "${rt_dir}/created/userdata/settings.json" ]; then
    printf 'FAIL: [%s] --create did not create settings.json\n' "$runtime" >&2
    return 1
  fi
  pass_test "[$runtime] invalid JSON, missing home failure, and --create"

  # 12. Piped execution test (curl | bash simulation) + --dev / --settings
  local t12="${rt_dir}/t12"
  mkdir -p "${t12}/dev"
  printf '{"providerInstances":{"antigravity":{"driver":"antigravity"}}}\n' >"${t12}/dev/settings.json"
  local out12
  out12="$(cat "$TARGET_SCRIPT" | T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash -s -- --home-dir "$t12" --dev)"
  assert_contains "$out12" "Instance 'antigravity': added" "[$runtime] piped execution + --dev works"
  python3 - "${t12}/dev/settings.json" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    d = json.load(f)
assert d["providerInstances"]["antigravity"]["environment"] == [
    {"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": False}
]
PY

  local t12_settings="${rt_dir}/t12_custom/my-settings.json"
  mkdir -p "$(dirname "$t12_settings")"
  printf '{"providerInstances":{"antigravity":{"driver":"antigravity"}}}\n' >"$t12_settings"
  T3_USAGE_FIX_RUNTIME="$runtime" /bin/bash "$TARGET_SCRIPT" --settings "$t12_settings" >/dev/null
  python3 - "$t12_settings" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    d = json.load(f)
assert d["providerInstances"]["antigravity"]["environment"] == [
    {"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": False}
]
PY
  pass_test "[$runtime] piped execution, --dev, and --settings"
}

run_suite_for_runtime "python3"
run_suite_for_runtime "node"

# Verify byte-identical settings.json output between python3 and node backends
if ! cmp -s "${TMP_ROOT}/python3/t2/userdata/settings.json" "${TMP_ROOT}/node/t2/userdata/settings.json"; then
  printf 'FAIL: python3 and node produced different settings.json bytes\n' >&2
  FAIL_COUNT=$((FAIL_COUNT + 1))
else
  pass_test "python3 and node backends produce byte-identical JSON"
fi

printf '\nSummary: %d passed, %d failed\n' "$PASS_COUNT" "$FAIL_COUNT"
[ "$FAIL_COUNT" -eq 0 ]
