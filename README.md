# T3 Fixes

A terminal control panel for provider models and Antigravity usage limits in T3 Code.

```bash
curl -fsSL https://raw.githubusercontent.com/Hexadecimall/t3-bugfixes/main/fixes.sh | bash
```

Requires Bash, curl, and Node.js 22 or newer. The menu opens in your current terminal. Use the arrow keys and Enter, or click a fix to run it. Output streams as the fix runs. Press Enter when it finishes to return to the menu, or Q to quit. A watch action keeps running until Ctrl+C.

| Fix | What it does |
| --- | --- |
| Refresh model lists | Rediscover available models for all enabled providers |
| Update runtimes + refresh | Install available provider updates through T3, then refresh models |
| Watch for new models | Refresh now and every 30 minutes |
| Watch with runtime updates | Watch and install available runtime updates |
| Check usage fix | Inspect Antigravity settings and sign-in status |
| Fix missing usage limits | Back up settings and enable isolated token storage |
| Undo usage fix | Back up settings and remove the storage override |

The menu downloads the selected fix when needed. Opening it does not apply any changes. Model actions use a running T3 server and the `t3` CLI. Available models still depend on provider runtime and account access. The Antigravity fix may require a fresh Google sign-in.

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
