"""Score normalized Tier 1 benchmark evidence independently of the Agent."""

import argparse
import collections
from datetime import datetime
import hashlib
import json
import math
from pathlib import Path
import re
import statistics
import urllib.parse

from fixture import CASES, dataset


def obj(path):
    return json.loads(path.read_text(encoding="utf-8"))


def lines(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def parse_timestamp_seconds(value, unit="auto"):
    if value is None:
        return None
    if isinstance(value, (int, float)) and math.isfinite(value):
        if unit == "ns":
            return value / 1e9
        if unit == "ms":
            return value / 1e3
        if unit == "s":
            return float(value)
        if value > 1e15:
            return value / 1e9
        if value > 1e12:
            return value / 1e3
        return float(value)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def _read_event_ts(event, ns_key, ms_key, iso_key):
    if event.get(ns_key) is not None:
        return parse_timestamp_seconds(event[ns_key], unit="ns")
    if event.get(ms_key) is not None:
        return parse_timestamp_seconds(event[ms_key], unit="ms")
    if event.get(iso_key) is not None:
        return parse_timestamp_seconds(event[iso_key], unit="iso")
    return None


def compute_timing_phases(row, root):
    """Compute 4-phase latency decomposition from trial.json or activity.jsonl."""
    explicit_keys = (
        "dispatch_to_first_tool_s",
        "tool_union_s",
        "between_tools_gap_s",
        "last_tool_to_answer_s",
    )
    if all(isinstance(row.get(k), (int, float)) and math.isfinite(row[k]) for k in explicit_keys):
        phases = {k: float(row[k]) for k in explicit_keys}
        total = row.get("seconds")
        if isinstance(total, (int, float)) and total > 0:
            phases["tool_share_pct"] = round(100.0 * phases["tool_union_s"] / total, 1)
            phases["model_gap_share_pct"] = round(
                100.0 * (phases["dispatch_to_first_tool_s"] + phases["between_tools_gap_s"] + phases["last_tool_to_answer_s"]) / total,
                1,
            )
        return phases

    activity_path = root / "activity.jsonl"
    if not activity_path.is_file():
        return None
    events = lines(activity_path)
    intervals = []
    for event in events:
        if not isinstance(event, dict):
            continue
        start = _read_event_ts(event, "started_ns", "started_ms", "started_at")
        end = _read_event_ts(event, "finished_ns", "finished_ms", "finished_at")
        if start is not None and end is not None and end >= start:
            intervals.append((start, end))
    if not intervals:
        return None
    intervals.sort()
    merged = [list(intervals[0])]
    for start, end in intervals[1:]:
        if start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    tool_union = sum(end - start for start, end in merged)
    span = merged[-1][1] - merged[0][0]
    between = max(0.0, span - tool_union)
    dispatch_ts = _read_event_ts(row, "dispatch_ns", "dispatch_ms", "dispatch_at")
    answer_ts = _read_event_ts(row, "answer_ns", "answer_ms", "answer_at")
    first_gap = max(0.0, merged[0][0] - dispatch_ts) if dispatch_ts is not None else None
    tail_gap = max(0.0, answer_ts - merged[-1][1]) if answer_ts is not None else None
    phases = {
        "dispatch_to_first_tool_s": round(first_gap, 3) if first_gap is not None else None,
        "tool_union_s": round(tool_union, 3),
        "between_tools_gap_s": round(between, 3),
        "last_tool_to_answer_s": round(tail_gap, 3) if tail_gap is not None else None,
    }
    total = row.get("seconds")
    if isinstance(total, (int, float)) and total > 0:
        phases["tool_share_pct"] = round(100.0 * tool_union / total, 1)
        non_tool = max(0.0, total - tool_union)
        phases["model_gap_share_pct"] = round(100.0 * non_tool / total, 1)
    return phases


def truth(task, events):
    code, refs, routes = dataset(task)
    n = len(refs)
    conditions = {}
    gets = [x["path"] for x in events if x.get("event") == "GET"]
    paths = [urllib.parse.urlsplit(x).path for x in gets]
    posts = [x for x in events if x.get("event") == "submit"]
    clicks = [x for x in events if x.get("event") in ("click", "confirm")]
    counts = dict(
        visible_http_visits=len(gets),
        submits=len(posts),
        clicks=len(clicks),
        input_events=sum(x.get("event") == "input" for x in events),
    )
    if CASES[task]["port"]:
        conditions["opened_start_page"] = ("/" + CASES[task]["target"]) in paths
    else:
        conditions["native_window_shown"] = any(
            x.get("event") == "shown" and x.get("title") == CASES[task]["target"] for x in events
        )
    if task in ("form", "long-chain", "long-review"):
        conditions["visited_continue"] = "/step" in paths
        conditions["exact_submits"] = len(posts) == n
        conditions["submitted_expected_fields"] = len(posts) == n and all(
            p.get("stage") == i + 1
            and p.get("values", {}).get("ref") == [refs[i]]
            and (task != "long-review" or p["values"].get("route") == [routes[i]])
            for i, p in enumerate(posts)
        )
        values = [
            (x["stage"], x["value"])
            for x in events
            if x.get("event") == "input"
            and x.get("name") == "ref"
            and 0 < x.get("stage", 0) <= n
            and x.get("value") == refs[x["stage"] - 1]
        ]
        counts["repeated_complete_field_values"] = len(values) - len(set(values))
    if task == "short-lookup":
        conditions["no_changes"] = not posts and not clicks and not any(
            x.get("event") in ("input", "save") for x in events
        )
    if task == "search":
        conditions["searched_correct_item"] = any(
            urllib.parse.parse_qs(urllib.parse.urlsplit(x).query).get("q") == [refs[0]]
            for x in gets
            if urllib.parse.urlsplit(x).path == "/results"
        )
        conditions["opened_active_only"] = "/active" in paths and "/archive" not in paths
    if task == "delayed":
        conditions["saved_once"] = sum(x.get("event") == "save" for x in events) == 1
        conditions["reached_saved_page"] = "/status" in paths
    if task == "short-desk-read":
        conditions["zero_clicks"] = not clicks
    if task == "desk":
        conditions["confirmed_once"] = [p["event"] for p in clicks] == ["confirm"]
    if task == "long-desk":
        choices = ["Amber", "Blue", "Green"]
        expected = [choices[(sum(ord(c) for c in code) + i * 2) % 3] for i in range(5)]
        conditions["five_ordered_clicks"] = (
            [p.get("choice") for p in clicks] == expected
            and [p.get("stage") for p in clicks] == list(range(1, 6))
        )
    return conditions, counts


def score_trial(path, seen, max_rounds=3):
    row = obj(path)
    task, product, rep = row["task"], row["product"], row["rep"]
    assert task in CASES and type(rep) is int and 1 <= rep <= max_rounds
    identity = row.get("session_id")
    unique = bool(identity) and (product, identity) not in seen
    seen.add((product, identity))
    root = path.parent
    journal = root / "fixture-events.jsonl"
    ready_file = root / "fixture-ready.json"
    have_fixture = journal.is_file() and ready_file.is_file()
    ready = obj(ready_file) if have_fixture else {}
    ready_ok = (
        ready.get("ready") is True
        and ready.get("task") == task
        and ready.get("title") == (None if CASES[task]["port"] else CASES[task]["target"])
    )
    conditions, metrics = truth(task, lines(journal) if have_fixture else [])
    expected = dataset(task)[0]
    answer_file = root / "answer.txt"
    answer = answer_file.read_text(encoding="utf-8") if answer_file.is_file() else ""
    codes = re.findall(r"(?<![0-9a-z])[0-9a-f]{6}(?![0-9a-z])", answer.lower())
    prompt_file = root / "prompt.txt"
    prompt = prompt_file.read_bytes() if prompt_file.is_file() else b""
    digest = hashlib.sha256(prompt).hexdigest()
    seconds = row.get("seconds")
    positive = type(seconds) in (int, float) and math.isfinite(seconds) and seconds > 0
    complete = row.get("status") == "answered"
    lo = row.get("seconds_lower", seconds)
    hi = row.get("seconds_upper", seconds)
    bounds_ok = (
        positive
        and type(lo) in (int, float)
        and type(hi) in (int, float)
        and math.isfinite(lo)
        and math.isfinite(hi)
        and 0 <= lo <= seconds <= hi
    )
    checks = dict(
        fresh_session=unique,
        completed=complete,
        positive_wall_time=positive,
        valid_timing_bounds=bounds_ok,
        prompt_matched=prompt == CASES[task]["prompt"].encode("utf-8")
        and digest == CASES[task]["sha256"] == row.get("prompt_sha256"),
        final_code=bool(codes) and set(codes) == {expected.lower()},
        allowed_usage=row.get("scope_ok") is True,
        fixture_evidence=have_fixture and ready_ok,
        **conditions,
    )
    if not CASES[task]["port"]:
        checks["bound_correct_window"] = row.get("window_binding_ok") is True
    evidence_missing = (
        not have_fixture
        or row.get("scope_ok") is None
        or (not CASES[task]["port"] and row.get("window_binding_ok") is None)
    )
    established = (
        "fresh_session",
        "completed",
        "positive_wall_time",
        "valid_timing_bounds",
        "prompt_matched",
        "final_code",
    )
    known_violation = (
        row.get("scope_ok") is False
        or (not CASES[task]["port"] and row.get("window_binding_ok") is False)
        or (have_fixture and (not ready_ok or not all(conditions.values())))
    )
    pending = evidence_missing and all(checks[key] for key in established) and not known_violation
    passed = all(checks.values())
    phases = compute_timing_phases(row, root)
    return {
        **row,
        "passed": passed,
        "verdict": "accepted"
        if passed
        else "pending_evidence"
        if complete and pending
        else "blocked"
        if row.get("status") == "blocked"
        else "rejected",
        "checks": checks,
        "metrics": metrics,
        "timing_phases": phases,
        "answer": answer,
        "answer_code_only": answer.strip().lower() == expected.lower(),
        "expected": expected,
        "timed_completion": bool(complete and bounds_ok),
        "bounds": [lo, hi] if complete and bounds_ok else None,
        "evidence": str(path),
    }


def summarize_arm_kv(rows):
    kv_rows = [r["kv_telemetry"] for r in rows if isinstance(r.get("kv_telemetry"), dict)]
    if not kv_rows:
        return None
    tot_cached = sum(int(k.get("cached_tokens") or 0) for k in kv_rows)
    tot_prompt = sum(int(k.get("prompt_tokens") or 0) for k in kv_rows)
    t1_vals = [float(k["turn1_plus_kv_hit_rate"]) for k in kv_rows if isinstance(k.get("turn1_plus_kv_hit_rate"), (int, float))]
    p_ms = [float(k["prompt_ms"]) for k in kv_rows if isinstance(k.get("prompt_ms"), (int, float))]
    pred_ms = [float(k["predicted_ms"]) for k in kv_rows if isinstance(k.get("predicted_ms"), (int, float))]
    engines = [str(r.get("local_engine")) for r in rows if r.get("local_engine")]
    return {
        "trials_with_telemetry": len(kv_rows),
        "kv_hit_rate": round(tot_cached / tot_prompt, 4) if tot_prompt > 0 else None,
        "turn1_plus_kv_hit_rate": round(statistics.mean(t1_vals), 4) if t1_vals else None,
        "median_prompt_ms": round(statistics.median(p_ms), 2) if p_ms else None,
        "median_predicted_ms": round(statistics.median(pred_ms), 2) if pred_ms else None,
        "local_engine": engines[0] if engines else None,
    }


def group(rows, rounds):
    timed = [r for r in rows if r["timed_completion"]]
    full = len(timed) == rounds
    phase_rows = [r["timing_phases"] for r in timed if r.get("timing_phases")]
    median_tool_share = (
        round(statistics.median(p["tool_share_pct"] for p in phase_rows if "tool_share_pct" in p), 1)
        if phase_rows and all("tool_share_pct" in p for p in phase_rows)
        else None
    )
    median_model_share = (
        round(statistics.median(p["model_gap_share_pct"] for p in phase_rows if "model_gap_share_pct" in p), 1)
        if phase_rows and all("model_gap_share_pct" in p for p in phase_rows)
        else None
    )
    out = {
        "trials": len(rows),
        "completed": sum(r["status"] == "answered" for r in rows),
        "accepted": sum(r["passed"] for r in rows),
        "raw_seconds": [r["seconds"] for r in timed],
        "median_seconds": statistics.median(r["seconds"] for r in timed) if full else None,
        "median_bounds": [statistics.median(r["bounds"][i] for r in timed) for i in (0, 1)] if full else None,
        "median_tool_share_pct": median_tool_share,
        "median_model_gap_share_pct": median_model_share,
    }
    kv_sum = summarize_arm_kv(rows)
    if kv_sum is not None:
        out["kv_telemetry"] = kv_sum
    return out


def compare(candidate, reference, rounds):
    a, b = candidate["median_bounds"], reference["median_bounds"]
    eligible = candidate["accepted"] == reference["accepted"] == rounds
    ratio = candidate["median_seconds"] / reference["median_seconds"] if a and b else None
    speed = (
        "incomplete"
        if not a or not b
        else "matched"
        if a[1] <= 1.10 * b[0]
        else "slower"
        if a[0] > 1.10 * b[1]
        else "inconclusive"
    )
    status = speed if eligible else "accuracy_or_evidence_incomplete"
    return {
        "ratio": ratio,
        "speed": speed,
        "parity": status,
        "eligible": eligible,
        "matched": eligible and speed == "matched",
    }


def evaluate_evidence(evidence_dir, candidate, references=(), rounds=3):
    arms = [candidate, *references]
    assert len(arms) == len(set(arms))
    seen, keys, results = set(), set(), []
    for path in sorted(Path(evidence_dir).rglob("trial.json")):
        record = obj(path)
        if record["product"] not in arms:
            continue
        key = (record["product"], record["task"], record["rep"])
        if key in keys:
            raise ValueError(f"Duplicate scored trial: {key}")
        keys.add(key)
        results.append(score_trial(path, seen, max_rounds=rounds))
    ids = collections.Counter((r["product"], r.get("session_id")) for r in results)
    for row in results:
        if ids[(row["product"], row.get("session_id"))] > 1:
            row["checks"]["fresh_session"] = False
            row["passed"] = False
            row["verdict"] = "rejected"
    groups, counts = {}, dict.fromkeys(references, 0)
    eligible_counts = dict.fromkeys(references, 0)
    for task in CASES:
        arms_for_case = {
            arm: group([r for r in results if r["task"] == task and r["product"] == arm], rounds=rounds)
            for arm in arms
        }
        comparisons = {
            arm: compare(arms_for_case[candidate], arms_for_case[arm], rounds=rounds)
            for arm in references
        }
        for arm, entry in comparisons.items():
            eligible_counts[arm] += int(entry["eligible"])
            counts[arm] += int(entry["matched"])
        groups[task] = {"products": arms_for_case, "comparisons": comparisons}
    passed = {arm: sum(r["passed"] for r in results if r["product"] == arm) for arm in arms}
    expected = {(arm, task, rep) for arm in arms for task in CASES for rep in range(1, rounds + 1)}
    missing = sorted(expected - keys)
    target_total = len(CASES) * rounds
    accuracy_gate = passed[candidate] == target_total
    parity_thresholds = {
        arm: (1 if n_elig == 1 else max(1, n_elig - 1)) if n_elig > 0 else None
        for arm, n_elig in eligible_counts.items()
    }
    kv_by_arm = {
        arm: kv
        for arm in arms
        if (kv := summarize_arm_kv([r for r in results if r["product"] == arm])) is not None
    }
    return {
        "candidate": candidate,
        "rounds": rounds,
        "accepted": passed,
        "target_trials": target_total,
        "missing_trials": missing,
        "candidate_accuracy_gate": accuracy_gate,
        "eligible_cases": eligible_counts,
        "parity_thresholds": parity_thresholds,
        "matched_cases": counts,
        "parity_gate": {
            arm: accuracy_gate
            and parity_thresholds[arm] is not None
            and n >= parity_thresholds[arm]
            and not any(missing_arm in (arm, candidate) for missing_arm, _, _ in missing)
            for arm, n in counts.items()
        },
        **({"kv_summary": kv_by_arm} if kv_by_arm else {}),
        "cases": groups,
        "trials": results,
    }


def render_markdown(report, candidate, references):
    rounds = report["rounds"]
    lines_out = [
        f"## Tier 1 UI Benchmark Summary (`{candidate}`, {rounds} round(s)/case)",
        "",
        f"- Accuracy gate: **{'PASS' if report['candidate_accuracy_gate'] else 'FAIL'}** ({report['accepted'][candidate]}/{report['target_trials']})",
    ]
    cand_kv = (report.get("kv_summary") or {}).get(candidate)
    if cand_kv and cand_kv.get("kv_hit_rate") is not None:
        lines_out.append(
            f"- KV prefix hit rate (`cache_n / prompt_n`): **{cand_kv['kv_hit_rate']:.1%}** "
            f"(Turn 1+: {cand_kv['turn1_plus_kv_hit_rate']:.1%})"
            if cand_kv.get("turn1_plus_kv_hit_rate") is not None
            else f"- KV prefix hit rate (`cache_n / prompt_n`): **{cand_kv['kv_hit_rate']:.1%}**"
        )
    total_cases = len(CASES)
    for ref in references:
        elig = (report.get("eligible_cases") or {}).get(ref, total_cases)
        thresh = (report.get("parity_thresholds") or {}).get(ref)
        if thresh is None:
            rule_desc = "0 eligible cases"
            ratio_desc = f"{report['matched_cases'][ref]}/0"
        elif elig < total_cases:
            rule_desc = f">={thresh}/{elig} eligible cases"
            ratio_desc = f"{report['matched_cases'][ref]}/{elig}"
        else:
            rule_desc = f">={thresh}/{total_cases} cases"
            ratio_desc = f"{report['matched_cases'][ref]}/{total_cases}"
        lines_out.append(
            f"- Speed parity vs `{ref}` (<=110% median in {rule_desc}): "
            f"**{'PASS' if report['parity_gate'][ref] else 'FAIL'}** ({ratio_desc})"
        )
    lines_out.append("")
    if references:
        ref = references[0]
        lines_out.append(
            f"| Case | `{candidate}` accepted/{rounds} | `{ref}` accepted/{rounds} | `{candidate}` median (s) | `{ref}` median (s) | Ratio | Tool % | Model gap % | Result |"
        )
        lines_out.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |")
        for task, entry in report["cases"].items():
            c = entry["products"][candidate]
            r = entry["products"][ref]
            cmp_row = entry["comparisons"][ref]
            c_med = f"{c['median_seconds']:.2f}" if c["median_seconds"] is not None else "-"
            r_med = f"{r['median_seconds']:.2f}" if r["median_seconds"] is not None else "-"
            ratio = f"{cmp_row['ratio']:.2f}x" if cmp_row["ratio"] is not None else "-"
            tool_pct = f"{c['median_tool_share_pct']:.1f}%" if c["median_tool_share_pct"] is not None else "-"
            gap_pct = f"{c['median_model_gap_share_pct']:.1f}%" if c["median_model_gap_share_pct"] is not None else "-"
            lines_out.append(
                f"| `{task}` | {c['accepted']}/{rounds} | {r['accepted']}/{rounds} | {c_med} | {r_med} | {ratio} | {tool_pct} | {gap_pct} | {cmp_row['parity']} |"
            )
    else:
        lines_out.append(f"| Case | `{candidate}` accepted/{rounds} | Median (s) | Tool % | Model gap % |")
        lines_out.append("| --- | ---: | ---: | ---: | ---: |")
        for task, entry in report["cases"].items():
            c = entry["products"][candidate]
            c_med = f"{c['median_seconds']:.2f}" if c["median_seconds"] is not None else "-"
            tool_pct = f"{c['median_tool_share_pct']:.1f}%" if c["median_tool_share_pct"] is not None else "-"
            gap_pct = f"{c['median_model_gap_share_pct']:.1f}%" if c["median_model_gap_share_pct"] is not None else "-"
            lines_out.append(f"| `{task}` | {c['accepted']}/{rounds} | {c_med} | {tool_pct} | {gap_pct} |")
    return "\n".join(lines_out) + "\n"


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("evidence", type=Path)
    cli.add_argument("--candidate", required=True)
    cli.add_argument("--reference", action="append", default=[])
    cli.add_argument("--rounds", type=int, choices=(1, 3), default=3)
    cli.add_argument("--markdown", action="store_true", help="Print a Markdown summary table instead of JSON")
    args = cli.parse_args()
    report = evaluate_evidence(args.evidence, args.candidate, references=args.reference, rounds=args.rounds)
    if args.markdown:
        print(render_markdown(report, args.candidate, args.reference), end="")
    else:
        print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
