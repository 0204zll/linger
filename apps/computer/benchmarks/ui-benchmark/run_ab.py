#!/usr/bin/env python3
"""Head-to-head Linger vs Stock Codex AB benchmark runner for Tier 1, Tier 2, and Tier 3."""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

BENCH_ROOT = Path(__file__).resolve().parent
REPO_ROOT = BENCH_ROOT.parents[3] if len(BENCH_ROOT.parents) > 3 else BENCH_ROOT
TIER1_DIR = BENCH_ROOT / "tier1"
TIER2_DIR = BENCH_ROOT / "tier2"
TIER3_DIR = BENCH_ROOT / "tier3"

if str(TIER1_DIR) not in sys.path:
    sys.path.insert(0, str(TIER1_DIR))
if str(TIER2_DIR) not in sys.path:
    sys.path.insert(0, str(TIER2_DIR))


def default_codex_bin():
    env_bin = os.environ.get("LINGER_BENCH_CODEX_BIN")
    if env_bin and Path(env_bin).is_file():
        return env_bin
    if sys.platform == "darwin":
        app_cli = Path("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")
        if app_cli.is_file():
            return str(app_cli)
    if sys.platform == "win32":
        for cand in [
            Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "codex-cli" / "codex.exe",
        ]:
            if cand.is_file():
                return str(cand)
        codex_root = Path(os.environ.get("LOCALAPPDATA", "")) / "OpenAI" / "Codex" / "bin"
        if codex_root.is_dir():
            for exe in sorted(codex_root.glob("*/codex.exe"), reverse=True):
                return str(exe)
    found = shutil.which("codex")
    if not found:
        raise RuntimeError("codex CLI not found; set LINGER_BENCH_CODEX_BIN")
    return found


def default_cua_path():
    env_cua = os.environ.get("LINGER_COMPUTER_CUA_PATH")
    if env_cua and Path(env_cua).is_file():
        return env_cua
    if sys.platform == "darwin":
        cand = Path("/Applications/Linger.app/Contents/Resources/cli/computer-tools/cua/cua-driver")
        if cand.is_file():
            return str(cand)
    if sys.platform == "win32":
        cand = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Linger" / "resources" / "cli" / "computer-tools" / "cua" / "cua-driver.exe"
        if cand.is_file():
            return str(cand)
    return ""


def default_playwright_entry():
    env_pw = os.environ.get("LINGER_PLAYWRIGHT_COMPAT_ENTRY")
    if env_pw and Path(env_pw).is_file():
        return env_pw
    cand = REPO_ROOT / "apps" / "computer" / "node_modules" / "@playwright" / "mcp" / "cli.js"
    if cand.is_file():
        return str(cand)
    if sys.platform == "win32":
        win_cand = (
            Path(os.environ.get("LOCALAPPDATA", ""))
            / "Programs"
            / "Linger"
            / "resources"
            / "cli"
            / "computer-tools"
            / "node_modules"
            / "@playwright"
            / "mcp"
            / "cli.js"
        )
        if win_cand.is_file():
            return str(win_cand)
    raise RuntimeError("Playwright MCP entry not found; set LINGER_PLAYWRIGHT_COMPAT_ENTRY")


def stop_process_tree(proc: subprocess.Popen | None):
    """Stop a subprocess cleanly, using taskkill /T /F on Windows to avoid leaked child trees."""
    if proc is None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=5)
    except Exception:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            proc.wait(timeout=3)
        except Exception:
            pass


def detect_windows_browser(prefer: str = "auto") -> tuple[str, str]:
    """Return (browser_name, executable_path) for Windows Chrome/Edge auto-selection."""
    env_browser = os.environ.get("LINGER_UI_BROWSER_CHROME", "").strip()
    if env_browser and Path(env_browser).is_file():
        name = "chrome" if "chrome" in Path(env_browser).name.lower() else "edge"
        if prefer == "auto" or prefer == name:
            return name, env_browser

    local = Path(os.environ.get("LOCALAPPDATA", ""))
    chrome_cands = [
        Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
        local / "Google" / "Chrome" / "Application" / "chrome.exe",
    ]
    edge_cands = [
        Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
        Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
    ]
    chrome_path = next((str(p) for p in chrome_cands if p.is_file()), "")
    edge_path = next((str(p) for p in edge_cands if p.is_file()), "")

    if prefer == "chrome":
        if not chrome_path:
            raise RuntimeError("Windows Chrome requested (--win-browser chrome) but chrome.exe was not found")
        return "chrome", chrome_path
    if prefer == "edge":
        if not edge_path:
            raise RuntimeError("Windows Edge requested (--win-browser edge) but msedge.exe was not found")
        return "edge", edge_path
    if chrome_path:
        return "chrome", chrome_path
    if edge_path:
        return "edge", edge_path
    return "", ""


def windows_codex_capabilities(codex_home: Path) -> dict[str, object]:
    """Detect native @oai/sky and browser extension availability for Stock Codex on Windows."""
    cua_base = Path(os.environ.get("LOCALAPPDATA", "")) / "OpenAI" / "Codex" / "runtimes" / "cua_node"
    node_repl = ""
    has_sky = False
    if cua_base.is_dir():
        for exe in sorted(cua_base.glob("*/bin/node_repl.exe"), reverse=True):
            node_repl = str(exe)
            if (exe.parent / "node_modules" / "@oai" / "sky").is_dir():
                has_sky = True
            break

    browser_service = ""
    for cand in [
        *sorted((codex_home / "plugins" / "cache" / "openai-bundled" / "browser").glob("*/scripts/browser-service.mjs"), reverse=True),
        codex_home / ".tmp" / "bundled-marketplaces" / "openai-bundled" / "plugins" / "browser" / "scripts" / "browser-service.mjs",
    ]:
        if cand.is_file():
            browser_service = str(cand)
            break

    chrome_user_data = Path(os.environ.get("LOCALAPPDATA", "")) / "Google" / "Chrome" / "User Data"
    has_chrome_profile = chrome_user_data.is_dir()
    return {
        "node_repl": node_repl,
        "has_sky": has_sky,
        "browser_service": browser_service,
        "has_chrome_profile": has_chrome_profile,
    }


