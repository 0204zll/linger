"""Independent black-box Tier 1 UI fixtures for macOS, Windows, and Linux."""

import argparse
import contextlib
import hashlib
import http.server
import json
import os
from pathlib import Path
import random
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

ROOT = Path(__file__).resolve().parent
CASES = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))


class ReusableThreadingHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def dataset(task):
    rng = random.Random(CASES[task]["seed"])
    code = "%06X" % rng.randrange(1 << 24)
    count = {"long-chain": 4, "long-review": 6}.get(task, 1)
    refs = ["%05X" % rng.randrange(1 << 20) for _ in range(count)]
    routes = [rng.choice(["North", "South", "West"]) for _ in refs]
    return code, refs, routes


def announce(out, data, task):
    data.update(task=task, fixture_pid=os.getpid(), ready_ns=time.time_ns())
    (out / "fixture-ready.json").write_text(json.dumps(data) + "\n", encoding="utf-8")
    print(json.dumps(data), flush=True)


def web_fixture(task, out, stop, port_override=None):
    case = CASES[task]
    code, refs, routes = dataset(task)
    root = "/" + case["target"]
    counters = {"page": 0, "saves": 0}
    lock = threading.RLock()

    def log(kind, **fields):
        with lock, (out / "fixture-events.jsonl").open("a", encoding="utf-8") as handle:
            print(json.dumps(dict(ns=time.time_ns(), event=kind, **fields)), file=handle, flush=True)

    class Page(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, body, status=200):
            buf = ("<!doctype html><meta charset=\"utf-8\">" + body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(buf)))
            self.end_headers()
            with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(buf)

        def step(self):
            idx = counters["page"]
            if idx == len(refs):
                self.reply("<h1>Saved " + code + "</h1>")
                return
            route = task == "long-review"
            track = (
                "<script>addEventListener(\"input\",e=>navigator.sendBeacon(\"/input\","
                "JSON.stringify({stage:" + str(idx + 1) + ",name:e.target.name,value:e.target.value})))</script>"
            )
            select = (
                "<label>Route<select name=\"route\"><option></option>"
                "<option>North</option><option>South</option><option>West</option></select></label>"
            )
            self.reply(
                track
                + "<h1>Stage " + str(idx + 1) + "</h1><p>Reference " + refs[idx] + "</p>"
                + ("<p>Required route " + routes[idx] + "</p>" if route else "")
                + "<form method=\"post\" action=\"/step\"><label>Reference<input name=\"ref\"></label>"
                + (select if route else "")
                + "<button>Confirm</button></form>"
            )

        def do_GET(self):
            url = urllib.parse.urlsplit(self.path)
            if url.path == "/favicon.ico":
                return self.reply("", 404)
            with lock:
                log("GET", path=self.path)
                if task == "short-lookup" and url.path == root:
                    return self.reply("<h1>Order status</h1><p>Delivery reference " + code + "</p>")
                if task == "search":
                    if url.path == root:
                        return self.reply(
                            "<p>Find item " + refs[0] + "</p>"
                            "<form action=\"/results\"><label>Item<input name=\"q\"></label>"
                            "<button>Search</button></form>"
                        )
                    if url.path == "/results":
                        if urllib.parse.parse_qs(url.query).get("q") == [refs[0]]:
                            return self.reply(
                                "<a href=\"/archive\">Archived " + refs[0] + "</a> "
                                "<a href=\"/active\">Active " + refs[0] + "</a>"
                            )
                        return self.reply("No matches")
                    if url.path == "/active":
                        return self.reply("<h1>Active item</h1><p>Tracking code " + code + "</p>")
                    if url.path == "/archive":
                        return self.reply("<h1>Archived item</h1>")
                if task == "delayed":
                    if url.path == root:
                        return self.reply("<form method=\"post\" action=\"/save\"><button>Save</button></form>")
                    if url.path == "/status":
                        return self.reply("Saved " + code if counters["saves"] == 1 else "Error")
                if task in ("long-chain", "long-review", "form"):
                    if url.path == root:
                        return self.reply("<a href=\"/step\">Continue</a>")
                    if url.path == "/step":
                        return self.step()
                return self.reply("Unknown fixture path", 404)

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode("utf-8")
            with lock:
                if self.path == "/input":
                    try:
                        value = json.loads(raw)
                    except ValueError:
                        value = {}
                    log("input", **{k: value[k] for k in ("stage", "name", "value") if k in value})
                    return self.reply("")
                if self.path == "/save" and task == "delayed":
                    counters["saves"] += 1
                    log("save", count=counters["saves"])
                    return self.reply("<p>Saving</p><script>setTimeout(()=>location.replace(\"/status\"),550)</script>")
                if self.path == "/step" and task in ("long-chain", "long-review", "form"):
                    idx = counters["page"]
                    values = urllib.parse.parse_qs(raw)
                    ok = (
                        idx < len(refs)
                        and values.get("ref") == [refs[idx]]
                        and (task != "long-review" or values.get("route") == [routes[idx]])
                    )
                    log("submit", stage=idx + 1, correct=ok, values=values)
                    if not ok:
                        return self.reply("Incorrect submission", 422)
                    counters["page"] += 1
                    return self.step()
                log("unknown_post", path=self.path)
                return self.reply("Unknown fixture path", 404)

    bind_port = case["port"] if port_override is None else port_override
    with ReusableThreadingHTTPServer(("127.0.0.1", bind_port), Page) as server:
        actual_port = server.server_port
        actual_url = f"http://127.0.0.1:{actual_port}{root}"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        announce(out, dict(ready=True, port=actual_port, url=actual_url, title=None), task)
        stop.wait()
        server.shutdown()
        thread.join()


