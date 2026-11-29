"""Deterministic self-tests for Tier 1, Tier 2, and Tier 3 benchmark harnesses."""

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


if __name__ == "__main__":
    unittest.main()