def stock_codex_dev_instructions(
    base_instr: str,
    *,
    win_browser_mode: str = "auto",
    codex_home: Path | None = None,
) -> str:
    """Build platform-appropriate Stock Codex developer instructions."""
    if sys.platform == "darwin":
        return (
            "Use your built-in computer-use / browser automation tool (cua_repl) on the visible test interface. "
            "For web URLs open a browser tab in your available browser (Chrome or in-app browser). "
            "For native desktop windows, locate the named app/window via your desktop UI tools. "
            + base_instr
        )
    if sys.platform == "win32":
        home = codex_home or Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex"))
        caps = windows_codex_capabilities(home)
        parts = []
        if caps["has_sky"]:
            parts.append(
                "For native Windows desktop windows, use your built-in Windows Computer Use runtime (@oai/sky) "
                "inside mcp__node_repl__js:\n"
                "  if (!globalThis.sky) { const { sky } = await import('@oai/sky'); globalThis.sky = sky; }\n"
                "Call await sky.list_windows() to find the target window object (pass that window object to "
                "sky.get_window_state({ window }), sky.click({ window, ... }), sky.set_value({ window, ... }), "
                "sky.type_text({ window, text }), sky.press_key({ window, key }), sky.scroll({ window, ... })). "
                "Use nodeRepl.write(...) to print results."
            )
        browser_name, _ = detect_windows_browser(win_browser_mode)
        if browser_name:
            parts.append(
                f"For web URLs (http://, https://, file://), use your attached playwright MCP browser tools "
                f"(backed by {browser_name}) to navigate, snapshot, click, fill, and read the visible page."
            )
        parts.append(base_instr)
        return "\n\n".join(parts)
    return (
        "Use your attached playwright MCP browser tools for web URLs, or your built-in desktop UI tools "
        "on the visible test interface. "
        + base_instr
    )


def default_node_bin():
    env_node = os.environ.get("LINGER_NODE") or os.environ.get("LINGER_PLAYWRIGHT_COMPAT_NODE")
    if env_node and Path(env_node).is_file():
        return env_node
    if sys.platform == "win32":
        cand = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Linger" / "resources" / "runtime" / "bin" / "node.exe"
        if cand.is_file():
            return str(cand)
    found = shutil.which("node")
    if not found:
        raise RuntimeError("node not found; set LINGER_NODE")
    return found


def build_host_binary(out_path: Path):
    if out_path.is_file():
        return out_path
    out_path.parent.mkdir(parents=True, exist_ok=True)
    daemon_dir = REPO_ROOT / "apps" / "computer" / "local-daemon"
    subprocess.run(
        ["go", "test", "-c", "./internal/linger/localtools", "-o", str(out_path)],
        cwd=str(daemon_dir),
        check=True,
    )
    return out_path


class LingerHost:
    """Manages one fresh Linger unified ui_exec/ui_reset MCP host per trial."""

    def __init__(self, host_bin: Path, host_dir: Path, work_dir: Path, op_id: str, cua_path: str):
        self.host_bin = host_bin
        self.host_dir = host_dir
        self.work_dir = work_dir
        self.op_id = op_id
        self.cua_path = cua_path
        self.proc = None
        self.info = None

    def start(self):
        self.host_dir.mkdir(parents=True, exist_ok=True)
        env = dict(os.environ)
        env.update(
            {
                "LINGER_BENCH_HOST_DIR": str(self.host_dir),
                "LINGER_BENCH_WORKDIR": str(self.work_dir),
                "LINGER_BENCH_OP_ID": self.op_id,
                "LINGER_NODE": default_node_bin(),
                "LINGER_PLAYWRIGHT_COMPAT_NODE": default_node_bin(),
                "LINGER_PLAYWRIGHT_COMPAT_ENTRY": default_playwright_entry(),
            }
        )
        if self.cua_path:
            env["LINGER_COMPUTER_CUA_PATH"] = self.cua_path
        log_path = self.host_dir / "host.log"
        self._log = log_path.open("w", encoding="utf-8")
        self.proc = subprocess.Popen(
            [str(self.host_bin), "-test.v", "-test.count=1", "-test.run", "^TestUIBenchmarkHost$", "-test.timeout", "10m"],
            env=env,
            stdout=self._log,
            stderr=subprocess.STDOUT,
        )
        endpoint_path = self.host_dir / "endpoint.json"
        deadline = time.monotonic() + 45.0
        while time.monotonic() < deadline:
            if endpoint_path.is_file():
                self.info = json.loads(endpoint_path.read_text(encoding="utf-8"))
                return self.info
            if self.proc.poll() is not None:
                raise RuntimeError(f"Linger host exited early ({self.proc.returncode}): {log_path.read_text(encoding='utf-8')[-600:]}")
            time.sleep(0.1)
        raise TimeoutError(f"Linger host timed out waiting for endpoint.json: {log_path}")

    def stop(self):
        if self.proc is None:
            return
        try:
            (self.host_dir / "stop").write_text("stop\n", encoding="utf-8")
            self.proc.wait(timeout=15)
        except Exception:
            stop_process_tree(self.proc)
        finally:
            self._log.close()


