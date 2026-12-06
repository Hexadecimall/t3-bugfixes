# Keep model lists current for all providers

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

For Antigravity, an apparently authenticated cache can still fail live model discovery with “Sign in to Antigravity.” Follow the [usage limits guide](antigravity-usage.md) and complete sign-in in T3 before retrying.

Implementation references: [`server.refreshProviders`](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/ws.ts), [cache invalidation](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/ProviderRegistry.ts), and [Antigravity discovery](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/Drivers/AntigravityDriver.ts). Related stale-list report: [#29073](https://github.com/pingdotgg/t3code/issues/29073).
