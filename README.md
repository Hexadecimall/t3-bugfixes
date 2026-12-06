# T3-Bugfixes

A terminal menu for provider models, usage statistics, and limits in T3 Code.

```bash
curl -fsSL https://raw.githubusercontent.com/Hexadecimall/t3-bugfixes/main/fixes.sh | bash
```

Requires Bash, curl, and Node.js 22 or newer. Click a fix or press Enter to open its dropdown, then select **Apply** or **Unapply**. Output streams inside the menu, and the main panel returns automatically when the fix exits. Press L to review the last run's output, or Q to quit. Ctrl+C stops a running fix, including a watch action.

| Fix | What it does |
| --- | --- |
| Refresh provider model lists | Rediscover available models for all enabled providers |
| Update runtimes and refresh models | Install available provider updates through T3, then refresh models |
| Watch provider model lists | Refresh now and every 30 minutes |
| Watch models and update runtimes | Watch and install available runtime updates |
| Check provider usage statistics | Show the last provider-wide scan and check the Antigravity workaround |
| Fix missing provider usage statistics | Refresh provider limits and rescan 30 days of usage history through T3 |

The menu downloads the selected fix when needed. Opening it does not apply changes. Model and usage refreshes use a running T3 server and the `t3` CLI. T3's existing usage permissions, provider runtime, and available account data still apply.

The usage fix caches the status of every provider and history source T3 reports. On eligible Antigravity profiles it also enables isolated token storage, which may require a fresh Google sign-in. **Unapply** becomes available once the menu has saved results or set an override. It clears the menu’s scan results and removes only the overrides it added. T3 retains the original usage history. Model refreshes and runtime updates cannot be unapplied.

Run `./fixes.sh` from a checkout, or use the launcher without an interactive terminal:

```bash
./fixes.sh --list
./fixes.sh --run refresh-models --instance codex
```

The original standalone scripts are still available at their existing URLs. See the [provider model guide](docs/provider-models.md) and the [Antigravity usage guide](docs/antigravity-usage.md) for their options and troubleshooting.

`menu/` contains the fix registry, renderer, and runner. `docs/` contains the individual fix guides.

## Testing

```bash
./tests/test_usage_fix.sh
node --test tests/models-fix.test.mjs
python3 tests/test_menu.py
```

Unofficial and unaffiliated with T3 Tools.
