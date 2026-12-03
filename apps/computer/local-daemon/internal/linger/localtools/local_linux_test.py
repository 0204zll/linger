import importlib.util
import json
import os
import shlex
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

PYTHON_BIN = os.path.realpath(sys.executable)
LD_PRELOAD_NOISE = "ERROR: ld.so: object '/usr/local/lib/syslog.so' from /etc/ld.so.preload cannot be preloaded (cannot open shared object file): ignored."


class FakeJournaldServer:
    """In-process AF_UNIX stream server speaking systemd's journald stdout protocol."""

    def __init__(self, sock_path, store_path):
        self.sock_path = Path(sock_path)
        self.store_path = Path(store_path)
        self.headers = {}
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._sock.bind(str(self.sock_path))
        self._sock.listen(16)
        self._sock.settimeout(0.05)
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()

    def _accept_loop(self):
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle_conn, args=(conn,), daemon=True).start()

    def _handle_conn(self, conn):
        try:
            reader = conn.makefile("rb")
            header = [reader.readline().decode("utf-8", errors="replace").rstrip("\n") for _ in range(7)]
            tag = header[0]
            with self._lock:
                self.headers[tag] = header
            for raw in reader:
                line = raw.decode("utf-8", errors="replace").rstrip("\n")
                with self._lock:
                    with self.store_path.open("a", encoding="utf-8") as f:
                        f.write(json.dumps({"tag": tag, "line": line}) + "\n")
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def close(self):
        self._stop.set()
        try:
            self._sock.close()
        except OSError:
            pass
        self._thread.join(timeout=1.0)


def load_local_linux():
    path = Path(__file__).with_name("local_linux.py")
    spec = importlib.util.spec_from_file_location("local_linux", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_executable(path, content):
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)
    return path


