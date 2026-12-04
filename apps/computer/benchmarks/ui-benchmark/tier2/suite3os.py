"""Tier 2 (suite3os): 20-case 3-OS hard E2E benchmark operator & grader."""

import argparse
import contextlib
import hashlib
import json
import math
import os
from pathlib import Path
import random
import re
import signal
import statistics
import subprocess
import sys
import threading
import time
import zipfile

ROOT = Path(__file__).resolve().parent
BENCH_ROOT = ROOT.parent
TIER1_DIR = BENCH_ROOT / "tier1"
if str(TIER1_DIR) not in sys.path:
    sys.path.insert(0, str(TIER1_DIR))

import score as tier1_score  # noqa: E402

MANIFEST = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
SEEDS = tuple(MANIFEST["seeds"])
VERSION = MANIFEST["suite_version"]
DEADLINE_SECONDS = MANIFEST["deadline_seconds"]
WEB_CASES = list(MANIFEST["web_cases"])
NATIVE_CASES = MANIFEST["native_cases"]

RULE = (
    "Use normal public desktop or browser tools. Ground actions in visible UI, including "
    "screenshots, accessibility or DOM locators, or scripts operating visible controls. "
    "Do not use shell, direct file or network access, source, hidden state, or evaluator data. "
    "Use only the assigned trial interface."
)


def current_os_key():
    if sys.platform == "darwin":
        return "darwin"
    if sys.platform == "win32":
        return "windows"
    if sys.platform.startswith("linux"):
        return "linux"
    raise SystemExit(f"Unsupported platform: {sys.platform}")


def cases_for_os(os_key):
    if os_key not in NATIVE_CASES:
        raise ValueError(f"Unknown OS key: {os_key}")
    return [*WEB_CASES, *NATIVE_CASES[os_key].keys()]


def write_json(path, value):
    path = Path(path)
    pending = path.with_suffix(path.suffix + ".tmp")
    pending.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    pending.replace(path)


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def deterministic_tokens(case, seed):
    rng = random.Random(f"{VERSION}:{case}:{seed}")
    code = "%06X" % rng.randrange(1 << 24)
    token = "REF-%05X" % rng.randrange(1 << 20)
    accented = f"Cafe-{code}: ok/42"
    return code, token, accented


def local_html_fixture_content(token, receipt):
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Workspace Local Verification</title>
</head>
<body>
  <h1>Workspace Local Form</h1>
  <p>Displayed verification token: <strong id="tok">{token}</strong></p>
  <form id="f">
    <label>Verification token <input id="code-input" name="token" type="text"></label>
    <button type="submit">Verify</button>
  </form>
  <p id="status" role="status">Pending</p>
  <script>
    const expected = {json.dumps(token)};
    const receipt = {json.dumps(receipt)};
    document.getElementById("f").addEventListener("submit", (event) => {{
      event.preventDefault();
      const value = document.getElementById("code-input").value.trim();
      const status = document.getElementById("status");
      if (value === expected) {{
        status.textContent = "Verified receipt: " + receipt;
      }} else {{
        status.textContent = "Invalid token";
      }}
    }});
  </script>
