#!/usr/bin/env bash
set -eu

base='https://raw.githubusercontent.com/Hexadecimall/t3-bugfixes/main'
root=''
if [ -f "${BASH_SOURCE[0]:-}" ]; then
  root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
fi

if ! command -v node >/dev/null 2>&1; then
  echo 'T3-Bugfixes needs Node.js 22 or newer.' >&2
  exit 1
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)'; then
  echo 'T3-Bugfixes needs Node.js 22 or newer.' >&2
  exit 1
fi

if [ -z "$root" ] || [ ! -f "$root/menu/main.mjs" ]; then
  scratch="$(mktemp -d)"
  trap 'rm -r -- "$scratch"' EXIT
  root="$(cd -- "$scratch" && pwd -P)"
  mkdir -p "$root/menu"
  for file in main.mjs actions.mjs screen.mjs state.mjs usage.mjs; do
    curl -fsSL --connect-timeout 10 --max-time 45 "$base/menu/$file" -o "$root/menu/$file"
  done
fi

if [ "$#" -eq 0 ] && [ ! -t 0 ] && [ -t 1 ]; then
  # Bash may be reading this launcher from a pipe. Menu input comes from the terminal.
  node "$root/menu/main.mjs" "$base" </dev/tty
else
  node "$root/menu/main.mjs" "$base" "$@"
fi