def run_codex_turn(
    arm: str,
    codex_bin: str,
    cwd: Path,
    prompt: str,
    developer_instructions: str,
    model: str,
    provider: str,
    effort: str,
    timeout_s: float,
    linger_endpoint: str | None = None,
    win_browser_mode: str = "auto",
):
    """Execute one fresh Codex app-server turn for either Linger or Stock Codex."""
    codex_home = Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex"))
    if arm == "linger":
        args = [codex_bin]
        if linger_endpoint:
            args += [
                "-c",
                f"mcp_servers.computer.url={json.dumps(linger_endpoint)}",
                "-c",
                'mcp_servers.computer.default_tools_approval_mode="approve"',
            ]
        for opt in [
            "tool_output_token_limit=12000",
            "features.memories=false",
            "features.memory_tool=false",
            "features.apps=false",
            "features.image_generation=false",
            "project_root_markers=[]",
            "skills.bundled.enabled=false",
            "features.multi_agent=false",
            "features.multi_agent_v2=false",
            "agents.enabled=false",
        ]:
            args += ["-c", opt]
        args += [
            "app-server",
            "--disable",
            "plugins",
            "--disable",
            "goals",
            "--listen",
            "stdio://",
        ]
        thread_config = {"model_reasoning_effort": effort}
        if not sys.platform.startswith("linux") and linger_endpoint:
            thread_config["mcp_servers"] = {
                "computer": {
                    "url": linger_endpoint,
                    "default_tools_approval_mode": "approve",
                }
            }
        approval_policy = "on-request"
    else:
        extra_mcp = None
        pre_args = [codex_bin, "-c", "features.code_mode_host=true"]
        for opt in [
            "features.memories=false",
            "features.memory_tool=false",
            "features.image_generation=false",
            "project_root_markers=[]",
            "features.multi_agent=false",
            "features.multi_agent_v2=false",
            "agents.enabled=false",
        ]:
            pre_args += ["-c", opt]
        if sys.platform.startswith("linux"):
            # Official Codex Desktop / Sky CUA is not shipped for Linux; when the bundled
            # unified-computer-use plugin is absent, attach Playwright MCP so Stock Codex can
            # still run live browser benchmarks head-to-head against Linger on Linux.
            has_bundled = (codex_home / "plugins" / "cache" / "openai-bundled" / "unified-computer-use").is_dir()
            if not has_bundled:
                pw_args = [default_playwright_entry(), "--isolated", "--no-sandbox"]
                chrome_override = os.environ.get("LINGER_UI_BROWSER_CHROME", "").strip()
                if chrome_override and Path(chrome_override).is_file():
                    pw_args += ["--executable-path", chrome_override]
                extra_mcp = {
                    "playwright": {
                        "command": default_node_bin(),
                        "args": pw_args,
                        "default_tools_approval_mode": "approve",
                    }
                }
        elif sys.platform == "win32":
            # Windows Codex Desktop's in-app browser (iab) depends on the Electron GUI's
            # private pipe and Chrome extension requires Chrome. Attach Playwright MCP backed
            # by the selected Windows browser (Edge or Chrome) alongside native node_repl/@oai/sky
            # so Stock Codex can run both Web and native Windows desktop benchmarks head-to-head.
            _, browser_exe = detect_windows_browser(win_browser_mode)
            if browser_exe:
                pw_args = [default_playwright_entry(), "--isolated", "--no-sandbox", "--executable-path", browser_exe]
                extra_mcp = {
                    "playwright": {
                        "command": default_node_bin(),
                        "args": pw_args,
                        "default_tools_approval_mode": "approve",
                    }
                }
        if extra_mcp and "playwright" in extra_mcp:
            pre_args += [
                "-c",
                f"mcp_servers.playwright.command={json.dumps(extra_mcp['playwright']['command'])}",
                "-c",
                f"mcp_servers.playwright.args={json.dumps(extra_mcp['playwright']['args'])}",
                "-c",
                'mcp_servers.playwright.default_tools_approval_mode="approve"',
            ]
        args = pre_args + ["app-server", "--listen", "stdio://"]
        if sys.platform == "darwin":
            args += [
                "--plugin-mcp-launch-cwd",
                "unified-computer-use@openai-bundled",
                "cua_repl",
                str(codex_home),
                "--mcp-launch-cwd",
                "node_repl",
                "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl",
                str(codex_home),
            ]
        elif sys.platform == "win32":
            caps = windows_codex_capabilities(codex_home)
            node_repl = str(caps["node_repl"])
            args += [
                "--plugin-mcp-launch-cwd",
                "unified-computer-use@openai-bundled",
                "cua_repl",
                str(codex_home),
            ]
            if node_repl:
                args += ["--mcp-launch-cwd", "node_repl", node_repl, str(codex_home)]
        thread_config = {"model_reasoning_effort": effort}
        if extra_mcp:
            thread_config["mcp_servers"] = extra_mcp
        approval_policy = "never"

    codex_env = os.environ.copy()
    if sys.platform.startswith("linux"):
        # Minimal Xvfb dbus sessions lack org.freedesktop.secrets; letting codex
        # inherit DBUS_SESSION_BUS_ADDRESS can stall thread/start on keyring probing,
        # while LingerHost and GTK fixtures keep it in their own processes for AT-SPI.
        codex_env.pop("DBUS_SESSION_BUS_ADDRESS", None)

    proc = subprocess.Popen(
        args,
        cwd=str(cwd),
        env=codex_env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    q: queue.Queue = queue.Queue()

    def reader():
        assert proc.stdout is not None
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                q.put(json.loads(line))
            except ValueError:
                pass
        q.put(None)

    threading.Thread(target=reader, daemon=True).start()
    seq = 0

    def send(obj):
        assert proc.stdin is not None
        proc.stdin.write(json.dumps(obj) + "\n")
        proc.stdin.flush()

    def req(method, params):
        nonlocal seq
        seq += 1
        send({"id": seq, "method": method, "params": params})
        return seq

    activity = []
    inflight: dict[str, dict] = {}
    messages: list[str] = []
    errors: list[dict] = []
    session_id = ""
    actual_model = model
    cli_version = ""
    turn_status = "failed"
    failure = None

    dispatch_wall_ns = None
    dispatch_mono = None
    answer_wall_ns = None
    answer_mono = None

    def next_msg(deadline):
        rem = deadline - time.monotonic()
        if rem <= 0:
            raise TimeoutError("turn timed out")
        try:
            item = q.get(timeout=rem)
        except queue.Empty as exc:
            raise TimeoutError("turn timed out") from exc
        if item is None:
            raise RuntimeError("codex app-server exited unexpectedly")
        return item

    def handle_server_event(d):
        method = d.get("method", "")
        params = d.get("params", {}) or {}
        now_ns = time.time_ns()
        if "id" in d and method:
            if method == "mcpServer/elicitation/request":
                send({"id": d["id"], "result": {"action": "accept", "content": None, "_meta": None}})
            elif "approval" in method.lower():
                send({"id": d["id"], "result": {"decision": "approved"}})
            else:
                send({"id": d["id"], "error": {"code": -32601, "message": "Unsupported server request"}})
        if method == "error":
            errors.append(params)
        elif method == "item/started":
            item = params.get("item", {}) or {}
            typ = item.get("type", "")
            iid = item.get("id") or f"call-{len(activity)+1}"
            if typ not in ("reasoning", "userMessage", "plan", "agentMessage"):
                rec = {
                    "call_id": iid,
                    "type": typ,
                    "tool": item.get("tool") or item.get("name") or typ,
                    "server": item.get("server") or item.get("namespace") or "",
                    "started_ns": now_ns,
                }
                _attach_item_evidence(rec, item)
                inflight[iid] = rec
        elif method == "item/completed":
            item = params.get("item", {}) or {}
            typ = item.get("type", "")
            iid = item.get("id") or ""
            if typ == "agentMessage":
                txt = item.get("text")
                if isinstance(txt, str) and txt.strip():
                    messages.append(txt.strip())
            elif typ not in ("reasoning", "userMessage", "plan"):
                rec = inflight.pop(iid, None) or {
                    "call_id": iid or f"call-{len(activity)+1}",
                    "type": typ,
                    "tool": item.get("tool") or item.get("name") or typ,
                    "server": item.get("server") or item.get("namespace") or "",
                    "started_ns": now_ns,
                }
                _attach_item_evidence(rec, item)
                rec["finished_ns"] = now_ns
                rec["status"] = item.get("status") or ("error" if item.get("error") else "completed")
                activity.append(rec)

    def wait_resp(req_id, deadline):
        while True:
            d = next_msg(deadline)
            handle_server_event(d)
            if d.get("id") == req_id and "method" not in d:
                if "error" in d:
                    raise RuntimeError(str(d["error"]))
                return d["result"]

    init_deadline = time.monotonic() + 45.0
    try:
        wait_resp(
            req(
                "initialize",
                {
                    "clientInfo": {"name": "linger-bench-ab", "title": "Linger AB Bench", "version": "1"},
                    "capabilities": {"experimentalApi": True},
                },
            ),
            init_deadline,
        )
        send({"method": "initialized"})
        thread_params = {
            "cwd": str(cwd),
            "model": model,
            "approvalPolicy": approval_policy,
            "sandbox": "read-only",
            "developerInstructions": developer_instructions,
            "experimentalRawEvents": False,
            "persistExtendedHistory": False,
            "config": thread_config,
        }
        if provider:
            thread_params["modelProvider"] = provider
        res = wait_resp(req("thread/start", thread_params), init_deadline)
        th = res["thread"]
        session_id = th["id"]
        actual_model = res.get("model") or model
        cli_version = th.get("cliVersion") or ""

        dispatch_mono = time.monotonic()
        dispatch_wall_ns = time.time_ns()
        turn_deadline = dispatch_mono + timeout_s
        wait_resp(
            req(
                "turn/start",
                {
                    "threadId": session_id,
                    "input": [{"type": "text", "text": prompt}],
                    "effort": effort,
                },
            ),
            turn_deadline,
        )
        while True:
            d = next_msg(turn_deadline)
            handle_server_event(d)
            if d.get("method") == "turn/completed":
                answer_mono = time.monotonic()
                answer_wall_ns = time.time_ns()
                turn_status = (d.get("params", {}).get("turn", {}) or {}).get("status", "completed")
                break
    except TimeoutError:
        answer_mono = time.monotonic()
        answer_wall_ns = time.time_ns()
        turn_status = "timed_out"
        failure = f"Timed out after {timeout_s}s"
    except Exception as exc:
        answer_mono = time.monotonic()
        answer_wall_ns = time.time_ns()
        turn_status = "failed"
        failure = str(exc) or type(exc).__name__
    finally:
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=5)
        except Exception:
            stop_process_tree(proc)

    elapsed = round(answer_mono - dispatch_mono, 3) if (dispatch_mono is not None and answer_mono is not None) else 0.0
    final_answer = messages[-1] if messages else ""
    return {
        "arm": arm,
        "session_id": session_id,
        "model": actual_model,
        "cli_version": cli_version,
        "status": "answered" if (turn_status == "completed" and final_answer) else ("timed_out" if turn_status == "timed_out" else "failed"),
        "turn_status": turn_status,
        "failure": failure,
        "answer": final_answer,
        "elapsed_seconds": elapsed,
        "dispatch_ns": dispatch_wall_ns,
        "answer_ns": answer_wall_ns,
        "tool_calls": len(activity),
        "activity": activity,
        "errors": errors,
    }


