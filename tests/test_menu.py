"""Exercise the piped launcher and menu through a controlling terminal."""

import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import struct
import tempfile
import termios
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]


class MenuTest(unittest.TestCase):
    def test_piped_menu_keyboard_mouse_live_output_and_watch_interrupt(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = Path(tmp)
            shutil.copytree(ROOT / "menu", fixture / "menu")
            userdata = fixture / "userdata"
            userdata.mkdir()
            preset = {"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1", "sensitive": False}
            (userdata / "settings.json").write_text(json.dumps({"providerInstances": {
                "antigravity": {"driver": "antigravity"},
                "second": {"driver": "antigravity"},
                "preset": {"driver": "antigravity", "environment": [preset]},
                "codex": {"driver": "codex"},
                "claude": {"driver": "claudeAgent"},
            }}))
            (fixture / "update-for-new-models.mjs").write_text(
                "import { pathToFileURL } from 'node:url';\n"
                "if (import.meta.url === pathToFileURL(process.argv[1]).href) {\n"
                "  if (process.argv.includes('--watch')) {\n"
                "    process.on('SIGINT', () => process.exit(0));\n"
                "    setInterval(() => {}, 10000);\n"
                "  }\n"
                "  console.log('model output:', process.argv.slice(2).join(' '));\n"
                "}\n"
                "export const parseArgs = () => ({});\n"
                "export const readRuntime = () => 'mock';\n"
                "export const withSession = (opts, run) => run('mock');\n"
                "export const connect = () => ({ close() {}, call(tag, input) {\n"
                "  if (tag === 'server.refreshProviders' && input.limitsOnly && input.fresh) return {};\n"
                "  if (tag === 'server.getConfig') return { providers: ['codex', 'claude', 'antigravity']\n"
                "    .map(instanceId => ({ instanceId, enabled: true, usageLimits: {} })) };\n"
                "  if (tag === 'server.getUsageSummary' && input.awaitRefresh) return { sources: ['codex', 'claude']\n"
                "    .map(provider => ({ fingerprint: { provider }, status: 'ok', distinctSessions: 1 })) };\n"
                "  throw new Error('Unexpected usage request: ' + tag);\n"
                "} });\n"
            )
            (fixture / "usage-fix.sh").write_text(
                'if [ "$1" = "--check" ]; then echo "usage check output" >&2; exit 7; fi\n'
                'exec bash "$FIXTURE_USAGE" "$@"\n'
            )
            curl = fixture / "curl"
            curl.write_text(
                '#!/usr/bin/env bash\n'
                'set -eu\n'
                'while [ "$1" != "-o" ]; do recipe="$1"; shift; done\n'
                'cp "$FIXTURE_FILES/${recipe#*/main/}" "$2"\n'
            )
            curl.chmod(0o755)

            pid, fd = pty.fork()
            if pid == 0:
                os.environ.update({
                    "TERM": "xterm-256color",
                    "PATH": str(fixture) + os.pathsep + os.environ["PATH"],
                    "FIXTURE_FILES": str(fixture),
                    "FIXTURE_LAUNCHER": str(ROOT / "fixes.sh"),
                    "FIXTURE_USAGE": str(ROOT / "usage-fix.sh"),
                    "T3CODE_HOME": str(fixture),
                })
                fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 80, 0, 0))
                os.execlp("bash", "bash", "-c", 'cat "$FIXTURE_LAUNCHER" | bash')

            transcript = bytearray()
            offset = 0

            def read_until(needle):
                nonlocal offset
                deadline = time.monotonic() + 8
                while True:
                    position = transcript.find(needle, offset)
                    if position != -1:
                        offset = position + len(needle)
                        return
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
                        self.fail(f"Did not see {needle!r}: {transcript[-2000:].decode(errors='replace')}")
                    chunk = os.read(fd, 65536)
                    self.assertTrue(chunk, "Terminal closed before receiving expected output")
                    transcript.extend(chunk)

            try:
                read_until(b"Enter or click open")
                os.write(fd, b"\x1b[B\r")
                read_until(b"Unapply (not available)")
                os.write(fd, b"\r")
                read_until(b"model output: --update-providers")
                read_until(b"Last run")
                # Click the check row, then Apply in its dropdown.
                os.write(fd, b"\x1b[<0;12;16M")
                read_until(b"Enter or click confirm")
                os.write(fd, b"\x1b[<0;13;18M")
                read_until(b"Preparing")
                read_until(b"usage check output")
                read_until(b"Last run")
                read_until(b"Failed (7)")
                os.write(fd, b"l")
                read_until(b"Enter or Q back")
                os.write(fd, b"\r")
                read_until(b"Enter or click open")
                os.write(fd, b"6\r")
                read_until(b"Unapply (apply first)")
                os.write(fd, b"\r")
                read_until(b"claude: history ok")
                read_until(b"Last run")
                cache = userdata / "t3-bugfixes-state.json"
                state = json.loads(cache.read_text())
                self.assertEqual(state["usage"], ["antigravity", "second"])
                self.assertEqual([p["id"] for p in state["lastScan"]["providers"]], ["codex", "claude", "antigravity"])
                self.assertEqual([s["name"] for s in state["lastScan"]["sources"]], ["codex", "claude"])
                os.write(fd, b"\r")
                read_until(b"Enter or click confirm")
                os.write(fd, b"\x1b[B\r")
                read_until(b"Unapplied")
                read_until(b"Last run")
                self.assertEqual(json.loads(cache.read_text())["usage"], [])
                self.assertNotIn("lastScan", json.loads(cache.read_text()))
                profiles = json.loads((userdata / "settings.json").read_text())["providerInstances"]
                self.assertNotIn("environment", profiles["antigravity"])
                self.assertNotIn("environment", profiles["second"])
                self.assertEqual(profiles["preset"]["environment"], [preset])
                os.write(fd, b"3\r")
                read_until(b"Enter or click confirm")
                os.write(fd, b"\r")
                read_until(b"model output: --watch")
                os.write(fd, b"\x03")
                read_until(b"Stopped")
                read_until(b"Last run")
                self.assertNotIn(b"\x1b[?1049l", transcript, "A fix left the TUI")
                self.assertEqual(transcript.count(b"\x1b[?1049h"), 1)
                os.write(fd, b"q")
                self.assertTrue(select.select([fd], [], [], 8)[0], "Menu did not quit")
                try:
                    while True:
                        chunk = os.read(fd, 65536)
                        if not chunk:
                            break
                        transcript.extend(chunk)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                _, status = os.waitpid(pid, 0)
                pid = None
                self.assertEqual(os.waitstatus_to_exitcode(status), 0)
                self.assertIn(b"\x1b[?1006l", transcript)
            finally:
                if pid is not None:
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    os.waitpid(pid, 0)
                os.close(fd)


if __name__ == "__main__":
    unittest.main()