class LocalLinuxLaunchTests(unittest.TestCase):
    def setUp(self):
        self.mod = load_local_linux()
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)
        self.spawned_pids = []

    def tearDown(self):
        self.mod._close_last_launch()
        for pid in self.spawned_pids:
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
        self.tmpdir.cleanup()

    def test_systemd_scope_command_uses_transient_scope_in_app_slice(self):
        cmd = self.mod._systemd_scope_command(["xdg-open", "https://example.com"])
        self.assertEqual(cmd[:6], ["systemd-run", "--user", "--scope", "--quiet", "--collect", "--slice=app.slice"])
        self.assertRegex(cmd[6], r"^--unit=app-linger-[0-9a-f]{32}\.scope$")
        self.assertEqual(cmd[7:], ["--", "xdg-open", "https://example.com"])
        self.assertNotIn("--service-type=exec", cmd)
        self.assertFalse(any(part.endswith(".service") for part in cmd))

    def test_launch_env_populates_dbus_address_from_runtime_bus_socket(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as short_dir:
            sock_path = Path(short_dir) / "bus"
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                srv.bind(str(sock_path))
                with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": short_dir}, clear=True):
                    env = self.mod.launch_env()
                self.assertEqual(env["XDG_RUNTIME_DIR"], short_dir)
                self.assertEqual(env["DBUS_SESSION_BUS_ADDRESS"], "unix:path=" + str(sock_path))
            finally:
                srv.close()

    def test_launch_via_systemd_scope_fast_exit_zero_and_env(self):
        recorded = self.root / "argv.txt"
        make_executable(
            self.root / "systemd-run",
            f"""#!/bin/sh
{{
  printf 'DISPLAY=%s\\n' "$DISPLAY"
  printf 'DBUS=%s\\n' "$DBUS_SESSION_BUS_ADDRESS"
  for arg in "$@"; do
    printf 'ARG=%s\\n' "$arg"
  done
}} > {shlex.quote(str(recorded))}
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    break
  fi
  shift
done
exec "$@"
""",
        )
        fake_xdg = make_executable(
            self.root / "xdg-open",
            "#!/bin/sh\nexit 0\n",
        )
        env = {
            "PATH": str(self.root) + os.pathsep + os.environ.get("PATH", ""),
            "DISPLAY": ":99",
            "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1010/bus",
        }
        started = time.monotonic()
        with mock.patch.dict(os.environ, env, clear=False), \
             mock.patch.object(self.mod, "_systemd_user_reachable", return_value=True):
            self.mod.launch([str(fake_xdg), "https://example.com"], settle_seconds=3.0)
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 2.0, "fast exit-0 launcher should not wait the full settle window")
        lines = recorded.read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines[0], "DISPLAY=:99")
        self.assertEqual(lines[1], "DBUS=unix:path=/run/user/1010/bus")
        argv = [line[4:] for line in lines[2:] if line.startswith("ARG=")]
        self.assertEqual(argv[:5], ["--user", "--scope", "--quiet", "--collect", "--slice=app.slice"])
        self.assertRegex(argv[5], r"^--unit=app-linger-[0-9a-f]{32}\.scope$")
        self.assertEqual(argv[6:], ["--", str(fake_xdg), "https://example.com"])
        self.assertEqual(self.mod.launch_error("open"), "")

    def test_launch_immediate_nonzero_snap_cgroup_error_fails_fast(self):
        make_executable(
            self.root / "systemd-run",
            """#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    break
  fi
  shift
done
exec "$@"
""",
        )
        snap_err = "/user.slice/user-1010.slice/user@1010.service/app.slice/linger-app-f67530ce.service is not a snap cgroup for tag snap.firefox.firefox"
        fake_xdg = make_executable(
            self.root / "xdg-open",
            f"#!/bin/sh\nsleep 0.05\nprintf '%s\\n' {shlex.quote(snap_err)} >&2\nexit 4\n",
        )
        env = {"PATH": str(self.root) + os.pathsep + os.environ.get("PATH", "")}
        started = time.monotonic()
        with mock.patch.dict(os.environ, env, clear=False), \
             mock.patch.object(self.mod, "_systemd_user_reachable", return_value=True):
            with self.assertRaises(self.mod.LaunchError) as ctx:
                self.mod.launch([str(fake_xdg), "https://example.com"], settle_seconds=3.0)
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 2.0, "immediate non-zero exit must fail fast before settle deadline")
        self.assertIn("exited with status 4", str(ctx.exception))
        self.assertIn("is not a snap cgroup for tag snap.firefox.firefox", str(ctx.exception))

    def test_launch_long_lived_app_detaches_without_sigpipe_or_blocking(self):
        pid_file = self.root / "app.pid"
        alive_file = self.root / "app.alive"
        fake_app = make_executable(
            self.root / "fake-gedit",
            f"""#!{PYTHON_BIN}
import os, signal, sys, time
# Explicitly restore SIG_DFL for SIGPIPE (matching C/GTK apps) to prove
# writing warnings to stderr after parent closes its handle never kills the app.
signal.signal(signal.SIGPIPE, signal.SIG_DFL)
with open({str(pid_file)!r}, "w") as f:
    f.write(f"{{os.getpid()}} {{os.getpgid(0)}}")
for i in range(40):
    sys.stderr.write(f"Gtk-WARNING: warning {{i}}\\n")
    sys.stderr.flush()
    if i == 10:
        with open({str(alive_file)!r}, "w") as f:
            f.write("still-alive")
    time.sleep(0.05)
""",
        )
        env = {"PATH": str(self.root)}
        started = time.monotonic()
        with mock.patch.dict(os.environ, env, clear=False):
            self.mod.launch([str(fake_app)], settle_seconds=0.2)
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 0.8, "long-lived foreground app must detach after settle window")

        # Close parent's stderr handle (simulating next launch or driver exit)
        # and confirm the detached child keeps running and writing to stderr.
        self.mod._close_last_launch()
        deadline = time.monotonic() + 2.0
        while not alive_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(alive_file.exists(), "detached app should survive stderr writes without SIGPIPE")

        pid, pgid = map(int, pid_file.read_text(encoding="utf-8").split())
        self.spawned_pids.append(pid)
        self.assertEqual(pid, pgid, "detached app must lead its own process group")
        self.assertNotEqual(pgid, os.getpgid(0), "detached app must not share driver process group")
        os.kill(pid, 0)  # still alive

    def test_launch_skips_systemd_when_user_manager_unreachable_and_never_retries_on_stderr_prose(self):
        # 1. When private socket exists but org.freedesktop.systemd1 has no bus
        # owner (broken user bus), _systemd_user_reachable returns False and
        # launch() runs the app directly without touching systemd-run.
        with tempfile.TemporaryDirectory(dir="/tmp") as short_dir:
            sd_dir = Path(short_dir) / "systemd"
            sd_dir.mkdir()
            priv_sock = sd_dir / "private"
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                srv.bind(str(priv_sock))
                systemd_called = self.root / "systemd-called.txt"
                make_executable(
                    self.root / "systemd-run",
                    f"#!/bin/sh\necho called > {shlex.quote(str(systemd_called))}\nexit 99\n",
                )
                marker = self.root / "ran.txt"
                fake_app = make_executable(
                    self.root / "fake-app",
                    f"#!/bin/sh\necho ok > {shlex.quote(str(marker))}\nexit 0\n",
                )
                env = {
                    "PATH": str(self.root) + os.pathsep + os.environ.get("PATH", ""),
                    "XDG_RUNTIME_DIR": short_dir,
                }
                with mock.patch.dict(os.environ, env, clear=False), \
                     mock.patch.object(self.mod, "_systemd_user_bus_has_owner", return_value=False):
                    self.assertFalse(self.mod._systemd_user_reachable(self.mod.launch_env()))
                    self.mod.launch([str(fake_app)], settle_seconds=2.0)
                self.assertEqual(marker.read_text(encoding="utf-8").strip(), "ok")
                self.assertFalse(systemd_called.exists(), "systemd-run must not run when user manager is unreachable")

                # 2. When the private socket is present AND NameHasOwner is True,
                # _systemd_user_reachable returns True.
                with mock.patch.dict(os.environ, env, clear=False), \
                     mock.patch.object(self.mod, "_systemd_user_bus_has_owner", return_value=True):
                    self.assertTrue(self.mod._systemd_user_reachable(self.mod.launch_env()))
            finally:
                srv.close()

        # 3. When _systemd_user_reachable is True and the app exits non-zero
        # printing D-Bus prose on stderr, launch() MUST fail directly and never
        # silently retry/fallback based on stderr text.
        runs = self.root / "runs.log"
        make_executable(
            self.root / "systemd-run",
            """#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    break
  fi
  shift
done
exec "$@"
""",
        )
        bus_err_app = make_executable(
            self.root / "bus-err-app",
            f"#!/bin/sh\necho run >> {shlex.quote(str(runs))}\necho 'Failed to connect to bus: app dbus warning' >&2\nexit 1\n",
        )
        env = {"PATH": str(self.root) + os.pathsep + os.environ.get("PATH", "")}
        with mock.patch.dict(os.environ, env, clear=False), \
             mock.patch.object(self.mod, "_systemd_user_reachable", return_value=True):
            with self.assertRaises(self.mod.LaunchError) as ctx:
                self.mod.launch([str(bus_err_app)], settle_seconds=2.0)
        self.assertIn("Failed to connect to bus: app dbus warning", str(ctx.exception))
        self.assertEqual(runs.read_text(encoding="utf-8").splitlines(), ["run"], "must not retry app on stderr prose")

    def test_launch_post_settle_crash_reported_by_launch_error(self):
        fake_app = make_executable(
            self.root / "late-crash",
            f"""#!{PYTHON_BIN}
import sys, time
time.sleep(0.15)
sys.stderr.write("late crash reason\\n")
sys.exit(7)
""",
        )
        env = {"PATH": str(self.root)}
        with mock.patch.dict(os.environ, env, clear=False):
            self.mod.launch([str(fake_app)], settle_seconds=0.05)
        deadline = time.monotonic() + 1.0
        err = ""
        while not err and time.monotonic() < deadline:
            err = self.mod.launch_error("run")
            if not err:
                time.sleep(0.02)
        self.assertIn("exited with status 7", err)
        self.assertIn("late crash reason", err)

    def test_async_grandchild_stderr_captured_for_open_url_not_running_app(self):
        # Simulate gio open exiting 0 immediately while a forked browser dies
        # shortly after and writes a snap cgroup error to inherited stderr.
        fake_xdg = make_executable(
            self.root / "xdg-open",
            f"""#!{PYTHON_BIN}
import subprocess, sys
subprocess.Popen([{PYTHON_BIN!r}, "-c", "import sys, time; time.sleep(0.06); sys.stderr.write('async snap error\\\\n'); sys.exit(1)"])
sys.exit(0)
""",
        )
        env = {"PATH": str(self.root)}
        with mock.patch.dict(os.environ, env, clear=False):
            self.mod.launch([str(fake_xdg), "https://example.com"], settle_seconds=0.5)
        deadline = time.monotonic() + 1.5
        detail = ""
        while "async snap error" not in detail and time.monotonic() < deadline:
            detail = self.mod.launch_error("open")
            time.sleep(0.02)
        self.assertIn("async snap error", detail)
        # For open_application ("run"), exit code 0 / running process should not
        # treat stderr noise alone as a crash.
        self.assertEqual(self.mod.launch_error("run"), "")

    def test_still_running_process_stderr_does_not_pollute_launch_error(self):
        pid_file = self.root / "slow.pid"
        fake_app = make_executable(
            self.root / "slow-firefox",
            f"""#!{PYTHON_BIN}
import os, sys, time
with open({str(pid_file)!r}, "w") as f:
    f.write(str(os.getpid()))
sys.stderr.write({LD_PRELOAD_NOISE!r} + "\\n")
sys.stderr.write("Gtk-WARNING: theme parsing error\\n")
sys.stderr.flush()
time.sleep(10)
""",
        )
        env = {"PATH": str(self.root)}
        with mock.patch.dict(os.environ, env, clear=False):
            self.mod.launch([str(fake_app)], settle_seconds=0.15)
        deadline = time.monotonic() + 2.0
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.spawned_pids.append(int(pid_file.read_text(encoding="utf-8").strip()))
        # Process is still running (proc.poll() is None): neither open nor run
        # mode may report its startup stderr as a launch error.
        self.assertEqual(self.mod.launch_error("open"), "")
        self.assertEqual(self.mod.launch_error("run"), "")

    def test_exited_zero_with_only_ld_preload_noise_returns_empty_launch_error(self):
        fake_xdg = make_executable(
            self.root / "xdg-open",
            f"#!/bin/sh\nprintf '%s\\n%s\\n' {shlex.quote(LD_PRELOAD_NOISE)} {shlex.quote(LD_PRELOAD_NOISE)} >&2\nexit 0\n",
        )
        env = {"PATH": str(self.root)}
        with mock.patch.dict(os.environ, env, clear=False):
            self.mod.launch([str(fake_xdg), "https://example.com"], settle_seconds=1.0)
        self.assertEqual(self.mod.launch_error("open"), "")
        self.assertEqual(self.mod.launch_error("run"), "")

    def test_nonzero_exit_filters_ld_preload_spam_and_preserves_real_snap_error(self):
        snap_err = "/user.slice/user-1010.slice/user@1010.service/app.slice/linger-app-1.service is not a snap cgroup for tag snap.firefox.firefox"
        # Emit heavy ld.so.preload noise both before and after the real error
        # (>2 KiB total) to verify filtering runs before 500-char truncation.
        spam = "\n".join([LD_PRELOAD_NOISE] * 25)
        fake_xdg = make_executable(
            self.root / "xdg-open",
            f"#!/bin/sh\nprintf '%s\\n%s\\n%s\\n' {shlex.quote(spam)} {shlex.quote(snap_err)} {shlex.quote(spam)} >&2\nexit 4\n",
        )
        env = {"PATH": str(self.root)}
        with mock.patch.dict(os.environ, env, clear=False):
            with self.assertRaises(self.mod.LaunchError) as ctx:
                self.mod.launch([str(fake_xdg), "https://example.com"], settle_seconds=2.0)
        msg = str(ctx.exception)
        self.assertIn("exited with status 4", msg)
        self.assertIn("is not a snap cgroup for tag snap.firefox.firefox", msg)
        self.assertNotIn("cannot be preloaded", msg)

    def test_nonzero_exit_with_only_ld_preload_noise_reports_clean_exit_status(self):
        fake_xdg = make_executable(
            self.root / "xdg-open",
            f"#!/bin/sh\nprintf '%s\\n' {shlex.quote(LD_PRELOAD_NOISE)} >&2\nexit 4\n",
        )
        env = {"PATH": str(self.root)}
        with mock.patch.dict(os.environ, env, clear=False):
            with self.assertRaises(self.mod.LaunchError) as ctx:
                self.mod.launch([str(fake_xdg), "https://example.com"], settle_seconds=2.0)
        self.assertEqual(str(ctx.exception), "xdg-open failed (exited with status 4)")

    def test_journald_stream_sink_captures_errors_without_tmp_file_and_falls_back_when_unreadable(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as short_dir:
            short = Path(short_dir)
            sock_path = short / "journal.sock"
            store_path = short / "journal.jsonl"
            server = FakeJournaldServer(sock_path, store_path)
            try:
                make_executable(
                    self.root / "journalctl",
                    f"""#!{PYTHON_BIN}
import json, sys
tag = None
for i, arg in enumerate(sys.argv[1:]):
    if arg == "-t" and i + 2 <= len(sys.argv[1:]):
        tag = sys.argv[i + 2]
if not tag:
    sys.exit(0)
try:
    with open({str(store_path)!r}, encoding="utf-8") as f:
        for raw in f:
            entry = json.loads(raw)
            if entry["tag"] == tag:
                sys.stdout.write(entry["line"] + "\\n")
except FileNotFoundError:
    pass
""",
                )
                snap_err = "snap-confine: cgroup rejected"
                failing_app = make_executable(
                    self.root / "failing-snap",
                    f"#!/bin/sh\nprintf '%s\\n%s\\n' {shlex.quote(LD_PRELOAD_NOISE)} {shlex.quote(snap_err)} >&2\nexit 4\n",
                )
                long_app = make_executable(
                    self.root / "long-gui",
                    f"""#!{PYTHON_BIN}
import os, signal, sys, time
signal.signal(signal.SIGPIPE, signal.SIG_DFL)
with open({str(self.root / "long.pid")!r}, "w") as f:
    f.write(str(os.getpid()))
sys.stderr.write("Gtk-WARNING: harmless startup log\\n")
sys.stderr.flush()
time.sleep(10)
""",
                )
                env = {"PATH": str(self.root)}
                with mock.patch.dict(os.environ, env, clear=True), \
                     mock.patch.object(self.mod, "JOURNAL_STDOUT_SOCKET", str(sock_path)):
                    self.mod._journal_sink_ready = None
                    # 1. Non-zero exit reads filtered stderr via journald stream.
                    with self.assertRaises(self.mod.LaunchError) as ctx:
                        self.mod.launch([str(failing_app)], settle_seconds=2.0)
                    self.assertIn("exited with status 4", str(ctx.exception))
                    self.assertIn(snap_err, str(ctx.exception))
                    self.assertNotIn("cannot be preloaded", str(ctx.exception))
                    self.assertTrue(self.mod._journal_sink_ready)
                    # Verify 7-line sd_journal_stream_fd protocol header.
                    launch_headers = [h for tag, h in server.headers.items() if tag.startswith("linger-launch-")]
                    self.assertTrue(launch_headers)
                    self.assertEqual(launch_headers[0][1:], ["", "3", "0", "0", "0", "0"])

                    # 2. Long-lived app uses journald stream (no /tmp file retained).
                    self.mod.launch([str(long_app)], settle_seconds=0.15)
                    self.assertIsNone(self.mod.last_launch["stderr_file"])
                    self.assertTrue(self.mod.last_launch["journal_tag"].startswith("linger-launch-"))
                    self.assertEqual(self.mod.launch_error("open"), "")
                    deadline = time.monotonic() + 2.0
                    pid_file = self.root / "long.pid"
                    while not pid_file.exists() and time.monotonic() < deadline:
                        time.sleep(0.02)
                    self.spawned_pids.append(int(pid_file.read_text(encoding="utf-8").strip()))

                # 3. Unreadable journal (e.g. Storage=none) probes False and
                # falls back to TemporaryFile without losing stderr capture.
                make_executable(self.root / "journalctl", "#!/bin/sh\nexit 0\n")
                with mock.patch.dict(os.environ, env, clear=True), \
                     mock.patch.object(self.mod, "JOURNAL_STDOUT_SOCKET", str(sock_path)), \
                     mock.patch.object(self.mod, "JOURNAL_PROBE_RETRIES", 2), \
                     mock.patch.object(self.mod, "JOURNAL_RETRY_INTERVAL", 0.01):
                    self.mod._journal_sink_ready = None
                    with self.assertRaises(self.mod.LaunchError) as ctx:
                        self.mod.launch([str(failing_app)], settle_seconds=2.0)
                    self.assertFalse(self.mod._journal_sink_ready)
                    self.assertIn(snap_err, str(ctx.exception))
                    self.assertNotIn("cannot be preloaded", str(ctx.exception))
            finally:
                server.close()

    def test_probe_succeeds_without_systemd_run_and_open_checks_xdg_open(self):
        for tool in ("xdotool", "import", "xclip"):
            make_executable(self.root / tool, "#!/bin/sh\necho 1920 1080\n")
        env = {"PATH": str(self.root), "DISPLAY": ":99", "XDG_SESSION_TYPE": "x11"}
        with mock.patch.dict(os.environ, env, clear=True):
            with mock.patch.object(self.mod, "missing", None):
                self.assertEqual(self.mod.native_action("probe", []), b"ready")
            with self.assertRaisesRegex(ValueError, "URL launcher is not installed: xdg-open"):
                self.mod.native_action("open", ["https://example.com"])

    def test_jsonrpc_driver_returns_failed_status_not_unknown_on_launch_error(self):
        snap_err = "/user.slice/user-1010.slice/user@1010.service/app.slice/linger-app-1.service is not a snap cgroup for tag snap.firefox.firefox"
        make_executable(
            self.root / "xdg-open",
            f"#!/bin/sh\nprintf '%s\\n' {shlex.quote(snap_err)} >&2\nexit 4\n",
        )
        driver_path = Path(__file__).with_name("local_linux.py")
        env = os.environ.copy()
        env["PATH"] = str(self.root) + os.pathsep + env.get("PATH", "")
        proc = subprocess.Popen(
            [PYTHON_BIN, "-u", str(driver_path)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        try:
            req = {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "action", "arguments": {"command": "open", "args": ["https://example.com"]}},
            }
            proc.stdin.write(json.dumps(req) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            resp = json.loads(line)
            receipt = json.loads(resp["result"]["content"][0]["text"])
            self.assertEqual(receipt["status"], "failed")
            self.assertIn("exited with status 4", receipt["error"])
            self.assertIn("is not a snap cgroup for tag snap.firefox.firefox", receipt["error"])
        finally:
            proc.terminate()
            proc.wait(timeout=5)
            proc.stdin.close()
            proc.stdout.close()
            proc.stderr.close()

    def test_compact_elements_deduplicates_and_merges_static_text_preserving_controls(self):
        elements = [
            {"ref": {"bus": "b", "window": "/w", "path": "/w/1"}, "role": "push button", "name": "Save"},
            {"ref": {"bus": "b", "window": "/w", "path": "/w/1/0"}, "role": "label", "name": "Save"},
            {"ref": {"bus": "b", "window": "/w", "path": "/w/2/0"}, "role": "label", "name": "Line"},
            {"ref": {"bus": "b", "window": "/w", "path": "/w/2/1"}, "role": "text", "name": "one"},
            {"ref": {"bus": "b", "window": "/w", "path": "/w/3/0"}, "role": "label", "name": "Other container"},
            {"ref": {"bus": "b", "window": "/w", "path": "/w/4"}, "role": "text", "name": "Editor", "value": "abc", "editable": True},
            {"ref": {"bus": "b", "window": "/w", "path": "/w/5"}, "role": "label", "name": "Focused", "states": ["focused"]},
            {"ref": {"bus": "b", "window": "/w", "path": "/w/6"}, "role": "check box", "name": "Agree", "states": ["checked"]},
        ]
        compacted = self.mod.compact_elements(elements)
        self.assertEqual(
            [(e["role"], e["name"]) for e in compacted],
            [
                ("push button", "Save"),
                ("label", "Line one"),
                ("label", "Other container"),
                ("text", "Editor"),
                ("label", "Focused"),
                ("check box", "Agree"),
            ],
        )
        self.assertTrue(compacted[3]["editable"])
        self.assertEqual(compacted[3]["value"], "abc")
        self.assertEqual(compacted[5]["states"], ["checked"])

    def test_redundant_actionable_text_prunes_wrapped_labels(self):
        class FakeNode:
            def __init__(self, role, name, parent=None, children=()):
                self._role = role
                self.name = name
                self.parent = parent
                self._children = list(children)

            def getRoleName(self):
                return self._role

            def __iter__(self):
                return iter(self._children)

        row = FakeNode("list item", "Report.pdf")
        wrapper = FakeNode("panel", "", parent=row)
        nested_label = FakeNode("label", "Report.pdf", parent=wrapper)
        different_label = FakeNode("label", "12 KB", parent=wrapper)
        self.assertTrue(self.mod._redundant_actionable_text(nested_label, "label", "Report.pdf"))
        self.assertFalse(self.mod._redundant_actionable_text(different_label, "label", "12 KB"))
        self.assertFalse(self.mod._redundant_actionable_text(row, "list item", "Report.pdf"))


class _FakeStateSet:
    def __init__(self, *states):
        self._states = set(states)

    def contains(self, flag):
        return flag in self._states


class _FakeBox:
    def __init__(self, x, y, width, height):
        self.x = x
        self.y = y
        self.width = width
        self.height = height


class _FakeComponent:
    def __init__(self, desktop_box, window_box=None):
        self._desktop = desktop_box
        self._window = window_box if window_box is not None else desktop_box

    def getExtents(self, coord_type):
        if coord_type == _FakePyatspi.WINDOW_COORDS:
            return self._window
        return self._desktop


class _FakeAtspiNode:
    def __init__(
        self,
        role,
        name="",
        path="/org/a11y/atspi/accessible/1",
        states=(),
        parent=None,
        children=(),
        app=None,
        description="",
        attributes=(),
        desktop_box=None,
        window_box=None,
    ):
        self._role = role
        self.name = name
        self.path = path
        self._state = _FakeStateSet(*states)
        self.parent = parent
        self._children = list(children)
        for child in self._children:
            child.parent = self
        self.app = app
        self.description = description
        self._attributes = list(attributes)
        self._desktop_box = desktop_box
        self._window_box = window_box
        self.childCount = len(self._children)

    def getRoleName(self):
        return self._role

    def getState(self):
        return self._state

    def getAttributes(self):
        return list(self._attributes)

    def queryComponent(self):
        if self._desktop_box is None and self._window_box is None:
            raise NotImplementedError
        return _FakeComponent(self._desktop_box or self._window_box, self._window_box)

    def queryText(self):
        raise NotImplementedError

    def __iter__(self):
        return iter(self._children)


class _FakeAtspiApp:
    def __init__(self, name, pid, bus_name=":1.50", children=()):
        self.name = name
        self._pid = pid
        self.bus_name = bus_name
        self._children = list(children)

    def get_process_id(self):
        return self._pid

    def __iter__(self):
        return iter(self._children)


class _FakePyatspi:
    STATE_SHOWING = "showing"
    STATE_ENABLED = "enabled"
    STATE_SENSITIVE = "sensitive"
    STATE_ACTIVE = "active"
    STATE_EDITABLE = "editable"
    STATE_FOCUSED = "focused"
    STATE_CHECKED = "checked"
    STATE_SELECTED = "selected"
    STATE_EXPANDED = "expanded"
    STATE_BUSY = "busy"
    DESKTOP_COORDS = "desktop"
    WINDOW_COORDS = "window"

    class Registry:
        _desktop = []

        @classmethod
        def getDesktop(cls, _idx):
            return cls._desktop


class LocalLinuxParityTests(unittest.TestCase):
    def setUp(self):
        self.mod = load_local_linux()
        self.valid_keysyms = {
            "Control_L", "Alt_L", "Shift_L", "Super_L", "Super_L", "Super_R",
            "Return", "Escape", "BackSpace", "Delete", "Insert", "Tab", "space",
            "Next", "Prior", "Up", "Down", "Left", "Right", "Home", "End",
            "plus", "minus", "equal", "F4", "F5",
            *[chr(c) for c in range(ord("a"), ord("z") + 1)],
            *[chr(c) for c in range(ord("A"), ord("Z") + 1)],
            *[str(d) for d in range(10)],
        }

    def _fake_keysym(self, name):
        return 1 if name in self.valid_keysyms else 0

    def test_normalize_key_cross_os_modifiers_and_literal_plus(self):
        with mock.patch.object(self.mod, "_x11_keysym", side_effect=self._fake_keysym):
            self.assertEqual(self.mod.normalize_key("cmd+s"), "Control_L+s")
            self.assertEqual(self.mod.normalize_key("command+a"), "Control_L+a")
            self.assertEqual(self.mod.normalize_key("cmd+C"), "Control_L+c")
            self.assertEqual(self.mod.normalize_key("super+s"), "Control_L+s")
            self.assertEqual(self.mod.normalize_key("super+l"), "Control_L+l")
            self.assertEqual(self.mod.normalize_key("super+shift+z"), "Control_L+Shift_L+z")
            self.assertEqual(self.mod.normalize_key("meta+v"), "Control_L+v")
            self.assertEqual(self.mod.normalize_key("option+Left"), "Alt_L+Left")
            self.assertEqual(self.mod.normalize_key("opt+f4"), "Alt_L+F4")
            self.assertEqual(self.mod.normalize_key("ctrl+cmd+s"), "Control_L+s")
            self.assertEqual(self.mod.normalize_key("+"), "plus")
            self.assertEqual(self.mod.normalize_key("ctrl++"), "Control_L+plus")
            self.assertEqual(self.mod.normalize_key("cmd++"), "Control_L+plus")
            self.assertEqual(self.mod.normalize_key("ArrowDown"), "Down")
            self.assertEqual(self.mod.normalize_key(" "), "space")
            # Bare Super / meta stay Super_L so GNOME Activities Overview recovery keeps working.
            self.assertEqual(self.mod.normalize_key("Super"), "Super_L")
            self.assertEqual(self.mod.normalize_key("meta"), "Super_L")
            self.assertEqual(self.mod.normalize_key("cmd"), "Control_L")
            self.assertEqual(self.mod.normalize_key("option"), "Alt_L")
            for bad in ("", "   ", "ctrl+", "+a", "ctrl++a", "++", "NotAnX11Key"):
                with self.assertRaises(ValueError, msg=f"expected ValueError for {bad!r}"):
                    self.mod.normalize_key(bad)

    def test_multiframe_pid_resolution_without_state_active(self):
        app = _FakeAtspiApp("Linger Suite3OS Fixture", pid=2222)
        showing_states = (_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED)
        alpha_btn = _FakeAtspiNode("push button", "AlphaAction", path="/w/1/btn", states=showing_states, app=app, desktop_box=_FakeBox(60, 100, 80, 30))
        beta_btn = _FakeAtspiNode("push button", "BetaConfirm", path="/w/2/btn", states=showing_states, app=app, desktop_box=_FakeBox(460, 120, 90, 30))
        alpha = _FakeAtspiNode("frame", "Window Alpha", path="/w/1", states=showing_states, children=(alpha_btn,), app=app, desktop_box=_FakeBox(40, 60, 360, 140))
        beta = _FakeAtspiNode("frame", "Window Beta", path="/w/2", states=showing_states, children=(beta_btn,), app=app, desktop_box=_FakeBox(440, 60, 400, 180))
        app._children = [alpha, beta]
        _FakePyatspi.Registry._desktop = [app]

        titles = {"1001": "Window Alpha", "1002": "Window Beta"}
        geoms = {"1001": (40, 60, 360, 140), "1002": (440, 60, 400, 180)}
        pids = {"1001": 2222, "1002": 2222}

        with mock.patch.object(self.mod, "pyatspi", _FakePyatspi, create=True), \
             mock.patch.object(self.mod, "_window_exists", side_effect=lambda wid: str(wid) in titles), \
             mock.patch.object(self.mod, "_window_title", side_effect=lambda wid: titles.get(str(wid), "")), \
             mock.patch.object(self.mod, "_window_geometry", side_effect=lambda wid: geoms.get(str(wid))), \
             mock.patch.object(self.mod, "_window_pid", side_effect=lambda wid: pids.get(str(wid), 0)), \
             mock.patch.object(self.mod, "_x11_client_list_stacking", return_value=[1001, 1002]):
            # 1. Explicit window_id selects exact frame even when neither frame has STATE_ACTIVE.
            res_a = self.mod.main({"kind": "state", "target": "atspi:active", "window_id": "1001"})
            self.assertEqual(res_a["window"], "Window Alpha")
            self.assertEqual(res_a["window_id"], "1001")
            self.assertEqual(res_a["pid"], 2222)
            self.assertEqual([e["name"] for e in res_a["elements"]], ["AlphaAction"])

            res_b = self.mod.main({"kind": "state", "target": "atspi:active", "window_id": "1002"})
            self.assertEqual(res_b["window"], "Window Beta")
            self.assertEqual([e["name"] for e in res_b["elements"]], ["BetaConfirm"])

            # 1b. Closed explicit window_id raises COMPUTER_WINDOW_NOT_FOUND instead of returning another frame.
            with self.assertRaisesRegex(RuntimeError, "COMPUTER_WINDOW_NOT_FOUND"):
                self.mod.main({"kind": "state", "target": "atspi:2222", "window_id": "99999"})

            # 1c. Explicit window_id owned by a different pid (or unverifiable pid) raises COMPUTER_WINDOW_MISMATCH.
            titles["3001"] = "Other App"
            pids["3001"] = 3333
            titles["3002"] = "No PID Window"
            pids["3002"] = 0
            with self.assertRaisesRegex(RuntimeError, "COMPUTER_WINDOW_MISMATCH"):
                self.mod.main({"kind": "state", "target": "atspi:2222", "window_id": "3001"})
            with self.assertRaisesRegex(RuntimeError, "COMPUTER_WINDOW_MISMATCH"):
                self.mod.main({"kind": "state", "target": "atspi:2222", "window_id": "3002"})
            del titles["3001"], pids["3001"], titles["3002"], pids["3002"]

            # 2. Omitted window_id resolves active X11 window by title.
            with mock.patch.object(self.mod, "active_window", return_value="1001"):
                res_active = self.mod.main({"kind": "state", "target": "atspi:active"})
                self.assertEqual(res_active["window"], "Window Alpha")

            # 3. Omitted window_id + no active X11 window falls back deterministically (frontmost stacking / largest visible).
            with mock.patch.object(self.mod, "active_window", return_value=""):
                res_fallback = self.mod.main({"kind": "state", "target": "atspi:2222"})
                self.assertEqual(res_fallback["window"], "Window Beta")

            # 4. Identical titles are disambiguated by X11 geometry.
            dup1 = _FakeAtspiNode("frame", "Untitled", path="/w/d1", states=showing_states, app=app, desktop_box=_FakeBox(40, 60, 360, 140))
            dup2 = _FakeAtspiNode("frame", "Untitled", path="/w/d2", states=showing_states, app=app, desktop_box=_FakeBox(440, 60, 400, 180))
            titles["1001"] = "Untitled"
            titles["1002"] = "Untitled"
            self.assertIs(self.mod._select_atspi_frame([dup1, dup2], target_win="1001", pid=2222), dup1)
            self.assertIs(self.mod._select_atspi_frame([dup1, dup2], target_win="1002", pid=2222), dup2)

            # 5. Pure size fallback when no X11 window info exists picks the largest frame deterministically.
            with mock.patch.object(self.mod, "_x11_client_list_stacking", return_value=[]):
                self.assertIs(self.mod._select_atspi_frame([dup1, dup2], target_win="", pid=2222), dup2)

            # 6. Zero visible frames still raises RuntimeError.
            with self.assertRaisesRegex(RuntimeError, "AT-SPI window is unavailable or ambiguous"):
                self.mod._select_atspi_frame([], target_win="", pid=2222)

            # 7. Press refuses with stale_before_input if active window switched within the same PID.
            titles["1001"] = "Window Alpha"
            titles["1002"] = "Window Beta"
            ref_beta = {"bus": app.bus_name, "window": beta.path, "path": beta_btn.path, "pid": 2222}
            with mock.patch.object(self.mod, "active_window", side_effect=["1002", "1001"]), \
                 mock.patch.object(self.mod, "active_pid", return_value="2222"), \
                 mock.patch.object(self.mod, "desktop_click") as click_mock:
                receipt = self.mod.main({"kind": "press", "target": "atspi:active", "ref": ref_beta})
                self.assertEqual(receipt["status"], "stale_before_input")
                click_mock.assert_not_called()

    def test_unnamed_icon_controls_labeled_and_indexed_without_flooding(self):
        app = _FakeAtspiApp("nautilus", pid=3333)
        showing_states = (_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED)

        with mock.patch.object(self.mod, "pyatspi", _FakePyatspi, create=True):
            # Tooltip in node.description
            btn_desc = _FakeAtspiNode("push button", "", states=showing_states, app=app, description="Create a new folder", window_box=_FakeBox(10, 8, 32, 32))
            item = self.mod.element(btn_desc, {"path": "/1"})
            self.assertIsNotNone(item)
            self.assertEqual(item["name"], "Create a new folder")

            # Icon name in AT-SPI attributes
            btn_attr = _FakeAtspiNode("toggle button", "", states=showing_states, app=app, attributes=["icon-name:open-menu-symbolic"], window_box=_FakeBox(760, 8, 32, 32))
            item = self.mod.element(btn_attr, {"path": "/2"})
            self.assertIsNotNone(item)
            self.assertEqual(item["name"], "open-menu-symbolic")

            # Child image label
            child_img = _FakeAtspiNode("image", "", description="Back", states=showing_states, app=app)
            btn_img = _FakeAtspiNode("push button", "", states=showing_states, children=(child_img,), app=app, window_box=_FakeBox(4, 8, 28, 28))
            item = self.mod.element(btn_img, {"path": "/3"})
            self.assertIsNotNone(item)
            self.assertEqual(item["name"], "Back")

            # Completely unnamed icon button with real geometry gets synthetic clickable label
            btn_geom = _FakeAtspiNode("push button", "", states=showing_states, app=app, window_box=_FakeBox(12, 8, 30, 30))
            item = self.mod.element(btn_geom, {"path": "/4"})
            self.assertIsNotNone(item)
            self.assertEqual(item["name"], "(unnamed push button at 12,8)")

            # Zero-size unnamed icon button is dropped
            btn_zero = _FakeAtspiNode("push button", "", states=showing_states, app=app, window_box=_FakeBox(0, 0, 0, 0))
            self.assertIsNone(self.mod.element(btn_zero, {"path": "/5"}))

            # Unnamed empty table cell is dropped even with positive geometry
            empty_cell = _FakeAtspiNode("table cell", "", states=showing_states, app=app, window_box=_FakeBox(10, 40, 80, 22))
            self.assertIsNone(self.mod.element(empty_cell, {"path": "/6"}))

    def test_list_windows_and_focus_window_native_actions(self):
        with mock.patch.object(self.mod, "active_window", return_value="1002"), \
             mock.patch.object(self.mod, "_enumerate_x11_windows", return_value=[999, 1001, 1002]), \
             mock.patch.object(self.mod, "_window_is_shell", side_effect=lambda wid: wid == 999), \
             mock.patch.object(self.mod, "_window_pid", side_effect=lambda wid: {1001: 200, 1002: 200}[wid]), \
             mock.patch.object(self.mod, "_window_title", side_effect=lambda wid: {1001: "Window Alpha", 1002: "Window Beta"}[wid]), \
             mock.patch.object(self.mod, "_window_wm_class", return_value=("fixture", "Fixture")), \
             mock.patch.object(self.mod, "_atspi_app_names", return_value={200: "Linger Suite3OS Fixture"}), \
             mock.patch.object(self.mod, "_window_is_hidden", return_value=False), \
             mock.patch.object(self.mod, "_window_geometry", side_effect=lambda wid: {1001: (40, 60, 360, 140), 1002: (440, 60, 400, 180)}[wid]), \
             mock.patch.object(self.mod, "begin_input") as begin_mock:
            raw = self.mod.native_action("list-windows", [])
            begin_mock.assert_not_called()
            listed = json.loads(raw.decode("utf-8"))
            self.assertEqual([w["window_id"] for w in listed], [1002, 1001])
            self.assertTrue(listed[0]["active"])
            self.assertEqual(listed[0]["app_name"], "Linger Suite3OS Fixture")
            self.assertEqual(listed[0]["bounds"], {"x": 440, "y": 60, "width": 400, "height": 180})

        # focus-window validates missing window and mismatched pid BEFORE begin_input()
        self.mod.outcome = "unsupported"
        with mock.patch.object(self.mod, "_window_exists", return_value=False), \
             mock.patch.object(self.mod, "begin_input") as begin_mock:
            with self.assertRaisesRegex(ValueError, "not found"):
                self.mod.native_action("focus-window", ["9999"])
            begin_mock.assert_not_called()
            self.assertEqual(self.mod.outcome, "unsupported")

        with mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "_window_pid", return_value=200), \
             mock.patch.object(self.mod, "begin_input") as begin_mock:
            with self.assertRaisesRegex(ValueError, "belongs to pid 200"):
                self.mod.native_action("focus-window", ["1002", "999"])
            begin_mock.assert_not_called()

        # focus-window enforces screen_locked via begin_input() and activates via xdotool
        with mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "_window_pid", return_value=200), \
             mock.patch.object(self.mod, "screen_locked", return_value=False), \
             mock.patch.object(self.mod, "active_window", side_effect=["1001", "1002"]), \
             mock.patch.object(self.mod.subprocess, "run") as run_mock:
            out = self.mod.native_action("focus-window", ["1002", "200"])
            self.assertEqual(out, b"1002")
            self.assertEqual(self.mod.outcome, "confirmed")
            run_mock.assert_called_once_with(
                ["xdotool", "windowactivate", "1002"],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=5,
            )

        # focus-window short-circuits when the target window is already active
        with mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "_window_pid", return_value=200), \
             mock.patch.object(self.mod, "screen_locked", return_value=False), \
             mock.patch.object(self.mod, "active_window", return_value="1002"), \
             mock.patch.object(self.mod.subprocess, "run") as run_mock:
            out = self.mod.native_action("focus-window", ["1002", "200"])
            self.assertEqual(out, b"1002")
            self.assertEqual(self.mod.outcome, "confirmed")
            run_mock.assert_not_called()

    def test_focus_x11_window_modal_blocked_returns_failed_not_unknown(self):
        # When a modal dialog ("Save File") keeps focus after xdotool windowactivate exits 0,
        # focus_x11_window marks outcome="failed" (not "unknown") so the Operation is not write-latched.
        self.mod.outcome = "unsupported"
        with mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "_window_pid", return_value=200), \
             mock.patch.object(self.mod, "screen_locked", return_value=False), \
             mock.patch.object(self.mod, "active_window", return_value="1002"), \
             mock.patch.object(self.mod, "_window_title", return_value="Save File"), \
             mock.patch.object(self.mod, "FOCUS_SETTLE_TIMEOUT", 0.02), \
             mock.patch.object(self.mod, "FOCUS_SETTLE_POLL", 0.005), \
             mock.patch.object(self.mod.subprocess, "run") as run_mock:
            with self.assertRaisesRegex(RuntimeError, 'window_id 1002 "Save File"'):
                self.mod.focus_x11_window("1001", "200")
            run_mock.assert_called_once_with(
                ["xdotool", "windowactivate", "1001"],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=5,
            )
            self.assertEqual(self.mod.outcome, "failed")

        # If focus settles right between loop exit and the final active_window() check, succeed cleanly.
        self.mod.outcome = "unsupported"
        with mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "screen_locked", return_value=False), \
             mock.patch.object(self.mod, "active_window", side_effect=["1002", "1002", "1001"]), \
             mock.patch.object(self.mod, "FOCUS_SETTLE_TIMEOUT", 0.0), \
             mock.patch.object(self.mod, "FOCUS_SETTLE_POLL", 0.0), \
             mock.patch.object(self.mod.subprocess, "run") as run_mock:
            out = self.mod.native_action("focus-window", ["1001"])
            self.assertEqual(out, b"1001")
            self.assertEqual(self.mod.outcome, "confirmed")
            run_mock.assert_called_once()

        # If xdotool windowactivate itself fails, outcome stays "unknown".
        self.mod.outcome = "unsupported"
        with mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "screen_locked", return_value=False), \
             mock.patch.object(self.mod, "active_window", return_value="1002"), \
             mock.patch.object(self.mod.subprocess, "run", side_effect=subprocess.CalledProcessError(1, ["xdotool"])):
            with self.assertRaises(subprocess.CalledProcessError):
                self.mod.focus_x11_window("1001")
            self.assertEqual(self.mod.outcome, "unknown")

    def test_file_chooser_dialog_large_table_transient_errors_and_retry(self):
        showing_states = (_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED)
        active_states = (_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED, _FakePyatspi.STATE_ACTIVE)
        editable_focused = (_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED, _FakePyatspi.STATE_EDITABLE, _FakePyatspi.STATE_FOCUSED)

        class _BoomNode:
            def getRoleName(self):
                raise RuntimeError("atspi_error: timeout from dbind (1)")

            def getState(self):
                raise RuntimeError("atspi_error: timeout from dbind (1)")

        class _IndexedHugeTable(_FakeAtspiNode):
            def __init__(self, count, app):
                super().__init__("table", "Files", path="/fc/table", states=showing_states, app=app)
                self._count = count
                self.childCount = count
                self.fetched = []

            def getChildAtIndex(self, idx):
                self.fetched.append(idx)
                if idx == 5:
                    raise RuntimeError("transient vanished row")
                return _FakeAtspiNode("table cell", f"tmp-{idx}.txt", path=f"/fc/table/{idx}", states=showing_states, app=self.app)

            def __iter__(self):
                raise AssertionError("huge table must be read via bounded getChildAtIndex, not bulk __iter__")

        class _FakeText:
            def __init__(self, text):
                self._text = text
                self.characterCount = len(text)

            def getText(self, start, end):
                return self._text[start:] if end == -1 else self._text[start:end]

        class _EditableTextNode(_FakeAtspiNode):
            def __init__(self, text_value, **kwargs):
                super().__init__("text", "", **kwargs)
                self._text_value = text_value

            def queryText(self):
                return _FakeText(self._text_value)

        app = _FakeAtspiApp("linux_gtk_fixtures.py", pid=4444)
        name_entry = _EditableTextNode("untitled.txt", path="/fc/name", states=editable_focused, app=app)
        huge_table = _IndexedHugeTable(2500, app)
        cancel_btn = _FakeAtspiNode("push button", "Cancel", path="/fc/cancel", states=showing_states, app=app)
        save_btn = _FakeAtspiNode("push button", "Save", path="/fc/save", states=showing_states, app=app)
        file_chooser = _FakeAtspiNode(
            "file chooser",
            "Save File",
            path="/fc",
            states=active_states,
            children=(name_entry, huge_table, _BoomNode(), cancel_btn, save_btn),
            app=app,
        )
        # Sibling parent frame raises dbind timeout while file chooser is healthy.
        app._children = [_BoomNode(), file_chooser]

        class _TransientBusyDesktop:
            def __init__(self):
                self.calls = 0
                self.cleared = 0

            def clearCache(self):
                self.cleared += 1

            def __iter__(self):
                self.calls += 1
                if self.calls == 1:
                    # Simulate busy GTK app returning childCount == -1 on first probe.
                    busy_app = _FakeAtspiApp("linux_gtk_fixtures.py", pid=4444)
                    busy_app.childCount = -1
                    busy_app._children = []
                    return iter([busy_app])
                return iter([app])

        desktop = _TransientBusyDesktop()

        class _RetryPyatspi(_FakePyatspi):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    return desktop

        with mock.patch.object(self.mod, "pyatspi", _RetryPyatspi, create=True), \
             mock.patch.object(self.mod, "active_window", return_value="4194330"), \
             mock.patch.object(self.mod, "_window_pid", return_value=4444), \
             mock.patch.object(self.mod, "_window_title", return_value="Save File"), \
             mock.patch.object(self.mod, "_window_geometry", return_value=(90, 24, 900, 640)), \
             mock.patch.object(self.mod.time, "sleep") as sleep_mock:
            res = self.mod.main({"kind": "state", "target": "atspi:active"})

        self.assertEqual(res["window"], "Save File")
        self.assertTrue(res["truncated"])
        self.assertGreaterEqual(desktop.cleared, 1)
        sleep_mock.assert_called_once()
        # Huge table was capped at LARGE_CONTAINER_CHILD_CAP so trailing Save/Cancel buttons remain reachable.
        self.assertEqual(len(huge_table.fetched), self.mod.LARGE_CONTAINER_CHILD_CAP)
        names = [e["name"] for e in res["elements"]]
        self.assertIn("Cancel", names)
        self.assertIn("Save", names)
        self.assertEqual(res["focused"]["text_tail"], "untitled.txt")

        # tree() stops cleanly with cut=True when TREE_WALK_BUDGET_SECONDS expires.
        ticks = iter([100.0, 100.1, 107.0, 107.0, 107.0])
        with mock.patch.object(self.mod, "pyatspi", _RetryPyatspi, create=True), \
             mock.patch.object(self.mod.time, "monotonic", side_effect=lambda: next(ticks, 107.0)):
            walked, truncated = self.mod.tree(file_chooser)
        self.assertTrue(truncated)
        self.assertEqual(walked, [file_chooser])

        # _iter_children stops on deadline even when getChildAtIndex raises on every index.
        clock = [200.0]

        class _AlwaysTimeoutContainer(_FakeAtspiNode):
            def __init__(self):
                super().__init__("panel", "Stalled", path="/stalled", states=showing_states, app=app)
                self.childCount = 50
                self.attempts = 0

            def getChildAtIndex(self, _idx):
                self.attempts += 1
                clock[0] += 2.5
                raise RuntimeError("atspi_error: timeout from dbind (1)")

        stalled = _AlwaysTimeoutContainer()
        with mock.patch.object(self.mod, "pyatspi", _RetryPyatspi, create=True), \
             mock.patch.object(self.mod.time, "monotonic", side_effect=lambda: clock[0]):
            walked, truncated = self.mod.tree(stalled)
        self.assertTrue(truncated)
        self.assertEqual(walked, [stalled])
        self.assertLessEqual(stalled.attempts, 3)

    def test_state_post_walk_loops_share_read_deadline(self):
        showing_states = (_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED)
        active_states = (_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED, _FakePyatspi.STATE_ACTIVE)
        clock = [500.0]
        state_reads = [0]

        class _SlowElementNode(_FakeAtspiNode):
            def getRoleName(self):
                # Advance clock during element extraction (post-walk) so the shared budget expires mid-loop.
                if state_reads[0] > 0:
                    clock[0] += 1.5
                return super().getRoleName()

        app = _FakeAtspiApp("slow-app", pid=5555)
        buttons = tuple(
            _SlowElementNode("push button", f"Btn {i}", path=f"/w/b{i}", states=showing_states, app=app)
            for i in range(30)
        )
        frame = _FakeAtspiNode("frame", "Save File", path="/w", states=active_states, children=buttons, app=app)
        app._children = [frame]

        orig_element = self.mod.element

        def _counting_element(node, ref, deadline=None):
            state_reads[0] += 1
            return orig_element(node, ref, deadline=deadline)

        class _SlowDesktopPyatspi(_FakePyatspi):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    return [app]

        with mock.patch.object(self.mod, "pyatspi", _SlowDesktopPyatspi, create=True), \
             mock.patch.object(self.mod, "active_window", return_value="9001"), \
             mock.patch.object(self.mod, "_window_pid", return_value=5555), \
             mock.patch.object(self.mod, "_window_title", return_value="Save File"), \
             mock.patch.object(self.mod, "element", side_effect=_counting_element), \
             mock.patch.object(self.mod.time, "monotonic", side_effect=lambda: clock[0]):
            res = self.mod.main({"kind": "state", "target": "atspi:active"})

        self.assertTrue(res["truncated"])
        self.assertLess(state_reads[0], 10)

    def test_set_value_selection_timeout_returns_unsupported_not_unknown(self):
        active_states = (_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED, _FakePyatspi.STATE_ACTIVE)
        editable_focused = (
            _FakePyatspi.STATE_SHOWING,
            _FakePyatspi.STATE_ENABLED,
            _FakePyatspi.STATE_EDITABLE,
            _FakePyatspi.STATE_FOCUSED,
        )

        class _FlakyText:
            def __init__(self, value, fail_selection=False, fail_readback=False):
                self._value = value
                self.characterCount = len(value)
                self._fail_selection = fail_selection
                self._fail_readback = fail_readback
                self._reads = 0

            def getText(self, start, end):
                self._reads += 1
                if self._fail_readback and self._reads >= 2:
                    raise RuntimeError("atspi_error: timeout from dbind (1)")
                return self._value[start:] if end == -1 else self._value[start:end]

            def getNSelections(self):
                if self._fail_selection:
                    raise RuntimeError("atspi_error: timeout from dbind (1)")
                return 1

            def getSelection(self, _idx):
                return (0, self.characterCount)

        class _TextNode(_FakeAtspiNode):
            def __init__(self, text_obj, **kwargs):
                super().__init__("text", "", **kwargs)
                self._text_obj = text_obj

            def queryText(self):
                return self._text_obj

        def _make_scene(text_obj):
            app = _FakeAtspiApp("linux_gtk_fixtures.py", pid=6666)
            entry = _TextNode(text_obj, path="/fc/name", states=editable_focused, app=app)
            frame = _FakeAtspiNode("file chooser", "Save File", path="/fc", states=active_states, children=(entry,), app=app)
            app._children = [frame]

            class _ScenePyatspi(_FakePyatspi):
                class Registry:
                    @staticmethod
                    def getDesktop(_idx):
                        return [app]

            ref = {"bus": app.bus_name, "window": frame.path, "path": entry.path, "pid": 6666}
            return _ScenePyatspi, ref

        # 1. AT-SPI timeout during whole_selection returns recoverable unsupported (never unknown, never pastes).
        scene_pyatspi, ref = _make_scene(_FlakyText("untitled.txt", fail_selection=True))
        self.mod.outcome = "unsupported"
        with mock.patch.object(self.mod, "pyatspi", scene_pyatspi, create=True), \
             mock.patch.object(self.mod, "active_window", return_value="7001"), \
             mock.patch.object(self.mod, "active_pid", return_value="6666"), \
             mock.patch.object(self.mod, "_window_pid", return_value=6666), \
             mock.patch.object(self.mod, "_window_title", return_value="Save File"), \
             mock.patch.object(self.mod, "screen_locked", return_value=False), \
             mock.patch.object(self.mod, "desktop_key") as key_mock, \
             mock.patch.object(self.mod, "paste_text") as paste_mock, \
             mock.patch.object(self.mod, "begin_input") as begin_mock, \
             mock.patch.object(self.mod.time, "sleep"):
            res = self.mod.main({
                "kind": "apply",
                "target": "atspi:active",
                "ref": ref,
                "value": "target.txt",
                "expected_value": "untitled.txt",
            })
        self.assertEqual(res["status"], "unsupported")
        self.assertIn("could not be selected", res["error"])
        self.assertEqual(self.mod.outcome, "unsupported")
        begin_mock.assert_not_called()
        paste_mock.assert_not_called()
        self.assertGreaterEqual(key_mock.call_count, 2)

        # 2. Screen lock blocks BEFORE selection shortcuts run.
        scene_pyatspi, ref = _make_scene(_FlakyText("untitled.txt"))
        with mock.patch.object(self.mod, "pyatspi", scene_pyatspi, create=True), \
             mock.patch.object(self.mod, "active_window", return_value="7001"), \
             mock.patch.object(self.mod, "active_pid", return_value="6666"), \
             mock.patch.object(self.mod, "_window_pid", return_value=6666), \
             mock.patch.object(self.mod, "_window_title", return_value="Save File"), \
             mock.patch.object(self.mod, "screen_locked", return_value=True), \
             mock.patch.object(self.mod, "desktop_key") as key_mock:
            with self.assertRaisesRegex(RuntimeError, "SCREEN_LOCKED"):
                self.mod.main({
                    "kind": "apply",
                    "target": "atspi:active",
                    "ref": ref,
                    "value": "target.txt",
                    "expected_value": "untitled.txt",
                })
            key_mock.assert_not_called()

        # 3. Failure during paste_text still returns status="unknown" (write safety preserved).
        scene_pyatspi, ref = _make_scene(_FlakyText("untitled.txt"))
        self.mod.outcome = "unsupported"
        with mock.patch.object(self.mod, "pyatspi", scene_pyatspi, create=True), \
             mock.patch.object(self.mod, "active_window", return_value="7001"), \
             mock.patch.object(self.mod, "active_pid", return_value="6666"), \
             mock.patch.object(self.mod, "_window_pid", return_value=6666), \
             mock.patch.object(self.mod, "_window_title", return_value="Save File"), \
             mock.patch.object(self.mod, "screen_locked", return_value=False), \
             mock.patch.object(self.mod, "desktop_key"), \
             mock.patch.object(self.mod, "paste_text", side_effect=RuntimeError("xclip failed")):
            res = self.mod.main({
                "kind": "apply",
                "target": "atspi:active",
                "ref": ref,
                "value": "target.txt",
                "expected_value": "untitled.txt",
            })
        self.assertEqual(res["status"], "unknown")
        self.assertEqual(self.mod.outcome, "unknown")

        # 4. Timeout during post-paste readback returns confirmed with error note instead of raising.
        scene_pyatspi, ref = _make_scene(_FlakyText("untitled.txt", fail_readback=True))
        self.mod.outcome = "unsupported"
        with mock.patch.object(self.mod, "pyatspi", scene_pyatspi, create=True), \
             mock.patch.object(self.mod, "active_window", return_value="7001"), \
             mock.patch.object(self.mod, "active_pid", return_value="6666"), \
             mock.patch.object(self.mod, "_window_pid", return_value=6666), \
             mock.patch.object(self.mod, "_window_title", return_value="Save File"), \
             mock.patch.object(self.mod, "screen_locked", return_value=False), \
             mock.patch.object(self.mod, "desktop_key"), \
             mock.patch.object(self.mod, "paste_text"):
            res = self.mod.main({
                "kind": "apply",
                "target": "atspi:active",
                "ref": ref,
                "value": "target.txt",
                "expected_value": "untitled.txt",
            })
        self.assertEqual(res["status"], "confirmed")
        self.assertIn("could not be verified", res["error"])
        self.assertEqual(self.mod.outcome, "confirmed")

    def test_apps_allowlist_and_chromium_fallback(self):
        for app in ("gnome-calculator", "chromium", "chromium-browser", "google-chrome", "eog", "evince", "gedit", "mousepad", "thunar", "nautilus"):
            self.assertIn(app, self.mod.APPS)

        # When chromium is requested and only chromium-browser is installed, launch falls back to chromium-browser.
        with mock.patch.object(self.mod.shutil, "which", side_effect=lambda exe: "/usr/bin/chromium-browser" if exe == "chromium-browser" else None), \
             mock.patch.object(self.mod, "screen_locked", return_value=False), \
             mock.patch.object(self.mod, "launch") as launch_mock:
            self.mod.native_action("run", ["chromium"])
            launch_mock.assert_called_once_with(["chromium-browser"])

    def test_get_x11_installs_error_handler_and_list_windows_skips_vanished(self):
        fake_lib = mock.MagicMock()
        self.mod._x11_handle = None
        with mock.patch.object(self.mod.ctypes, "CDLL", return_value=fake_lib):
            got = self.mod._get_x11()
        self.assertIs(got, fake_lib)
        fake_lib.XSetErrorHandler.assert_called_once_with(self.mod._x11_error_handler)
        self.assertEqual(self.mod._x11_ignore_error(0, 0), 0)

        # Transient window 1002 disappears between enumeration and per-window inspection.
        with mock.patch.object(self.mod, "active_window", return_value="1001"), \
             mock.patch.object(self.mod, "_enumerate_x11_windows", return_value=[1001, 1002]), \
             mock.patch.object(self.mod, "_window_geometry", side_effect=lambda wid: (0, 0, 500, 400) if wid == 1001 else None), \
             mock.patch.object(self.mod, "_window_exists", side_effect=lambda wid: int(wid) == 1001), \
             mock.patch.object(self.mod, "_window_is_shell", return_value=False), \
             mock.patch.object(self.mod, "_window_pid", return_value=200), \
             mock.patch.object(self.mod, "_window_title", return_value="Surviving Window"), \
             mock.patch.object(self.mod, "_window_wm_class", return_value=("gedit", "Gedit")), \
             mock.patch.object(self.mod, "_atspi_app_names", return_value={200: "gedit"}), \
             mock.patch.object(self.mod, "_window_is_hidden", return_value=False):
            listed = self.mod.list_x11_windows()
            self.assertEqual([w["window_id"] for w in listed], [1001])

        # window-pid native action returns pid for live window, empty for vanished, raises on invalid id.
        with mock.patch.object(self.mod, "_window_exists", side_effect=lambda wid: str(wid) == "1001"), \
             mock.patch.object(self.mod, "_window_pid", return_value=200):
            self.assertEqual(self.mod.native_action("window-pid", ["1001"]), b"200")
            self.assertEqual(self.mod.native_action("window-pid", ["9999"]), b"")
            with self.assertRaisesRegex(ValueError, "invalid window_id"):
                self.mod.native_action("window-pid", ["not-a-num"])

    def test_focus_x11_window_fails_closed_when_owner_pid_unverifiable(self):
        with mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "_window_pid", return_value=0):
            with self.assertRaisesRegex(ValueError, "cannot verify owner pid"):
                self.mod.focus_x11_window("1001", "200")

    def test_atspi_app_names_tolerates_broken_app(self):
        class BrokenApp:
            def get_process_id(self):
                raise RuntimeError("dbind vanished")
        class GoodApp:
            name = "gedit"
            def get_process_id(self):
                return 321
        class _DesktopPyatspi(_FakePyatspi):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    return [BrokenApp(), GoodApp()]
        with mock.patch.object(self.mod, "pyatspi", _DesktopPyatspi, create=True):
            self.assertEqual(self.mod._atspi_app_names(), {321: "gedit"})

    def test_child_label_tolerates_vanished_child_and_honors_deadline(self):
        class BrokenChild:
            def getRoleName(self):
                raise RuntimeError("vanished")
        class LabelChild:
            name = "Save As"
            def getRoleName(self):
                return "label"
        class ParentNode:
            def __init__(self, children):
                self._children = children
                self.childCount = len(children)
            def getChildAtIndex(self, idx):
                return self._children[idx]
        # Tolerates broken first child and finds second label child.
        node = ParentNode([BrokenChild(), LabelChild()])
        self.assertEqual(self.mod.child_label(node, deadline=self.mod.time.monotonic() + 5.0), "Save As")
        # Already-expired deadline stops immediately without reading children.
        self.assertEqual(self.mod.child_label(node, deadline=self.mod.time.monotonic() - 1.0), "")

    def test_explicit_pid_state_resolves_x11_window_and_fails_closed_when_missing(self):
        class _EmptyDesktopPyatspi(_FakePyatspi):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    return []
        # Missing PID must raise COMPUTER_WINDOW_NOT_FOUND (never generic message).
        with mock.patch.object(self.mod, "pyatspi", _EmptyDesktopPyatspi, create=True), \
             mock.patch.object(self.mod, "active_window", return_value="9001"), \
             mock.patch.object(self.mod, "_window_pid", return_value=111), \
             mock.patch.object(self.mod, "_enumerate_x11_windows", return_value=[9001]), \
             mock.patch.object(self.mod.subprocess, "run", return_value=mock.MagicMock(stdout="")):
            with self.assertRaisesRegex(RuntimeError, "COMPUTER_WINDOW_NOT_FOUND"):
                self.mod.main({"kind": "state", "target": "atspi:999"})

    def test_internal_frame_expired_deadline_sets_truncated_not_loading(self):
        clock = [100.0]
        app = _FakeAtspiApp("firefox", pid=555)
        class _SlowIFrame(_FakeAtspiNode):
            def getChildAtIndex(self, idx):
                clock[0] += 10.0
                return super().getChildAtIndex(idx)
        slow_child = _FakeAtspiNode("panel", "", path="/frame/if/p", states=(_FakePyatspi.STATE_SHOWING,), app=app)
        iframe = _SlowIFrame("internal frame", "", path="/frame/if", states=(_FakePyatspi.STATE_SHOWING,), children=(slow_child,), app=app)
        frame = _FakeAtspiNode(
            "frame",
            "Browser",
            path="/frame",
            states=(_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED, _FakePyatspi.STATE_ACTIVE),
            children=(iframe,),
            app=app,
        )
        iframe.parent = frame
        app._children = [frame]
        class _IFramePyatspi(_FakePyatspi):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    return [app]
        with mock.patch.object(self.mod, "pyatspi", _IFramePyatspi, create=True), \
             mock.patch.object(self.mod, "active_window", return_value="777"), \
             mock.patch.object(self.mod, "_window_pid", return_value=555), \
             mock.patch.object(self.mod, "tree", return_value=([frame, iframe], False)), \
             mock.patch.object(self.mod, "accessibility_is_off", return_value=False), \
             mock.patch.object(self.mod.time, "monotonic", side_effect=lambda: clock[0]):
            reply = self.mod.main({"kind": "state", "target": "atspi:555"})
        self.assertFalse(reply["loading"])
        self.assertTrue(reply["truncated"])
        self.assertEqual(reply["window_id"], "777")
        self.assertTrue(reply["active"])

    def test_targeted_state_without_atspi_falls_back_to_verified_x11_window(self):
        class _EmptyDesktopPyatspi(_FakePyatspi):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    return []

        with mock.patch.object(self.mod, "pyatspi", _EmptyDesktopPyatspi, create=True), \
             mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "_window_pid", return_value=9001), \
             mock.patch.object(self.mod, "_window_title", return_value="Example - Google Chrome"), \
             mock.patch.object(self.mod, "_window_wm_class", return_value=("google-chrome", "Google-chrome")), \
             mock.patch.object(self.mod, "active_window", return_value="1001"), \
             mock.patch.object(self.mod, "accessibility_is_off", return_value=True):
            reply = self.mod.main({"kind": "state", "target": "atspi:9001", "window_id": "4200"})
        self.assertEqual(reply["window"], "Example - Google Chrome")
        self.assertEqual(reply["app"], "Google-chrome")
        self.assertEqual(reply["pid"], 9001)
        self.assertEqual(reply["window_id"], "4200")
        self.assertEqual(reply["elements"], [])
        self.assertTrue(reply["accessibility_off"])
        self.assertFalse(reply["active"])

        # window_id-only targeted read (target="atspi:active", window_id="4200") on
        # a non-AT-SPI X11 window also uses _x11_state_fallback with active=False.
        with mock.patch.object(self.mod, "pyatspi", _EmptyDesktopPyatspi, create=True), \
             mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "_window_pid", return_value=9001), \
             mock.patch.object(self.mod, "_window_title", return_value="Example - Google Chrome"), \
             mock.patch.object(self.mod, "_window_wm_class", return_value=("google-chrome", "Google-chrome")), \
             mock.patch.object(self.mod, "active_window", return_value="1001"), \
             mock.patch.object(self.mod, "accessibility_is_off", return_value=True):
            reply_wid_only = self.mod.main({"kind": "state", "target": "atspi:active", "window_id": "4200"})
        self.assertEqual(reply_wid_only["window"], "Example - Google Chrome")
        self.assertEqual(reply_wid_only["app"], "Google-chrome")
        self.assertEqual(reply_wid_only["pid"], 9001)
        self.assertEqual(reply_wid_only["window_id"], "4200")
        self.assertFalse(reply_wid_only["active"])

        # window_id-only targeted read on an AT-SPI background window reports active=False.
        bg_app = _FakeAtspiApp(200, "gedit")
        bg_btn = _FakeAtspiNode("push button", "Save", path="/frame/btn", states=(_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED), app=bg_app)
        bg_frame = _FakeAtspiNode("frame", "Background Doc", path="/frame", states=(_FakePyatspi.STATE_SHOWING, _FakePyatspi.STATE_ENABLED), children=(bg_btn,), app=bg_app)
        bg_btn.parent = bg_frame
        bg_app._children = [bg_frame]
        class _BgDesktopPyatspi(_FakePyatspi):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    return [bg_app]
        with mock.patch.object(self.mod, "pyatspi", _BgDesktopPyatspi, create=True), \
             mock.patch.object(self.mod, "_window_exists", return_value=True), \
             mock.patch.object(self.mod, "_window_pid", return_value=200), \
             mock.patch.object(self.mod, "_window_title", return_value="Background Doc"), \
             mock.patch.object(self.mod, "active_window", return_value="1001"), \
             mock.patch.object(self.mod, "tree", return_value=([bg_frame, bg_btn], False)), \
             mock.patch.object(self.mod, "accessibility_is_off", return_value=False):
            reply_atspi_bg = self.mod.main({"kind": "state", "target": "atspi:active", "window_id": "4200"})
        self.assertEqual(reply_atspi_bg["window"], "Background Doc")
        self.assertEqual(reply_atspi_bg["window_id"], "4200")
        self.assertFalse(reply_atspi_bg["active"])

        # Missing both AT-SPI and X11 windows still fails closed with COMPUTER_WINDOW_NOT_FOUND.
        with mock.patch.object(self.mod, "pyatspi", _EmptyDesktopPyatspi, create=True), \
             mock.patch.object(self.mod, "active_window", return_value="1001"), \
             mock.patch.object(self.mod, "_window_pid", return_value=111), \
             mock.patch.object(self.mod, "_enumerate_x11_windows", return_value=[]), \
             mock.patch.object(self.mod.subprocess, "run", return_value=mock.Mock(returncode=1, stdout="")):
            with self.assertRaises(RuntimeError) as ctx:
                self.mod.main({"kind": "state", "target": "atspi:9999"})
        self.assertIn("COMPUTER_WINDOW_NOT_FOUND", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