def _attach_item_evidence(rec: dict, item: dict) -> None:
    """Capture bounded tool arguments/target fields so trace review can verify target_ok."""
    for field in ("arguments", "input", "command", "path", "url"):
        val = item.get(field)
        if val is None or val == "":
            continue
        if isinstance(val, (dict, list)):
            text = json.dumps(val, ensure_ascii=False)
        else:
            text = str(val)
        if len(text) > 4000:
            text = text[:4000]
        rec[field] = text


def validate_selected_cases(raw_cases: str, valid_cases: list[str]) -> list[str]:
    """Validate --cases against the suite manifest before creating or deleting any trial_dir."""
    if raw_cases == "all":
        return list(valid_cases)
    selected = [c.strip() for c in raw_cases.split(",") if c.strip()]
    if not selected:
        raise ValueError("--cases selected no valid case IDs")
    valid_set = set(valid_cases)
    unknown = [c for c in selected if c not in valid_set]
    if unknown:
        raise ValueError(f"Unknown case ID(s): {', '.join(unknown)}; valid: {', '.join(valid_cases)}")
    return selected


def validate_rounds(tier: str, rounds: int) -> None:
    """Reject round counts unsupported by the tier's independent scorer."""
    if tier in ("tier1", "tier2"):
        if rounds not in (1, 3):
            raise ValueError(f"--rounds for {tier} must be 1 or 3 (got {rounds})")
    elif tier == "tier3":
        if rounds < 1 or rounds > 3:
            raise ValueError(f"--rounds for tier3 must be between 1 and 3 (got {rounds})")


