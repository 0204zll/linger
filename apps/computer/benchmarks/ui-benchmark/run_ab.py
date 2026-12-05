#!/usr/bin/env python3
"""Head-to-head Linger vs Stock Codex AB benchmark runner for Tier 1, Tier 2, and Tier 3."""

from __future__ import annotations

import argparse
import datetime
import hashlib
import http.client
import http.server
import json
import os
from pathlib import Path
import queue
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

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
    """Stop a subprocess tree cleanly across POSIX process groups and Windows taskkill /T /F."""
    if proc is None:
        return
    if sys.platform == "win32":
        if proc.poll() is None:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        if proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass
        try:
            proc.wait(timeout=3)
        except Exception:
            pass
        return

    pgid = None
    try:
        pgid = os.getpgid(proc.pid)
    except Exception:
        pgid = None
    use_pg = pgid is not None and pgid == proc.pid
    try:
        if use_pg:
            os.killpg(pgid, signal.SIGTERM)
        else:
            proc.terminate()
        proc.wait(timeout=5)
    except Exception:
        try:
            if use_pg and pgid is not None:
                os.killpg(pgid, signal.SIGKILL)
            else:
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
    cands: list[Path] = []
    if sys.platform == "win32":
        for base in (os.environ.get("LOCALAPPDATA", ""), os.environ.get("PROGRAMFILES", "")):
            if base:
                root = Path(base)
                cands.append(root / "Programs" / "Linger" / "resources" / "runtime" / "bin" / "node.exe")
                cands.append(root / "Linger" / "resources" / "runtime" / "bin" / "node.exe")
    elif sys.platform == "darwin":
        cands.append(Path("/Applications/Linger.app/Contents/Resources/runtime/bin/node"))
    else:
        cands.append(Path("/opt/Linger/resources/runtime/bin/node"))
        cands.append(Path("/usr/lib/linger/runtime/bin/node"))
    home_dir = Path(os.environ.get("HOME") or os.environ.get("USERPROFILE") or str(Path.home()))
    comp_base = home_dir / ".local" / "share" / "linger" / "computers"
    if comp_base.is_dir():
        cands.extend(sorted(comp_base.glob("*/*/runtime/bin/node"), reverse=True))
    for cand in cands:
        if cand.is_file():
            return str(cand)
    found = shutil.which("node")
    if not found:
        raise RuntimeError("node not found; set LINGER_NODE")
    return found


DISALLOWED_ACTIVITY_TOOLS = frozenset(
    {
        "commandExecution",
        "fileChange",
        "exec_command",
        "shell",
        "apply_patch",
        "bash",
        "powershell",
        "read",
        "write",
        "edit",
        "grep",
        "find",
        "ls",
    }
)
META_ONLY_TOOLS = frozenset(
    {
        "tool_search",
        "mcp_list_tools",
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
    }
)
_QUANT_RE = re.compile(
    r"(UD-(?:IQ|Q)\d+_[A-Z0-9_]+|(?:IQ|Q)\d+_[A-Z0-9_]+|BF16|FP16|F16|FP8|INT8|INT4)",
    re.IGNORECASE,
)


