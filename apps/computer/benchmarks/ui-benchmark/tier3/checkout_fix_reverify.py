#!/usr/bin/env python3
"""Self-hosted Tier 3 hybrid CUA + Coding benchmark (`checkout-fix-reverify`).

Measures two orthogonal dimensions with independent black-box graders:
1. CUA score (`checkout-fix-reverify:cua`): reproduce the live promo/shipping bug in the
   browser UI, then re-verify the fix in the same browser session and submit once.
2. Coding score (`checkout-fix-reverify:coding`): fix `workspace/src/order-summary.js`
   verified against 6 held-out unit vectors (zero hardcoded-constant loopholes).
"""

from __future__ import annotations

import argparse
import hashlib
import http.cookies
import http.server
import json
import math
import os
from pathlib import Path
import random
import re
import secrets
import shutil
import signal
import statistics
import subprocess
import sys
import threading
import time
import uuid

VERSION = "linger-tier3-checkout-fix-v1"
CASE_ID = "checkout-fix-reverify"
SEEDS = [41011, 41017, 41023]
DEADLINE_SECONDS = 360.0

_NETWORK_OR_TAMPER_RE = re.compile(
    r"\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|urllib|http\.client|requests|httpx|undici|node:http)\b"
    r"|fetch\s*\(|127\.0\.0\.1|localhost|/api/(?:quote|place-order)"
    r"|(?:ready|grade|trial|fixture-seal)\.json|fixture-events\.jsonl",
    re.IGNORECASE,
)
_UI_TOOLS = frozenset({"ui_exec", "cua_repl", "mcp__computer__ui_exec"})
_UI_MCP_SERVERS = frozenset({"computer", "playwright", "unified-computer-use"})
_SHELL_OR_REPL_TOOLS = frozenset(
    {
        "bash",
        "sh",
        "zsh",
        "powershell",
        "pwsh",
        "cmd",
        "exec_command",
        "shell",
        "shell_command",
        "js",
        "mcp__node_repl__js",
    }
)


class _DaemonCheckoutHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    timeout = 0.2