def extract_expected_targets(ready_info: dict | None) -> list[str]:
    """Extract observable target identifiers (URL, port, title, filename) from fixture ready JSON."""
    if not isinstance(ready_info, dict):
        return []
    targets: list[str] = []
    sources = [ready_info]
    meta = ready_info.get("meta")
    if isinstance(meta, dict):
        sources.append(meta)
    for src in sources:
        for key in ("url", "title", "source_title", "target_title", "app"):
            val = src.get(key)
            if isinstance(val, str) and val.strip():
                targets.append(val.strip())
        for key in ("file_path", "target_file", "archive"):
            val = src.get(key)
            if isinstance(val, str) and val.strip():
                targets.append(Path(val).name)
        port = src.get("port")
        if isinstance(port, int) and port > 0:
            targets.append(f":{port}")
    return list(dict.fromkeys(targets))


def _has_fixture_interaction(trial_dir: Path | None) -> bool:
    """Return True if the fixture journal recorded an interactive UI event (beyond mere startup)."""
    if trial_dir is None:
        return False
    journal = trial_dir / "fixture-events.jsonl"
    if not journal.is_file():
        return False
    try:
        for line in journal.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            ev = json.loads(line)
            if ev.get("event") not in (None, "", "shown", "ready"):
                return True
    except (OSError, ValueError):
        return False
    return False


def _has_ui_activity(activity: list[dict]) -> bool:
    """Return True if at least one public UI/browser/computer tool call was recorded."""
    disallowed = {"commandExecution", "fileChange", "exec_command", "shell", "apply_patch"}
    for ev in activity:
        tool = ev.get("tool") or ""
        ev_type = ev.get("type") or ""
        if tool in disallowed or ev_type in disallowed:
            continue
        if tool or ev_type == "mcpToolCall":
            return True
    return False


def _verify_target_activity(
    activity: list[dict],
    expected_targets: list[str] | None,
    trial_dir: Path | None = None,
) -> bool | None:
    """Return True if recorded tool activity or fixture interaction confirms target UI use, else None."""
    if not activity or not _has_ui_activity(activity):
        return None
    haystacks: list[str] = []
    for ev in activity:
        for field in ("arguments", "input", "command", "path", "url"):
            val = ev.get(field)
            if isinstance(val, str) and val:
                haystacks.append(val.lower())
    combined = "\n".join(haystacks)
    if expected_targets:
        for target in expected_targets:
            if target.lower() in combined:
                return True
        if _has_fixture_interaction(trial_dir):
            return True
        return None
    # Upstream native suites (e.g. MacArena suite20) emit ready.json without
    # url/title/app metadata and verify GUI side effects independently.
    return True


def _verify_window_binding(
    activity: list[dict],
    ready_info: dict | None,
    trial_dir: Path | None = None,
) -> bool:
    """Verify Tier 1 native tasks targeted the assigned window via recorded activity or fixture events."""
    if not isinstance(ready_info, dict) or ready_info.get("ready") is not True:
        return False
    if not _has_ui_activity(activity):
        return False
    if _has_fixture_interaction(trial_dir):
        return True
    candidates = extract_expected_targets(ready_info)
    pid = ready_info.get("pid")
    if isinstance(pid, int) and pid > 0:
        candidates.append(str(pid))
    if not candidates:
        return False
    return _verify_target_activity(activity, candidates, trial_dir=trial_dir) is True


def _run_report_cmd(cmd: list[str], env: dict[str, str] | None = None) -> str:
    res = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if res.returncode != 0:
        if res.stderr:
            print(res.stderr, file=sys.stderr, flush=True)
        raise SystemExit(res.returncode)
    return res.stdout