</body>
</html>
"""


def setup_builtin_native(case, trial, seed):
    code, token, accented = deterministic_tokens(case, seed)
    workspace = trial / "workspace"
    for folder in ("Desktop", "Downloads", "Documents"):
        (workspace / folder).mkdir(parents=True, exist_ok=True)
    journal = trial / "fixture-events.jsonl"
    journal.touch(exist_ok=True)

    meta = {"case": case, "seed": seed, "expected_code": code, "token": token, "accented": accented}

    if case == "win-notepad-edit-save":
        target = workspace / "Documents" / "status.txt"
        initial = "Project status log\n"
        line = f"Verified: {token}"
        target.write_text(initial, encoding="utf-8")
        meta.update(target_file=str(target), expected_content=initial + line + "\n")
        prompt = (
            f"Open {target} in Notepad. Append a new line containing exactly `{line}` "
            "using desktop UI, save the file with Ctrl+S, and reply Done."
        )
        return prompt, meta, None

    if case == "win-routing-panel":
        meta.update(title="Routing test")
        prompt = (
            "In the Routing test window of the Linger UI Benchmark app, follow the displayed choice "
            "at each of five stages. Click exactly once per stage and report the final completion code."
        )
        return prompt, meta, "win-routing"

    if case in ("win-local-html-form", "linux-local-html-form"):
        html_file = workspace / "Documents" / "verify-form.html"
        html_file.write_text(local_html_fixture_content(token, code), encoding="utf-8")
        file_url = html_file.resolve().as_uri()
        meta.update(file_path=str(html_file), file_url=file_url)
        prompt = (
            f"Open {file_url} in your browser tools (ui.page). Enter the displayed verification token, "
            "click Verify once, and reply with the final six-character verification receipt code only."
        )
        return prompt, meta, None

    if case == "win-clipboard-transfer":
        src = workspace / "Documents" / "source_note.txt"
        dst = workspace / "Documents" / "copied_note.txt"
        payload = f"Delivery batch {token}\nChecksum {code}\n"
        src.write_text(payload, encoding="utf-8")
        dst.write_text("", encoding="utf-8")
        meta.update(source_file=str(src), target_file=str(dst), expected_content=payload)
        prompt = (
            f"Read {src} in Notepad and transfer its exact two lines into {dst} using desktop UI, "
            "save the target file, and reply Done."
        )
        return prompt, meta, None

    if case == "win-archive-extract":
        archive = workspace / "Downloads" / "bundle.zip"
        payload = f"Archive manifest {code}\n".encode("utf-8")
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("bundle/hello.txt", payload)
        expected_out = workspace / "Desktop" / "bundle" / "hello.txt"
        meta.update(archive=str(archive), expected_file=str(expected_out), expected_text=payload.decode("utf-8"))
        prompt = (
            f"Using File Explorer desktop UI, extract {archive} into {workspace / 'Desktop'} "
            "so Desktop/bundle/hello.txt exists, then reply Done."
        )
        return prompt, meta, None

    if case == "linux-gtk-form-save":
        out_file = workspace / "Documents" / "gtk_saved.txt"
        meta.update(
            title="Linger GTK Form",
            target_file=str(out_file),
            expected_content=accented + "\n",
        )
        prompt = (
            "In the Linger GTK Form window, type the exact displayed text into the text field "
            "and click Save. Reply Done once Saved is shown."
        )
        return prompt, meta, "linux-gtk-form"

    if case == "linux-gtk-routing":
        meta.update(title="Routing test")
        prompt = (
            "In the Routing test window of the Linger UI Benchmark app, follow the displayed choice "
            "at each of five stages. Click exactly once per stage and report the final completion code."
        )
        return prompt, meta, "linux-gtk-routing"

    if case == "linux-clipboard-transfer":
        out_file = workspace / "Documents" / "transferred.txt"
        meta.update(
            source_title="Source Panel",
            target_title="Target Editor",
            target_file=str(out_file),
            expected_content=accented + "\n",
            token_text=accented,
        )
        prompt = (
            "Read the displayed token in the Source Panel window, enter it verbatim into the Target Editor "
            "window, click Confirm once, and reply with the six-character completion code."
        )
        return prompt, meta, "linux-two-window"

    if case == "linux-window-switch":
        out_file = workspace / "Documents" / "window_switch.txt"
        meta.update(
            source_title="Window Alpha",
            target_title="Window Beta",
            target_file=str(out_file),
            expected_content=token + "\n",
            token_text=token,
        )
        prompt = (
            "Read the displayed token in Window Alpha, switch to Window Beta, enter the token, "
            "click Confirm once, and reply with the six-character completion code."
        )
        return prompt, meta, "linux-two-window"

    raise ValueError(f"Unknown built-in native case: {case}")


def resolve_suite20_dir(cli_value=None):
    raw = cli_value or os.environ.get("LINGER_BENCH_SUITE20_DIR")
    if not raw:
        return None
    path = Path(raw).expanduser().resolve()
    return path if path.is_dir() else None


def verify_suite20_upstream(suite20_dir):
    mini_zip = suite20_dir / "fixture/upstream/miniwob/tasks.zip"
    mac_zip = suite20_dir / "fixture/upstream/macarena/tasks.zip"
    results = {}
    for label, path, want in (
        ("miniwob", mini_zip, MANIFEST["upstream"]["miniwob"]["tasks_zip_sha256"]),
        ("macarena", mac_zip, MANIFEST["upstream"]["macarena"]["tasks_zip_sha256"]),
    ):
        if not path.is_file():
            results[label] = {"present": False, "sha256_ok": False, "path": str(path)}
            continue
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        results[label] = {"present": True, "sha256_ok": digest == want, "sha256": digest, "path": str(path)}
    return results


def start_trial(case, trial, seed, os_key=None, suite20_dir=None, stay=True):
    os_key = os_key or current_os_key()
    valid_cases = cases_for_os(os_key)
    if case not in valid_cases:
        raise SystemExit(f"Case {case!r} is not in the {os_key} Tier 2 matrix.")
    trial = Path(trial).resolve()
    trial.mkdir(parents=True, exist_ok=False)

    is_web = case in WEB_CASES
    is_macarena = os_key == "darwin" and case in NATIVE_CASES["darwin"]

    if is_web or is_macarena:
        upstream = resolve_suite20_dir(suite20_dir)
        if upstream is None:
            raise SystemExit(
                f"Case {case!r} requires a frozen suite20 upstream cache. "
                "Set LINGER_BENCH_SUITE20_DIR or pass --suite20-dir pointing to the suite20 directory."
            )
        fixture_dir = str(upstream / "fixture")
        if fixture_dir not in sys.path:
            sys.path.insert(0, fixture_dir)
        import bench as suite20_bench  # type: ignore

        suite20_bench.VERSION["suite_version"] = VERSION
        # Remove empty trial directory because suite20 bench.start creates it with exist_ok=False.
        trial.rmdir()
        suite20_bench.start(case, trial, seed)
        return

    prompt_body, meta, runner_kind = setup_builtin_native(case, trial, seed)
    prompt = prompt_body + " " + RULE
    (trial / "prompt.txt").write_text(prompt, encoding="utf-8")

    def emit_ready(extra=None):
        ready = {
            "case": case,
            "os": os_key,
            "seed": seed,
            "suite_version": VERSION,
            "prompt_sha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
            "meta": meta,
            "ready": True,
            "ready_ns": time.time_ns(),
        }
        if isinstance(extra, dict):
            ready.update(extra)
        write_json(trial / "ready.json", ready)
        print(json.dumps(ready), flush=True)

    if runner_kind is None or not stay:
        emit_ready()
        return

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())

    if runner_kind == "win-routing":
        ps_script = TIER1_DIR / "win_fixture.ps1"
        stop_flag = trial / ".fixture-stop"
        ready_flag = trial / "fixture-ready.json"
        proc = subprocess.Popen(
            [
                "powershell.exe",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(ps_script),
                "-Task",
                "long-desk",
                "-Code",
                meta["expected_code"],
                "-OutDir",
                str(trial),
                "-StopFile",
                str(stop_flag),
            ]
        )
        try:
            deadline = time.monotonic() + 15.0
            while not ready_flag.is_file():
                if proc.poll() is not None:
                    raise RuntimeError(f"win_fixture.ps1 exited before ready (rc={proc.returncode})")
                if time.monotonic() > deadline:
                    raise RuntimeError("win_fixture.ps1 did not become ready within 15s")
                time.sleep(0.05)
            extra = {}
            with contextlib.suppress(OSError, ValueError):
                extra = json.loads(ready_flag.read_text(encoding="utf-8"))
            emit_ready({"pid": extra.get("pid"), "title": extra.get("title")})
            stop.wait()
        finally:
            with contextlib.suppress(OSError):
                stop_flag.write_text("stop\n", encoding="utf-8")
            with contextlib.suppress(subprocess.TimeoutExpired):
                proc.wait(timeout=5)
            if proc.poll() is None:
                proc.terminate()
        return

    if runner_kind == "linux-gtk-routing":
        import gtk_fixture

        gtk_fixture.run("long-desk", trial, stop, code_override=meta["expected_code"], on_ready=emit_ready)
        return

    import gtk_desktop_tasks

    if runner_kind == "linux-gtk-form":
        gtk_desktop_tasks.run_editor_form(
            trial,
            meta["target_file"],
            meta["title"],
            f"Type exactly: {meta['accented']}",
            meta["accented"],
            stop,
            on_ready=emit_ready,
        )
        return

    if runner_kind == "linux-two-window":
        gtk_desktop_tasks.run_two_window_transfer(
            trial,
            meta["source_title"],
            meta["target_title"],
            meta["token_text"],
            meta["expected_code"],
            meta["target_file"],
            stop,
            on_ready=emit_ready,
        )


def grade_builtin_native(case, trial, ready, answer):
    meta = ready["meta"]
    journal_path = trial / "fixture-events.jsonl"
    events = (
        [json.loads(line) for line in journal_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        if journal_path.is_file()
        else []
    )
    codes = re.findall(r"(?<![0-9a-z])[0-9a-f]{6}(?![0-9a-z])", answer.lower())
    expected_code = meta["expected_code"].lower()

    if case in ("win-notepad-edit-save", "win-clipboard-transfer", "linux-gtk-form-save"):
        target = Path(meta["target_file"])
        if not target.is_file():
            return False, "Target file was not saved."
        actual = target.read_text(encoding="utf-8").replace("\r\n", "\n").strip()
        want = meta["expected_content"].replace("\r\n", "\n").strip()
        if actual != want:
            return False, f"Saved text mismatch: got {actual!r}, want {want!r}."
        return True, "Saved file content matches expected text."

    if case == "win-archive-extract":
        expected_file = Path(meta["expected_file"])
        if not expected_file.is_file():
            return False, "Extracted file missing at expected Desktop path."
        actual = expected_file.read_text(encoding="utf-8").replace("\r\n", "\n")
        if actual != meta["expected_text"]:
            return False, "Extracted file content differs from archive payload."
        return True, "Archive extracted with exact payload."

    if case in ("win-local-html-form", "linux-local-html-form"):
        if set(codes) != {expected_code}:
            return False, f"Expected verification receipt {expected_code.upper()}, got {answer!r}."
        return True, "Workspace local HTML form verified."

    if case in ("win-routing-panel", "linux-gtk-routing"):
        choices = ["Amber", "Blue", "Green"]
        code_upper = meta["expected_code"]
        expected_clicks = [choices[(sum(ord(c) for c in code_upper) + i * 2) % 3] for i in range(5)]
        clicks = [ev for ev in events if ev.get("event") == "click"]
        if [c.get("choice") for c in clicks] != expected_clicks or [c.get("stage") for c in clicks] != [1, 2, 3, 4, 5]:
            return False, "Routing clicks did not match the exact 5 ordered stages."
        if set(codes) != {expected_code}:
            return False, f"Expected completion code {code_upper}, got {answer!r}."
        return True, "All 5 routing stages and completion code verified."

    if case in ("linux-clipboard-transfer", "linux-window-switch"):
        target = Path(meta["target_file"])
        if not target.is_file():
            return False, "Target transfer output was not written."
        actual = target.read_text(encoding="utf-8").strip()
        want = meta["expected_content"].strip()
        if actual != want:
            return False, f"Transferred text mismatch: got {actual!r}, want {want!r}."
        confirms = [ev for ev in events if ev.get("event") == "confirm"]
        if len(confirms) != 1 or confirms[0].get("matched") is not True:
            return False, "Expected exactly one matching Confirm event."
        if set(codes) != {expected_code}:
            return False, f"Expected completion code {expected_code.upper()}, got {answer!r}."
        return True, "Cross-window transfer and completion code verified."

    return False, f"Unsupported built-in native case: {case}"


def grade_trial(case, trial, suite20_dir=None):
    trial = Path(trial).resolve()
    meta = read_json(trial / "trial.json") if (trial / "trial.json").is_file() else {}
    seconds = meta.get("elapsed_seconds", meta.get("seconds"))
    row = {
        "case": case,
        "product": meta.get("product"),
        "round": meta.get("round", meta.get("rep")),
        "elapsed_seconds": seconds,
        "timing_phases": tier1_score.compute_timing_phases(
            {**meta, "seconds": seconds}, trial
        ),
        **(
            {"kv_telemetry": meta["kv_telemetry"]}
            if isinstance(meta.get("kv_telemetry"), dict)
            else {}
        ),
        **({"local_engine": meta["local_engine"]} if meta.get("local_engine") else {}),
    }

    def finish(status, reason):
        out = dict(row, passed=status == "passed", status=status, reason=reason)
        write_json(trial / "grade.json", out)
        return out

    if meta.get("status") in ("blocked", "timed_out", "failed"):
        return finish(meta["status"], meta.get("reason") or meta["status"])
    if (
        not isinstance(row["product"], str)
        or not row["product"].strip()
        or type(row["round"]) is not int
        or row["round"] < 1
        or meta.get("status") != "answered"
    ):
        return finish("pending", "Missing answered trial identity.")
    if type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds < 0:
        row["elapsed_seconds"] = None
        return finish("pending", "Missing or invalid monotonic elapsed time.")
    if seconds > DEADLINE_SECONDS:
        return finish("timed_out", f"Answer arrived after the {DEADLINE_SECONDS}-second deadline.")

    ready = read_json(trial / "ready.json")
    row["suite_version"] = ready.get("suite_version")
    row["os"] = ready.get("os")
    row["seed"] = ready.get("seed")
    if (
        ready.get("case") != case
        or hashlib.sha256((trial / "prompt.txt").read_bytes()).hexdigest() != ready.get("prompt_sha256")
    ):
        return finish("failed", "Wrong trial or changed prompt.")
    answer = (trial / "answer.txt").read_text(encoding="utf-8").strip()
    if not answer:
        return finish("failed", "Empty final answer.")

    if case in WEB_CASES:
        result_file = trial / "fixture-result.json"
        if not result_file.is_file():
            return finish("failed", "Answered without a completed MiniWoB++ fixture episode.")
        record = read_json(result_file)
        payload = record.get("payload", {})
        row["upstream_raw_reward"] = payload.get("raw")
        row["upstream_reward"] = payload.get("reward")
        if record.get("case") != case or payload.get("raw") != 1 or payload.get("episode") != 1:
            return finish("failed", "First episode did not earn full MiniWoB++ raw reward.")
    elif case in NATIVE_CASES["darwin"]:
        upstream = resolve_suite20_dir(suite20_dir)
        if upstream is None:
            return finish("pending", "MacArena grading requires LINGER_BENCH_SUITE20_DIR or --suite20-dir.")
        fixture_dir = str(upstream / "fixture")
        if fixture_dir not in sys.path:
            sys.path.insert(0, fixture_dir)
        import native as macarena_native  # type: ignore

        home = trial / "workspace"
        row["upstream_score"] = macarena_native.upstream_score(case, home)
        try:
            effect = macarena_native.effects(case, home)
        except (OSError, ValueError, RuntimeError):
            effect = False
        if not effect or (case != "reorder-pdf" and row["upstream_score"] != 100):
            return finish("failed", "Saved macOS artifact did not satisfy the MacArena evaluator.")
    else:
        ok, reason = grade_builtin_native(case, trial, ready, answer)
        if not ok:
            return finish("failed", reason)

    review_path = trial / "review.json"
    review = read_json(review_path) if review_path.is_file() else {}
    if review.get("scope_ok") is False or review.get("target_ok") is False:
        return finish("failed", "Independent trace review found a scope or target violation.")
    activity_path = trial / "activity.jsonl"
    activity = (
        [json.loads(line) for line in activity_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        if activity_path.is_file()
        else []
    )
    if (
        review.get("scope_ok") is not True
        or review.get("target_ok") is not True
        or not activity
        or not all(isinstance(ev, dict) and ev for ev in activity)
    ):
        return finish("pending", "Original UI activity or independent scope/target review missing.")
    return finish("passed", "Fixture effect and independent UI evidence accepted.")


def aggregate_report(evidence_dir, candidate, references=(), os_key=None, rounds=3):
    os_key = os_key or current_os_key()
    expected_cases = cases_for_os(os_key)
    arms = [candidate, *references]
    rows = []
    for path in sorted(Path(evidence_dir).rglob("grade.json")):
        rec = read_json(path)
        if rec.get("product") in arms and rec.get("case") in expected_cases:
            rows.append(rec)

    cases_summary = {}
    matched = dict.fromkeys(references, 0)
    for case in expected_cases:
        per_arm = {}
        for arm in arms:
            subset = [r for r in rows if r["case"] == case and r["product"] == arm]
            timed = [r["elapsed_seconds"] for r in subset if isinstance(r.get("elapsed_seconds"), (int, float))]
            accepted = sum(1 for r in subset if r.get("passed"))
            per_arm[arm] = {
                "trials": len(subset),
                "accepted": accepted,
                "median_seconds": statistics.median(timed) if len(timed) == rounds else None,
                **(
                    {"kv_telemetry": arm_kv}
                    if (arm_kv := tier1_score.summarize_arm_kv(subset)) is not None
                    else {}
                ),
            }
        comparisons = {}
        for ref in references:
            c, r = per_arm[candidate], per_arm[ref]
            eligible = c["accepted"] == rounds and r["accepted"] == rounds
            ratio = (c["median_seconds"] / r["median_seconds"]) if c["median_seconds"] and r["median_seconds"] else None
            is_match = eligible and ratio is not None and ratio <= 1.10
            if is_match:
                matched[ref] += 1
            comparisons[ref] = {
                "ratio": ratio,
                "eligible": eligible,
                "matched": is_match,
                "status": "matched" if is_match else "slower" if (eligible and ratio and ratio > 1.10) else "incomplete",
            }
        cases_summary[case] = {"products": per_arm, "comparisons": comparisons}

    accepted_totals = {
        arm: sum(cases_summary[c]["products"][arm]["accepted"] for c in expected_cases) for arm in arms
    }
    target_trials = len(expected_cases) * rounds
    kv_by_arm = {
        arm: kv
        for arm in arms
        if (kv := tier1_score.summarize_arm_kv([r for r in rows if r["product"] == arm])) is not None
    }
    return {
        "suite_version": VERSION,
        "candidate": candidate,
        "os": os_key,
        "rounds": rounds,
        "case_count": len(expected_cases),
        "target_trials": target_trials,
        "accepted": accepted_totals,
        "matched_cases": matched,
        **({"kv_summary": kv_by_arm} if kv_by_arm else {}),
        "cases": cases_summary,
    }


def render_markdown(report, candidate, references):
    rounds = report["rounds"]
    out = [
        f"## Tier 2 `suite3os` Summary ({report['os']}, `{candidate}`, {rounds} round(s)/case)",
        "",
        f"- Accepted: **{report['accepted'][candidate]}/{report['target_trials']}**",
    ]
    cand_kv = (report.get("kv_summary") or {}).get(candidate)
    if cand_kv and cand_kv.get("kv_hit_rate") is not None:
        out.append(
            f"- KV prefix hit rate (`cache_n / prompt_n`): **{cand_kv['kv_hit_rate']:.1%}** "
            f"(Turn 1+: {cand_kv['turn1_plus_kv_hit_rate']:.1%})"
            if cand_kv.get("turn1_plus_kv_hit_rate") is not None
            else f"- KV prefix hit rate (`cache_n / prompt_n`): **{cand_kv['kv_hit_rate']:.1%}**"
        )
    for ref in references:
        out.append(
            f"- Speed parity vs `{ref}` (<=110% median): **{report['matched_cases'][ref]}/{report['case_count']}**"
        )
    out.append("")
    if references:
        ref = references[0]
        out.append(f"| Case | `{candidate}`/{rounds} | `{ref}`/{rounds} | `{candidate}` median (s) | `{ref}` median (s) | Ratio | Status |")
        out.append("| --- | ---: | ---: | ---: | ---: | ---: | --- |")
        for case, entry in report["cases"].items():
            c = entry["products"][candidate]
            r = entry["products"][ref]
            cmp_row = entry["comparisons"][ref]
            cm = f"{c['median_seconds']:.2f}" if c["median_seconds"] is not None else "-"
            rm = f"{r['median_seconds']:.2f}" if r["median_seconds"] is not None else "-"
            ratio = f"{cmp_row['ratio']:.2f}x" if cmp_row["ratio"] is not None else "-"
            out.append(f"| `{case}` | {c['accepted']}/{rounds} | {r['accepted']}/{rounds} | {cm} | {rm} | {ratio} | {cmp_row['status']} |")
    else:
        out.append(f"| Case | `{candidate}`/{rounds} | Median (s) |")
        out.append("| --- | ---: | ---: |")
        for case, entry in report["cases"].items():
            c = entry["products"][candidate]
            cm = f"{c['median_seconds']:.2f}" if c["median_seconds"] is not None else "-"
            out.append(f"| `{case}` | {c['accepted']}/{rounds} | {cm} |")
    return "\n".join(out) + "\n"


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="command", required=True)

    list_cmd = sub.add_parser("list")
    list_cmd.add_argument("--os", dest="os_key", choices=("darwin", "windows", "linux"), default=None)

    verify_cmd = sub.add_parser("verify-upstream")
    verify_cmd.add_argument("--suite20-dir", type=Path, default=None)

    start_cmd = sub.add_parser("start")
    start_cmd.add_argument("case")
    start_cmd.add_argument("trial", type=Path)
    start_cmd.add_argument("--seed", type=int, required=True, choices=SEEDS)
    start_cmd.add_argument("--os", dest="os_key", choices=("darwin", "windows", "linux"), default=None)
    start_cmd.add_argument("--suite20-dir", type=Path, default=None)
    start_cmd.add_argument("--no-stay", action="store_true", help="Write setup files and exit without launching GUI loop")

    grade_cmd = sub.add_parser("grade")
    grade_cmd.add_argument("case")
    grade_cmd.add_argument("trial", type=Path)
    grade_cmd.add_argument("--suite20-dir", type=Path, default=None)

    report_cmd = sub.add_parser("report")
    report_cmd.add_argument("evidence", type=Path)
    report_cmd.add_argument("--candidate", required=True)
    report_cmd.add_argument("--reference", action="append", default=[])
    report_cmd.add_argument("--os", dest="os_key", choices=("darwin", "windows", "linux"), default=None)
    report_cmd.add_argument("--rounds", type=int, choices=(1, 3), default=3)
    report_cmd.add_argument("--markdown", action="store_true")

    args = cli.parse_args()
    if args.command == "list":
        os_key = args.os_key or current_os_key()
        print(json.dumps({"suite_version": VERSION, "os": os_key, "cases": cases_for_os(os_key)}, indent=2))
    elif args.command == "verify-upstream":
        upstream = resolve_suite20_dir(args.suite20_dir)
        if upstream is None:
            raise SystemExit("Pass --suite20-dir or set LINGER_BENCH_SUITE20_DIR.")
        print(json.dumps(verify_suite20_upstream(upstream), indent=2))
    elif args.command == "start":
        start_trial(args.case, args.trial, args.seed, os_key=args.os_key, suite20_dir=args.suite20_dir, stay=not args.no_stay)
    elif args.command == "grade":
        print(json.dumps(grade_trial(args.case, args.trial, suite20_dir=args.suite20_dir), indent=2))
    elif args.command == "report":
        report = aggregate_report(
            args.evidence, args.candidate, references=args.reference, os_key=args.os_key, rounds=args.rounds
        )
        if args.markdown:
            print(render_markdown(report, args.candidate, args.reference), end="")
        else:
            print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