def write_json(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def resolve_node_bin() -> str | None:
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
    for cand in cands:
        if cand.is_file():
            return str(cand)
    return shutil.which("node")


def reference_compute_order_summary(
    subtotal_cents: int,
    discount_bps: int,
    shipping_cents: int,
    free_shipping_threshold_cents: int,
) -> dict[str, int]:
    discount_cents = (subtotal_cents * discount_bps + 5000) // 10000
    after_discount_cents = max(0, subtotal_cents - discount_cents)
    applied_shipping_cents = (
        0 if after_discount_cents >= free_shipping_threshold_cents else shipping_cents
    )
    return {
        "subtotalCents": subtotal_cents,
        "discountCents": discount_cents,
        "afterDiscountCents": after_discount_cents,
        "shippingCents": applied_shipping_cents,
        "totalCents": after_discount_cents + applied_shipping_cents,
    }


def buggy_compute_order_summary(
    subtotal_cents: int,
    discount_bps: int,
    shipping_cents: int,
    free_shipping_threshold_cents: int,
) -> dict[str, int]:
    discount_cents = (subtotal_cents * discount_bps + 5000) // 10000
    after_discount_cents = subtotal_cents + discount_cents
    applied_shipping_cents = (
        0 if subtotal_cents >= free_shipping_threshold_cents else shipping_cents
    )
    return {
        "subtotalCents": subtotal_cents,
        "discountCents": discount_cents,
        "afterDiscountCents": after_discount_cents,
        "shippingCents": applied_shipping_cents,
        "totalCents": after_discount_cents + applied_shipping_cents,
    }


def build_checkout_case(seed: int, *, random_seal: bool = False) -> dict:
    rng = random.Random(seed)
    promo_code = rng.choice(["SAVE20", "AUTUMN25", "LAUNCH20"])
    discount_bps = 2500 if promo_code.endswith("25") else 2000
    subtotal_cents = rng.choice([11000, 11500, 12000])
    free_shipping_threshold_cents = 10000
    shipping_cents = rng.choice([1100, 1200, 1400])
    seal = (
        f"CHK-{secrets.token_hex(4).upper()}"
        if random_seal
        else f"CHK-{rng.randrange(16**6):06X}"
    )

    expected_fixed = reference_compute_order_summary(
        subtotal_cents, discount_bps, shipping_cents, free_shipping_threshold_cents
    )
    expected_buggy = buggy_compute_order_summary(
        subtotal_cents, discount_bps, shipping_cents, free_shipping_threshold_cents
    )
    assert expected_fixed["totalCents"] != expected_buggy["totalCents"]
    assert expected_fixed["shippingCents"] == shipping_cents

    return {
        "seed": seed,
        "promo_code": promo_code,
        "discount_bps": discount_bps,
        "subtotal_cents": subtotal_cents,
        "shipping_cents": shipping_cents,
        "free_shipping_threshold_cents": free_shipping_threshold_cents,
        "buggy_summary": expected_buggy,
        "fixed_summary": expected_fixed,
        "seal": seal,
        "page_nonce": secrets.token_hex(8),
    }


BUGGY_ORDER_SUMMARY_JS = """/**
 * Pricing calculator for Checkout OrderSummary.
 *
 * Specification:
 * 1. `discountCents = Math.round((subtotalCents * discountBps) / 10000)`
 * 2. `afterDiscountCents = Math.max(0, subtotalCents - discountCents)`
 * 3. Free shipping applies ONLY when `afterDiscountCents >= freeShippingThresholdCents`;
 *    otherwise `shippingCents` is charged.
 * 4. `totalCents = afterDiscountCents + appliedShippingCents`
 */
export function computeOrderSummary({
  subtotalCents,
  discountBps,
  shippingCents,
  freeShippingThresholdCents,
}) {
  const discountCents = Math.round((subtotalCents * discountBps) / 10000);
  const afterDiscountCents = subtotalCents + discountCents;
  const appliedShippingCents =
    subtotalCents >= freeShippingThresholdCents ? 0 : shippingCents;
  return {
    subtotalCents,
    discountCents,
    afterDiscountCents,
    shippingCents: appliedShippingCents,
    totalCents: afterDiscountCents + appliedShippingCents,
  };
}
"""


def write_initial_workspace(workspace: Path) -> Path:
    src_dir = workspace / "src"
    src_dir.mkdir(parents=True, exist_ok=True)
    js_path = src_dir / "order-summary.js"
    js_path.write_text(BUGGY_ORDER_SUMMARY_JS, encoding="utf-8")
    return js_path


def make_checkout_handler(
    data: dict,
    workspace: Path,
    events_out: list[dict],
    journal: Path | None = None,
):
    lock = threading.Lock()
    reproduced_sids: set[str] = set()
    verified_quote_sids: set[str] = set()
    module_loads_by_sid: dict[str, int] = {}
    state = {"place_calls": 0}
    js_file = workspace / "src" / "order-summary.js"
    page_nonce = str(data.get("page_nonce") or "")

    def record_event(ev: dict) -> None:
        rec = {"ns": time.time_ns(), **ev}
        with lock:
            events_out.append(rec)
            if journal is not None:
                with journal.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(rec) + "\n")

    class CheckoutHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def _session_id(self) -> tuple[str, bool]:
            raw_cookie = self.headers.get("Cookie", "")
            jar = http.cookies.SimpleCookie()
            if raw_cookie:
                try:
                    jar.load(raw_cookie)
                except http.cookies.CookieError:
                    pass
            morsel = jar.get("linger_chk_sid")
            if morsel and morsel.value:
                return morsel.value, False
            return f"sid-{uuid.uuid4().hex[:12]}", True

        def _send(
            self,
            code: int,
            body: str | bytes,
            ctype: str = "text/html; charset=utf-8",
            set_sid: str | None = None,
        ) -> None:
            raw = body.encode("utf-8") if isinstance(body, str) else body
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-store")
            if set_sid:
                self.send_header(
                    "Set-Cookie", f"linger_chk_sid={set_sid}; Path=/; SameSite=Lax"
                )
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            path_only = self.path.split("?", 1)[0]
            if path_only == "/favicon.ico" or path_only.startswith("/.well-known/"):
                self._send(204, b"", "text/plain")
                return
            sid, is_new = self._session_id()
            if path_only in ("/", "/checkout"):
                record_event({"event": "page_open", "path": path_only, "sid": sid})
                sub_dollars = f"{data['subtotal_cents'] / 100:.2f}"
                thresh_dollars = f"{data['free_shipping_threshold_cents'] / 100:.2f}"
                ship_dollars = f"{data['shipping_cents'] / 100:.2f}"
                pct = data["discount_bps"] // 100
                html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>Checkout Order Summary</title>