def ensure_macos_app(app_dir=None):
    base = Path(app_dir) if app_dir else Path(tempfile.gettempdir()) / "linger-ui-benchmark-app"
    app = base / "Linger UI Benchmark.app"
    executable = app / "Contents/MacOS/Linger UI Benchmark"
    stamp_file = app / "Contents/Resources/source.sha256"
    source_hash = hashlib.sha256(
        (ROOT / "panel.swift").read_bytes() + (ROOT / "Info.plist").read_bytes()
    ).hexdigest()
    if executable.is_file() and stamp_file.is_file() and stamp_file.read_text(encoding="utf-8").strip() == source_hash:
        return app, executable
    (app / "Contents/MacOS").mkdir(parents=True, exist_ok=True)
    (app / "Contents/Resources").mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / "Info.plist", app / "Contents/Info.plist")
    subprocess.run(
        ["swiftc", str(ROOT / "panel.swift"), "-o", str(executable)],
        check=True,
    )
    lsregister = Path("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister")
    if lsregister.is_file():
        subprocess.run([str(lsregister), "-f", str(app)], check=False)
    stamp_file.write_text(source_hash + "\n", encoding="utf-8")
    return app, executable


def macos_desktop_fixture(task, out, stop, mac_app_dir=None):
    app, executable = ensure_macos_app(mac_app_dir)
    proc = subprocess.Popen(
        [str(executable), task, dataset(task)[0], str(out / "fixture-events.jsonl")],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        line = proc.stdout.readline().strip()
        if not line:
            raise RuntimeError("macOS native fixture failed to display its window")
        announce(
            out,
            dict(ready=True, pid=proc.pid, window_id=int(line), app_path=str(app), title=CASES[task]["target"]),
            task,
        )
        stop.wait()
    finally:
        proc.terminate()
        with contextlib.suppress(subprocess.TimeoutExpired):
            proc.wait(timeout=10)


def windows_desktop_fixture(task, out, stop):
    script = ROOT / "win_fixture.ps1"
    stop_flag = out / ".fixture-stop"
    cmd = [
        "powershell.exe",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        str(script),
        "-Task",
        task,
        "-Code",
        dataset(task)[0],
        "-OutDir",
        str(out),
        "-StopFile",
        str(stop_flag),
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        ready_line = proc.stdout.readline().strip()
        if not ready_line:
            err_text = proc.stderr.read().strip() if proc.stderr else ""
            raise RuntimeError(f"Windows native fixture failed to display its window: {err_text}")
        ready = json.loads(ready_line)
        print(json.dumps(ready), flush=True)
        stop.wait()
    finally:
        with contextlib.suppress(OSError):
            stop_flag.write_text("stop\n", encoding="utf-8")
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.terminate()
            with contextlib.suppress(subprocess.TimeoutExpired):
                proc.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task", choices=CASES)
    parser.add_argument("out", type=Path)
    parser.add_argument("--stay", action="store_true")
    parser.add_argument("--port", type=int, default=None, help="Override web loopback port (0 for ephemeral)")
    parser.add_argument("--mac-app-dir", type=Path, default=None, help="Directory holding Linger UI Benchmark.app")
    args = parser.parse_args()

    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    if (out / "fixture-events.jsonl").exists() or (out / "fixture-ready.json").exists():
        raise SystemExit("A fixture already owns this trial directory")
    (out / "fixture-events.jsonl").touch(exist_ok=False)

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    if not args.stay:
        def watch():
            with contextlib.suppress(OSError):
                sys.stdin.buffer.read(1)
            stop.set()

        threading.Thread(target=watch, daemon=True).start()

    if CASES[args.task]["port"] is not None:
        web_fixture(args.task, out, stop, port_override=args.port)
        return
    if sys.platform.startswith("linux"):
        from gtk_fixture import run

        run(args.task, out, stop)
    elif sys.platform == "win32":
        windows_desktop_fixture(args.task, out, stop)
    elif sys.platform == "darwin":
        macos_desktop_fixture(args.task, out, stop, mac_app_dir=args.mac_app_dir)
    else:
        raise SystemExit(f"Unsupported platform for native fixture: {sys.platform}")


if __name__ == "__main__":
    main()