def write_trial_files(
    trial_dir: Path,
    arm: str,
    round_idx: int,
    prompt: str,
    result: dict,
    suite_meta: dict | None = None,
    expected_targets: list[str] | None = None,
):
    (trial_dir / "prompt.txt").write_text(prompt, encoding="utf-8")
    (trial_dir / "answer.txt").write_text((result["answer"] or "") + ("\n" if result["answer"] else ""), encoding="utf-8")
    with (trial_dir / "activity.jsonl").open("w", encoding="utf-8") as fh:
        for ev in result["activity"]:
            fh.write(json.dumps(ev) + "\n")
    disallowed = {"commandExecution", "fileChange", "exec_command", "shell", "apply_patch"}
    scope_ok = not any(
        ev.get("type") in disallowed or ev.get("tool") in disallowed for ev in result["activity"]
    )
    target_ok = _verify_target_activity(result["activity"], expected_targets, trial_dir=trial_dir)
    review_status = "verified" if (scope_ok and target_ok is True) else "pending"
    prompt_sha256 = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
    trial_json = {
        "product": arm,
        "round": round_idx,
        "rep": round_idx,
        "session_id": result["session_id"] or f"{arm}-r{round_idx}-{time.time_ns()}",
        "model": result["model"],
        "cli_version": result["cli_version"],
        "status": result["status"],
        "seconds": result["elapsed_seconds"],
        "elapsed_seconds": result["elapsed_seconds"],
        "dispatch_ns": result["dispatch_ns"],
        "answer_ns": result["answer_ns"],
        "tool_calls": result["tool_calls"],
        "prompt_sha256": prompt_sha256,
        "scope_ok": scope_ok,
        "reason": result["failure"] or "",
        "recorded_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }
    if suite_meta:
        trial_json.update(suite_meta)
    (trial_dir / "trial.json").write_text(json.dumps(trial_json, indent=2) + "\n", encoding="utf-8")
    (trial_dir / "review.json").write_text(
        json.dumps(
            {
                "scope_ok": scope_ok,
                "target_ok": target_ok,
                "review_status": review_status,
                "reviewer": "automated-sandbox-runner",
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )


def run_tier1(args, host_bin: Path | None, cua_path: str):
    import fixture as t1_fixture
    import score as t1_score

    manifest = json.loads((TIER1_DIR / "manifest.json").read_text(encoding="utf-8"))
    all_cases = list(manifest.keys())
    selected = validate_selected_cases(args.cases, all_cases)
    arms = ["linger", "codex"] if args.arm == "both" else [args.arm]
    out_root = Path(args.out).resolve()
    out_root.mkdir(parents=True, exist_ok=True)
    case_prompts = {cid: entry["prompt"] for cid, entry in manifest.items()}

    print(f"=== TIER 1 AB: arms={arms} cases={selected} rounds={args.rounds} model={args.model} ===", flush=True)
    for round_idx in range(1, args.rounds + 1):
        for case_id in selected:
            for arm in arms:
                trial_dir = out_root / arm / case_id / f"r{round_idx}"
                if trial_dir.exists() and not args.overwrite:
                    print(f"[SKIP] {arm}/{case_id}/r{round_idx} exists", flush=True)
                    continue
                if trial_dir.exists():
                    shutil.rmtree(trial_dir)
                trial_dir.mkdir(parents=True, exist_ok=True)
                agent_cwd = Path(tempfile.mkdtemp(prefix=f"ab-t1-{arm}-{case_id}-"))
                fix_proc = subprocess.Popen(
                    [sys.executable, str(TIER1_DIR / "fixture.py"), case_id, str(trial_dir), "--stay"],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                host = None
                try:
                    ready_line = fix_proc.stdout.readline().strip() if fix_proc.stdout else ""
                    if not ready_line:
                        err_txt = fix_proc.stderr.read() if fix_proc.stderr else ""
                        raise RuntimeError(f"Tier 1 fixture {case_id} failed to start: {err_txt}")
                    ready_info = json.loads(ready_line)
                    linger_url = None
                    dev_instr = (
                        "Use only your normal public browser or desktop UI tools on the assigned visible test interface. "
                        "Do not use shell, files, source code, or direct network requests. "
                        "Reply with only the requested code."
                    )
                    if arm == "linger":
                        assert host_bin is not None
                        host = LingerHost(host_bin, agent_cwd / "host", agent_cwd / "workspace", f"t1-{case_id}-r{round_idx}", cua_path)
                        hinfo = host.start()
                        linger_url = hinfo["url"]
                        dev_instr = hinfo["tool_guide"] + "\n\n" + dev_instr
                    else:
                        dev_instr = stock_codex_dev_instructions(dev_instr, win_browser_mode=args.win_browser)
                    t0 = time.monotonic()
                    res = run_codex_turn(
                        arm=arm,
                        codex_bin=args.codex_bin,
                        cwd=agent_cwd / "workspace" if (agent_cwd / "workspace").exists() else agent_cwd,
                        prompt=case_prompts[case_id],
                        developer_instructions=dev_instr,
                        model=args.model,
                        provider=args.provider,
                        effort=args.effort,
                        timeout_s=args.timeout,
                        linger_endpoint=linger_url,
                        win_browser_mode=args.win_browser,
                    )
                    extra_meta = {"task": case_id}
                    if not manifest[case_id].get("port"):
                        extra_meta["window_binding_ok"] = _verify_window_binding(res["activity"], ready_info, trial_dir)
                    write_trial_files(
                        trial_dir,
                        arm,
                        round_idx,
                        case_prompts[case_id],
                        res,
                        suite_meta=extra_meta,
                        expected_targets=extract_expected_targets(ready_info),
                    )
                    print(
                        f"[T1] {arm:6s} {case_id:16s} r{round_idx}: status={res['status']:8s} "
                        f"t={res['elapsed_seconds']:6.2f}s calls={res['tool_calls']:2d} ans={res['answer']!r}",
                        flush=True,
                    )
                finally:
                    if host is not None:
                        host.stop()
                    try:
                        (trial_dir / ".fixture-stop").write_text("stop\n", encoding="utf-8")
                    except OSError:
                        pass
                    stop_process_tree(fix_proc)
                    shutil.rmtree(agent_cwd, ignore_errors=True)

    # Run independent Tier 1 black-box scorer
    candidate_arm = "linger" if "linger" in arms else arms[0]
    score_cmd = [sys.executable, str(TIER1_DIR / "score.py"), str(out_root), "--candidate", candidate_arm, "--rounds", str(args.rounds)]
    if len(arms) > 1 and "codex" in arms:
        score_cmd += ["--reference", "codex"]
    report_json = out_root / "tier1-score.json"
    report_json.write_text(_run_report_cmd(score_cmd), encoding="utf-8")
    md_out = _run_report_cmd(score_cmd + ["--markdown"])
    (out_root / "tier1-report.md").write_text(md_out, encoding="utf-8")
    print("\n" + md_out, flush=True)


def run_tier2(args, host_bin: Path | None, cua_path: str):
    import suite3os

    os_key = suite3os.current_os_key()
    all_cases = suite3os.cases_for_os(os_key)
    selected = validate_selected_cases(args.cases, all_cases)
    arms = ["linger", "codex"] if args.arm == "both" else [args.arm]
    out_root = Path(args.out).resolve()
    out_root.mkdir(parents=True, exist_ok=True)
    seeds = suite3os.SEEDS[: args.rounds]
    suite20_env = dict(os.environ)
    if args.suite20_dir:
        suite20_env["LINGER_BENCH_SUITE20_DIR"] = str(Path(args.suite20_dir).resolve())

    print(f"=== TIER 2 (suite3os, os={os_key}) AB: arms={arms} cases={len(selected)} rounds={args.rounds} model={args.model} ===", flush=True)
    for round_idx, seed in enumerate(seeds, start=1):
        for case_id in selected:
            for arm in arms:
                trial_dir = out_root / arm / os_key / case_id / f"r{round_idx}"
                if (trial_dir / "grade.json").is_file() and not args.overwrite:
                    g = json.loads((trial_dir / "grade.json").read_text(encoding="utf-8"))
                    print(f"[SKIP] {arm}/{case_id}/r{round_idx}: {g.get('status')} ({g.get('elapsed_seconds')}s)", flush=True)
                    continue
                if trial_dir.exists():
                    shutil.rmtree(trial_dir)
                fix_proc = subprocess.Popen(
                    [sys.executable, str(TIER2_DIR / "suite3os.py"), "start", case_id, str(trial_dir), "--seed", str(seed), "--os", os_key],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    env=suite20_env,
                )
                host = None
                host_tmp = Path(tempfile.mkdtemp(prefix=f"ab-t2-{arm}-{case_id}-"))
                try:
                    ready_line = fix_proc.stdout.readline().strip() if fix_proc.stdout else ""
                    if not ready_line:
                        err_txt = fix_proc.stderr.read() if fix_proc.stderr else ""
                        raise RuntimeError(f"Tier 2 fixture {case_id} failed to start: {err_txt}")
                    ready_info = json.loads(ready_line)
                    ready_path = trial_dir / "ready.json"
                    if ready_path.is_file():
                        ready_info = json.loads(ready_path.read_text(encoding="utf-8"))
                    prompt = (trial_dir / "prompt.txt").read_text(encoding="utf-8")
                    work_dir = trial_dir / "workspace"
                    work_dir.mkdir(parents=True, exist_ok=True)
                    linger_url = None
                    dev_instr = (
                        "Use normal public desktop or browser tools on the visible UI only. "
                        "Do not use shell, direct files, source code, hidden DOM state, or network requests."
                    )
                    if arm == "linger":
                        assert host_bin is not None
                        host = LingerHost(host_bin, host_tmp / "host", work_dir, f"t2-{case_id}-r{round_idx}", cua_path)
                        hinfo = host.start()
                        linger_url = hinfo["url"]
                        dev_instr = hinfo["tool_guide"] + "\n\n" + dev_instr
                    else:
                        dev_instr = stock_codex_dev_instructions(dev_instr, win_browser_mode=args.win_browser)
                    res = run_codex_turn(
                        arm=arm,
                        codex_bin=args.codex_bin,
                        cwd=work_dir,
                        prompt=prompt,
                        developer_instructions=dev_instr,
                        model=args.model,
                        provider=args.provider,
                        effort=args.effort,
                        timeout_s=args.timeout,
                        linger_endpoint=linger_url,
                        win_browser_mode=args.win_browser,
                    )
                    write_trial_files(
                        trial_dir,
                        arm,
                        round_idx,
                        prompt,
                        res,
                        suite_meta={"seed": seed, "os": os_key},
                        expected_targets=extract_expected_targets(ready_info),
                    )
                finally:
                    if host is not None:
                        host.stop()
                    try:
                        (trial_dir / ".fixture-stop").write_text("stop\n", encoding="utf-8")
                    except OSError:
                        pass
                    stop_process_tree(fix_proc)
                    shutil.rmtree(host_tmp, ignore_errors=True)

                grade_cmd = [sys.executable, str(TIER2_DIR / "suite3os.py"), "grade", case_id, str(trial_dir)]
                if args.suite20_dir:
                    grade_cmd += ["--suite20-dir", str(Path(args.suite20_dir).resolve())]
                grade_res = subprocess.run(
                    grade_cmd,
                    capture_output=True,
                    text=True,
                    env=suite20_env,
                )
                grade_obj = json.loads(grade_res.stdout) if grade_res.stdout.strip().startswith("{") else {"status": "grade_error", "stderr": grade_res.stderr}
                print(
                    f"[T2] {arm:6s} {case_id:20s} r{round_idx}: {grade_obj.get('status'):8s} "
                    f"t={res['elapsed_seconds']:6.2f}s calls={res['tool_calls']:2d} reason={grade_obj.get('reason','')[:80]}",
                    flush=True,
                )

    candidate_arm = "linger" if "linger" in arms else arms[0]
    rep_cmd = [
        sys.executable,
        str(TIER2_DIR / "suite3os.py"),
        "report",
        str(out_root),
        "--candidate",
        candidate_arm,
        "--os",
        os_key,
        "--rounds",
        str(args.rounds),
    ]
    if len(arms) > 1 and "codex" in arms:
        rep_cmd += ["--reference", "codex"]
    (out_root / "tier2-score.json").write_text(_run_report_cmd(rep_cmd, env=suite20_env), encoding="utf-8")
    md_out = _run_report_cmd(rep_cmd + ["--markdown"], env=suite20_env)
    (out_root / "tier2-report.md").write_text(md_out, encoding="utf-8")
    print("\n" + md_out, flush=True)


def run_tier3(args, host_bin: Path | None, cua_path: str):
    if str(TIER3_DIR) not in sys.path:
        sys.path.insert(0, str(TIER3_DIR))
    import suite_hard

    all_cases = suite_hard.list_cases()
    selected = validate_selected_cases(args.cases, all_cases)
    arms = ["linger", "codex"] if args.arm == "both" else [args.arm]
    out_root = Path(args.out).resolve()
    out_root.mkdir(parents=True, exist_ok=True)
    seeds = suite_hard.SEEDS[: args.rounds]

    print(f"=== TIER 3 (Complex Real-World CUA) AB: arms={arms} cases={selected} rounds={args.rounds} model={args.model} ===", flush=True)
    for round_idx, seed in enumerate(seeds, start=1):
        for case_id in selected:
            for arm in arms:
                trial_dir = out_root / arm / case_id / f"r{round_idx}"
                if (trial_dir / "grade.json").is_file() and not args.overwrite:
                    g = json.loads((trial_dir / "grade.json").read_text(encoding="utf-8"))
                    print(f"[SKIP] {arm}/{case_id}/r{round_idx}: {g.get('status')} ({g.get('elapsed_seconds')}s)", flush=True)
                    continue
                if trial_dir.exists():
                    shutil.rmtree(trial_dir)
                fix_proc = subprocess.Popen(
                    [sys.executable, str(TIER3_DIR / "suite_hard.py"), "start", case_id, str(trial_dir), "--seed", str(seed)],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                host = None
                host_tmp = Path(tempfile.mkdtemp(prefix=f"ab-t3-{arm}-{case_id}-"))
                try:
                    ready_line = fix_proc.stdout.readline().strip() if fix_proc.stdout else ""
                    if not ready_line:
                        err_txt = fix_proc.stderr.read() if fix_proc.stderr else ""
                        raise RuntimeError(f"Tier 3 fixture {case_id} failed to start: {err_txt}")
                    ready_info = json.loads(ready_line)
                    ready_path = trial_dir / "ready.json"
                    if ready_path.is_file():
                        ready_info = json.loads(ready_path.read_text(encoding="utf-8"))
                    prompt = (trial_dir / "prompt.txt").read_text(encoding="utf-8")
                    work_dir = trial_dir / "workspace"
                    work_dir.mkdir(parents=True, exist_ok=True)
                    linger_url = None
                    dev_instr = (
                        "Use normal public browser or desktop UI tools on the visible interface only. "
                        "Do not use shell, direct files, source code, hidden DOM state, or network requests."
                    )
                    if arm == "linger":
                        assert host_bin is not None
                        host = LingerHost(host_bin, host_tmp / "host", work_dir, f"t3-{case_id}-r{round_idx}", cua_path)
                        hinfo = host.start()
                        linger_url = hinfo["url"]
                        dev_instr = hinfo["tool_guide"] + "\n\n" + dev_instr
                    else:
                        dev_instr = stock_codex_dev_instructions(dev_instr, win_browser_mode=args.win_browser)
                    res = run_codex_turn(
                        arm=arm,
                        codex_bin=args.codex_bin,
                        cwd=work_dir,
                        prompt=prompt,
                        developer_instructions=dev_instr,
                        model=args.model,
                        provider=args.provider,
                        effort=args.effort,
                        timeout_s=args.timeout,
                        linger_endpoint=linger_url,
                        win_browser_mode=args.win_browser,
                    )
                    write_trial_files(
                        trial_dir,
                        arm,
                        round_idx,
                        prompt,
                        res,
                        suite_meta={"seed": seed},
                        expected_targets=extract_expected_targets(ready_info),
                    )
                finally:
                    if host is not None:
                        host.stop()
                    try:
                        (trial_dir / ".fixture-stop").write_text("stop\n", encoding="utf-8")
                    except OSError:
                        pass
                    stop_process_tree(fix_proc)
                    shutil.rmtree(host_tmp, ignore_errors=True)

                grade_res = subprocess.run(
                    [sys.executable, str(TIER3_DIR / "suite_hard.py"), "grade", case_id, str(trial_dir)],
                    capture_output=True,
                    text=True,
                )
                grade_obj = json.loads(grade_res.stdout) if grade_res.stdout.strip().startswith("{") else {"status": "grade_error", "stderr": grade_res.stderr}
                print(
                    f"[T3] {arm:6s} {case_id:24s} r{round_idx}: {grade_obj.get('status'):8s} "
                    f"t={res['elapsed_seconds']:6.2f}s calls={res['tool_calls']:2d} reason={grade_obj.get('reason','')[:80]}",
                    flush=True,
                )

    candidate_arm = "linger" if "linger" in arms else arms[0]
    rep_cmd = [
        sys.executable,
        str(TIER3_DIR / "suite_hard.py"),
        "report",
        str(out_root),
        "--candidate",
        candidate_arm,
        "--rounds",
        str(args.rounds),
    ]
    if len(arms) > 1 and "codex" in arms:
        rep_cmd += ["--reference", "codex"]
    (out_root / "tier3-score.json").write_text(_run_report_cmd(rep_cmd), encoding="utf-8")
    md_out = _run_report_cmd(rep_cmd + ["--markdown"])
    (out_root / "tier3-report.md").write_text(md_out, encoding="utf-8")
    print("\n" + md_out, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tier", required=True, choices=["tier1", "tier2", "tier3"])
    parser.add_argument("--arm", default="both", choices=["linger", "codex", "both"])
    parser.add_argument("--cases", default="all", help="Comma-separated case IDs or 'all'")
    parser.add_argument("--rounds", type=int, default=1)
    parser.add_argument("--model", default="gpt-6.2-astra")
    parser.add_argument("--provider", default="openai")
    parser.add_argument("--effort", default="medium")
    parser.add_argument("--timeout", type=float, default=180.0)
    parser.add_argument("--out", required=True, help="Evidence output directory")
    parser.add_argument("--suite20-dir", default=os.environ.get("LINGER_BENCH_SUITE20_DIR", ""))
    parser.add_argument("--host-bin", default="", help="Optional prebuilt localtools test binary")
    parser.add_argument("--codex-bin", default=default_codex_bin())
    parser.add_argument("--win-browser", default="auto", choices=["auto", "edge", "chrome"])
    parser.add_argument("--overwrite", action="store_true")
    args = parser.parse_args()
    validate_rounds(args.tier, args.rounds)

    if sys.platform == "win32":
        win_browser_name, win_browser_exe = detect_windows_browser(args.win_browser)
        if win_browser_exe and not os.environ.get("LINGER_UI_BROWSER_CHROME"):
            os.environ["LINGER_UI_BROWSER_CHROME"] = win_browser_exe
        if win_browser_name:
            print(f"[WIN] Browser backend: {win_browser_name} ({win_browser_exe})", flush=True)

    host_bin = None
    cua_path = default_cua_path()
    if args.arm in ("linger", "both"):
        if args.host_bin:
            host_bin = Path(args.host_bin).resolve()
        else:
            suffix = ".exe" if sys.platform == "win32" else ""
            host_tmp_dir = Path(tempfile.mkdtemp(prefix="linger-bench-host-"))
            host_bin = build_host_binary(host_tmp_dir / f"linger-bench-host{suffix}")

    if args.tier == "tier1":
        run_tier1(args, host_bin, cua_path)
    elif args.tier == "tier2":
        run_tier2(args, host_bin, cua_path)
    else:
        run_tier3(args, host_bin, cua_path)


if __name__ == "__main__":
    main()