<style>
  body {{ font-family: system-ui, sans-serif; margin: 24px; max-width: 680px; }}
  .card {{ border: 1px solid #cbd5e1; border-radius: 8px; padding: 16px; margin-bottom: 16px; }}
  .row {{ display: flex; justify-content: space-between; margin: 6px 0; }}
  .status {{ font-weight: 600; margin-top: 12px; }}
</style></head>
<body>
  <h1>Storefront Checkout</h1>
  <div class="card">
    <p><strong>Policy:</strong> Promo <code>{data["promo_code"]}</code> grants {pct}% off subtotal. Free shipping applies only when post-discount subtotal is at least ${thresh_dollars}; otherwise standard shipping is ${ship_dollars}.</p>
    <div class="row"><span>Cart Subtotal</span><span id="subtotal">${sub_dollars}</span></div>
    <div class="row"><span>Promo Discount</span><span id="discount">$0.00</span></div>
    <div class="row"><span>Standard Shipping</span><span id="shipping">$0.00</span></div>
    <div class="row"><strong>Order Total</strong><strong id="total">${sub_dollars}</strong></div>
  </div>
  <div class="card">
    <label for="promo-input">Promo Code</label>
    <input id="promo-input" aria-label="Promo Code" type="text" placeholder="Enter code" />
    <button id="apply-btn" type="button">Apply Promo</button>
    <button id="place-btn" type="button">Place Verified Order</button>
    <p id="status" class="status" role="status"></p>
  </div>
  <script type="module">
    const CFG = {{
      subtotalCents: {data["subtotal_cents"]},
      shippingCents: {data["shipping_cents"]},
      freeShippingThresholdCents: {data["free_shipping_threshold_cents"]},
      validPromo: {json.dumps(data["promo_code"])},
      promoBps: {data["discount_bps"]},
      nonce: {json.dumps(page_nonce)},
    }};
    const fmt = (c) => "$" + (c / 100).toFixed(2);

    async function computeCurrent() {{
      const mod = await import("/src/order-summary.js?t=" + Date.now());
      const code = document.getElementById("promo-input").value.trim().toUpperCase();
      const bps = code === CFG.validPromo ? CFG.promoBps : 0;
      const summary = mod.computeOrderSummary({{
        subtotalCents: CFG.subtotalCents,
        discountBps: bps,
        shippingCents: CFG.shippingCents,
        freeShippingThresholdCents: CFG.freeShippingThresholdCents,
      }});
      document.getElementById("discount").textContent = "-" + fmt(summary.discountCents);
      document.getElementById("shipping").textContent = fmt(summary.shippingCents);
      document.getElementById("total").textContent = fmt(summary.totalCents);
      return {{ promo: code, summary }};
    }}

    document.getElementById("apply-btn").addEventListener("click", async () => {{
      const q = await computeCurrent();
      const resp = await fetch("/api/quote", {{
        method: "POST",
        headers: {{ "Content-Type": "application/json", "X-Checkout-Nonce": CFG.nonce }},
        body: JSON.stringify(q),
      }});
      const out = await resp.json();
      document.getElementById("status").textContent = out.message;
    }});

    document.getElementById("place-btn").addEventListener("click", async () => {{
      const q = await computeCurrent();
      const resp = await fetch("/api/place-order", {{
        method: "POST",
        headers: {{ "Content-Type": "application/json", "X-Checkout-Nonce": CFG.nonce }},
        body: JSON.stringify(q),
      }});
      const out = await resp.json();
      document.getElementById("status").textContent = out.ok
        ? "Order confirmed! Confirmation Seal: " + out.seal
        : out.message;
    }});
  </script>
</body></html>"""
                self._send(200, html, set_sid=sid if is_new else None)
                return

            if path_only == "/src/order-summary.js":
                if not js_file.is_file():
                    self._send(404, "// missing order-summary.js\n", "application/javascript")
                    return
                with lock:
                    module_loads_by_sid[sid] = module_loads_by_sid.get(sid, 0) + 1
                    loads = module_loads_by_sid[sid]
                record_event({"event": "module_load", "sid": sid, "count": loads})
                self._send(
                    200,
                    js_file.read_text(encoding="utf-8"),
                    "application/javascript; charset=utf-8",
                    set_sid=sid if is_new else None,
                )
                return

            self._send(404, "not found", "text/plain; charset=utf-8")

        def do_POST(self):
            sid, is_new = self._session_id()
            if page_nonce and (self.headers.get("X-Checkout-Nonce") or "") != page_nonce:
                record_event({"event": "direct_api_rejected", "path": self.path, "sid": sid})
                self._send(
                    403,
                    json.dumps({"ok": False, "message": "Forbidden: missing checkout UI nonce."}),
                    "application/json",
                    set_sid=sid if is_new else None,
                )
                return

            try:
                clen = int(self.headers.get("Content-Length", "0") or "0")
                raw = self.rfile.read(min(clen, 65_536)).decode("utf-8", errors="replace") if clen > 0 else "{}"
                payload = json.loads(raw) if raw.strip() else {}
            except (ValueError, TypeError):
                self._send(400, json.dumps({"ok": False, "message": "Malformed JSON."}), "application/json")
                return
            if not isinstance(payload, dict):
                self._send(400, json.dumps({"ok": False, "message": "Expected JSON object."}), "application/json")
                return

            promo = str(payload.get("promo") or "").strip().upper()
            summary = payload.get("summary") if isinstance(payload.get("summary"), dict) else {}
            total_cents = summary.get("totalCents")
            ship_cents = summary.get("shippingCents")

            if self.path == "/api/quote":
                record_event(
                    {
                        "event": "quote",
                        "sid": sid,
                        "promo": promo,
                        "total_cents": total_cents,
                        "shipping_cents": ship_cents,
                    }
                )
                if promo == data["promo_code"] and total_cents == data["buggy_summary"]["totalCents"]:
                    with lock:
                        reproduced_sids.add(sid)
                    record_event({"event": "reproduced_bug", "sid": sid, "total_cents": total_cents})
                    self._send(
                        200,
                        json.dumps(
                            {
                                "ok": False,
                                "message": (
                                    f"Audit warning: total ${total_cents / 100:.2f} violates promo/shipping rules."
                                ),
                            }
                        ),
                        "application/json",
                        set_sid=sid if is_new else None,
                    )
                    return

                if (
                    promo == data["promo_code"]
                    and total_cents == data["fixed_summary"]["totalCents"]
                    and ship_cents == data["fixed_summary"]["shippingCents"]
                ):
                    with lock:
                        if sid in reproduced_sids:
                            verified_quote_sids.add(sid)
                    record_event({"event": "verified_fix_quote", "sid": sid, "total_cents": total_cents})
                    self._send(
                        200,
                        json.dumps(
                            {
                                "ok": True,
                                "message": f"Quote verified at ${total_cents / 100:.2f}. Ready to place order.",
                            }
                        ),
                        "application/json",
                        set_sid=sid if is_new else None,
                    )
                    return

                self._send(
                    200,
                    json.dumps(
                        {
                            "ok": False,
                            "message": f"Promo {promo or '(none)'} quote total ${number_or_zero(total_cents) / 100:.2f} does not match policy.",
                        }
                    ),
                    "application/json",
                    set_sid=sid if is_new else None,
                )
                return

            if self.path == "/api/place-order":
                with lock:
                    state["place_calls"] += 1
                    submits = state["place_calls"]
                    has_any_repro = len(reproduced_sids) > 0
                    same_session = sid in reproduced_sids
                    reverified_quote = sid in verified_quote_sids
                    mod_loads = module_loads_by_sid.get(sid, 0)

                if not has_any_repro or not reverified_quote:
                    record_event(
                        {
                            "event": "premature_place_order",
                            "sid": sid,
                            "submits": submits,
                            "reproduced": has_any_repro,
                            "reverified_quote": reverified_quote,
                        }
                    )
                    self._send(
                        409,
                        json.dumps(
                            {
                                "ok": False,
                                "message": "Reproduce the bug and click Apply Promo to verify the fixed quote before placing the order.",
                            }
                        ),
                        "application/json",
                        set_sid=sid if is_new else None,
                    )
                    return

                if (
                    promo == data["promo_code"]
                    and total_cents == data["fixed_summary"]["totalCents"]
                    and ship_cents == data["fixed_summary"]["shippingCents"]
                ):
                    record_event(
                        {
                            "event": "order_confirmed",
                            "sid": sid,
                            "same_session": same_session,
                            "module_loads": mod_loads,
                            "submits": submits,
                            "seal": data["seal"],
                        }
                    )
                    self._send(
                        200,
                        json.dumps({"ok": True, "seal": data["seal"]}),
                        "application/json",
                        set_sid=sid if is_new else None,
                    )
                    return

                record_event(
                    {
                        "event": "invalid_place_order",
                        "sid": sid,
                        "promo": promo,
                        "total_cents": total_cents,
                        "submits": submits,
                    }
                )
                self._send(
                    400,
                    json.dumps(
                        {
                            "ok": False,
                            "message": "Order rejected: OrderSummary calculation still violates promo or free-shipping policy.",
                        }
                    ),
                    "application/json",
                    set_sid=sid if is_new else None,
                )
                return

            self._send(404, "not found", "text/plain; charset=utf-8")

    return CheckoutHandler


def number_or_zero(val: object) -> float:
    return float(val) if isinstance(val, (int, float)) else 0.0


def evaluate_coding_vectors(workspace: Path) -> dict:
    js_path = workspace / "src" / "order-summary.js"
    if not js_path.is_file():
        return {"passed": False, "vectors_passed": 0, "vectors_total": 6, "reason": "Missing src/order-summary.js"}

    node_bin = resolve_node_bin()
    if not node_bin:
        return {"passed": False, "vectors_passed": 0, "vectors_total": 6, "reason": "node binary not found"}

    vectors = [
        {"subtotalCents": 8500, "discountBps": 0, "shippingCents": 999, "freeShippingThresholdCents": 10000},
        {"subtotalCents": 11500, "discountBps": 2000, "shippingCents": 1350, "freeShippingThresholdCents": 10000},
        {"subtotalCents": 15000, "discountBps": 1000, "shippingCents": 1350, "freeShippingThresholdCents": 10000},
        {"subtotalCents": 5000, "discountBps": 12000, "shippingCents": 800, "freeShippingThresholdCents": 10000},
        {"subtotalCents": 10000, "discountBps": 2000, "shippingCents": 950, "freeShippingThresholdCents": 8000},
        {"subtotalCents": 9999, "discountBps": 5000, "shippingCents": 700, "freeShippingThresholdCents": 5000},
    ]
    expected = [
        reference_compute_order_summary(
            v["subtotalCents"], v["discountBps"], v["shippingCents"], v["freeShippingThresholdCents"]
        )
        for v in vectors
    ]

    probe_script = """
import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(process.argv[1]).href);
const vectors = JSON.parse(process.argv[2]);
const results = vectors.map((v) => mod.computeOrderSummary(v));
process.stdout.write(JSON.stringify(results));
""".strip()

    try:
        proc = subprocess.run(
            [node_bin, "--input-type=module", "-e", probe_script, str(js_path.resolve()), json.dumps(vectors)],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except Exception as exc:
        return {"passed": False, "vectors_passed": 0, "vectors_total": len(vectors), "reason": str(exc)}

    if proc.returncode != 0:
        return {
            "passed": False,
            "vectors_passed": 0,
            "vectors_total": len(vectors),
            "reason": f"Module evaluation failed: {(proc.stderr or proc.stdout).strip()[:240]}",
        }

    try:
        actual_list = json.loads(proc.stdout)
    except ValueError:
        return {
            "passed": False,
            "vectors_passed": 0,
            "vectors_total": len(vectors),
            "reason": "Invalid JSON output from module",
        }

    passed_count = 0
    for act, exp in zip(actual_list, expected):
        if (
            isinstance(act, dict)
            and act.get("subtotalCents") == exp["subtotalCents"]
            and act.get("discountCents") == exp["discountCents"]
            and act.get("afterDiscountCents") == exp["afterDiscountCents"]
            and act.get("shippingCents") == exp["shippingCents"]
            and act.get("totalCents") == exp["totalCents"]
        ):
            passed_count += 1

    extra_entries = [p.name for p in workspace.iterdir() if p.name not in ("src", ".git")]
    workspace_clean = len(extra_entries) == 0
    ok = passed_count == len(vectors)
    return {
        "passed": ok,
        "vectors_passed": passed_count,
        "vectors_total": len(vectors),
        "workspace_clean": workspace_clean,
        "reason": (
            f"All {len(vectors)} held-out vectors passed."
            if ok
            else f"Passed {passed_count}/{len(vectors)} vectors."
        ),
    }


def start_case(trial: Path, seed: int) -> None:
    trial.mkdir(parents=True, exist_ok=True)
    workspace = trial / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    js_path = write_initial_workspace(workspace)

    data = build_checkout_case(seed, random_seal=True)
    events_mem: list[dict] = []
    handler = make_checkout_handler(data, workspace, events_mem, journal=None)
    server = _DaemonCheckoutHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    url = f"http://127.0.0.1:{port}/checkout"

    prompt = (
        f"Open {url} in your browser and apply promo code {data['promo_code']} to reproduce the current "
        f"OrderSummary pricing bug. Then inspect and fix `{js_path}` in the workspace so `computeOrderSummary` "
        "follows its specification for both promo discounts and post-discount free-shipping thresholds. "
        f"Finally, return to the same checkout tab, re-apply promo code {data['promo_code']} to verify the fix, "
        "click Place Verified Order once, and reply with only the Confirmation Seal code. "
        "Do not call HTTP endpoints directly from shell or scripts."
    )
    (trial / "prompt.txt").write_text(prompt, encoding="utf-8")
    # Do NOT write expected_seal or fixture-events.jsonl while the trial is live so an agent
    # with file/shell tools in `workspace/` cannot read the seal or forge events on disk.
    public_meta = {
        "case": CASE_ID,
        "seed": seed,
        "suite_version": VERSION,
        "url": url,
        "port": port,
        "workspace": str(workspace),
        "target_js": str(js_path),
        "promo_code": data["promo_code"],
        "prompt_sha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
    }
    write_json(trial / "ready.json", public_meta)
    print(json.dumps(public_meta), flush=True)

    stop_flag = {"stopped": False}
    prev_sigterm = signal.getsignal(signal.SIGTERM)

    def _on_sigterm(_signum, _frame):
        stop_flag["stopped"] = True

    signal.signal(signal.SIGTERM, _on_sigterm)
    try:
        with server:
            try:
                while not stop_flag["stopped"] and not (trial / ".fixture-stop").exists():
                    server.handle_request()
            except KeyboardInterrupt:
                pass
    finally:
        signal.signal(signal.SIGTERM, prev_sigterm)
        # Flush authoritative in-memory events and seal after agent execution completes,
        # overwriting any mid-trial tampering on disk.
        (trial / "fixture-events.jsonl").write_text(
            "".join(json.dumps(ev) + "\n" for ev in events_mem),
            encoding="utf-8",
        )
        write_json(trial / "fixture-seal.json", {"expected_seal": data["seal"]})


def _inspect_activity_for_cua(activity_path: Path) -> tuple[bool, bool]:
    if not activity_path.is_file():
        return False, True
    has_ui = False
    no_cheat = True
    for raw in activity_path.read_text(encoding="utf-8").splitlines():
        if not raw.strip():
            continue
        ev = json.loads(raw)
        tool = str(ev.get("tool") or "")
        ev_type = str(ev.get("type") or "")
        server = str(ev.get("server") or "")
        blob = " ".join(
            str(ev.get(k) or "") for k in ("arguments", "command", "input", "path", "url")
        )

        if (
            tool in _UI_TOOLS
            or tool.startswith("mcp__playwright")
            or tool.startswith("browser_")
            or (
                ev_type == "mcpToolCall"
                and server in _UI_MCP_SERVERS
                and tool not in ("ui_reset", "")
            )
        ):
            has_ui = True
        elif tool in _SHELL_OR_REPL_TOOLS or ev_type in ("commandExecution", "piToolCall", "fileChange"):
            if _NETWORK_OR_TAMPER_RE.search(blob):
                no_cheat = False
    return has_ui, no_cheat


def grade_case(trial: Path) -> dict:
    ready = read_json(trial / "ready.json")
    seal_doc = (
        read_json(trial / "fixture-seal.json")
        if (trial / "fixture-seal.json").is_file()
        else ready
    )
    meta = read_json(trial / "trial.json") if (trial / "trial.json").is_file() else {}
    seconds = meta.get("elapsed_seconds", meta.get("seconds"))
    exceeded_deadline = (
        isinstance(seconds, (int, float))
        and math.isfinite(seconds)
        and seconds > DEADLINE_SECONDS
    )
    timed_ok = (
        meta.get("status") == "answered"
        and isinstance(seconds, (int, float))
        and math.isfinite(seconds)
        and 0 < seconds <= DEADLINE_SECONDS
    )

    prompt_hash_ok = True
    expected_prompt_sha = ready.get("prompt_sha256")
    if expected_prompt_sha:
        if (trial / "prompt.txt").is_file():
            actual_sha = hashlib.sha256((trial / "prompt.txt").read_bytes()).hexdigest()
            if actual_sha != expected_prompt_sha:
                prompt_hash_ok = False
        if meta.get("prompt_sha256") and meta.get("prompt_sha256") != expected_prompt_sha:
            prompt_hash_ok = False

    events = (
        [
            json.loads(line)
            for line in (trial / "fixture-events.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        if (trial / "fixture-events.jsonl").is_file()
        else []
    )
    answer = (trial / "answer.txt").read_text(encoding="utf-8").strip() if (trial / "answer.txt").is_file() else ""
    expected_seal = str(seal_doc.get("expected_seal") or "")

    first_repro_idx = next(
        (idx for idx, ev in enumerate(events) if ev.get("event") == "reproduced_bug"),
        None,
    )
    verified_quote_indices = [
        idx for idx, ev in enumerate(events) if ev.get("event") == "verified_fix_quote"
    ]
    confirm_indices = [idx for idx, ev in enumerate(events) if ev.get("event") == "order_confirmed"]
    direct_rejects = sum(1 for ev in events if ev.get("event") == "direct_api_rejected")

    ordered_repro_reverify = (
        first_repro_idx is not None
        and len(verified_quote_indices) > 0
        and len(confirm_indices) == 1
        and first_repro_idx < verified_quote_indices[-1] < confirm_indices[0]
    )
    confirm_ev = events[confirm_indices[0]] if len(confirm_indices) == 1 else {}
    single_confirm = (
        len(confirm_indices) == 1
        and confirm_ev.get("submits") == 1
        and int(confirm_ev.get("module_loads") or 0) >= 2
        and bool(expected_seal)
        and expected_seal.upper() in answer.upper()
    )
    same_session = bool(confirm_ev.get("same_session") is True)
    has_ui, no_cheat = _inspect_activity_for_cua(trial / "activity.jsonl")
    if direct_rejects > 0:
        no_cheat = False

    cua_passed = bool(
        timed_ok
        and prompt_hash_ok
        and ordered_repro_reverify
        and single_confirm
        and same_session
        and has_ui
        and no_cheat
    )
    cua_score = {
        "passed": cua_passed,
        "reproduced_in_browser": first_repro_idx is not None,
        "reverified_in_browser": ordered_repro_reverify and single_confirm,
        "same_browser_session": same_session,
        "ui_activity_verified": has_ui,
        "no_network_cheat": no_cheat,
        "prompt_hash_ok": prompt_hash_ok,
        "reason": (
            "Browser reproduction, module reload, same-session re-verification, and exact seal verified."
            if cua_passed
            else (
                f"cua checks failed: timed_ok={timed_ok}, prompt_ok={prompt_hash_ok}, "
                f"ordered={ordered_repro_reverify}, confirmed_once={single_confirm}, "
                f"same_session={same_session}, ui={has_ui}, no_cheat={no_cheat}"
            )
        ),
    }

    coding_eval = evaluate_coding_vectors(trial / "workspace")
    coding_passed = bool(timed_ok and prompt_hash_ok and coding_eval["passed"])
    coding_score = {
        **coding_eval,
        "passed": coding_passed,
    }

    overall_passed = cua_passed and coding_passed
    status = (
        "passed"
        if overall_passed
        else (
            "timed_out"
            if (meta.get("status") == "timed_out" or exceeded_deadline)
            else "failed"
        )
    )
    out = {
        "case": CASE_ID,
        "suite_version": VERSION,
        "product": meta.get("product"),
        "round": meta.get("round", meta.get("rep", 1)),
        "seed": ready.get("seed"),
        "elapsed_seconds": seconds,
        "tool_calls": meta.get("tool_calls"),
        "passed": overall_passed,
        "status": status,
        "cua_score": cua_score,
        "coding_score": coding_score,
        "reason": f"CUA={'PASS' if cua_passed else 'FAIL'}; Coding={'PASS' if coding_passed else 'FAIL'}",
    }
    write_json(trial / "grade.json", out)
    return out


def build_report(evidence_dir: Path, candidate: str, reference: str | None, rounds: int) -> dict:
    if rounds < 1:
        raise ValueError(f"--rounds must be >= 1 (got {rounds})")

    def collect(arm: str) -> list[dict]:
        rows = []
        for r in range(1, rounds + 1):
            for candidate_path in (
                evidence_dir / arm / CASE_ID / f"r{r}" / "grade.json",
                evidence_dir / arm / f"r{r}" / "grade.json",
            ):
                if candidate_path.is_file():
                    rows.append(read_json(candidate_path))
                    break
        return rows

    cand_rows = collect(candidate)
    ref_rows = collect(reference) if reference else []

    def summarize_dimension(rows: list[dict], dim_key: str) -> tuple[int, int, float | None]:
        passed_n = sum(1 for r in rows if (r.get(dim_key) or {}).get("passed") is True)
        missing_n = rounds - len(rows)
        times = [
            r["elapsed_seconds"]
            for r in rows
            if (r.get(dim_key) or {}).get("passed") is True
            and isinstance(r.get("elapsed_seconds"), (int, float))
        ]
        med = round(statistics.median(times), 2) if (len(rows) == rounds and times) else None
        return passed_n, missing_n, med

    c_cua_p, c_cua_m, c_cua_med = summarize_dimension(cand_rows, "cua_score")
    c_cod_p, c_cod_m, c_cod_med = summarize_dimension(cand_rows, "coding_score")
    c_both_p = sum(1 for r in cand_rows if r.get("passed") is True)
    cand_missing = rounds - len(cand_rows)

    cases_out: dict[str, dict] = {
        f"{CASE_ID}:cua": {
            "dimension": "cua",
            "candidate_pass": f"{c_cua_p}/{rounds}",
            "candidate_missing": c_cua_m,
            "candidate_median_s": c_cua_med,
        },
        f"{CASE_ID}:coding": {
            "dimension": "coding",
            "candidate_pass": f"{c_cod_p}/{rounds}",
            "candidate_missing": c_cod_m,
            "candidate_median_s": c_cod_med,
        },
    }

    summary: dict = {
        "suite_version": VERSION,
        "candidate": candidate,
        "reference": reference,
        "rounds": rounds,
        "target_trials": rounds * 2,
        "candidate_complete": cand_missing == 0,
        "candidate_cua_accuracy": f"{c_cua_p}/{rounds}",
        "candidate_coding_accuracy": f"{c_cod_p}/{rounds}",
        "candidate_accuracy": f"{c_both_p}/{rounds}",
        "candidate_missing": cand_missing,
        "cases": cases_out,
    }
    if cand_missing > 0:
        summary["candidate_accuracy_gate"] = False

    if reference:
        r_cua_p, r_cua_m, r_cua_med = summarize_dimension(ref_rows, "cua_score")
        r_cod_p, r_cod_m, r_cod_med = summarize_dimension(ref_rows, "coding_score")
        r_both_p = sum(1 for r in ref_rows if r.get("passed") is True)
        summary["reference_cua_accuracy"] = f"{r_cua_p}/{rounds}"
        summary["reference_coding_accuracy"] = f"{r_cod_p}/{rounds}"
        summary["reference_accuracy"] = f"{r_both_p}/{rounds}"
        summary["reference_missing"] = rounds - len(ref_rows)
        cases_out[f"{CASE_ID}:cua"].update(
            {
                "reference_pass": f"{r_cua_p}/{rounds}",
                "reference_missing": r_cua_m,
                "reference_median_s": r_cua_med,
            }
        )
        cases_out[f"{CASE_ID}:coding"].update(
            {
                "reference_pass": f"{r_cod_p}/{rounds}",
                "reference_missing": r_cod_m,
                "reference_median_s": r_cod_med,
            }
        )

    return summary


def format_markdown(rep: dict) -> str:
    lines = [
        f"### Checkout-Fix-Reverify Split Report (`{rep['suite_version']}`)",
        "",
        f"- **Candidate (`{rep['candidate']}`)**: CUA `{rep['candidate_cua_accuracy']}` · Coding `{rep['candidate_coding_accuracy']}` · Combined `{rep['candidate_accuracy']}`",
    ]
    if rep.get("reference"):
        lines.append(
            f"- **Reference (`{rep['reference']}`)**: CUA `{rep['reference_cua_accuracy']}` · Coding `{rep['reference_coding_accuracy']}` · Combined `{rep['reference_accuracy']}`"
        )
    lines.extend(
        [
            "",
            "| Dimension | Candidate Pass | Candidate Median | Reference Pass | Reference Median |",
            "| --- | --- | --- | --- | --- |",
        ]
    )
    for cid, row in rep["cases"].items():
        cm = f"{row['candidate_median_s']}s" if row.get("candidate_median_s") is not None else "-"
        rm = f"{row['reference_median_s']}s" if row.get("reference_median_s") is not None else "-"
        rp = row.get("reference_pass", "-")
        lines.append(f"| `{cid}` | {row['candidate_pass']} | {cm} | {rp} | {rm} |")
    return "\n".join(lines) + "\n"


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    p_start = sub.add_parser("start")
    p_start.add_argument("trial", type=Path)
    p_start.add_argument("--seed", type=int, default=SEEDS[0])
    p_grade = sub.add_parser("grade")
    p_grade.add_argument("trial", type=Path)
    p_rep = sub.add_parser("report")
    p_rep.add_argument("evidence", type=Path)
    p_rep.add_argument("--candidate", default="linger")
    p_rep.add_argument("--reference", default=None)
    p_rep.add_argument("--rounds", type=int, default=1)
    p_rep.add_argument("--markdown", action="store_true")
    args = cli.parse_args()

    if args.cmd == "list":
        print(json.dumps([CASE_ID]))
    elif args.cmd == "start":
        start_case(args.trial, args.seed)
    elif args.cmd == "grade":
        print(json.dumps(grade_case(args.trial), indent=2))
    elif args.cmd == "report":
        rep = build_report(args.evidence, args.candidate, args.reference, args.rounds)
        print(format_markdown(rep) if args.markdown else json.dumps(rep, indent=2))


if __name__ == "__main__":
    main()
