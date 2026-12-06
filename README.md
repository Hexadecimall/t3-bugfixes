# t3-antigravity-bugfixes

Unofficial community workaround for the T3 Code Antigravity Usage → Limits bug ([`pingdotgg/t3code#41973`](https://github.com/pingdotgg/t3code/issues/41973)).

> **Disclaimer:** This is an unofficial community repository and is not affiliated with or endorsed by T3 Tools, Inc.

## What is the bug?

Even when Antigravity is signed in and working in chat, **Usage → Limits** in T3 Code stays stuck on:

> `Sign in with Google to see Antigravity limits.`

### Why it happens

1. T3 Code launches `antigravity` with `AGY_ACP_FORCE_FILE_STORAGE=1` and a synthetic `SSH_CONNECTION` so Google OAuth tokens get written to T3's per-instance file (`<stateDir>/providers/antigravity/<sha256(instanceId)>/antigravity-acp/antigravity-oauth-token`).
2. Starting in Antigravity CLI `1.5.16` (including `1.5.25`), the CLI ignores `AGY_ACP_FORCE_FILE_STORAGE`, stops falling back to file storage on `SSH_CONNECTION` when the OS keyring/Keychain is unlocked, and checks **`AGY_CLI_FORCE_FILE_TOKEN_STORAGE`** instead.
3. Because T3 Code doesn't set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` yet (tracked in [`pingdotgg/t3code#41973`](https://github.com/pingdotgg/t3code/issues/41973) / [`#41982`](https://github.com/pingdotgg/t3code/pull/41982)), your login stays in the OS Keychain and `antigravity-oauth-token` is never created.
4. T3 Code's usage probe checks whether `antigravity-oauth-token` exists before running `agy usage --json`, so it returns `"Sign in with Google to see Antigravity limits."` right away.

## Quick fix

### Apply the fix

```bash
curl -fsSL https://raw.githubusercontent.com/Hexadecimall/t3-antigravity-bugfixes/main/usage-fix.sh | bash
```

### Dry-run check (read-only)

```bash
curl -fsSL https://raw.githubusercontent.com/Hexadecimall/t3-antigravity-bugfixes/main/usage-fix.sh | bash -s -- --check
```

### Undo / revert

```bash
curl -fsSL https://raw.githubusercontent.com/Hexadecimall/t3-antigravity-bugfixes/main/usage-fix.sh | bash -s -- --undo
```

## After running the script

1. **Restart T3 Code** so the updated `providerInstances` environment takes effect.
2. Open **Settings → Providers → Antigravity**, click **Sign out** (if currently signed in via Keychain), and **Sign in with Google** once so `antigravity-oauth-token` is written into the instance profile.
3. Open **Usage → Limits** (and click **Refresh** if needed).

## Options

| Flag | Description |
| --- | --- |
| `--check`, `--dry-run` | Read-only check; prints diagnostics without modifying `settings.json` |
| `--undo`, `--revert` | Remove `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` from Antigravity instances |
| `--home-dir <dir>` | Override T3 Code home directory (default: `$T3CODE_HOME` or `~/.t3`) |
| `--settings <path>` | Override exact `settings.json` path directly |
| `--dev` | Target `<t3Home>/dev/settings.json` instead of `userdata/settings.json` |
| `--instance <id>` | Target a single Antigravity provider instance ID |
| `--create` | Allow creating `settings.json` if it does not exist yet |
| `-h`, `--help` | Print usage help and exit |

## Safety guarantees

- **Only touches `oauth-personal` instances:** Leaves `oauth-business`, `gemini-api-key`, and `agent-platform` instances untouched.
- **No Keychain or token access:** Never touches macOS Keychain / OS keyrings and never reads OAuth token contents (only checks whether the token file exists).
- **Timestamped `0600` backups & atomic writes:** Saves `<settings.json>.bak.<YYYYMMDD-HHMMSS>` with `0600` permissions before modifying an existing `settings.json`, writes via a temp file + `fsync` + atomic rename, and preserves original file permissions.
- **Idempotent:** Re-running when already configured makes no changes and creates no extra backup files.
- **Zero extra dependencies:** Bash 3.2-compatible (works on stock macOS `/bin/bash`) using `python3` or `node`.

## Upstream references

- Issue: [`pingdotgg/t3code#41973`](https://github.com/pingdotgg/t3code/issues/41973)
- Open upstream PR: [`pingdotgg/t3code#41982`](https://github.com/pingdotgg/t3code/pull/41982)
- Multi-account note: [`pingdotgg/t3code#49553`](https://github.com/pingdotgg/t3code/issues/49553) (community report of Google account service-disabled notices when using file-token storage across multiple Google accounts)

## Testing

```bash
./tests/test_usage_fix.sh
```
