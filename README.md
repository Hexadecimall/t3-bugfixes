# t3-bugfixes

Unofficial community workarounds for T3 Code provider model discovery and Antigravity usage limits.

> **Disclaimer:** This is an unofficial community repository and is not affiliated with or endorsed by T3 Tools, Inc.

## Keep model lists current for all providers

Routine T3 health checks and the model manifest do not always rediscover the models available to an account. For example, Antigravity can keep an older list until a fresh session or an explicit model refresh.

`update-for-new-models.mjs` asks the running T3 server to invalidate its model caches and rediscover models through each enabled, installed provider's own driver. It handles each instance separately so a failed refresh does not block the rest. There is no fixed provider or model allowlist: Codex, Claude, Antigravity, other built-in drivers, and registry instances use the same T3 refresh operation.

Requires **Node.js 22+**, the **T3 CLI** (`t3`), and a running T3 server using orchestration protocol 2 with `server.refreshProviders` model refresh support. No additional npm packages are needed.

```bash
curl -fsSL -o update-for-new-models.mjs https://raw.githubusercontent.com/Hexadecimall/t3-bugfixes/main/update-for-new-models.mjs
node update-for-new-models.mjs --check
node update-for-new-models.mjs
```

To keep refreshing while the command is running:

```bash
MJSM="$(cd "$(mktemp -d)" && pwd -P)/update-for-new-models.mjs" &&
curl -fsSL https://raw.githubusercontent.com/Hexadecimall/t3-bugfixes/main/update-for-new-models.mjs -o "$MJSM" &&
node "$MJSM" --watch
```

Watch mode refreshes immediately and then every 30 minutes, without overlapping passes. Stop with Ctrl+C. It reconnects on each pass and retries on the next interval if T3 was stopped or a provider failed. It does not install a startup service; keep it running for periodic updates.

**A refresh alone cannot add models that need a newer provider runtime.** The runner now reports T3's version advisory instead of silently leaving that requirement unexplained. To let T3 update outdated, enabled provider runtimes before rediscovering models, opt in with:

```bash
node "$MJSM" --watch --update-providers
```

This can download and install newer versions of existing provider runtimes. Updates use T3's own maintenance operation, including its compatibility checks; the runner never executes an advisory's command text. Providers without a supported updater require a manual update. Updating one shared installation also updates its sibling instances' observations.

| Option | Description |
| --- | --- |
| `--check` | Read-only check of local runtime and configured instances; no login sessions or model probes |
| `--watch` | Refresh immediately and repeat until stopped |
| `--update-providers` | Opt in to updating outdated runtimes through T3 before rediscovery |
| `--interval <seconds>` | Watch interval after each completed pass; 300–86400, default 1800 |
| `--instance <id>` | Target a single provider instance |
| `--home-dir <dir>` | T3 data root, default `$T3CODE_HOME` or `~/.t3` |
| `--dev` | Use the dev channel instead of `userdata` |
| `--t3 <path>` | Path to the T3 CLI |

The runner keeps model selections and settings, uses loopback connections, and never reads provider credentials or edits model cache files. It obtains a temporary T3 session with `orchestration:read`, adding `providers:manage` only with `--update-providers`, keeps its token in memory, and revokes it after each pass. If revocation fails, the session expires after 10 minutes (30 minutes with runtime updates). T3 may start disposable provider sessions during discovery, just as its explicit Refresh models action does. Disabled, uninstalled, and signed-out instances are skipped. One-shot mode exits nonzero when a requested refresh or update fails.

**Limits:** This is a refresh workaround, not a replacement provider driver. Models must be exposed by the installed T3 driver/runtime and available to the signed-in account. If a provider requires a newer runtime, update it in T3's provider settings. A provider that only supports a static list cannot gain live discovery from this script. A zero-model response is reported as zero; missing models are never invented. Remote environments need the runner on their own host. The check mode cannot prove whether the cached catalog is current.

For Antigravity, an apparently authenticated cache can still fail live model discovery with “Sign in to Antigravity.” Resolve the file-token issue below and complete sign-in in T3 before retrying.

Implementation references: [`server.refreshProviders`](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/ws.ts), [cache invalidation](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/ProviderRegistry.ts), and [Antigravity discovery](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/Drivers/AntigravityDriver.ts). Related stale-list report: [#29073](https://github.com/pingdotgg/t3code/issues/29073).

## Antigravity usage limits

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
curl -fsSL https://raw.githubusercontent.com/Hexadecimall/t3-bugfixes/main/usage-fix.sh | bash
```

### Dry-run check (read-only)

```bash
curl -fsSL https://raw.githubusercontent.com/Hexadecimall/t3-bugfixes/main/usage-fix.sh | bash -s -- --check
```

### Undo / revert

```bash
curl -fsSL https://raw.githubusercontent.com/Hexadecimall/t3-bugfixes/main/usage-fix.sh | bash -s -- --undo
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
node --test tests/models-fix.test.mjs
```
