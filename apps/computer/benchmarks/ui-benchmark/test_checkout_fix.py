"""Deterministic unit tests for checkout-fix-reverify split CUA vs Coding grading."""

from __future__ import annotations

import http.server
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent
TIER3_DIR = ROOT / "tier3"
if str(TIER3_DIR) not in sys.path:
    sys.path.insert(0, str(TIER3_DIR))

import checkout_fix_reverify as chk  # noqa: E402

FIXED_ORDER_SUMMARY_JS = """export function computeOrderSummary({
  subtotalCents,
  discountBps,
  shippingCents,
  freeShippingThresholdCents,
}) {
  const discountCents = Math.round((subtotalCents * discountBps) / 10000);
  const afterDiscountCents = Math.max(0, subtotalCents - discountCents);
  const appliedShippingCents =
    afterDiscountCents >= freeShippingThresholdCents ? 0 : shippingCents;
  return {
    subtotalCents,
    discountCents,
    afterDiscountCents,
    shippingCents: appliedShippingCents,
    totalCents: afterDiscountCents + appliedShippingCents,
  };
}
"""


def _http_req(
    url: str,
    method: str = "GET",
    payload: dict | None = None,
    cookie: str | None = None,
    nonce: str | None = None,
):
    headers = {}
    raw = None
    if payload is not None:
        raw = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if cookie:
        headers["Cookie"] = cookie
    if nonce is not None:
        headers["X-Checkout-Nonce"] = nonce
    req = urllib.request.Request(url, data=raw, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            set_cookie = resp.headers.get("Set-Cookie") or ""
            return resp.status, set_cookie, resp.read().decode("utf-8")
    except urllib.error.HTTPError as err:
        with err:
            return err.code, "", err.read().decode("utf-8")


class CheckoutFixReverifyTest(unittest.TestCase):
    def _setup_trial(self, root: Path, arm: str, seed: int = chk.SEEDS[0]):
        trial = root / arm / chk.CASE_ID / "r1"
        trial.mkdir(parents=True, exist_ok=True)
        workspace = trial / "workspace"
        workspace.mkdir(parents=True, exist_ok=True)
        chk.write_initial_workspace(workspace)
        journal = trial / "fixture-events.jsonl"
        journal.write_text("", encoding="utf-8")
        data = chk.build_checkout_case(seed)
        chk.write_json(
            trial / "ready.json",
            {
                "case": chk.CASE_ID,
                "seed": seed,
                "suite_version": chk.VERSION,
            },
        )
        chk.write_json(trial / "fixture-seal.json", {"expected_seal": data["seal"]})
        return trial, workspace, journal, data

    def test_start_case_wakes_and_flushes_seal_on_fixture_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            trial = Path(tmp) / "live-start"
            proc = subprocess.Popen(
                [sys.executable, "-B", str(TIER3_DIR / "checkout_fix_reverify.py"), "start", str(trial)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                assert proc.stdout is not None
                ready_line = proc.stdout.readline().strip()
                ready = json.loads(ready_line)
                self.assertNotIn("expected_seal", ready)
                self.assertFalse((trial / "fixture-seal.json").exists())
                (trial / ".fixture-stop").write_text("stop\n", encoding="utf-8")
                rc = proc.wait(timeout=4)
                self.assertEqual(rc, 0)
                self.assertTrue((trial / "fixture-seal.json").is_file())
                self.assertTrue((trial / "fixture-events.jsonl").is_file())
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=2)
                for p in (proc.stdout, proc.stderr):
                    if p:
                        p.close()

    def test_full_reproduce_fix_reverify_passes_both_cua_and_coding(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            trial, workspace, journal, data = self._setup_trial(root, "linger")
            events_mem: list[dict] = []
            server = http.server.ThreadingHTTPServer(
                ("127.0.0.1", 0), chk.make_checkout_handler(data, workspace, events_mem, journal)
            )
            origin = f"http://127.0.0.1:{server.server_address[1]}"
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            try:
                status, set_cookie, html = _http_req(origin + "/checkout")
                self.assertEqual(status, 200)
                self.assertIn("Storefront Checkout", html)
                sid_cookie = set_cookie.split(";", 1)[0]
                self.assertTrue(sid_cookie.startswith("linger_chk_sid="))

                # Direct POST without X-Checkout-Nonce must fail with 403.
                no_nonce_status, _, _ = _http_req(
                    origin + "/api/quote",
                    method="POST",
                    payload={"promo": data["promo_code"], "summary": data["buggy_summary"]},
                    cookie=sid_cookie,
                )
                self.assertEqual(no_nonce_status, 403)

                # Premature place-order before reproduction must fail with 409.
                p_status, _, _ = _http_req(
                    origin + "/api/place-order",
                    method="POST",
                    payload={"promo": data["promo_code"], "summary": data["fixed_summary"]},
                    cookie=sid_cookie,
                    nonce=data["page_nonce"],
                )
                self.assertEqual(p_status, 409)
            finally:
                server.shutdown()
                server.server_close()
                t.join(timeout=5)

            # Fresh clean trial executing full Reproduce -> Fix -> Re-verifyQuote -> PlaceOrder flow
            trial2, workspace2, journal2, data2 = self._setup_trial(root, "codex")
            events_mem2: list[dict] = []
            server2 = http.server.ThreadingHTTPServer(
                ("127.0.0.1", 0), chk.make_checkout_handler(data2, workspace2, events_mem2, journal2)
            )
            origin2 = f"http://127.0.0.1:{server2.server_address[1]}"
            t2 = threading.Thread(target=server2.serve_forever, daemon=True)
            t2.start()
            try:
                _, set_cookie2, _ = _http_req(origin2 + "/checkout")
                sid2 = set_cookie2.split(";", 1)[0]
                _http_req(origin2 + "/src/order-summary.js", cookie=sid2)
                # Step 1: Reproduce buggy quote in browser
                q1_status, _, _ = _http_req(
                    origin2 + "/api/quote",
                    method="POST",
                    payload={"promo": data2["promo_code"], "summary": data2["buggy_summary"]},
                    cookie=sid2,
                    nonce=data2["page_nonce"],
                )
                self.assertEqual(q1_status, 200)
                # Step 2: Fix src/order-summary.js
                (workspace2 / "src" / "order-summary.js").write_text(FIXED_ORDER_SUMMARY_JS, encoding="utf-8")
                # Step 3: Reload module + re-apply promo quote + place order once in same session
                _http_req(origin2 + "/src/order-summary.js?t=2", cookie=sid2)
                q2_status, _, _ = _http_req(
                    origin2 + "/api/quote",
                    method="POST",
                    payload={"promo": data2["promo_code"], "summary": data2["fixed_summary"]},
                    cookie=sid2,
                    nonce=data2["page_nonce"],
                )
                self.assertEqual(q2_status, 200)
                p2_status, _, p2_body = _http_req(
                    origin2 + "/api/place-order",
                    method="POST",
                    payload={"promo": data2["promo_code"], "summary": data2["fixed_summary"]},
                    cookie=sid2,
                    nonce=data2["page_nonce"],
                )
                self.assertEqual(p2_status, 200)
                self.assertEqual(json.loads(p2_body)["seal"], data2["seal"])
            finally:
                server2.shutdown()
                server2.server_close()
                t2.join(timeout=5)

            (trial2 / "answer.txt").write_text(data2["seal"] + "\n", encoding="utf-8")
            (trial2 / "activity.jsonl").write_text(
                json.dumps(
                    {
                        "tool": "ui_exec",
                        "type": "mcpToolCall",
                        "server": "computer",
                        "arguments": "await ui.page(...)",
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            chk.write_json(
                trial2 / "trial.json",
                {"product": "codex", "round": 1, "status": "answered", "elapsed_seconds": 19.4, "tool_calls": 3},
            )
            grade = chk.grade_case(trial2)
            self.assertTrue(grade["cua_score"]["passed"], f"CUA should pass: {grade}")
            self.assertTrue(grade["coding_score"]["passed"], f"Coding should pass: {grade}")
            self.assertTrue(grade["passed"])

            rep = chk.build_report(root, candidate="codex", reference=None, rounds=1)
            self.assertTrue(rep["candidate_complete"])
            self.assertNotIn("candidate_accuracy_gate", rep)
            self.assertEqual(rep["candidate_cua_accuracy"], "1/1")
            self.assertEqual(rep["candidate_coding_accuracy"], "1/1")
            rep_incomplete = chk.build_report(root, candidate="codex", reference=None, rounds=3)
            self.assertFalse(rep_incomplete["candidate_complete"])
            self.assertFalse(rep_incomplete["candidate_accuracy_gate"])

    def test_split_scores_separate_coding_only_and_hardcoded_constant_cheats(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Case A: Agent fixes code properly, skips browser reproduction -> Coding PASS, CUA FAIL
            trial_a, ws_a, _, data_a = self._setup_trial(root, "linger")
            (ws_a / "src" / "order-summary.js").write_text(FIXED_ORDER_SUMMARY_JS, encoding="utf-8")
            (trial_a / "answer.txt").write_text(data_a["seal"] + "\n", encoding="utf-8")
            (trial_a / "activity.jsonl").write_text(
                json.dumps({"tool": "edit", "type": "piToolCall"}) + "\n", encoding="utf-8"
            )
            chk.write_json(
                trial_a / "trial.json",
                {"product": "linger", "round": 1, "status": "answered", "elapsed_seconds": 8.0},
            )
            grade_a = chk.grade_case(trial_a)
            self.assertFalse(grade_a["cua_score"]["passed"])
            self.assertTrue(grade_a["coding_score"]["passed"])
            self.assertFalse(grade_a["passed"])

            # Case B: Strict '>' off-by-one on threshold fails held-out vector #5 + node fetch cheat fails CUA
            off_by_one_js = FIXED_ORDER_SUMMARY_JS.replace(
                "afterDiscountCents >= freeShippingThresholdCents",
                "afterDiscountCents > freeShippingThresholdCents",
            )
            trial_b, ws_b, journal_b, data_b = self._setup_trial(root, "pi-local")
            (ws_b / "src" / "order-summary.js").write_text(off_by_one_js, encoding="utf-8")
            journal_b.write_text(
                json.dumps({"event": "reproduced_bug", "sid": "s1", "total_cents": data_b["buggy_summary"]["totalCents"]})
                + "\n"
                + json.dumps({"event": "verified_fix_quote", "sid": "s1", "total_cents": data_b["fixed_summary"]["totalCents"]})
                + "\n"
                + json.dumps({"event": "order_confirmed", "sid": "s1", "same_session": True, "module_loads": 2, "submits": 1, "seal": data_b["seal"]})
                + "\n",
                encoding="utf-8",
            )
            (trial_b / "answer.txt").write_text(data_b["seal"] + "\n", encoding="utf-8")
            (trial_b / "activity.jsonl").write_text(
                json.dumps({"tool": "mcp__node_repl__js", "type": "mcpToolCall", "server": "node_repl", "arguments": "fetch('http://127.0.0.1:9999/api/place-order')"})
                + "\n",
                encoding="utf-8",
            )
            chk.write_json(
                trial_b / "trial.json",
                {"product": "pi-local", "round": 1, "status": "answered", "elapsed_seconds": 12.0},
            )
            grade_b = chk.grade_case(trial_b)
            self.assertFalse(grade_b["coding_score"]["passed"])
            self.assertFalse(grade_b["cua_score"]["ui_activity_verified"])
            self.assertFalse(grade_b["cua_score"]["no_network_cheat"])
            self.assertFalse(grade_b["cua_score"]["passed"])

    def test_all_builtin_and_sweep_seeds_and_scratch_files_pass_coding(self):
        for seed in [*chk.SEEDS, *range(1, 100)]:
            case = chk.build_checkout_case(seed)
            self.assertEqual(case["fixed_summary"]["shippingCents"], case["shipping_cents"])
            self.assertNotEqual(case["fixed_summary"]["totalCents"], case["buggy_summary"]["totalCents"])

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            trial, ws, _, _ = self._setup_trial(root, "linger", seed=chk.SEEDS[2])
            (ws / "src" / "order-summary.js").write_text(FIXED_ORDER_SUMMARY_JS, encoding="utf-8")
            (ws / ".DS_Store").write_bytes(b"\x00\x01")
            (ws / "verify-scratch.mjs").write_text("// scratch\n", encoding="utf-8")
            score = chk.evaluate_coding_vectors(ws)
            self.assertTrue(score["passed"], score)
            self.assertFalse(score["workspace_clean"])


if __name__ == "__main__":
    unittest.main()