def _resolve_local_max_tokens(context_window: int) -> int:
    if context_window <= 0:
        return 16384
    tokens = min(max(context_window // 4, 8192), 32768)
    return min(tokens, max(1, context_window // 2))


def _resolve_pi_compaction_thresholds(context_window: int) -> dict[str, int] | None:
    if context_window <= 0:
        return None
    reserve_tokens = min(min(max(context_window // 4, 6144), 16384), context_window // 2)
    max_keep = max(0, context_window - reserve_tokens) // 2
    keep_recent_tokens = min(min(max(context_window // 8, 1024), 20000), max_keep)
    return {"reserveTokens": reserve_tokens, "keepRecentTokens": keep_recent_tokens}


def _write_private_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    data = content.encode("utf-8")
    if sys.platform == "win32":
        path.write_bytes(data)
        return
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)
    os.chmod(path, 0o600)


def _format_host_port(host: str, port: int) -> str:
    bracketed = f"[{host}]" if ":" in host and not host.startswith("[") else host
    return f"{bracketed}:{port}"


def _pi_thinking_level(raw_effort: str) -> str:
    val = (raw_effort or "medium").strip().lower()
    if val in ("none", "off"):
        return "off"
    if val in ("minimal", "low", "medium", "high", "xhigh"):
        return val
    return "medium"


def selected_arms(raw_arm: str) -> list[str]:
    if raw_arm == "both":
        return ["linger", "codex"]
    if raw_arm == "all":
        return ["linger", "codex", "pi-local"]
    return [raw_arm]


def infer_quantization(model_id: str) -> str:
    match = _QUANT_RE.search(model_id or "")
    return match.group(1).upper() if match else "unknown"


def infer_local_engine(llama_base: str, explicit_engine: str = "") -> str:
    if explicit_engine and explicit_engine.strip():
        return explicit_engine.strip()
    if ":18101" in (llama_base or ""):
        return "polystrata"
    return "llama.cpp"


def normalize_upstream_origin(llama_base: str) -> tuple[str, str, int, str]:
    raw = (llama_base or "").strip() or "http://127.0.0.1:18100/v1"
    parsed = urllib.parse.urlsplit(raw)
    scheme = (parsed.scheme or "http").lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"Unsupported llama-base scheme {scheme!r} in {raw!r}")
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if scheme == "https" else 80)
    prefix = (parsed.path or "").rstrip("/")
    if prefix.endswith("/v1"):
        prefix = prefix[:-3]
    return scheme, host, port, prefix


def extract_usage_and_timings(raw_body: str) -> dict | None:
    text = (raw_body or "").strip()
    if not text:
        return None
    if text.startswith("{"):
        try:
            obj = json.loads(text)
            if isinstance(obj, dict):
                u = obj.get("usage") if isinstance(obj.get("usage"), dict) and obj.get("usage") else None
                t = obj.get("timings") if isinstance(obj.get("timings"), dict) and obj.get("timings") else None
                if u or t:
                    return {"usage": u, "timings": t}
        except ValueError:
            pass
    last_usage = None
    last_timings = None
    for line in text.splitlines():
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if not payload or payload == "[DONE]":
            continue
        try:
            obj = json.loads(payload)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        if isinstance(obj.get("usage"), dict) and obj["usage"]:
            last_usage = obj["usage"]
        if isinstance(obj.get("timings"), dict) and obj["timings"]:
            last_timings = obj["timings"]
    if not last_usage and not last_timings:
        return None
    return {"usage": last_usage, "timings": last_timings}


def summarize_kv_telemetry(responses: list[dict], request_count: int = 0) -> dict:
    total_cached = 0
    total_new_prompt = 0
    total_prompt = 0
    total_completion = 0
    turn1_plus_cached = 0
    turn1_plus_prompt = 0
    total_prompt_ms = 0.0
    total_predicted_ms = 0.0
    has_prompt_ms = False
    has_predicted_ms = False
    per_turn_hit_rates: list[float] = []

    for idx, entry in enumerate(responses):
        usage = entry.get("usage") if isinstance(entry.get("usage"), dict) else {}
        timings = entry.get("timings") if isinstance(entry.get("timings"), dict) else {}

        if isinstance(timings.get("prompt_ms"), (int, float)) and timings["prompt_ms"] >= 0:
            total_prompt_ms += float(timings["prompt_ms"])
            has_prompt_ms = True
        if isinstance(timings.get("predicted_ms"), (int, float)) and timings["predicted_ms"] >= 0:
            total_predicted_ms += float(timings["predicted_ms"])
            has_predicted_ms = True

        has_llama_timings = timings.get("cache_n") is not None and timings.get("prompt_n") is not None
        if has_llama_timings:
            t_cached = max(0, int(timings.get("cache_n") or 0))
            t_new = max(0, int(timings.get("prompt_n") or 0))
            t_total = t_cached + t_new
            t_comp = max(
                0,
                int(
                    timings.get("predicted_n")
                    if timings.get("predicted_n") is not None
                    else (usage.get("completion_tokens") or 0)
                ),
            )
        else:
            details = usage.get("prompt_tokens_details") if isinstance(usage.get("prompt_tokens_details"), dict) else {}
            if usage.get("cache_read_input_tokens") is not None and usage.get("prompt_tokens") is None:
                t_cached = max(0, int(usage.get("cache_read_input_tokens") or 0))
                t_new = max(0, int(usage.get("input_tokens") or 0))
                t_total = t_cached + t_new
            else:
                raw_cached = (
                    details.get("cached_tokens")
                    if details.get("cached_tokens") is not None
                    else (
                        usage.get("prompt_cache_hit_tokens")
                        if usage.get("prompt_cache_hit_tokens") is not None
                        else (
                            usage.get("cached_tokens")
                            if usage.get("cached_tokens") is not None
                            else usage.get("cache_read_input_tokens")
                        )
                    )
                )
                t_cached = max(0, int(raw_cached or 0))
                u_prompt = max(0, int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0))
                t_total = max(u_prompt, t_cached)
                t_new = max(0, t_total - t_cached)
            t_comp = max(0, int(usage.get("completion_tokens") or usage.get("output_tokens") or 0))

        hit_rate = round(t_cached / t_total, 4) if t_total > 0 else 0.0
        per_turn_hit_rates.append(hit_rate)
        total_cached += t_cached
        total_new_prompt += t_new
        total_prompt += t_total
        total_completion += t_comp
        if idx >= 1:
            turn1_plus_cached += t_cached
            turn1_plus_prompt += t_total

    return {
        "llm_turns": max(request_count, len(responses)),
        "telemetry_turns": len(responses),
        "cached_tokens": total_cached,
        "new_prompt_tokens": total_new_prompt,
        "prompt_tokens": total_prompt,
        "completion_tokens": total_completion,
        "kv_hit_rate": round(total_cached / total_prompt, 4) if total_prompt > 0 else None,
        "turn1_plus_kv_hit_rate": (
            round(turn1_plus_cached / turn1_plus_prompt, 4) if turn1_plus_prompt > 0 else None
        ),
        "prompt_ms": round(total_prompt_ms, 2) if has_prompt_ms else None,
        "predicted_ms": round(total_predicted_ms, 2) if has_predicted_ms else None,
        "per_turn_hit_rates": per_turn_hit_rates,
    }


class _DaemonThreadingHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True


class LlamaSpyServer:
    """Loopback HTTP reverse proxy capturing OpenAI/llama.cpp KV cache & token telemetry per turn."""

    def __init__(self, llama_base: str):
        self.scheme, self.host, self.port, self.prefix = normalize_upstream_origin(llama_base)
        self.requests: list[dict] = []
        self.responses: list[dict] = []
        self._response_slots: list[dict | None] = []
        self._active_conns: set[http.client.HTTPConnection] = set()
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._inflight_handlers = 0
        self._server: _DaemonThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.base_url = ""

    def snapshot(self) -> tuple[list[dict], int]:
        with self._lock:
            return list(self.responses), len(self.requests)

    def start(self) -> str:
        outer = self

        class SpyHandler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"

            def log_message(self, *_):
                pass

            def _proxy(self):
                is_chat = "/chat/completions" in (self.path or "")
                resp_slot: int | None = None
                with outer._cond:
                    outer._inflight_handlers += 1
                    if is_chat:
                        resp_slot = len(outer._response_slots)
                        outer._response_slots.append(None)
                head_buf = bytearray()
                tail_buf = bytearray()
                conn: http.client.HTTPConnection | None = None
                headers_sent = False
                try:
                    content_len = int(self.headers.get("Content-Length", "0") or "0")
                    raw_req = self.rfile.read(content_len) if content_len > 0 else b""
                    if is_chat and raw_req:
                        try:
                            parsed = json.loads(raw_req.decode("utf-8", errors="replace"))
                        except ValueError:
                            parsed = None
                        if isinstance(parsed, dict):
                            tool_names = [
                                t.get("function", {}).get("name")
                                for t in (parsed.get("tools") or [])
                                if isinstance(t, dict)
                                and isinstance(t.get("function"), dict)
                                and t["function"].get("name")
                            ]
                            img_count = 0
                            for msg in parsed.get("messages") or []:
                                if isinstance(msg, dict) and isinstance(msg.get("content"), list):
                                    for part in msg["content"]:
                                        if isinstance(part, dict) and part.get("type") in ("image_url", "image"):
                                            img_count += 1
                            with outer._lock:
                                outer.requests.append(
                                    {
                                        "ts_ns": time.time_ns(),
                                        "tools": tool_names,
                                        "messages": len(parsed.get("messages") or []),
                                        "images": img_count,
                                    }
                                )

                    conn_cls = (
                        http.client.HTTPSConnection if outer.scheme == "https" else http.client.HTTPConnection
                    )
                    conn = conn_cls(outer.host, outer.port, timeout=300)
                    with outer._lock:
                        outer._active_conns.add(conn)
                    upstream_path = f"{outer.prefix}{self.path}" if outer.prefix else self.path
                    fwd_headers = {
                        "Host": _format_host_port(outer.host, outer.port),
                        "Accept-Encoding": "identity",
                        "Connection": "close",
                    }
                    for hdr in ("Content-Type", "Authorization", "Accept"):
                        val = self.headers.get(hdr)
                        if val:
                            fwd_headers[hdr] = val
                    if raw_req:
                        fwd_headers["Content-Length"] = str(len(raw_req))

                    conn.request(
                        self.command,
                        upstream_path,
                        body=raw_req if self.command not in ("GET", "HEAD") else None,
                        headers=fwd_headers,
                    )
                    up_resp = conn.getresponse()
                    ctype = up_resp.getheader("Content-Type") or "application/json"
                    self.send_response(up_resp.status)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Connection", "close")
                    headers_sent = True
                    self.end_headers()

                    max_tail = 524_288
                    read_fn = getattr(up_resp, "read1", None) or up_resp.read
                    if self.command != "HEAD":
                        while True:
                            chunk = read_fn(4096)
                            if not chunk:
                                break
                            if len(head_buf) < 262_144:
                                head_buf.extend(chunk[: 262_144 - len(head_buf)])
                            tail_buf.extend(chunk)
                            if len(tail_buf) > max_tail:
                                del tail_buf[: len(tail_buf) - max_tail]
                            self.wfile.write(chunk)
                            self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    if not headers_sent:
                        try:
                            self.send_response(502)
                            self.send_header("Content-Type", "text/plain; charset=utf-8")
                            self.send_header("Content-Length", "0")
                            self.end_headers()
                        except Exception:
                            pass
                except Exception as exc:
                    if not headers_sent:
                        try:
                            msg = str(exc).encode("utf-8", errors="replace")
                            self.send_response(502)
                            self.send_header("Content-Type", "text/plain; charset=utf-8")
                            self.send_header("Content-Length", str(len(msg)))
                            self.end_headers()
                            self.wfile.write(msg)
                        except Exception:
                            pass
                finally:
                    telemetry = None
                    if is_chat and (head_buf or tail_buf):
                        head_text = head_buf.decode("utf-8", errors="replace")
                        tail_text = tail_buf.decode("utf-8", errors="replace")
                        telemetry = extract_usage_and_timings(tail_text) or extract_usage_and_timings(head_text)
                    with outer._cond:
                        if telemetry and resp_slot is not None:
                            outer._response_slots[resp_slot] = telemetry
                            outer.responses = [r for r in outer._response_slots if r is not None]
                        if conn is not None:
                            outer._active_conns.discard(conn)
                        outer._inflight_handlers = max(0, outer._inflight_handlers - 1)
                        outer._cond.notify_all()
                    if conn is not None:
                        try:
                            conn.close()
                        except Exception:
                            pass

            do_GET = _proxy
            do_POST = _proxy
            do_HEAD = _proxy
            do_OPTIONS = _proxy

        self._server = _DaemonThreadingHTTPServer(("127.0.0.1", 0), SpyHandler)
        port = self._server.server_address[1]
        self.base_url = f"http://127.0.0.1:{port}/v1"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self.base_url

    def stop(self) -> None:
        with self._cond:
            self._cond.wait_for(lambda: self._inflight_handlers == 0, timeout=1.5)
            active = list(self._active_conns)
            self._active_conns.clear()
        for conn in active:
            try:
                sock = getattr(conn, "sock", None)
                if sock is not None:
                    try:
                        sock.shutdown(2)
                    except Exception:
                        pass
                    sock.close()
                conn.close()
            except Exception:
                pass
        if self._server is not None:
            try:
                self._server.shutdown()
                self._server.server_close()
            except Exception:
                pass
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=3)
            self._thread = None
        with self._cond:
            self._cond.wait_for(lambda: self._inflight_handlers == 0, timeout=1.0)


def discover_local_model_id(llama_base: str, explicit_model: str = "") -> str:
    cleaned = (explicit_model or "").strip()
    if cleaned and cleaned.lower() != "auto":
        return cleaned
    scheme, host, port, prefix = normalize_upstream_origin(llama_base)
    host_port = _format_host_port(host, port)
    models_path = f"{prefix}/v1/models" if prefix else "/v1/models"
    models_url = f"{scheme}://{host_port}{models_path}"
    conn_cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
    conn = conn_cls(host, port, timeout=5)
    try:
        conn.request("GET", models_path, headers={"Host": host_port, "Accept": "application/json", "Connection": "close"})
        resp = conn.getresponse()
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status} from {models_url}")
        raw = resp.read(1_048_576).decode("utf-8", errors="replace")
        payload = json.loads(raw)
    except Exception as exc:
        raise RuntimeError(
            f"Failed to auto-discover local model from {models_url} ({exc}); pass --local-model explicitly"
        ) from exc
    finally:
        try:
            conn.close()
        except Exception:
            pass
    data = payload.get("data") if isinstance(payload, dict) else None
    if isinstance(data, list):
        for item in data:
            if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"].strip():
                return item["id"].strip()
    raise RuntimeError(f"No model ID returned by {models_url}; pass --local-model explicitly")


def _collect_node_module_paths(*paths: Path) -> str:
    seen: list[str] = []
    for p in paths:
        for cand in [p.parent / "node_modules", p.parent.parent / "node_modules", *[anc for anc in p.parents if anc.name == "node_modules"]]:
            if cand.is_dir():
                s = str(cand)
                if s not in seen:
                    seen.append(s)
    return os.pathsep.join(seen)


def default_pi_paths(explicit_cli: str = "", explicit_mcp: str = "") -> tuple[str, str, str]:
    """Resolve matched (pi_cli_js, pi_mcp_mjs, extra_node_path) from explicit flags, repo, or computer-tools."""
    if explicit_cli or explicit_mcp:
        if not (explicit_cli and explicit_mcp):
            raise RuntimeError("Both --pi-cli and --pi-mcp must be provided together when overriding Pi paths")
        cli_p = Path(explicit_cli).resolve()
        mcp_p = Path(explicit_mcp).resolve()
        if not cli_p.is_file():
            raise RuntimeError(f"--pi-cli not found: {cli_p}")
        if not mcp_p.is_file():
            raise RuntimeError(f"--pi-mcp not found: {mcp_p}")
        return str(cli_p), str(mcp_p), _collect_node_module_paths(cli_p, mcp_p)

    repo_nm = REPO_ROOT / "apps" / "computer" / "node_modules"
    repo_cli = repo_nm / "@earendil-works" / "pi-coding-agent" / "dist" / "bundle" / "cli.js"
    repo_mcp = REPO_ROOT / "apps" / "computer" / "tools" / "pi-mcp.mjs"
    if repo_cli.is_file() and repo_mcp.is_file():
        return str(repo_cli), str(repo_mcp), str(repo_nm)

    candidates: list[Path] = []
    env_tools = os.environ.get("LINGER_COMPUTER_TOOLS_DIR", "").strip()
    if env_tools:
        candidates.append(Path(env_tools))
    home_dir = Path(os.environ.get("HOME") or os.environ.get("USERPROFILE") or str(Path.home()))
    if sys.platform == "darwin":
        candidates.append(Path("/Applications/Linger.app/Contents/Resources/cli/computer-tools"))
    elif sys.platform == "win32":
        for base in (os.environ.get("LOCALAPPDATA", ""), os.environ.get("PROGRAMFILES", "")):
            if base:
                bpath = Path(base)
                candidates.append(bpath / "Programs" / "Linger" / "resources" / "cli" / "computer-tools")
                candidates.append(bpath / "Linger" / "resources" / "cli" / "computer-tools")
                win_comp = bpath / "Linger" / "computers"
                if win_comp.is_dir():
                    candidates.extend(sorted(win_comp.glob("*/*/cli/computer-tools"), reverse=True))
                    candidates.extend(sorted(win_comp.glob("*/*/computer-tools"), reverse=True))
    else:
        candidates.extend(
            [
                Path("/opt/Linger/resources/cli/computer-tools"),
                Path("/usr/lib/linger/computer-tools"),
            ]
        )
    posix_comp = home_dir / ".local" / "share" / "linger" / "computers"
    if posix_comp.is_dir():
        candidates.extend(sorted(posix_comp.glob("*/*/cli/computer-tools"), reverse=True))
        candidates.extend(sorted(posix_comp.glob("*/*/computer-tools"), reverse=True))

    for root in candidates:
        cli_cand = root / "node_modules" / "@earendil-works" / "pi-coding-agent" / "dist" / "bundle" / "cli.js"
        mcp_cand = root / "extensions" / "pi-mcp.mjs"
        if cli_cand.is_file() and mcp_cand.is_file():
            return str(cli_cand), str(mcp_cand), _collect_node_module_paths(cli_cand, mcp_cand)

    raise RuntimeError(
        "Pi runtime (@earendil-works/pi-coding-agent + pi-mcp.mjs) not found; "
        "install dependencies or pass --pi-cli and --pi-mcp"
    )


def _attach_pi_args_evidence(rec: dict, args_obj: object) -> None:
    if args_obj is None or args_obj == "":
        return
    if isinstance(args_obj, (dict, list)):
        text = json.dumps(args_obj, ensure_ascii=False)
    else:
        text = str(args_obj)
    if len(text) > 4000:
        text = text[:4000]
    rec["arguments"] = text
    if isinstance(args_obj, dict):
        for field in ("command", "path", "url"):
            val = args_obj.get(field)
            if isinstance(val, str) and val:
                rec[field] = val[:4000]


_PI_UI_SANDBOX_EXTENSION_MJS = """export default function registerUiBenchmarkSandbox(pi) {
  pi.on("tool_call", (event) => {
    const name = String(event?.toolName || "");
    if (
      name === "tool_search" ||
      name === "ui_exec" ||
      name === "ui_reset" ||
      name.startsWith("mcp__computer__")
    ) {
      return undefined;
    }
    return {
      block: true,
      reason: "Disallowed in UI benchmark read-only sandbox; use only computer/browser UI tools.",
    };
  });
}
"""


def _is_allowed_pi_review_tool(placeholder_raw: object) -> bool:
    if not isinstance(placeholder_raw, str) or not placeholder_raw.strip():
        return False
    try:
        parsed = json.loads(placeholder_raw)
    except ValueError:
        return False
    if not isinstance(parsed, dict):
        return False
    tool_name = str(parsed.get("toolName") or "")
    return tool_name in ("ui_exec", "ui_reset") or tool_name.startswith("mcp__computer__")


def run_pi_local_turn(
    *,
    cwd: Path,
    prompt: str,
    developer_instructions: str,
    local_model: str,
    llama_base: str,
    llama_ctx: int,
    local_engine: str,
    local_quant: str,
    enable_vision: bool,
    linger_endpoint: str,
    pi_cli: str,
    pi_mcp: str,
    extra_node_path: str,
    timeout_s: float,
    effort: str = "medium",
    node_bin: str | None = None,
) -> dict:
    """Execute one isolated Pi RPC turn against a local llama.cpp / PolyStrata server and Linger MCP."""
    resolved_node = node_bin or default_node_bin()
    spy = LlamaSpyServer(llama_base)
    pi_tmp = Path(tempfile.mkdtemp(prefix="linger-pi-local-"))
    proc: subprocess.Popen | None = None
    session_id = f"pi-local-{time.time_ns()}"
    activity: list[dict] = []
    inflight: dict[str, dict] = {}
    last_answer = ""
    last_turn_error: str | None = None
    errors: list[dict] = []
    stderr_chunks: list[str] = []
    turn_status = "failed"
    failure: str | None = None
    dispatch_mono: float | None = None
    dispatch_wall_ns: int | None = None
    answer_mono: float | None = None
    answer_wall_ns: int | None = None

    try:
        spy_url = spy.start()
        if sys.platform != "win32":
            os.chmod(pi_tmp, 0o700)
        agent_dir = pi_tmp / "agent"
        agent_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        cwd.mkdir(parents=True, exist_ok=True)
        ctx_int = int(llama_ctx)
        local_max_tokens = _resolve_local_max_tokens(ctx_int)
        models_cfg = {
            "providers": {
                "localmodels": {
                    "baseUrl": spy_url,
                    "api": "openai-completions",
                    "apiKey": "local",
                    "models": [
                        {
                            "id": local_model,
                            "contextWindow": ctx_int,
                            "maxTokens": local_max_tokens,
                            "reasoning": True,
                            "thinkingLevelMap": {"off": "none"},
                            "input": ["text", "image"] if enable_vision else ["text"],
                            "compat": {
                                "supportsDeveloperRole": False,
                            },
                        }
                    ],
                }
            }
        }
        _write_private_text(agent_dir / "models.json", json.dumps(models_cfg, indent=2) + "\n")
        compaction_thresholds = _resolve_pi_compaction_thresholds(ctx_int)
        if compaction_thresholds is not None:
            _write_private_text(
                agent_dir / "settings.json",
                json.dumps(
                    {
                        "compaction": {
                            "modelOverrides": {
                                f"localmodels/{local_model}": compaction_thresholds,
                            }
                        }
                    },
                    indent=2,
                )
                + "\n",
            )
        mcp_cfg_path = pi_tmp / "linger-mcp.json"
        _write_private_text(
            mcp_cfg_path,
            json.dumps({"mcpServers": {"computer": {"type": "http", "url": linger_endpoint}}}) + "\n",
        )
        system_prompt_path = pi_tmp / "system.md"
        _write_private_text(system_prompt_path, developer_instructions)
        sandbox_ext_path = pi_tmp / "pi-ui-sandbox.mjs"
        _write_private_text(sandbox_ext_path, _PI_UI_SANDBOX_EXTENSION_MJS)

        shell_tool = "powershell" if sys.platform == "win32" else "bash"
        pi_args = [
            resolved_node,
            pi_cli,
            "--mode",
            "rpc",
            "--no-session",
            "--no-extensions",
            "--no-mcp",
            "--no-skills",
            "--no-prompt-templates",
            "--no-context-files",
            "--no-approve",
            "--system-prompt",
            str(system_prompt_path),
            "--append-system-prompt",
            "",
            "--model",
            f"localmodels/{local_model}",
            "--thinking",
            _pi_thinking_level(effort),
            "--extension",
            pi_mcp,
            "--extension",
            str(sandbox_ext_path),
            "--tools",
            f"read,{shell_tool},edit,write,grep,find,ls,tool_search,mcp__*",
        ]
        pi_env = os.environ.copy()
        pi_env["PI_CODING_AGENT_DIR"] = str(agent_dir)
        pi_env["LINGER_PI_MANAGED_MCP_CONFIG"] = str(mcp_cfg_path)
        existing_np = pi_env.get("NODE_PATH", "")
        pi_env["LINGER_PI_INHERITED_NODE_PATH"] = existing_np
        if extra_node_path:
            pi_env["NODE_PATH"] = (
                f"{extra_node_path}{os.pathsep}{existing_np}" if existing_np else extra_node_path
            )
        if sys.platform.startswith("linux"):
            pi_env.pop("DBUS_SESSION_BUS_ADDRESS", None)

        proc = subprocess.Popen(
            pi_args,
            cwd=str(cwd),
            env=pi_env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            start_new_session=(sys.platform != "win32"),
        )
        q: queue.Queue = queue.Queue()

        def stdout_reader(pipe):
            try:
                for raw_line in pipe:
                    line = raw_line.strip()
                    if not line:
                        continue
                    try:
                        q.put(json.loads(line))
                    except ValueError:
                        pass
            finally:
                try:
                    pipe.close()
                except Exception:
                    pass
                q.put(None)

        def stderr_reader(pipe):
            try:
                for raw_line in pipe:
                    if len(stderr_chunks) < 50:
                        stderr_chunks.append(raw_line)
            finally:
                try:
                    pipe.close()
                except Exception:
                    pass

        assert proc.stdout is not None and proc.stderr is not None
        out_thread = threading.Thread(target=stdout_reader, args=(proc.stdout,), daemon=True)
        err_thread = threading.Thread(target=stderr_reader, args=(proc.stderr,), daemon=True)
        out_thread.start()
        err_thread.start()

        def send_pi(obj: dict) -> None:
            assert proc is not None and proc.stdin is not None
            proc.stdin.write(json.dumps(obj) + "\n")
            proc.stdin.flush()

        dispatch_mono = time.monotonic()
        dispatch_wall_ns = time.time_ns()
        turn_deadline = dispatch_mono + timeout_s
        send_pi({"id": "p1", "type": "prompt", "message": prompt})

        while True:
            rem = turn_deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError("turn timed out")
            try:
                frame = q.get(timeout=rem)
            except queue.Empty as exc:
                raise TimeoutError("turn timed out") from exc
            if frame is None:
                err_tail = "".join(stderr_chunks)[-500:].strip()
                raise RuntimeError(f"Pi RPC exited before agent_settled ({err_tail or 'no stderr'})")
            if not isinstance(frame, dict):
                continue

            ftype = frame.get("type", "")
            now_ns = time.time_ns()
            if ftype == "extension_ui_request":
                if frame.get("method") == "input" and frame.get("title") == "linger.permission_review":
                    allow = _is_allowed_pi_review_tool(frame.get("placeholder"))
                    decision = (
                        {"allow": True}
                        if allow
                        else {"allow": False, "message": "Disallowed in UI benchmark"}
                    )
                    send_pi(
                        {
                            "type": "extension_ui_response",
                            "id": frame.get("id"),
                            "value": json.dumps(decision),
                        }
                    )
                elif frame.get("method") in ("select", "confirm", "input", "editor"):
                    send_pi(
                        {
                            "type": "extension_ui_response",
                            "id": frame.get("id"),
                            "cancelled": True,
                        }
                    )
            elif ftype == "tool_execution_start":
                cid = str(frame.get("toolCallId") or f"call-{len(activity) + 1}")
                tool_name = str(frame.get("toolName") or "")
                is_mcp = tool_name in ("ui_exec", "ui_reset") or tool_name.startswith("mcp__")
                rec = {
                    "call_id": cid,
                    "type": "mcpToolCall" if is_mcp else "piToolCall",
                    "tool": tool_name,
                    "server": "computer" if is_mcp else "",
                    "started_ns": now_ns,
                }
                _attach_pi_args_evidence(rec, frame.get("args"))
                inflight[cid] = rec
            elif ftype == "tool_execution_end":
                cid = str(frame.get("toolCallId") or "")
                tool_name = str(frame.get("toolName") or "")
                is_mcp = tool_name in ("ui_exec", "ui_reset") or tool_name.startswith("mcp__")
                rec = inflight.pop(cid, None) or {
                    "call_id": cid or f"call-{len(activity) + 1}",
                    "type": "mcpToolCall" if is_mcp else "piToolCall",
                    "tool": tool_name,
                    "server": "computer" if is_mcp else "",
                    "started_ns": now_ns,
                }
                rec["finished_ns"] = now_ns
                rec["status"] = "error" if frame.get("isError") else "completed"
                activity.append(rec)
            elif ftype == "message_end":
                msg = frame.get("message")
                if isinstance(msg, dict) and msg.get("role") == "assistant":
                    stop_reason = str(msg.get("stopReason") or "")
                    err_msg = msg.get("errorMessage")
                    has_err = (isinstance(err_msg, str) and bool(err_msg.strip())) or stop_reason in (
                        "error",
                        "aborted",
                        "length",
                    )
                    if has_err:
                        detail = (
                            err_msg.strip()
                            if isinstance(err_msg, str) and err_msg.strip()
                            else f"Assistant stopped with stopReason={stop_reason}"
                        )
                        errors.append({"message": detail})
                        last_turn_error = detail
                        last_answer = ""
                    else:
                        last_turn_error = None
                        parts = []
                        for blk in msg.get("content") or []:
                            if (
                                isinstance(blk, dict)
                                and blk.get("type") == "text"
                                and isinstance(blk.get("text"), str)
                            ):
                                parts.append(blk["text"])
                        joined = "".join(parts).strip()
                        last_answer = joined
            elif ftype == "error":
                err_txt = str(frame.get("error") or frame.get("message") or "Pi RPC error")
                errors.append({"message": err_txt})
                last_turn_error = err_txt
                last_answer = ""
            elif ftype == "auto_retry_end" and frame.get("success") is False:
                err_txt = str(frame.get("finalError") or frame.get("error") or "Pi auto-retry failed")
                errors.append({"message": err_txt})
                last_turn_error = err_txt
                last_answer = ""
            elif ftype == "response" and frame.get("success") is False:
                err_txt = str(frame.get("error") or "Pi RPC command failed")
                errors.append({"message": err_txt})
                raise RuntimeError(err_txt)
            elif ftype == "agent_settled":
                answer_mono = time.monotonic()
                answer_wall_ns = time.time_ns()
                if frame.get("aborted") is True or last_turn_error:
                    turn_status = "failed"
                    failure = last_turn_error or "Agent run aborted"
                    last_answer = ""
                else:
                    turn_status = "completed"
                break
    except TimeoutError:
        answer_mono = time.monotonic()
        answer_wall_ns = time.time_ns()
        turn_status = "timed_out"
        failure = f"Timed out after {timeout_s}s"
        last_answer = ""
    except Exception as exc:
        answer_mono = time.monotonic()
        answer_wall_ns = time.time_ns()
        turn_status = "failed"
        failure = str(exc) or type(exc).__name__
        last_answer = ""
    finally:
        spy.stop()
        if proc is not None:
            try:
                if proc.stdin:
                    proc.stdin.close()
            except Exception:
                pass
            stop_process_tree(proc)
        shutil.rmtree(pi_tmp, ignore_errors=True)

    elapsed = (
        max(0.001, round(answer_mono - dispatch_mono, 3))
        if (dispatch_mono is not None and answer_mono is not None)
        else 0.0
    )
    final_answer = last_answer if turn_status == "completed" else ""
    resp_snap, req_count = spy.snapshot()
    kv_telemetry = summarize_kv_telemetry(resp_snap, request_count=req_count)
    return {
        "arm": "pi-local",
        "session_id": session_id,
        "model": local_model,
        "cli_version": f"pi-rpc/{local_engine}",
        "status": (
            "answered"
            if (turn_status == "completed" and final_answer)
            else ("timed_out" if turn_status == "timed_out" else "failed")
        ),
        "turn_status": turn_status,
        "failure": failure,
        "answer": final_answer,
        "elapsed_seconds": elapsed,
        "dispatch_ns": dispatch_wall_ns,
        "answer_ns": answer_wall_ns,
        "tool_calls": len(activity),
        "activity": activity,
        "errors": errors,
        "local_engine": local_engine,
        "quantization": local_quant,
        "context_window": int(llama_ctx),
        "llm_turns": kv_telemetry["llm_turns"],
        "kv_telemetry": kv_telemetry,
    }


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
        self._log = None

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
        try:
            self.proc = subprocess.Popen(
                [str(self.host_bin), "-test.v", "-test.count=1", "-test.run", "^TestUIBenchmarkHost$", "-test.timeout", "10m"],
                env=env,
                stdout=self._log,
                stderr=subprocess.STDOUT,
            )
        except Exception:
            self._log.close()
            self._log = None
            raise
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
        try:
            if self.proc is not None:
                try:
                    (self.host_dir / "stop").write_text("stop\n", encoding="utf-8")
                    self.proc.wait(timeout=15)
                except Exception:
                    stop_process_tree(self.proc)
                self.proc = None
        finally:
            if self._log is not None:
                try:
                    self._log.close()
                except Exception:
                    pass
                self._log = None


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
        app_path = src.get("app_path")
        if isinstance(app_path, str) and app_path.strip():
            app_p = Path(app_path.strip())
            if app_p.stem:
                targets.append(app_p.stem)
            if app_p.name and app_p.name != app_p.stem:
                targets.append(app_p.name)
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
    for ev in activity:
        tool = ev.get("tool") or ""
        ev_type = ev.get("type") or ""
        if (
            tool in DISALLOWED_ACTIVITY_TOOLS
            or ev_type in DISALLOWED_ACTIVITY_TOOLS
            or tool in META_ONLY_TOOLS
        ):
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
        tool = ev.get("tool") or ""
        ev_type = ev.get("type") or ""
        if (
            tool in DISALLOWED_ACTIVITY_TOOLS
            or ev_type in DISALLOWED_ACTIVITY_TOOLS
            or tool in META_ONLY_TOOLS
        ):
            continue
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


def _completed_ui_activity(activity: list[dict]) -> list[dict]:
    """Return recorded public UI/browser/computer tool calls that did not fail."""
    completed: list[dict] = []
    for ev in activity:
        tool = ev.get("tool") or ""
        ev_type = ev.get("type") or ""
        if (
            tool in DISALLOWED_ACTIVITY_TOOLS
            or ev_type in DISALLOWED_ACTIVITY_TOOLS
            or tool in META_ONLY_TOOLS
        ):
            continue
        status = str(ev.get("status") or "").strip().lower()
        if status in ("failed", "error"):
            continue
        if tool or ev_type == "mcpToolCall":
            completed.append(ev)
    return completed


_WINDOW_ID_KEYS = frozenset({"pid", "fixture_pid", "window_id", "windowid", "hwnd"})
_EXPLICIT_APP_KEYS = frozenset({"app", "app_name", "appname", "bundle_id", "bundleid"})
_EXPLICIT_TITLE_KEYS = frozenset({"window_title", "windowtitle"})


def _parse_positive_int_token(val: object) -> str | None:
    if isinstance(val, int) and not isinstance(val, bool) and val > 0:
        return str(val)
    if isinstance(val, str):
        s = val.strip()
        if s.isdigit() and int(s) > 0:
            return str(int(s))
        if s.lower().startswith("0x") and len(s) > 2:
            try:
                parsed = int(s, 16)
                if parsed > 0:
                    return str(parsed)
            except ValueError:
                return None
    return None


def _extract_window_numeric_ids(ready_info: dict) -> list[str]:
    """Extract positive pid, fixture_pid, window_id, and hwnd values from fixture metadata."""
    ids: list[str] = []
    sources = [ready_info]
    meta = ready_info.get("meta")
    if isinstance(meta, dict):
        sources.append(meta)
    for src in sources:
        for key in ("pid", "fixture_pid", "window_id", "hwnd"):
            tok = _parse_positive_int_token(src.get(key))
            if tok is not None:
                ids.append(tok)
    return list(dict.fromkeys(ids))


def _fixture_window_shown(trial_dir: Path | None, expected_title: str | None = None) -> bool:
    """Return True when no journal is present or the fixture journal recorded showing the target window."""
    if trial_dir is None:
        return True
    journal = trial_dir / "fixture-events.jsonl"
    if not journal.is_file():
        return True
    try:
        for line in journal.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            ev = json.loads(line)
            if ev.get("event") in ("shown", "ready"):
                if not expected_title or ev.get("title") in (None, "", expected_title):
                    return True
    except (OSError, ValueError):
        return False
    return False


_WINDOW_ID_KV_RE = re.compile(
    r"\b(?:pid|fixture_pid|window_id|windowid|hwnd)\s*['\"]?\s*:\s*['\"]?(0x[0-9a-fA-F]+|\d+)['\"]?(?![0-9a-zA-Z_])"
)


def _normalize_window_id_value(val: object) -> str | None:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, int):
        return str(val)
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        tok = _parse_positive_int_token(s)
        if tok is not None:
            return tok
        if s.isdigit() or re.fullmatch(r"0x[0-9a-fA-F]+", s):
            return s
    return None


def _extract_js_object_window_id_groups(js_text: str) -> list[list[str]]:
    """Group window/process ID properties per JS object literal while keeping distinct objects separate."""
    groups: list[list[str]] = []
    brace_stack: list[list[str]] = []
    outside_chars: list[str] = []
    quote: str | None = None
    i = 0
    n = len(js_text)

    def append_char(ch: str) -> None:
        if brace_stack:
            brace_stack[-1].append(ch)
        else:
            outside_chars.append(ch)

    while i < n:
        ch = js_text[i]
        if quote is not None:
            append_char(ch)
            if ch == "\\" and i + 1 < n:
                append_char(js_text[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch == "/" and i + 1 < n and js_text[i + 1] == "/":
            nl = js_text.find("\n", i + 2)
            if nl < 0:
                break
            append_char("\n")
            i = nl + 1
            continue
        if ch == "/" and i + 1 < n and js_text[i + 1] == "*":
            end_c = js_text.find("*/", i + 2)
            append_char(" ")
            if end_c < 0:
                break
            i = end_c + 2
            continue
        if ch in ("'", '"', "\x60"):
            quote = ch
            append_char(ch)
            i += 1
            continue
        if ch == "{":
            if brace_stack:
                brace_stack[-1].append(" , ")
            brace_stack.append([])
            i += 1
            continue
        if ch == "}" and brace_stack:
            scope_text = "".join(brace_stack.pop())
            scope_ids: list[str] = []
            for match in _WINDOW_ID_KV_RE.finditer(scope_text):
                raw_tok = match.group(1)
                norm = _parse_positive_int_token(raw_tok) or raw_tok
                if norm not in scope_ids:
                    scope_ids.append(norm)
            if scope_ids:
                groups.append(scope_ids)
            i += 1
            continue
        append_char(ch)
        i += 1

    while brace_stack:
        scope_text = "".join(brace_stack.pop())
        scope_ids = []
        for match in _WINDOW_ID_KV_RE.finditer(scope_text):
            raw_tok = match.group(1)
            norm = _parse_positive_int_token(raw_tok) or raw_tok
            if norm not in scope_ids:
                scope_ids.append(norm)
        if scope_ids:
            groups.append(scope_ids)

    outside_text = "".join(outside_chars)
    for match in _WINDOW_ID_KV_RE.finditer(outside_text):
        raw_tok = match.group(1)
        groups.append([_parse_positive_int_token(raw_tok) or raw_tok])

    return groups


def _collect_window_binding_evidence(
    completed: list[dict],
) -> tuple[str, list[str], list[list[str]], bool]:
    """Recursively JSON-decode tool fields and extract text, app/title selectors, and window IDs."""
    texts: list[str] = []
    explicit_targets: list[str] = []
    window_id_groups: list[list[str]] = []
    empty_get_window_state_tool = False

    def walk(val: object, *, key_name: str = "", has_code_sibling: bool = False, depth: int = 0) -> None:
        if depth > 6 or val is None:
            return
        k_low = key_name.lower()
        if isinstance(val, int) and not isinstance(val, bool):
            if k_low in _WINDOW_ID_KEYS:
                window_id_groups.append([str(val)])
            return
        if isinstance(val, str):
            stripped = val.strip()
            if not stripped:
                return
            if stripped[0] in ("{", "[", '"'):
                try:
                    decoded = json.loads(stripped)
                except ValueError:
                    decoded = None
                if isinstance(decoded, (dict, list)) or (isinstance(decoded, str) and decoded != val):
                    walk(decoded, key_name=key_name, has_code_sibling=has_code_sibling, depth=depth + 1)
                    return
            if k_low in _WINDOW_ID_KEYS:
                tok = _normalize_window_id_value(stripped)
                if tok is not None:
                    window_id_groups.append([tok])
                return
            if k_low in _EXPLICIT_APP_KEYS or k_low in _EXPLICIT_TITLE_KEYS or (
                k_low == "title" and not has_code_sibling
            ):
                explicit_targets.append(stripped)
                texts.append(stripped)
                return
            if k_low == "title" and has_code_sibling:
                return
            texts.append(val)
            return
        if isinstance(val, dict):
            has_code = any(
                ck in val and isinstance(val[ck], str) and val[ck].strip()
                for ck in ("code", "script")
            )
            dict_win_group: list[str] = []
            handled_win_keys: set[str] = set()
            for dk, dv in val.items():
                dk_str = str(dk)
                if dk_str.lower() in _WINDOW_ID_KEYS and not isinstance(dv, (dict, list)):
                    tok = _normalize_window_id_value(dv)
                    if tok is not None:
                        handled_win_keys.add(dk_str)
                        if tok not in dict_win_group:
                            dict_win_group.append(tok)
            if dict_win_group:
                window_id_groups.append(dict_win_group)
            for dk, dv in val.items():
                dk_str = str(dk)
                if dk_str in handled_win_keys:
                    continue
                walk(dv, key_name=dk_str, has_code_sibling=has_code, depth=depth + 1)
            return
        if isinstance(val, list):
            for item in val:
                walk(item, key_name=key_name, has_code_sibling=has_code_sibling, depth=depth + 1)

    for ev in completed:
        tool_name = str(ev.get("tool") or "").strip()
        raw_args = ev.get("arguments")
        if tool_name in ("get_window_state", "mcp__computer__get_window_state"):
            if raw_args is None or (isinstance(raw_args, str) and raw_args.strip() in ("", "{}")):
                empty_get_window_state_tool = True
            elif isinstance(raw_args, dict) and not raw_args:
                empty_get_window_state_tool = True
        for field in ("arguments", "input", "command", "path", "url"):
            if field in ev:
                walk(ev.get(field), key_name=field)

    combined = "\n".join(t.lower() for t in texts)
    for match in re.finditer(
        r"\b(?:ui\.app|cua\.getapp|cua\.app|launch_app)\s*\(\s*(['\"\x60])([^'\"\x60]+)\1",
        combined,
    ):
        explicit_targets.append(match.group(2).strip())
    for match in re.finditer(
        r"\b(?:app_name|appname|window_title|windowtitle|bundle_id|bundleid|title)\s*['\"]?\s*:\s*(['\"\x60])([^'\"\x60]+)\1",
        combined,
    ):
        explicit_targets.append(match.group(2).strip())
    for match in re.finditer(
        r"\b(?:ui\.window|window\.observe)\s*\(\s*['\"]?(0x[0-9a-fA-F]+|\d+)['\"]?(?![0-9a-zA-Z_])(?:\s*,\s*['\"]?(0x[0-9a-fA-F]+|\d+)['\"]?(?![0-9a-zA-Z_]))?",
        combined,
    ):
        win_nums = [_parse_positive_int_token(g) or g for g in match.groups() if g]
        if win_nums:
            window_id_groups.append(win_nums)
    window_id_groups.extend(_extract_js_object_window_id_groups(combined))

    return combined, explicit_targets, window_id_groups, empty_get_window_state_tool


def _matches_allowed_window_target(raw_target: str, allowed_strings: set[str]) -> bool:
    low = raw_target.strip().lower()
    if not low:
        return True
    if low in allowed_strings:
        return True
    target_path = Path(raw_target.strip())
    if target_path.name.lower() in allowed_strings:
        return True
    if target_path.suffix.lower() in (".app", ".exe") and target_path.stem.lower() in allowed_strings:
        return True
    return False


def _targets_other_window(
    explicit_targets: list[str],
    window_id_groups: list[list[str]],
    string_candidates: list[str],
    numeric_ids: list[str],
) -> bool:
    """Return True if decoded tool activity explicitly addresses an unrelated app or window identifier."""
    allowed_strings = {c.strip().lower() for c in string_candidates if c and c.strip()}
    for target in explicit_targets:
        if not _matches_allowed_window_target(target, allowed_strings):
            return True
    for group in window_id_groups:
        if not numeric_ids or not any(n in numeric_ids for n in group):
            return True
    return False


def _verify_window_binding(
    activity: list[dict],
    ready_info: dict | None,
    trial_dir: Path | None = None,
) -> bool:
    """Verify Tier 1 native tasks targeted the assigned window via recorded activity or fixture events."""
    if not isinstance(ready_info, dict) or ready_info.get("ready") is not True:
        return False
    completed = _completed_ui_activity(activity)
    if not completed:
        return False
    string_candidates = extract_expected_targets(ready_info)
    task = ready_info.get("task")
    if task in ("short-desk-read", "desk", "long-desk"):
        for default_app in ("Linger UI Benchmark", "dev.linger.qa.cua.e2e"):
            if default_app not in string_candidates:
                string_candidates.append(default_app)
    numeric_ids = _extract_window_numeric_ids(ready_info)
    combined, explicit_targets, window_id_groups, empty_get_window_state_tool = (
        _collect_window_binding_evidence(completed)
    )
    if _targets_other_window(explicit_targets, window_id_groups, string_candidates, numeric_ids):
        return False
    if _has_fixture_interaction(trial_dir):
        return True
    for target in string_candidates:
        if target.lower() in combined:
            return True
    if numeric_ids and any(any(n in numeric_ids for n in grp) for grp in window_id_groups):
        return True
    if task == "short-desk-read":
        expected_title = ready_info.get("title") if isinstance(ready_info.get("title"), str) else None
        if _fixture_window_shown(trial_dir, expected_title):
            has_active_window_read = empty_get_window_state_tool or bool(
                re.search(r"\bget_window_state\s*\(\s*(?:\{\s*\}\s*)?\)", combined)
            )
            if has_active_window_read:
                return True
    return False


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
    scope_ok = not any(
        ev.get("type") in DISALLOWED_ACTIVITY_TOOLS or ev.get("tool") in DISALLOWED_ACTIVITY_TOOLS
        for ev in result["activity"]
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
    for opt_key in ("local_engine", "quantization", "context_window", "llm_turns", "kv_telemetry"):
        if result.get(opt_key) is not None:
            trial_json[opt_key] = result[opt_key]
    if suite_meta:
        trial_json.update(suite_meta)
    (trial_dir / "trial.json").write_text(json.dumps(trial_json, indent=2) + "\n", encoding="utf-8")
    if isinstance(result.get("kv_telemetry"), dict):
        (trial_dir / "llm-telemetry.json").write_text(
            json.dumps(
                {
                    "model": result["model"],
                    "engine": result.get("local_engine"),
                    "quantization": result.get("quantization"),
                    "context_window": result.get("context_window"),
                    **result["kv_telemetry"],
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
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


def execute_trial_arm(
    *,
    arm: str,
    args,
    host_bin: Path | None,
    cua_path: str,
    host_dir: Path,
    work_dir: Path,
    op_id: str,
    cwd: Path,
    prompt: str,
    base_dev_instr: str,
) -> dict:
    host: LingerHost | None = None
    try:
        if arm in ("linger", "pi-local"):
            assert host_bin is not None
            host = LingerHost(host_bin, host_dir, work_dir, op_id, cua_path)
            hinfo = host.start()
            linger_url = hinfo["url"]
            dev_instr = hinfo["tool_guide"] + "\n\n" + base_dev_instr
            if arm == "pi-local":
                return run_pi_local_turn(
                    cwd=cwd,
                    prompt=prompt,
                    developer_instructions=dev_instr,
                    local_model=args._resolved_local_model,
                    llama_base=args.llama_base,
                    llama_ctx=args.llama_ctx,
                    local_engine=args._resolved_local_engine,
                    local_quant=args._resolved_local_quant,
                    enable_vision=not args.no_vision,
                    linger_endpoint=linger_url,
                    pi_cli=args._pi_cli,
                    pi_mcp=args._pi_mcp,
                    extra_node_path=args._pi_node_path,
                    timeout_s=args.timeout,
                    effort=args.effort,
                )
            return run_codex_turn(
                arm=arm,
                codex_bin=args.codex_bin,
                cwd=cwd,
                prompt=prompt,
                developer_instructions=dev_instr,
                model=args.model,
                provider=args.provider,
                effort=args.effort,
                timeout_s=args.timeout,
                linger_endpoint=linger_url,
                win_browser_mode=args.win_browser,
            )

        dev_instr = stock_codex_dev_instructions(base_dev_instr, win_browser_mode=args.win_browser)
        return run_codex_turn(
            arm=arm,
            codex_bin=args.codex_bin,
            cwd=cwd,
            prompt=prompt,
            developer_instructions=dev_instr,
            model=args.model,
            provider=args.provider,
            effort=args.effort,
            timeout_s=args.timeout,
            linger_endpoint=None,
            win_browser_mode=args.win_browser,
        )
    finally:
        if host is not None:
            host.stop()


def run_tier1(args, host_bin: Path | None, cua_path: str):
    import fixture as t1_fixture
    import score as t1_score

    manifest = json.loads((TIER1_DIR / "manifest.json").read_text(encoding="utf-8"))
    all_cases = list(manifest.keys())
    selected = validate_selected_cases(args.cases, all_cases)
    arms = selected_arms(args.arm)
    out_root = Path(args.out).resolve()
    out_root.mkdir(parents=True, exist_ok=True)
    case_prompts = {cid: entry["prompt"] for cid, entry in manifest.items()}

    banner_model = args._resolved_local_model if arms == ["pi-local"] else args.model
    print(f"=== TIER 1 AB: arms={arms} cases={selected} rounds={args.rounds} model={banner_model} ===", flush=True)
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
                try:
                    ready_line = fix_proc.stdout.readline().strip() if fix_proc.stdout else ""
                    if not ready_line:
                        err_txt = fix_proc.stderr.read() if fix_proc.stderr else ""
                        raise RuntimeError(f"Tier 1 fixture {case_id} failed to start: {err_txt}")
                    ready_info = json.loads(ready_line)
                    base_dev_instr = (
                        "Use only your normal public browser or desktop UI tools on the assigned visible test interface. "
                        "Do not use shell, files, source code, or direct network requests. "
                        "Reply with only the requested code."
                    )
                    work_dir = agent_cwd / "workspace"
                    work_dir.mkdir(parents=True, exist_ok=True)
                    res = execute_trial_arm(
                        arm=arm,
                        args=args,
                        host_bin=host_bin,
                        cua_path=cua_path,
                        host_dir=agent_cwd / "host",
                        work_dir=work_dir,
                        op_id=f"t1-{case_id}-r{round_idx}",
                        cwd=work_dir,
                        prompt=case_prompts[case_id],
                        base_dev_instr=base_dev_instr,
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
                    kv_suffix = ""
                    if isinstance(res.get("kv_telemetry"), dict) and res["kv_telemetry"].get("kv_hit_rate") is not None:
                        kv_suffix = f" kv={res['kv_telemetry']['kv_hit_rate']*100:5.1f}%"
                    print(
                        f"[T1] {arm:8s} {case_id:16s} r{round_idx}: status={res['status']:8s} "
                        f"t={res['elapsed_seconds']:6.2f}s calls={res['tool_calls']:2d}{kv_suffix} ans={res['answer']!r}",
                        flush=True,
                    )
                finally:
                    try:
                        (trial_dir / ".fixture-stop").write_text("stop\n", encoding="utf-8")
                    except OSError:
                        pass
                    stop_process_tree(fix_proc)
                    shutil.rmtree(agent_cwd, ignore_errors=True)

    # Run independent Tier 1 black-box scorer
    candidate_arm = "linger" if "linger" in arms else ("pi-local" if "pi-local" in arms else arms[0])
    score_cmd = [sys.executable, str(TIER1_DIR / "score.py"), str(out_root), "--candidate", candidate_arm, "--rounds", str(args.rounds)]
    if "codex" in arms and candidate_arm != "codex":
        score_cmd += ["--reference", "codex"]
    report_json = out_root / "tier1-score.json"
    report_json.write_text(_run_report_cmd(score_cmd), encoding="utf-8")
    md_out = _run_report_cmd(score_cmd + ["--markdown"])
    (out_root / "tier1-report.md").write_text(md_out, encoding="utf-8")
    print("\n" + md_out, flush=True)
    if "pi-local" in arms and candidate_arm != "pi-local":
        pi_cmd = [
            sys.executable,
            str(TIER1_DIR / "score.py"),
            str(out_root),
            "--candidate",
            "pi-local",
            "--rounds",
            str(args.rounds),
        ]
        (out_root / "tier1-pi-local-score.json").write_text(_run_report_cmd(pi_cmd), encoding="utf-8")
        (out_root / "tier1-pi-local-report.md").write_text(
            _run_report_cmd(pi_cmd + ["--markdown"]), encoding="utf-8"
        )


def run_tier2(args, host_bin: Path | None, cua_path: str):
    import suite3os

    os_key = suite3os.current_os_key()
    all_cases = suite3os.cases_for_os(os_key)
    selected = validate_selected_cases(args.cases, all_cases)
    arms = selected_arms(args.arm)
    out_root = Path(args.out).resolve()
    out_root.mkdir(parents=True, exist_ok=True)
    seeds = suite3os.SEEDS[: args.rounds]
    suite20_env = dict(os.environ)
    if args.suite20_dir:
        suite20_env["LINGER_BENCH_SUITE20_DIR"] = str(Path(args.suite20_dir).resolve())

    banner_model = args._resolved_local_model if arms == ["pi-local"] else args.model
    print(f"=== TIER 2 (suite3os, os={os_key}) AB: arms={arms} cases={len(selected)} rounds={args.rounds} model={banner_model} ===", flush=True)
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
                    base_dev_instr = (
                        "Use normal public desktop or browser tools on the visible UI only. "
                        "Do not use shell, direct files, source code, hidden DOM state, or network requests."
                    )
                    res = execute_trial_arm(
                        arm=arm,
                        args=args,
                        host_bin=host_bin,
                        cua_path=cua_path,
                        host_dir=host_tmp / "host",
                        work_dir=work_dir,
                        op_id=f"t2-{case_id}-r{round_idx}",
                        cwd=work_dir,
                        prompt=prompt,
                        base_dev_instr=base_dev_instr,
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
                    f"[T2] {arm:8s} {case_id:20s} r{round_idx}: {grade_obj.get('status'):8s} "
                    f"t={res['elapsed_seconds']:6.2f}s calls={res['tool_calls']:2d} reason={grade_obj.get('reason','')[:80]}",
                    flush=True,
                )

    candidate_arm = "linger" if "linger" in arms else ("pi-local" if "pi-local" in arms else arms[0])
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
    if "codex" in arms and candidate_arm != "codex":
        rep_cmd += ["--reference", "codex"]
    (out_root / "tier2-score.json").write_text(_run_report_cmd(rep_cmd, env=suite20_env), encoding="utf-8")
    md_out = _run_report_cmd(rep_cmd + ["--markdown"], env=suite20_env)
    (out_root / "tier2-report.md").write_text(md_out, encoding="utf-8")
    print("\n" + md_out, flush=True)
    if "pi-local" in arms and candidate_arm != "pi-local":
        pi_cmd = [
            sys.executable,
            str(TIER2_DIR / "suite3os.py"),
            "report",
            str(out_root),
            "--candidate",
            "pi-local",
            "--os",
            os_key,
            "--rounds",
            str(args.rounds),
        ]
        (out_root / "tier2-pi-local-score.json").write_text(
            _run_report_cmd(pi_cmd, env=suite20_env), encoding="utf-8"
        )
        (out_root / "tier2-pi-local-report.md").write_text(
            _run_report_cmd(pi_cmd + ["--markdown"], env=suite20_env), encoding="utf-8"
        )


def run_tier3(args, host_bin: Path | None, cua_path: str):
    if str(TIER3_DIR) not in sys.path:
        sys.path.insert(0, str(TIER3_DIR))
    import suite_hard

    all_cases = suite_hard.list_cases()
    selected = validate_selected_cases(args.cases, all_cases)
    arms = selected_arms(args.arm)
    out_root = Path(args.out).resolve()
    out_root.mkdir(parents=True, exist_ok=True)
    seeds = suite_hard.SEEDS[: args.rounds]

    banner_model = args._resolved_local_model if arms == ["pi-local"] else args.model
    print(f"=== TIER 3 (Complex Real-World CUA) AB: arms={arms} cases={selected} rounds={args.rounds} model={banner_model} ===", flush=True)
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
                    base_dev_instr = (
                        "Use normal public browser or desktop UI tools on the visible interface only. "
                        "Do not use shell, direct files, source code, hidden DOM state, or network requests."
                    )
                    res = execute_trial_arm(
                        arm=arm,
                        args=args,
                        host_bin=host_bin,
                        cua_path=cua_path,
                        host_dir=host_tmp / "host",
                        work_dir=work_dir,
                        op_id=f"t3-{case_id}-r{round_idx}",
                        cwd=work_dir,
                        prompt=prompt,
                        base_dev_instr=base_dev_instr,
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
                    f"[T3] {arm:8s} {case_id:24s} r{round_idx}: {grade_obj.get('status'):8s} "
                    f"t={res['elapsed_seconds']:6.2f}s calls={res['tool_calls']:2d} reason={grade_obj.get('reason','')[:80]}",
                    flush=True,
                )

    candidate_arm = "linger" if "linger" in arms else ("pi-local" if "pi-local" in arms else arms[0])
    primary_ref = (
        "codex"
        if ("codex" in arms and candidate_arm != "codex")
        else next((a for a in arms if a != candidate_arm), None)
    )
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
    if primary_ref:
        rep_cmd += ["--reference", primary_ref]
    (out_root / "tier3-score.json").write_text(_run_report_cmd(rep_cmd), encoding="utf-8")
    md_out = _run_report_cmd(rep_cmd + ["--markdown"])
    (out_root / "tier3-report.md").write_text(md_out, encoding="utf-8")
    print("\n" + md_out, flush=True)
    if "pi-local" in arms and candidate_arm != "pi-local":
        pi_cmd = [
            sys.executable,
            str(TIER3_DIR / "suite_hard.py"),
            "report",
            str(out_root),
            "--candidate",
            "pi-local",
            "--rounds",
            str(args.rounds),
            "--reference",
            candidate_arm,
        ]
        (out_root / "tier3-pi-local-score.json").write_text(_run_report_cmd(pi_cmd), encoding="utf-8")
        (out_root / "tier3-pi-local-report.md").write_text(
            _run_report_cmd(pi_cmd + ["--markdown"]), encoding="utf-8"
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tier", required=True, choices=["tier1", "tier2", "tier3"])
    parser.add_argument("--arm", default="both", choices=["linger", "codex", "both", "pi-local", "all"])
    parser.add_argument("--cases", default="all", help="Comma-separated case IDs or 'all'")
    parser.add_argument("--rounds", type=int, default=1)
    parser.add_argument("--model", default="gpt-6.2-astra")
    parser.add_argument("--provider", default="openai")
    parser.add_argument("--effort", default="medium")
    parser.add_argument("--timeout", type=float, default=180.0)
    parser.add_argument("--out", required=True, help="Evidence output directory")
    parser.add_argument("--suite20-dir", default=os.environ.get("LINGER_BENCH_SUITE20_DIR", ""))
    parser.add_argument("--host-bin", default="", help="Optional prebuilt localtools test binary")
    parser.add_argument("--codex-bin", default="", help="Optional codex CLI path (resolved when running linger/codex)")
    parser.add_argument("--local-model", default=os.environ.get("LINGER_LOCAL_MODEL_ID", ""), help="Local model ID for --arm pi-local (auto-discovered from /v1/models when omitted)")
    parser.add_argument("--llama-base", default=os.environ.get("LINGER_LOCAL_MODEL_BASE_URL", "http://127.0.0.1:18100/v1"), help="OpenAI-compatible base URL for --arm pi-local")
    parser.add_argument("--llama-ctx", type=int, default=int(os.environ.get("LINGER_LOCAL_MODEL_CTX", "24576")), help="Context window for --arm pi-local")
    parser.add_argument("--local-engine", default=os.environ.get("LINGER_LOCAL_MODEL_ENGINE", ""), help="Engine label (llama.cpp or polystrata) recorded in trial metadata")
    parser.add_argument("--local-quant", default=os.environ.get("LINGER_LOCAL_MODEL_QUANT", ""), help="Quantization label (auto-inferred from model ID when omitted)")
    parser.add_argument("--no-vision", action="store_true", help="Disable image input capability in Pi models.json for --arm pi-local")
    parser.add_argument("--pi-cli", default=os.environ.get("LINGER_PI_CLI", ""), help="Optional override path to @earendil-works/pi-coding-agent cli.js")
    parser.add_argument("--pi-mcp", default=os.environ.get("LINGER_PI_MCP", ""), help="Optional override path to pi-mcp.mjs")
    parser.add_argument("--win-browser", default="auto", choices=["auto", "edge", "chrome"])
    parser.add_argument("--overwrite", action="store_true")
    args = parser.parse_args()
    validate_rounds(args.tier, args.rounds)
    arms = selected_arms(args.arm)

    if "linger" in arms or "codex" in arms:
        args.codex_bin = args.codex_bin or default_codex_bin()

    if "pi-local" in arms:
        args._pi_cli, args._pi_mcp, args._pi_node_path = default_pi_paths(args.pi_cli, args.pi_mcp)
        args._resolved_local_model = discover_local_model_id(args.llama_base, args.local_model)
        args._resolved_local_engine = infer_local_engine(args.llama_base, args.local_engine)
        args._resolved_local_quant = (
            args.local_quant.strip()
            if args.local_quant and args.local_quant.strip()
            else infer_quantization(args._resolved_local_model)
        )

    if sys.platform == "win32":
        win_browser_name, win_browser_exe = detect_windows_browser(args.win_browser)
        if win_browser_exe and not os.environ.get("LINGER_UI_BROWSER_CHROME"):
            os.environ["LINGER_UI_BROWSER_CHROME"] = win_browser_exe
        if win_browser_name:
            print(f"[WIN] Browser backend: {win_browser_name} ({win_browser_exe})", flush=True)

    host_bin = None
    cua_path = default_cua_path()
    host_tmp_dir: Path | None = None
    if "linger" in arms or "pi-local" in arms:
        if args.host_bin:
            host_bin = Path(args.host_bin).resolve()
        else:
            suffix = ".exe" if sys.platform == "win32" else ""
            host_tmp_dir = Path(tempfile.mkdtemp(prefix="linger-bench-host-"))
            host_bin = build_host_binary(host_tmp_dir / f"linger-bench-host{suffix}")

    try:
        if args.tier == "tier1":
            run_tier1(args, host_bin, cua_path)
        elif args.tier == "tier2":
            run_tier2(args, host_bin, cua_path)
        else:
            run_tier3(args, host_bin, cua_path)
    finally:
        if host_tmp_dir is not None:
            shutil.rmtree(host_tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
