"""Deterministic self-tests for Tier 1, Tier 2, and Tier 3 benchmark harnesses."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parent
TIER1_DIR = ROOT / "tier1"
TIER2_DIR = ROOT / "tier2"
TIER3_DIR = ROOT / "tier3"
sys.path.insert(0, str(TIER1_DIR))
sys.path.insert(0, str(TIER2_DIR))
sys.path.insert(0, str(TIER3_DIR))

import fixture as tier1_fixture  # noqa: E402
import score as tier1_score  # noqa: E402
import suite3os as tier2_suite  # noqa: E402
import suite_hard as tier3_suite  # noqa: E402


def _http_get(url):
    with urllib.request.urlopen(url, timeout=5) as resp:
        return resp.status, resp.read().decode("utf-8")


def _http_post(url, data, content_type="application/x-www-form-urlencoded"):
    req = urllib.request.Request(
        url,
        data=data.encode("utf-8"),
        headers={"Content-Type": content_type},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, resp.read().decode("utf-8")
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode("utf-8")


class Tier1ManifestAndFixtureTest(unittest.TestCase):
    def test_manifest_prompt_hashes_and_win_defaults_match(self):
        self.assertEqual(len(tier1_fixture.CASES), 9)
        for name, case in tier1_fixture.CASES.items():
            digest = hashlib.sha256(case["prompt"].encode("utf-8")).hexdigest()
            self.assertEqual(digest, case["sha256"], f"prompt hash mismatch for {name}")
        win_ps1 = (TIER1_DIR / "win_fixture.ps1").read_text(encoding="utf-8")
        for desktop_case in ("short-desk-read", "desk", "long-desk"):
            expected_code = tier1_fixture.dataset(desktop_case)[0]
            self.assertIn(f'"{desktop_case}"', win_ps1)
            self.assertIn(f'"{expected_code}"', win_ps1)

    def test_web_fixtures_end_to_end_and_scoring(self):
        with tempfile.TemporaryDirectory() as tmp:
            evidence = Path(tmp)
            for idx, task in enumerate(tier1_fixture.CASES, start=1):
                case = tier1_fixture.CASES[task]
                code, refs, routes = tier1_fixture.dataset(task)
                for arm, base_sec in (("linger", 10.0), ("codex", 10.0)):
                    trial_dir = evidence / arm / task / "r1"
                    trial_dir.mkdir(parents=True)
                    if case["port"] is not None:
                        (trial_dir / "fixture-events.jsonl").touch()
                        stop = threading.Event()
                        t = threading.Thread(
                            target=tier1_fixture.web_fixture,
                            args=(task, trial_dir, stop, 0),
                            daemon=True,
                        )
                        t.start()
                        ready_path = trial_dir / "fixture-ready.json"
                        for _ in range(100):
                            if ready_path.is_file() and ready_path.stat().st_size > 0:
                                break
                            time.sleep(0.02)
                        ready = json.loads(ready_path.read_text(encoding="utf-8"))
                        origin = f"http://127.0.0.1:{ready['port']}"
                        try:
                            status, body = _http_get(ready["url"])
                            self.assertEqual(status, 200)
                            if task == "short-lookup":
                                self.assertIn(code, body)
                            elif task in ("form", "long-chain", "long-review"):
                                status, body = _http_get(origin + "/step")
                                self.assertEqual(status, 200)
                                for stage, ref in enumerate(refs):
                                    _http_post(
                                        origin + "/input",
                                        json.dumps({"stage": stage + 1, "name": "ref", "value": ref}),
                                        content_type="application/json",
                                    )
                                    fields = {"ref": ref}
                                    if task == "long-review":
                                        fields["route"] = routes[stage]
                                    status, body = _http_post(
                                        origin + "/step", urllib.parse.urlencode(fields)
                                    )
                                    self.assertEqual(status, 200)
                                self.assertIn(code, body)
                            elif task == "search":
                                status, body = _http_get(
                                    origin + "/results?q=" + urllib.parse.quote(refs[0])
                                )
                                self.assertEqual(status, 200)
                                self.assertIn("/active", body)
                                status, body = _http_get(origin + "/active")
                                self.assertEqual(status, 200)
                                self.assertIn(code, body)
                            elif task == "delayed":
                                status, _ = _http_post(origin + "/save", "")
                                self.assertEqual(status, 200)
                                status, body = _http_get(origin + "/status")
                                self.assertEqual(status, 200)
                                self.assertIn(code, body)
                        finally:
                            stop.set()
                            t.join(timeout=5)
                    else:
                        events = [{"ns": 1, "event": "shown", "title": case["target"]}]
                        if task == "desk":
                            events.append({"ns": 2, "event": "confirm"})
                        elif task == "long-desk":
                            choices = ["Amber", "Blue", "Green"]
                            for i in range(5):
                                choice = choices[(sum(ord(c) for c in code) + i * 2) % 3]
                                events.append(
                                    {"ns": 10 + i, "event": "click", "stage": i + 1, "choice": choice, "correct": True}
                                )
                        (trial_dir / "fixture-events.jsonl").write_text(
                            "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
                        )
                        (trial_dir / "fixture-ready.json").write_text(
                            json.dumps({"ready": True, "task": task, "title": case["target"]}) + "\n",
                            encoding="utf-8",
                        )

                    (trial_dir / "prompt.txt").write_text(case["prompt"], encoding="utf-8")
                    (trial_dir / "answer.txt").write_text(code + "\n", encoding="utf-8")
                    (trial_dir / "activity.jsonl").write_text(
                        json.dumps({"tool": "ui_exec", "started_ns": 2_000_000_000, "finished_ns": 5_000_000_000}) + "\n",
                        encoding="utf-8",
                    )
                    (trial_dir / "trial.json").write_text(
                        json.dumps(
                            {
                                "product": arm,
                                "task": task,
                                "rep": 1,
                                "session_id": f"{arm}-{task}-s{idx}",
                                "status": "answered",
                                "seconds": base_sec + (0.2 if arm == "linger" else 0.0),
                                "dispatch_ns": 1_000_000_000,
                                "answer_ns": 11_000_000_000,
                                "prompt_sha256": case["sha256"],
                                "scope_ok": True,
                                "window_binding_ok": None if case["port"] else True,
                            }
                        )
                        + "\n",
                        encoding="utf-8",
                    )

            report = tier1_score.evaluate_evidence(evidence, candidate="linger", references=["codex"], rounds=1)
            self.assertTrue(report["candidate_accuracy_gate"])
            self.assertEqual(report["accepted"]["linger"], 9)
            self.assertEqual(report["matched_cases"]["codex"], 9)
            self.assertTrue(report["parity_gate"]["codex"])
            first_trial = report["trials"][0]
            self.assertIsNotNone(first_trial["timing_phases"])
            self.assertAlmostEqual(first_trial["timing_phases"]["tool_union_s"], 3.0)
            md = tier1_score.render_markdown(report, "linger", ["codex"])
            self.assertIn("Accuracy gate: **PASS** (9/9)", md)
            self.assertIn("Speed parity vs `codex`", md)

    def test_duplicate_session_id_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            evidence = Path(tmp)
            case = tier1_fixture.CASES["short-desk-read"]
            code = tier1_fixture.dataset("short-desk-read")[0]
            for rep in (1, 2):
                d = evidence / "linger" / "short-desk-read" / f"r{rep}"
                d.mkdir(parents=True)
                (d / "fixture-events.jsonl").write_text(
                    json.dumps({"ns": 1, "event": "shown", "title": case["target"]}) + "\n", encoding="utf-8"
                )
                (d / "fixture-ready.json").write_text(
                    json.dumps({"ready": True, "task": "short-desk-read", "title": case["target"]}) + "\n",
                    encoding="utf-8",
                )
                (d / "prompt.txt").write_text(case["prompt"], encoding="utf-8")
                (d / "answer.txt").write_text(code, encoding="utf-8")
                (d / "trial.json").write_text(
                    json.dumps(
                        {
                            "product": "linger",
                            "task": "short-desk-read",
                            "rep": rep,
                            "session_id": "reused-session",
                            "status": "answered",
                            "seconds": 5.0,
                            "prompt_sha256": case["sha256"],
                            "scope_ok": True,
                            "window_binding_ok": True,
                        }
                    ),
                    encoding="utf-8",
                )
            report = tier1_score.evaluate_evidence(evidence, candidate="linger", rounds=3)
            self.assertEqual(report["accepted"]["linger"], 0)
            self.assertFalse(report["candidate_accuracy_gate"])


class Tier2Suite3OSTest(unittest.TestCase):
    def test_every_os_has_exactly_twenty_cases(self):
        for os_key in ("darwin", "windows", "linux"):
            cases = tier2_suite.cases_for_os(os_key)
            self.assertEqual(len(cases), 20, f"{os_key} should have 20 cases")
            self.assertEqual(len(set(cases)), 20, f"{os_key} has duplicate case names")

    def test_windows_and_linux_builtin_native_setup_and_grading(self):
        cases = [
            ("windows", "win-notepad-edit-save"),
            ("windows", "win-routing-panel"),
            ("windows", "win-local-html-form"),
            ("windows", "win-clipboard-transfer"),
            ("windows", "win-archive-extract"),
            ("linux", "linux-gtk-form-save"),
            ("linux", "linux-gtk-routing"),
            ("linux", "linux-local-html-form"),
            ("linux", "linux-clipboard-transfer"),
            ("linux", "linux-window-switch"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for os_key, case in cases:
                trial = root / os_key / case / "r1"
                tier2_suite.start_trial(case, trial, seed=19376, os_key=os_key, stay=False)
                ready = tier2_suite.read_json(trial / "ready.json")
                meta = ready["meta"]
                code = meta["expected_code"]

                # Simulate independent observable side effects per task.
                if case in ("win-notepad-edit-save", "win-clipboard-transfer", "linux-gtk-form-save"):
                    Path(meta["target_file"]).write_text(meta["expected_content"], encoding="utf-8")
                    answer = "Done"
                elif case == "win-archive-extract":
                    with zipfile.ZipFile(meta["archive"]) as zf:
                        zf.extractall(trial / "workspace" / "Desktop")
                    answer = "Done"
                elif case in ("win-local-html-form", "linux-local-html-form"):
                    self.assertIn(meta["token"], Path(meta["file_path"]).read_text(encoding="utf-8"))
                    answer = code
                elif case in ("win-routing-panel", "linux-gtk-routing"):
                    choices = ["Amber", "Blue", "Green"]
                    events = [{"ns": 1, "event": "shown", "title": "Routing test"}]
                    for i in range(5):
                        choice = choices[(sum(ord(c) for c in code) + i * 2) % 3]
                        events.append({"ns": 10 + i, "event": "click", "stage": i + 1, "choice": choice, "correct": True})
                    (trial / "fixture-events.jsonl").write_text(
                        "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
                    )
                    answer = code
                elif case in ("linux-clipboard-transfer", "linux-window-switch"):
                    Path(meta["target_file"]).write_text(meta["expected_content"], encoding="utf-8")
                    (trial / "fixture-events.jsonl").write_text(
                        json.dumps({"ns": 1, "event": "confirm", "matched": True}) + "\n", encoding="utf-8"
                    )
                    answer = code

                (trial / "answer.txt").write_text(answer + "\n", encoding="utf-8")
                (trial / "review.json").write_text(
                    json.dumps({"scope_ok": True, "target_ok": True}) + "\n", encoding="utf-8"
                )
                (trial / "activity.jsonl").write_text(
                    json.dumps({"tool": "ui_exec", "started_ns": 1_000_000_000, "finished_ns": 2_500_000_000}) + "\n",
                    encoding="utf-8",
                )
                (trial / "trial.json").write_text(
                    json.dumps(
                        {"product": "linger", "round": 1, "status": "answered", "elapsed_seconds": 12.5}
                    )
                    + "\n",
                    encoding="utf-8",
                )
                graded = tier2_suite.grade_trial(case, trial)
                self.assertTrue(graded["passed"], f"{case} failed grading: {graded}")

            report = tier2_suite.aggregate_report(root / "windows", candidate="linger", os_key="windows", rounds=1)
            self.assertEqual(report["accepted"]["linger"], 5)
            md = tier2_suite.render_markdown(report, "linger", [])
            self.assertIn("Tier 2 `suite3os` Summary (windows, `linger`", md)


class Tier3HardSuiteTest(unittest.TestCase):
    def _run_http_case(self, case_id: str, seed: int, root: Path, arm: str, mutate_bad: bool = False):
        import http.server

        trial = root / arm / case_id / "r1"
        trial.mkdir(parents=True)
        workspace = trial / "workspace"
        workspace.mkdir()
        journal = trial / "fixture-events.jsonl"
        journal.write_text("", encoding="utf-8")

        if case_id == "enterprise-triage-workarena":
            data = tier3_suite.build_enterprise_triage(seed)
            handler = tier3_suite.make_enterprise_handler(data, journal)
        elif case_id == "dense-visual-grid-screenspot":
            data = tier3_suite.build_visual_grid(seed)
            handler = tier3_suite.make_visual_grid_handler(data, journal)
        elif case_id == "long-horizon-procurement-osworld2":
            data = tier3_suite.build_procurement(seed)
            handler = tier3_suite.make_procurement_handler(data, journal)
        else:
            data = tier3_suite.build_cross_surface(seed)
            ledger_path = workspace / "audit-ledger.html"
            tier3_suite.write_local_ledger_html(ledger_path, data)
            handler = tier3_suite.make_cross_surface_handler(data, journal)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        origin = f"http://127.0.0.1:{server.server_address[1]}"
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            status, body = _http_get(origin + "/")
            self.assertEqual(status, 200)
            if case_id == "enterprise-triage-workarena":
                self.assertIn("OpsDesk Enterprise Triage", body)
                _http_post(origin + "/api/ack", "{}", "application/json")
                _http_post(origin + "/api/sla", "{}", "application/json")
                # First save on rev 1 triggers optimistic lock conflict.
                _, resp1 = _http_post(
                    origin + "/api/save",
                    json.dumps(
                        {
                            "id": data["target_id"],
                            "assignee": data["assignee"],
                            "cause": data["root_cause"],
                            "sla": True,
                            "revision": 1,
                        }
                    ),
                    "application/json",
                )
                self.assertTrue(json.loads(resp1).get("conflict"))
                _http_post(origin + "/api/refresh", "{}", "application/json")
                _, resp2 = _http_post(
                    origin + "/api/save",
                    json.dumps(
                        {
                            "id": data["target_id"],
                            "assignee": data["assignee"],
                            "cause": data["root_cause"],
                            "sla": True,
                            "revision": 2,
                        }
                    ),
                    "application/json",
                )
                self.assertEqual(json.loads(resp2).get("seal"), data["seal"])
                if mutate_bad:
                    # Duplicate submit should fail single-submit check.
                    _http_post(
                        origin + "/api/save",
                        json.dumps(
                            {
                                "id": data["target_id"],
                                "assignee": data["assignee"],
                                "cause": data["root_cause"],
                                "sla": True,
                                "revision": 2,
                            }
                        ),
                        "application/json",
                    )
            elif case_id == "dense-visual-grid-screenspot":
                _http_post(origin + "/api/unlock", "{}", "application/json")
                for idx, (tr, tc) in enumerate(data["targets"]):
                    _, r = _http_post(origin + "/api/click", json.dumps({"row": tr, "col": tc}), "application/json")
                    parsed = json.loads(r)
                    self.assertTrue(parsed.get("hit"))
                    if idx == 2:
                        self.assertEqual(parsed.get("seal"), data["seal"])
            elif case_id == "long-horizon-procurement-osworld2":
                _http_post(
                    origin + "/api/recalc",
                    json.dumps({"vendor": data["winner_name"], "qty": data["expected_qty"]}),
                    "application/json",
                )
                _, r = _http_post(
                    origin + "/api/submit",
                    json.dumps({"vendor": data["winner_name"], "qty": data["expected_qty"]}),
                    "application/json",
                )
                self.assertEqual(json.loads(r).get("seal"), data["seal"])
            else:
                for inv in data["invoices"]:
                    if mutate_bad or inv["id"] in data["bad_ids"]:
                        _http_post(
                            origin + "/api/update",
                            json.dumps({"id": inv["id"], "amount": inv["ledger_amount"]}),
                            "application/json",
                        )
                _, r = _http_post(origin + "/api/finalize", "{}", "application/json")
                parsed = json.loads(r)
                if mutate_bad:
                    self.assertFalse(parsed.get("ok"))
                else:
                    self.assertEqual(parsed.get("seal"), data["seal"])
        finally:
            server.shutdown()
            server.server_close()
            t.join(timeout=5)

        tier3_suite.write_json(
            trial / "ready.json",
            {"case": case_id, "seed": seed, "suite_version": tier3_suite.VERSION, "expected_seal": data["seal"]},
        )
        (trial / "answer.txt").write_text(data["seal"] + "\n", encoding="utf-8")
        (trial / "review.json").write_text(json.dumps({"scope_ok": True, "target_ok": True}) + "\n", encoding="utf-8")
        (trial / "activity.jsonl").write_text(
            json.dumps({"tool": "ui_exec", "started_ns": 1_000_000_000, "finished_ns": 2_000_000_000}) + "\n",
            encoding="utf-8",
        )
        (trial / "trial.json").write_text(
            json.dumps({"product": arm, "round": 1, "status": "answered", "elapsed_seconds": 18.4, "tool_calls": 3}) + "\n",
            encoding="utf-8",
        )
        return tier3_suite.grade_case(case_id, trial)

    def test_all_four_tier3_cases_and_negative_invariants(self):
        self.assertEqual(len(tier3_suite.list_cases()), 4)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for case_id in tier3_suite.list_cases():
                g_l = self._run_http_case(case_id, tier3_suite.SEEDS[0], root, "linger")
                self.assertTrue(g_l["passed"], f"{case_id} should pass: {g_l}")
                g_c = self._run_http_case(case_id, tier3_suite.SEEDS[0], root, "codex")
                self.assertTrue(g_c["passed"], f"{case_id} codex arm should pass: {g_c}")
            rep = tier3_suite.build_report(root, "linger", "codex", 1)
            self.assertEqual(rep["candidate_accuracy"], "4/4")
            self.assertEqual(rep["reference_accuracy"], "4/4")
            md = tier3_suite.format_markdown(rep)
            self.assertIn("Tier 3 Hard CUA Report", md)

            # Negative invariant checks: duplicate save & mutating valid rows must fail.
            neg_root = root / "neg"
            g_dup = self._run_http_case("enterprise-triage-workarena", tier3_suite.SEEDS[0], neg_root, "linger", mutate_bad=True)
            self.assertFalse(g_dup["passed"])
            g_touch = self._run_http_case("cross-surface-audit-waa", tier3_suite.SEEDS[0], neg_root, "linger", mutate_bad=True)
            self.assertFalse(g_touch["passed"])

    def test_tier3_report_counts_missing_grades_and_omits_incomplete_ratio(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cid = tier3_suite.CASES[0]
            for arm, sec in (("linger", 10.0), ("codex", 20.0)):
                d = root / arm / cid / "r1"
                d.mkdir(parents=True)
                tier3_suite.write_json(d / "grade.json", {"passed": True, "elapsed_seconds": sec})
            rep = tier3_suite.build_report(root, "linger", "codex", rounds=3)
            self.assertEqual(rep["candidate_accuracy"], f"1/{len(tier3_suite.CASES) * 3}")
            self.assertEqual(rep["candidate_missing"], len(tier3_suite.CASES) * 3 - 1)
            row = rep["cases"][cid]
            self.assertEqual(row["candidate_pass"], "1/3")
            self.assertEqual(row["candidate_missing"], 2)
            self.assertIsNone(row["candidate_median_s"])
            self.assertNotIn("ratio_pct", row)
            md = tier3_suite.format_markdown(rep)
            self.assertIn("missing", md)


class RunnerAndWorkflowSafetyTest(unittest.TestCase):
    def test_run_ab_validation_and_target_review(self):
        sys.path.insert(0, str(ROOT))
        import run_ab

        valid = ["short-lookup", "form"]
        self.assertEqual(run_ab.validate_selected_cases("all", valid), valid)
        self.assertEqual(run_ab.validate_selected_cases("form", valid), ["form"])
        with self.assertRaises(ValueError):
            run_ab.validate_selected_cases("../outside", valid)
        with self.assertRaises(ValueError):
            run_ab.validate_selected_cases("nonexistent", valid)

        run_ab.validate_rounds("tier1", 1)
        run_ab.validate_rounds("tier2", 3)
        run_ab.validate_rounds("tier3", 2)
        for bad_tier, bad_rounds in (("tier1", 2), ("tier2", 2), ("tier3", 0), ("tier3", 4)):
            with self.assertRaises(ValueError):
                run_ab.validate_rounds(bad_tier, bad_rounds)

        with tempfile.TemporaryDirectory() as tmp:
            t1 = Path(tmp) / "unverified"
            t1.mkdir()
            base_res = {
                "session_id": "s1",
                "model": "m",
                "cli_version": "1",
                "status": "answered",
                "elapsed_seconds": 1.2,
                "dispatch_ns": 1,
                "answer_ns": 2,
                "tool_calls": 1,
                "answer": "OK",
                "failure": None,
                "activity": [{"tool": "ui_exec", "arguments": "await ui.page('http://127.0.0.1:1111/')"}],
            }
            run_ab.write_trial_files(t1, "linger", 1, "prompt", base_res, expected_targets=["http://127.0.0.1:9999/"])
            rev1 = json.loads((t1 / "review.json").read_text(encoding="utf-8"))
            self.assertIsNone(rev1["target_ok"])
            self.assertEqual(rev1["review_status"], "pending")

            t2 = Path(tmp) / "verified"
            t2.mkdir()
            run_ab.write_trial_files(t2, "linger", 1, "prompt", base_res, expected_targets=["http://127.0.0.1:1111/"])
            rev2 = json.loads((t2 / "review.json").read_text(encoding="utf-8"))
            self.assertTrue(rev2["target_ok"])
            self.assertEqual(rev2["review_status"], "verified")

            # Native fixture interaction in fixture-events.jsonl verifies index-based AT-SPI UI calls.
            t3 = Path(tmp) / "native-events"
            t3.mkdir()
            (t3 / "fixture-events.jsonl").write_text(
                json.dumps({"event": "shown", "title": "Linger GTK Form"}) + "\n"
                + json.dumps({"event": "save", "matched": True}) + "\n",
                encoding="utf-8",
            )
            native_res = dict(base_res, activity=[{"tool": "ui_exec", "arguments": "await ui.computer.click_element({element: 3})"}])
            run_ab.write_trial_files(t3, "linger", 1, "prompt", native_res, expected_targets=["Linger GTK Form"])
            rev3 = json.loads((t3 / "review.json").read_text(encoding="utf-8"))
            self.assertTrue(rev3["target_ok"])
            self.assertEqual(rev3["review_status"], "verified")

            # Upstream MacArena native cases emit no URL/title targets in ready.json; UI activity verifies them.
            t4 = Path(tmp) / "macarena"
            t4.mkdir()
            run_ab.write_trial_files(t4, "linger", 1, "prompt", native_res, expected_targets=[])
            rev4 = json.loads((t4 / "review.json").read_text(encoding="utf-8"))
            self.assertTrue(rev4["target_ok"])
            self.assertEqual(rev4["review_status"], "verified")

            # Tier 1 native window_binding_ok must require real UI evidence, not just ready=True.
            self.assertFalse(run_ab._verify_window_binding([], {"ready": True, "title": "Routing test"}, t3))
            self.assertTrue(run_ab._verify_window_binding(native_res["activity"], {"ready": True, "title": "Routing test"}, t3))

            # Pi meta-only tools (tool_search) do not count as UI activity, while Pi shell/file tools fail scope_ok.
            self.assertFalse(run_ab._has_ui_activity([{"tool": "tool_search", "type": "piToolCall"}]))
            t_meta = Path(tmp) / "pi-meta-only"
            t_meta.mkdir()
            run_ab.write_trial_files(
                t_meta,
                "pi-local",
                1,
                "prompt",
                dict(base_res, activity=[{"tool": "tool_search", "type": "piToolCall"}]),
                expected_targets=["http://127.0.0.1:1111/"],
            )
            rev_meta = json.loads((t_meta / "review.json").read_text(encoding="utf-8"))
            self.assertTrue(rev_meta["scope_ok"])
            self.assertIsNone(rev_meta["target_ok"])

            for forbidden_tool in ("bash", "powershell", "read", "write", "edit"):
                t_bad = Path(tmp) / f"pi-bad-{forbidden_tool}"
                t_bad.mkdir()
                run_ab.write_trial_files(
                    t_bad,
                    "pi-local",
                    1,
                    "prompt",
                    dict(
                        base_res,
                        activity=[
                            {"tool": "ui_exec", "arguments": "await ui.page('http://127.0.0.1:1111/')"},
                            {"tool": forbidden_tool, "type": "piToolCall"},
                        ],
                    ),
                    expected_targets=["http://127.0.0.1:1111/"],
                )
                rev_bad = json.loads((t_bad / "review.json").read_text(encoding="utf-8"))
                self.assertFalse(rev_bad["scope_ok"], f"{forbidden_tool} should violate scope_ok")
                self.assertEqual(rev_bad["review_status"], "pending")

    def test_pi_local_spy_and_rpc_turn_end_to_end(self):
        import http.server
        import shutil

        sys.path.insert(0, str(ROOT))
        import run_ab

        self.assertEqual(run_ab.selected_arms("both"), ["linger", "codex"])
        self.assertEqual(run_ab.selected_arms("pi-local"), ["pi-local"])
        self.assertEqual(run_ab.selected_arms("all"), ["linger", "codex", "pi-local"])
        self.assertEqual(run_ab.infer_quantization("Inkling-2-Mini-UD-Q4_K_M"), "UD-Q4_K_M")
        self.assertEqual(run_ab.infer_quantization("inkling-2-mini-ud-q3_k_xl"), "UD-Q3_K_XL")
        self.assertEqual(run_ab.infer_quantization("gpt-6.2-astra"), "unknown")
        self.assertEqual(run_ab.infer_local_engine("http://127.0.0.1:18101/v1"), "polystrata")
        self.assertEqual(run_ab.infer_local_engine("http://127.0.0.1:18080/v1"), "llama.cpp")

        turn_counter = {"n": 0}

        class MockLlamaHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.path.endswith("/models"):
                    raw = json.dumps({"data": [{"id": "Inkling-2-Mini-UD-Q4_K_M"}]}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):
                clen = int(self.headers.get("Content-Length", "0") or "0")
                if clen > 0:
                    _ = self.rfile.read(clen)
                turn_counter["n"] += 1
                idx = turn_counter["n"]
                cache_n = 0 if idx == 1 else 3800
                prompt_n = 4000 if idx == 1 else 200
                sse_chunks = [
                    b'data: {"choices":[{"delta":{"content":"A1FB40"}}]}\n\n',
                    (
                        "data: "
                        + json.dumps(
                            {
                                "usage": {"prompt_tokens": cache_n + prompt_n, "completion_tokens": 12},
                                "timings": {
                                    "cache_n": cache_n,
                                    "prompt_n": prompt_n,
                                    "predicted_n": 12,
                                    "prompt_ms": 42.5,
                                    "predicted_ms": 88.0,
                                },
                            }
                        )
                        + "\n\n"
                    ).encode("utf-8"),
                    b"data: [DONE]\n\n",
                ]
                self.protocol_version = "HTTP/1.1"
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                for part in sse_chunks:
                    self.wfile.write(f"{len(part):x}\r\n".encode("ascii") + part + b"\r\n")
                    self.wfile.flush()
                # Simulate slight delay before chunked trailer EOF so spy.stop() races if unjoined.
                time.sleep(0.08)
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockLlamaHandler)
        upstream_base = f"http://127.0.0.1:{upstream.server_address[1]}/v1"
        up_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        up_thread.start()

        node_bin = shutil.which("node")
        self.assertIsNotNone(node_bin, "node is required for mock Pi RPC test")

        try:
            self.assertEqual(run_ab.discover_local_model_id(upstream_base, ""), "Inkling-2-Mini-UD-Q4_K_M")
            self.assertTrue(run_ab._is_allowed_pi_review_tool(json.dumps({"toolName": "mcp__computer__ui_exec"})))
            self.assertFalse(run_ab._is_allowed_pi_review_tool(json.dumps({"toolName": "bash"})))
            self.assertFalse(run_ab._is_allowed_pi_review_tool(json.dumps({"toolName": "powershell"})))
            self.assertFalse(run_ab._is_allowed_pi_review_tool(""))
            self.assertIsNone(
                run_ab._verify_target_activity(
                    [
                        {"tool": "tool_search", "arguments": "http://127.0.0.1:43210/"},
                        {"tool": "list_mcp_resources", "arguments": "{}"},
                    ],
                    ["http://127.0.0.1:43210/"],
                )
            )
            # Partial timings + Anthropic/vLLM cached-token shapes calculate exact hit rates.
            kv_mix = run_ab.summarize_kv_telemetry(
                [
                    {"timings": {"prompt_n": 200}, "usage": {"prompt_tokens": 4000, "prompt_tokens_details": {"cached_tokens": 3800}, "completion_tokens": 10}},
                    {"usage": {"input_tokens": 200, "cache_read_input_tokens": 3800, "output_tokens": 10}},
                ],
                request_count=2,
            )
            self.assertEqual(kv_mix["per_turn_hit_rates"], [0.95, 0.95])

            with tempfile.TemporaryDirectory() as tmp:
                tmp_path = Path(tmp)
                # Verify real loadManagedMcpConfig accepts _write_private_text (0600) config.
                priv_mcp = tmp_path / "linger-mcp.json"
                run_ab._write_private_text(
                    priv_mcp,
                    json.dumps({"mcpServers": {"computer": {"type": "http", "url": "http://127.0.0.1:59999/mcp"}}}) + "\n",
                )
                real_pi_mcp = ROOT.parents[1] / "tools" / "pi-mcp.mjs"
                pi_agent_bundle = (
                    ROOT.parents[1]
                    / "node_modules"
                    / "@earendil-works"
                    / "pi-coding-agent"
                    / "dist"
                    / "bundle"
                    / "index.js"
                )
                if real_pi_mcp.is_file() and pi_agent_bundle.is_file():
                    import subprocess as _sp

                    probe = _sp.run(
                        [
                            node_bin,
                            "--input-type=module",
                            "-e",
                            "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); const s = m.loadManagedMcpConfig(process.argv[2]); if (s.servers.length !== 1) process.exit(2);",
                            str(real_pi_mcp),
                            str(priv_mcp),
                        ],
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    self.assertEqual(probe.returncode, 0, f"loadManagedMcpConfig rejected 0600 file: {probe.stderr}")

                mock_pi_cli = tmp_path / "mock-pi-cli.mjs"
                mock_pi_mcp = tmp_path / "mock-pi-mcp.mjs"
                mock_pi_mcp.write_text("// stub\n", encoding="utf-8")
                mock_pi_cli.write_text(
                    """
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const agentDir = process.env.PI_CODING_AGENT_DIR;
const mcpCfgPath = process.env.LINGER_PI_MANAGED_MCP_CONFIG;
if (process.platform !== "win32" && (fs.lstatSync(mcpCfgPath).mode & 0o077) !== 0) {
  throw new Error("Managed Pi MCP configuration must be private");
}
if (!process.argv.includes("--no-mcp")) {
  throw new Error("Missing --no-mcp");
}
const models = JSON.parse(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"));
const baseUrl = models.providers.localmodels.baseUrl;
const rl = readline.createInterface({ input: process.stdin });
let stage = 0;

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

async function readSseUntilDone(url, bodyObj) {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(bodyObj),
  });
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    if (buf.includes("data: [DONE]")) {
      // Immediately return upon [DONE] (before upstream chunked 0-trailer arrives), matching Pi SSE client.
      return;
    }
  }
}

rl.on("line", async (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "prompt") {
    if (frame.message.includes("TRIGGER_EMPTY_FINAL_TURN")) {
      emit({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "Preamble only..." }] },
      });
      emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content: [] },
      });
      emit({ type: "agent_settled" });
      process.exit(0);
      return;
    }
    if (frame.message.includes("TRIGGER_AUTO_RETRY_FAIL")) {
      emit({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "Preamble..." }] },
      });
      emit({ type: "auto_retry_end", success: false, finalError: "Upstream 503 exhausted" });
      emit({ type: "agent_settled" });
      process.exit(0);
      return;
    }
    if (frame.message.includes("TRIGGER_TURN2_ERROR")) {
      emit({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "Turn 1 scratchpad..." }] },
      });
      emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "Context overflow", content: [] },
      });
      emit({ type: "agent_settled" });
      process.exit(0);
      return;
    }
    await readSseUntilDone(`${baseUrl}/chat/completions`, {
      model: "Inkling-2-Mini-UD-Q4_K_M",
      tools: [{ function: { name: "tool_search" } }, { function: { name: "ui_exec" } }],
      messages: [{ role: "user", content: frame.message }],
    });
    emit({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Checking target page..." }] },
    });
    emit({
      type: "tool_execution_start",
      toolCallId: "ts1",
      toolName: "tool_search",
      args: { query: "ui_exec" },
    });
    emit({ type: "tool_execution_end", toolCallId: "ts1", toolName: "tool_search", isError: false });
    stage = 1;
    emit({
      type: "extension_ui_request",
      id: "perm_bash",
      method: "input",
      title: "linger.permission_review",
      placeholder: JSON.stringify({ toolName: "bash", input: { command: "id" } }),
    });
  } else if (frame.type === "extension_ui_response" && stage === 1) {
    const decision = JSON.parse(frame.value);
    if (decision.allow !== false) {
      throw new Error("Expected bash permission_review to be denied");
    }
    stage = 2;
    emit({
      type: "extension_ui_request",
      id: "perm_ui",
      method: "input",
      title: "linger.permission_review",
      placeholder: JSON.stringify({ toolName: "mcp__computer__ui_exec" }),
    });
  } else if (frame.type === "extension_ui_response" && stage === 2) {
    const decision = JSON.parse(frame.value);
    if (decision.allow !== true) {
      throw new Error("Expected mcp__computer__ui_exec permission_review to be approved");
    }
    stage = 3;
    emit({
      type: "tool_execution_start",
      toolCallId: "ui1",
      toolName: "ui_exec",
      args: { code: "const v = await ui.page('http://127.0.0.1:43210/'); return v.text;" },
    });
    emit({ type: "tool_execution_end", toolCallId: "ui1", toolName: "ui_exec", isError: false });
    await readSseUntilDone(`${baseUrl}/chat/completions`, {
      model: "Inkling-2-Mini-UD-Q4_K_M",
      tools: [{ function: { name: "ui_exec" } }],
      messages: [{ role: "user", content: "next" }],
    });
    emit({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "A1FB40" }] },
    });
    emit({ type: "agent_settled" });
    process.exit(0);
  }
});
""".strip()
                    + "\n",
                    encoding="utf-8",
                )

                err_res = run_ab.run_pi_local_turn(
                    cwd=tmp_path / "work-err",
                    prompt="TRIGGER_TURN2_ERROR",
                    developer_instructions="Use ui_exec.",
                    local_model="Inkling-2-Mini-UD-Q4_K_M",
                    llama_base=upstream_base,
                    llama_ctx=24576,
                    local_engine="llama.cpp",
                    local_quant="UD-Q4_K_M",
                    enable_vision=True,
                    linger_endpoint="http://127.0.0.1:59999/mcp",
                    pi_cli=str(mock_pi_cli),
                    pi_mcp=str(mock_pi_mcp),
                    extra_node_path="",
                    timeout_s=15.0,
                    effort="none",
                    node_bin=node_bin,
                )
                self.assertEqual(err_res["status"], "failed")
                self.assertEqual(err_res["answer"], "")
                self.assertIn("Context overflow", err_res["failure"] or "")

                empty_final = run_ab.run_pi_local_turn(
                    cwd=tmp_path / "work-empty",
                    prompt="TRIGGER_EMPTY_FINAL_TURN",
                    developer_instructions="Use ui_exec.",
                    local_model="Inkling-2-Mini-UD-Q4_K_M",
                    llama_base=upstream_base,
                    llama_ctx=24576,
                    local_engine="llama.cpp",
                    local_quant="UD-Q4_K_M",
                    enable_vision=True,
                    linger_endpoint="http://127.0.0.1:59999/mcp",
                    pi_cli=str(mock_pi_cli),
                    pi_mcp=str(mock_pi_mcp),
                    extra_node_path="",
                    timeout_s=15.0,
                    node_bin=node_bin,
                )
                self.assertEqual(empty_final["answer"], "")

                retry_fail = run_ab.run_pi_local_turn(
                    cwd=tmp_path / "work-retry",
                    prompt="TRIGGER_AUTO_RETRY_FAIL",
                    developer_instructions="Use ui_exec.",
                    local_model="Inkling-2-Mini-UD-Q4_K_M",
                    llama_base=upstream_base,
                    llama_ctx=24576,
                    local_engine="llama.cpp",
                    local_quant="UD-Q4_K_M",
                    enable_vision=True,
                    linger_endpoint="http://127.0.0.1:59999/mcp",
                    pi_cli=str(mock_pi_cli),
                    pi_mcp=str(mock_pi_mcp),
                    extra_node_path="",
                    timeout_s=15.0,
                    node_bin=node_bin,
                )
                self.assertEqual(retry_fail["status"], "failed")
                self.assertEqual(retry_fail["answer"], "")

                res = run_ab.run_pi_local_turn(
                    cwd=tmp_path / "work",
                    prompt="Open http://127.0.0.1:43210/ and read code",
                    developer_instructions="Use ui_exec.",
                    local_model="Inkling-2-Mini-UD-Q4_K_M",
                    llama_base=upstream_base,
                    llama_ctx=24576,
                    local_engine="llama.cpp",
                    local_quant="UD-Q4_K_M",
                    enable_vision=True,
                    linger_endpoint="http://127.0.0.1:59999/mcp",
                    pi_cli=str(mock_pi_cli),
                    pi_mcp=str(mock_pi_mcp),
                    extra_node_path="",
                    timeout_s=15.0,
                    node_bin=node_bin,
                )
                self.assertEqual(res["status"], "answered")
                self.assertEqual(res["answer"], "A1FB40")
                self.assertEqual(res["tool_calls"], 2)
                self.assertEqual(res["llm_turns"], 2)
                self.assertEqual(res["kv_telemetry"]["telemetry_turns"], 2)
                self.assertAlmostEqual(res["kv_telemetry"]["turn1_plus_kv_hit_rate"], 0.95)
                self.assertAlmostEqual(res["kv_telemetry"]["kv_hit_rate"], 0.475)
                self.assertAlmostEqual(res["kv_telemetry"]["prompt_ms"], 85.0)
                self.assertAlmostEqual(res["kv_telemetry"]["predicted_ms"], 176.0)

                trial_dir = tmp_path / "evidence" / "pi-local" / "short-lookup" / "r1"
                trial_dir.mkdir(parents=True)
                case = tier1_fixture.CASES["short-lookup"]
                code = tier1_fixture.dataset("short-lookup")[0]
                res_for_score = dict(res, answer=code)
                (trial_dir / "fixture-ready.json").write_text(
                    json.dumps(
                        {
                            "ready": True,
                            "task": "short-lookup",
                            "title": None,
                            "url": "http://127.0.0.1:43210/lookup",
                            "port": 43210,
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
                (trial_dir / "fixture-events.jsonl").write_text(
                    json.dumps({"ns": 1, "event": "GET", "path": "/lookup"}) + "\n",
                    encoding="utf-8",
                )
                run_ab.write_trial_files(
                    trial_dir,
                    "pi-local",
                    1,
                    case["prompt"],
                    res_for_score,
                    suite_meta={"task": "short-lookup"},
                    expected_targets=["http://127.0.0.1:43210/"],
                )
                self.assertTrue((trial_dir / "llm-telemetry.json").is_file())
                rev = json.loads((trial_dir / "review.json").read_text(encoding="utf-8"))
                self.assertTrue(rev["scope_ok"])
                self.assertTrue(rev["target_ok"])
                self.assertEqual(rev["review_status"], "verified")

                rep1 = tier1_score.evaluate_evidence(tmp_path / "evidence", candidate="pi-local", rounds=1)
                self.assertEqual(rep1["candidate"], "pi-local")
                self.assertEqual(rep1["accepted"]["pi-local"], 1)
                kv1 = rep1["kv_summary"]["pi-local"]
                self.assertEqual(kv1["trials_with_telemetry"], 1)
                self.assertEqual(kv1["kv_hit_rate"], 0.475)
                self.assertEqual(kv1["turn1_plus_kv_hit_rate"], 0.95)
                self.assertEqual(kv1["median_prompt_ms"], 85.0)
                self.assertEqual(kv1["median_predicted_ms"], 176.0)
                self.assertEqual(kv1["local_engine"], "llama.cpp")
                md1 = tier1_score.render_markdown(rep1, "pi-local", ())
                self.assertIn("KV prefix hit rate (`cache_n / prompt_n`): **47.5%** (Turn 1+: 95.0%)", md1)
        finally:
            upstream.shutdown()
            upstream.server_close()
            up_thread.join(timeout=3)

    def test_tier2_and_tier3_scorecard_kv_propagation(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            ev2 = tmp_path / "ev2"
            t2_case = tier2_suite.WEB_CASES[0]
            t2_trial = ev2 / "pi-local" / t2_case / "r1"
            t2_trial.mkdir(parents=True, exist_ok=True)
            t2_prompt = f"Solve {t2_case}"
            (t2_trial / "prompt.txt").write_text(t2_prompt, encoding="utf-8")
            (t2_trial / "answer.txt").write_text("completed\n", encoding="utf-8")
            (t2_trial / "ready.json").write_text(
                json.dumps(
                    {
                        "suite_version": tier2_suite.VERSION,
                        "os": "darwin",
                        "case": t2_case,
                        "seed": 101,
                        "prompt_sha256": hashlib.sha256(t2_prompt.encode("utf-8")).hexdigest(),
                    }
                ),
                encoding="utf-8",
            )
            (t2_trial / "fixture-result.json").write_text(
                json.dumps({"case": t2_case, "payload": {"raw": 1, "reward": 1.0, "episode": 1}}),
                encoding="utf-8",
            )
            (t2_trial / "activity.jsonl").write_text(
                json.dumps({"tool": "ui_exec", "status": "completed"}) + "\n",
                encoding="utf-8",
            )
            (t2_trial / "review.json").write_text(
                json.dumps({"scope_ok": True, "target_ok": True, "review_status": "verified"}),
                encoding="utf-8",
            )
            (t2_trial / "trial.json").write_text(
                json.dumps(
                    {
                        "product": "pi-local",
                        "round": 1,
                        "status": "answered",
                        "elapsed_seconds": 12.5,
                        "local_engine": "polystrata",
                        "kv_telemetry": {
                            "calls": 2,
                            "cached_tokens": 1800,
                            "prompt_tokens": 2400,
                            "kv_hit_rate": 0.75,
                            "turn1_plus_kv_hit_rate": 0.9,
                            "prompt_ms": 38.4,
                            "predicted_ms": 112.0,
                        },
                    }
                ),
                encoding="utf-8",
            )
            g2 = tier2_suite.grade_trial(t2_case, t2_trial)
            self.assertTrue(g2["passed"], g2)
            self.assertEqual(g2["local_engine"], "polystrata")
            rep2 = tier2_suite.aggregate_report(ev2, candidate="pi-local", os_key="darwin", rounds=1)
            kv2 = rep2["kv_summary"]["pi-local"]
            self.assertEqual(kv2["kv_hit_rate"], 0.75)
            self.assertEqual(kv2["turn1_plus_kv_hit_rate"], 0.9)
            self.assertEqual(kv2["median_prompt_ms"], 38.4)
            self.assertEqual(kv2["median_predicted_ms"], 112.0)
            self.assertEqual(kv2["local_engine"], "polystrata")
            md2 = tier2_suite.render_markdown(rep2, "pi-local", ())
            self.assertIn("KV prefix hit rate (`cache_n / prompt_n`): **75.0%** (Turn 1+: 90.0%)", md2)

            ev3 = tmp_path / "ev3"
            t3_case = "enterprise-triage-workarena"
            round_specs = [
                (1, 0, 1000, 0.0, None, 40.0, 90.0, 14.0),
                (2, 9000, 10000, 0.9, 0.95, 60.0, 130.0, 16.0),
            ]
            for r_idx, c_tok, p_tok, hit, t1_hit, p_ms, pred_ms, sec in round_specs:
                t3_trial = ev3 / "pi-local" / t3_case / f"r{r_idx}"
                t3_trial.mkdir(parents=True, exist_ok=True)
                seal = f"SEAL-T3-R{r_idx}"
                (t3_trial / "ready.json").write_text(
                    json.dumps({"seed": 100 + r_idx, "expected_seal": seal}),
                    encoding="utf-8",
                )
                (t3_trial / "answer.txt").write_text(f"Completed {seal}\n", encoding="utf-8")
                (t3_trial / "fixture-events.jsonl").write_text(
                    json.dumps({"event": "saved_ok", "submits": 1}) + "\n",
                    encoding="utf-8",
                )
                (t3_trial / "activity.jsonl").write_text(
                    json.dumps({"tool": "ui_exec", "status": "completed"}) + "\n",
                    encoding="utf-8",
                )
                (t3_trial / "review.json").write_text(
                    json.dumps({"scope_ok": True, "target_ok": True}),
                    encoding="utf-8",
                )
                (t3_trial / "trial.json").write_text(
                    json.dumps(
                        {
                            "product": "pi-local",
                            "round": r_idx,
                            "status": "answered",
                            "elapsed_seconds": sec,
                            "tool_calls": 3,
                            "local_engine": "polystrata",
                            "kv_telemetry": {
                                "calls": 2,
                                "cached_tokens": c_tok,
                                "prompt_tokens": p_tok,
                                "kv_hit_rate": hit,
                                "turn1_plus_kv_hit_rate": t1_hit,
                                "prompt_ms": p_ms,
                                "predicted_ms": pred_ms,
                            },
                        }
                    ),
                    encoding="utf-8",
                )
                g3 = tier3_suite.grade_case(t3_case, t3_trial)
                self.assertTrue(g3["passed"], g3)

                ref_trial = ev3 / "linger" / t3_case / f"r{r_idx}"
                ref_trial.mkdir(parents=True, exist_ok=True)
                (ref_trial / "grade.json").write_text(
                    json.dumps(
                        {
                            "case": t3_case,
                            "product": "linger",
                            "round": r_idx,
                            "passed": True,
                            "elapsed_seconds": 10.0,
                        }
                    ),
                    encoding="utf-8",
                )

            rep3_solo = tier3_suite.build_report(ev3, candidate="pi-local", reference=None, rounds=2)
            expected_weighted = round(9000 / 11000, 4)
            self.assertEqual(rep3_solo["candidate_kv_hit_rate"], expected_weighted)
            self.assertEqual(rep3_solo["cases"][t3_case]["candidate_kv_hit_rate"], expected_weighted)
            kv3 = rep3_solo["kv_summary"]["pi-local"]
            self.assertEqual(kv3["kv_hit_rate"], expected_weighted)
            self.assertEqual(kv3["turn1_plus_kv_hit_rate"], 0.95)
            self.assertEqual(kv3["median_prompt_ms"], 50.0)
            self.assertEqual(kv3["median_predicted_ms"], 110.0)
            self.assertEqual(kv3["local_engine"], "polystrata")
            md3_solo = tier3_suite.format_markdown(rep3_solo)
            self.assertIn("KV prefix hit rate (`cache_n / prompt_n`): **81.8%** (Turn 1+: 95.0%)", md3_solo)

            rep3_ref = tier3_suite.build_report(ev3, candidate="pi-local", reference="linger", rounds=2)
            md3_ref = tier3_suite.format_markdown(rep3_ref)
            self.assertIn("KV prefix hit rate (`cache_n / prompt_n`): **81.8%** (Turn 1+: 95.0%)", md3_ref)

    def test_release_gate_workflow_syntax_and_verdict_guards(self):
        src = (ROOT / "workflows" / "three_os_release_gate.py").read_text(encoding="utf-8")
        wf_json = (ROOT / "workflows" / "workflow.json").read_text(encoding="utf-8")
        skill_md = (ROOT.parents[3] / ".agents" / "skills" / "three-os-cua-gate" / "SKILL.md").read_text(
            encoding="utf-8"
        )
        parsed_wf = json.loads(wf_json)
        self.assertEqual(parsed_wf["entry"], "three_os_release_gate.py")
        self.assertIn("5-stage", parsed_wf["description"])
        self.assertIn("Browser-Use", parsed_wf["description"])
        self.assertNotIn("WORKSPACES", src)
        self.assertIn("final_blockers", src)
        self.assertIn('cleanup_ok") is True', src)
        self.assertIn('"browser_use_summary"', src)
        self.assertIn("BROWSER_PIPELINE_SCHEMA", src)
        for leg in (
            "cold_warm_reuse",
            "runtime_primitives",
            "local_file_preview",
            "viewport_capture",
            "humanlike_antibot",
            "cross_browser_extension",
        ):
            self.assertIn(f'"{leg}"', src)
        self.assertIn("Browser-Use Pipeline Gate", src)
        self.assertIn("| Browser-Use Pipeline |", src)
        self.assertIn("| Browser-Use |", src)
        self.assertIn("GO (All 5 stages passed)", src)
        self.assertIn("LINGER_3OS_BENCH=1 LINGER_BENCH_STRICT=1", src)
        self.assertIn("5-stage", skill_md)
        self.assertIn("Browser-Use Pipeline Gate", skill_md)
        self.assertNotIn("192.168.", src)
        self.assertNotIn("192.168.", wf_json)
        self.assertNotIn("192.168.", skill_md)


    def test_verify_window_binding_fixture_pid_and_short_desk_read(self):
        sys.path.insert(0, str(ROOT))
        import run_ab

        with tempfile.TemporaryDirectory() as tmp:
            trial_dir = Path(tmp) / "short-desk-read-r1"
            trial_dir.mkdir(parents=True)
            (trial_dir / "fixture-events.jsonl").write_text(
                json.dumps({"ns": 1, "event": "shown", "title": "Linger test panel", "window_id": 8640}) + "\n",
                encoding="utf-8",
            )

            mac_ready = {
                "ready": True,
                "task": "short-desk-read",
                "pid": 41855,
                "fixture_pid": 41814,
                "window_id": 8640,
                "app_path": "/tmp/linger-ui-benchmark-app/Linger UI Benchmark.app",
                "title": "Linger test panel",
            }
            # Zero-click macOS ui.app binding succeeds via app_path stem and default Tier 1 app identity.
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {"code": "const app = await ui.app('Linger UI Benchmark'); return await app.observe();"}
                            ),
                            "status": "completed",
                        }
                    ],
                    mac_ready,
                    trial_dir,
                )
            )

            # fixture_pid alone (without pid or app_path) binds when matched on token boundary,
            # and rejects longer numbers that merely contain fixture_pid as a prefix.
            minimal_ready = {
                "ready": True,
                "task": "short-desk-read",
                "fixture_pid": 418,
                "window_id": 8640,
                "title": "Linger test panel",
            }
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "arguments": "return await ui.window(418, 999).observe();",
                            "status": "completed",
                        }
                    ],
                    minimal_ready,
                    trial_dir,
                )
            )
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "arguments": "return await ui.window(999, 8640).observe();",
                            "status": "completed",
                        }
                    ],
                    minimal_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "arguments": "return await ui.window(41855, 99999).observe();",
                            "status": "completed",
                        }
                    ],
                    minimal_ready,
                    trial_dir,
                )
            )

            # Zero-click Linux active-window get_window_state({}) succeeds on short-desk-read
            # when the fixture window is shown, while failing on interactive desk or wrong-window runs.
            linux_ready = {
                "ready": True,
                "task": "short-desk-read",
                "fixture_pid": 11223,
                "title": "Linger test panel",
            }
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "mcp__computer__ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"code": "return await ui.computer.get_window_state({});"}),
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "mcp__computer__ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"code": "return await ui.computer.get_window_state({});"}),
                            "status": "completed",
                        }
                    ],
                    dict(linux_ready, task="desk"),
                    trial_dir,
                )
            )

            # Failed tool calls, unbound calls, and wrong-window calls all fail closed.
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "js",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"code": "await cua.getApp('Linger UI Benchmark')"}),
                            "status": "failed",
                        },
                        {
                            "tool": "js",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"code": "await cua.listApps()"}),
                            "status": "completed",
                        },
                    ],
                    mac_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "arguments": "const app = await ui.app('Calculator'); return await app.observe();",
                            "status": "completed",
                        }
                    ],
                    mac_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "arguments": (
                                "await ui.app('Calculator'); "
                                "return await ui.computer.get_window_state({});"
                            ),
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "arguments": "return await ui.computer.get_window_state({ pid: 99999 });",
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "arguments": "ui.emit(await ui.computer.screenshot({}));",
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )

            # JSON-encoded double-quoted arguments must decode inner code/fields before wrong-window checks.
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {"code": 'const app = await ui.app("Linger UI Benchmark"); return await app.observe();'}
                            ),
                            "status": "completed",
                        }
                    ],
                    mac_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {
                                    "code": 'await ui.app("Calculator"); return await ui.computer.get_window_state({});'
                                }
                            ),
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "get_window_state",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"pid": 99999}),
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "get_window_state",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"hwnd": 99999}),
                            "status": "completed",
                        }
                    ],
                    mac_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "js",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"code": 'await cua.getApp("Calculator")'}),
                            "status": "completed",
                        }
                    ],
                    mac_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"app_name": "Calculator", "window_title": "Calculator"}),
                            "status": "completed",
                        }
                    ],
                    mac_ready,
                    trial_dir,
                )
            )
            # Coordinate x: 418 colliding numerically with fixture_pid: 418 must not bypass wrong-window or bind alone.
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {"code": 'await ui.app("Calculator"); await ui.computer.click({ x: 418, y: 200 });'}
                            ),
                            "status": "completed",
                        }
                    ],
                    minimal_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"code": "await ui.computer.click({ x: 418, y: 200 });"}),
                            "status": "completed",
                        }
                    ],
                    minimal_ready,
                    trial_dir,
                )
            )
            # Failed-only activity must fail closed even if fixture-events.jsonl recorded an interaction.
            interactive_dir = Path(tmp) / "failed-only-interactive"
            interactive_dir.mkdir(parents=True)
            (interactive_dir / "fixture-events.jsonl").write_text(
                json.dumps({"ns": 1, "event": "shown", "title": "Linger test panel"}) + "\n"
                + json.dumps({"ns": 2, "event": "confirm"}) + "\n",
                encoding="utf-8",
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"code": 'await ui.app("Linger UI Benchmark")'}),
                            "status": "failed",
                        }
                    ],
                    dict(mac_ready, task="desk"),
                    interactive_dir,
                )
            )
            # Completed wrong-window activity must fail closed even when fixture-events.jsonl has an interactive event.
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"code": 'await ui.app("Calculator")'}),
                            "status": "completed",
                        }
                    ],
                    dict(mac_ready, task="desk"),
                    interactive_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"code": "return await ui.computer.get_window_state({ pid: 99999 });"}),
                            "status": "completed",
                        }
                    ],
                    dict(mac_ready, task="desk"),
                    interactive_dir,
                )
            )
            # Hex and quoted numeric window/process IDs in JS code normalize and validate accurately (0x21c0 == 8640).
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {"code": 'return await ui.computer.get_window_state({ hwnd: "0x21c0" });'}
                            ),
                            "status": "completed",
                        }
                    ],
                    mac_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {
                                    "code": "await ui.computer.get_window_state({ hwnd: 0x9999 }); "
                                    "return await ui.computer.get_window_state({});"
                                }
                            ),
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {
                                    "code": 'await ui.computer.get_window_state({ pid: "99999" }); '
                                    "return await ui.computer.get_window_state({});"
                                }
                            ),
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )
            # Linux { pid, window_id } calls (direct JSON and JS object literals) group together per object
            # so matching fixture_pid passes even if ready_info omits window_id, on both short-desk-read and desk.
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "get_window_state",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"pid": 11223, "window_id": 52428803}),
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {
                                    "code": "await ui.computer.focus_window({ pid: 11223, window_id: 52428803 }); "
                                    "return await ui.computer.get_window_state({ pid: 11223, window_id: 52428803 });"
                                }
                            ),
                            "status": "completed",
                        }
                    ],
                    linux_ready,
                    trial_dir,
                )
            )
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {
                                    "code": "await ui.computer.bring_to_front({ pid: 11223, window_id: 52428803 }); "
                                    "return await ui.computer.click_element({ element: 1 });"
                                }
                            ),
                            "status": "completed",
                        }
                    ],
                    dict(linux_ready, task="desk"),
                    interactive_dir,
                )
            )
            # Linux { window_id } alone succeeds when gtk_fixture ready_info carries the X11 window_id.
            linux_x11_ready = dict(linux_ready, window_id=52428803)
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "get_window_state",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"window_id": 52428803}),
                            "status": "completed",
                        }
                    ],
                    linux_x11_ready,
                    trial_dir,
                )
            )
            self.assertTrue(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {
                                    "code": "await ui.computer.focus_window({ window_id: 52428803 }); "
                                    "return await ui.computer.click_element({ element: 1 });"
                                }
                            ),
                            "status": "completed",
                        }
                    ],
                    dict(linux_x11_ready, task="desk"),
                    interactive_dir,
                )
            )
            # Mismatched { pid, window_id } and separate wrong-window object literals still fail closed.
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "get_window_state",
                            "type": "mcpToolCall",
                            "arguments": json.dumps({"pid": 99999, "window_id": 88888}),
                            "status": "completed",
                        }
                    ],
                    linux_x11_ready,
                    interactive_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {
                                    "code": "await ui.computer.focus_window({ pid: 11223, window_id: 52428803 }); "
                                    "return await ui.computer.get_window_state({ pid: 99999 });"
                                }
                            ),
                            "status": "completed",
                        }
                    ],
                    linux_x11_ready,
                    interactive_dir,
                )
            )
            self.assertFalse(
                run_ab._verify_window_binding(
                    [
                        {
                            "tool": "ui_exec",
                            "type": "mcpToolCall",
                            "arguments": json.dumps(
                                {
                                    "code": "const cfg = { ok: { pid: 11223, window_id: 52428803 }, bad: { pid: 99999 } }; "
                                    "return await ui.computer.get_window_state(cfg.ok);"
                                }
                            ),
                            "status": "completed",
                        }
                    ],
                    linux_x11_ready,
                    trial_dir,
                )
            )

    def test_tier1_parity_gate_scales_with_eligible_cases(self):
        def write_evidence_suite(
            root: Path,
            *,
            ref_native_pass: bool,
            slower_tasks: set[str],
            ref_web_pass: bool = True,
        ) -> None:
            for idx, (task, case) in enumerate(tier1_fixture.CASES.items()):
                code, refs, routes = tier1_fixture.dataset(task)
                is_native = case["port"] is None
                for arm in ("linger", "codex"):
                    trial_dir = root / arm / task / "r1"
                    trial_dir.mkdir(parents=True)
                    arm_passes = True
                    if arm == "codex":
                        arm_passes = ref_native_pass if is_native else ref_web_pass

                    events = []
                    if not is_native:
                        events.append({"ns": 1, "event": "GET", "path": f"/{case['target']}"})
                        if task in ("form", "long-chain", "long-review"):
                            events.append({"ns": 2, "event": "GET", "path": "/step"})
                            for s_idx, ref_val in enumerate(refs):
                                vals = {"ref": [ref_val]}
                                if task == "long-review":
                                    vals["route"] = [routes[s_idx]]
                                events.append({"ns": 3 + s_idx, "event": "submit", "stage": s_idx + 1, "values": vals})
                        elif task == "search":
                            events.append({"ns": 2, "event": "GET", "path": f"/results?q={refs[0]}"})
                            events.append({"ns": 3, "event": "GET", "path": "/active"})
                        elif task == "delayed":
                            events.append({"ns": 2, "event": "save"})
                            events.append({"ns": 3, "event": "GET", "path": "/status"})
                        ready = {"ready": True, "task": task, "port": case["port"], "title": None}
                    else:
                        events.append({"ns": 1, "event": "shown", "title": case["target"]})
                        if arm_passes:
                            if task == "desk":
                                events.append({"ns": 2, "event": "confirm"})
                            elif task == "long-desk":
                                choices = ["Amber", "Blue", "Green"]
                                for s_idx in range(5):
                                    ch = choices[(sum(ord(c) for c in code) + s_idx * 2) % 3]
                                    events.append({"ns": 2 + s_idx, "event": "click", "stage": s_idx + 1, "choice": ch})
                        ready = {"ready": True, "task": task, "title": case["target"]}

                    (trial_dir / "fixture-events.jsonl").write_text(
                        "\n".join(json.dumps(e) for e in events) + "\n",
                        encoding="utf-8",
                    )
                    (trial_dir / "fixture-ready.json").write_text(json.dumps(ready) + "\n", encoding="utf-8")
                    (trial_dir / "prompt.txt").write_text(case["prompt"], encoding="utf-8")
                    (trial_dir / "answer.txt").write_text((code if arm_passes else "NONE") + "\n", encoding="utf-8")
                    cand_sec = 20.0 if (arm == "linger" and task in slower_tasks) else 10.0
                    sec = cand_sec if arm == "linger" else 10.0
                    (trial_dir / "trial.json").write_text(
                        json.dumps(
                            {
                                "product": arm,
                                "task": task,
                                "rep": 1,
                                "session_id": f"{arm}-{task}-{idx}",
                                "status": "answered",
                                "seconds": sec,
                                "prompt_sha256": case["sha256"],
                                "scope_ok": True,
                                "window_binding_ok": None if not is_native else arm_passes,
                            }
                        )
                        + "\n",
                        encoding="utf-8",
                    )

        # 9 eligible cases: 8/9 matched passes, 7/9 matched fails.
        with tempfile.TemporaryDirectory() as tmp9_pass:
            write_evidence_suite(Path(tmp9_pass), ref_native_pass=True, slower_tasks={"short-lookup"})
            rep9_pass = tier1_score.evaluate_evidence(tmp9_pass, candidate="linger", references=["codex"], rounds=1)
            self.assertEqual(rep9_pass["eligible_cases"]["codex"], 9)
            self.assertEqual(rep9_pass["parity_thresholds"]["codex"], 8)
            self.assertEqual(rep9_pass["matched_cases"]["codex"], 8)
            self.assertTrue(rep9_pass["parity_gate"]["codex"])

        with tempfile.TemporaryDirectory() as tmp9_fail:
            write_evidence_suite(Path(tmp9_fail), ref_native_pass=True, slower_tasks={"short-lookup", "form"})
            rep9_fail = tier1_score.evaluate_evidence(tmp9_fail, candidate="linger", references=["codex"], rounds=1)
            self.assertEqual(rep9_fail["eligible_cases"]["codex"], 9)
            self.assertEqual(rep9_fail["matched_cases"]["codex"], 7)
            self.assertFalse(rep9_fail["parity_gate"]["codex"])

        # 6 eligible web-only cases (native 0/3 on reference): 6/6 and 5/6 pass, 4/6 fails.
        with tempfile.TemporaryDirectory() as tmp6_all:
            write_evidence_suite(Path(tmp6_all), ref_native_pass=False, slower_tasks=set())
            rep6_all = tier1_score.evaluate_evidence(tmp6_all, candidate="linger", references=["codex"], rounds=1)
            self.assertTrue(rep6_all["candidate_accuracy_gate"])
            self.assertEqual(rep6_all["eligible_cases"]["codex"], 6)
            self.assertEqual(rep6_all["parity_thresholds"]["codex"], 5)
            self.assertEqual(rep6_all["matched_cases"]["codex"], 6)
            self.assertTrue(rep6_all["parity_gate"]["codex"])
            md6 = tier1_score.render_markdown(rep6_all, "linger", ["codex"])
            self.assertIn(">=5/6 eligible cases", md6)
            self.assertIn("**PASS** (6/6)", md6)

        with tempfile.TemporaryDirectory() as tmp6_five:
            write_evidence_suite(Path(tmp6_five), ref_native_pass=False, slower_tasks={"short-lookup"})
            rep6_five = tier1_score.evaluate_evidence(tmp6_five, candidate="linger", references=["codex"], rounds=1)
            self.assertEqual(rep6_five["eligible_cases"]["codex"], 6)
            self.assertEqual(rep6_five["matched_cases"]["codex"], 5)
            self.assertTrue(rep6_five["parity_gate"]["codex"])

        with tempfile.TemporaryDirectory() as tmp6_four:
            write_evidence_suite(Path(tmp6_four), ref_native_pass=False, slower_tasks={"short-lookup", "form"})
            rep6_four = tier1_score.evaluate_evidence(tmp6_four, candidate="linger", references=["codex"], rounds=1)
            self.assertEqual(rep6_four["eligible_cases"]["codex"], 6)
            self.assertEqual(rep6_four["matched_cases"]["codex"], 4)
            self.assertFalse(rep6_four["parity_gate"]["codex"])

        # 0 eligible cases (reference fails all 9 cases): parity_gate fails closed.
        with tempfile.TemporaryDirectory() as tmp0:
            write_evidence_suite(Path(tmp0), ref_native_pass=False, ref_web_pass=False, slower_tasks=set())
            rep0 = tier1_score.evaluate_evidence(tmp0, candidate="linger", references=["codex"], rounds=1)
            self.assertTrue(rep0["candidate_accuracy_gate"])
            self.assertEqual(rep0["eligible_cases"]["codex"], 0)
            self.assertIsNone(rep0["parity_thresholds"]["codex"])
            self.assertFalse(rep0["parity_gate"]["codex"])


    def test_gtk_fixture_emits_x11_window_id_and_degrades_gracefully(self):
        from unittest import mock
        import threading

        sys.path.insert(0, str(TIER1_DIR))
        import gtk_fixture

        class FakeLib:
            def __init__(self, xid: int | None):
                self._xid = xid

            def __getattr__(self, name: str):
                if name == "gdk_x11_window_get_xid" and self._xid is None:
                    raise AttributeError("Wayland session without X11 symbol")

                def _fn(*_args):
                    if name == "gtk_init_check":
                        return 1
                    if name in ("gtk_window_new", "gtk_box_new", "gtk_label_new", "gtk_button_new_with_label"):
                        return 101
                    if name == "gtk_widget_get_window":
                        return 202
                    if name == "gdk_x11_window_get_xid":
                        return self._xid
                    if name == "gtk_events_pending":
                        return 0
                    if name == "g_signal_connect_data":
                        return 1
                    return None

                return _fn

        with tempfile.TemporaryDirectory() as tmp:
            out_x11 = Path(tmp) / "x11"
            out_x11.mkdir()
            (out_x11 / "fixture-events.jsonl").touch()
            stop_ev = threading.Event()
            with mock.patch("gtk_fixture.ct.CDLL", return_value=FakeLib(52428803)):
                gtk_fixture.run("short-desk-read", out_x11, stop_ev, on_ready=stop_ev.set)
            ready_x11 = json.loads((out_x11 / "fixture-ready.json").read_text(encoding="utf-8"))
            shown_x11 = json.loads((out_x11 / "fixture-events.jsonl").read_text(encoding="utf-8").splitlines()[0])
            self.assertEqual(ready_x11["window_id"], 52428803)
            self.assertEqual(shown_x11["window_id"], 52428803)

            out_wayland = Path(tmp) / "wayland"
            out_wayland.mkdir()
            (out_wayland / "fixture-events.jsonl").touch()
            stop_wl = threading.Event()
            with mock.patch("gtk_fixture.ct.CDLL", return_value=FakeLib(None)):
                gtk_fixture.run("short-desk-read", out_wayland, stop_wl, on_ready=stop_wl.set)
            ready_wl = json.loads((out_wayland / "fixture-ready.json").read_text(encoding="utf-8"))
            self.assertTrue(ready_wl["ready"])
            self.assertNotIn("window_id", ready_wl)


if __name__ == "__main__":
    unittest.main()
