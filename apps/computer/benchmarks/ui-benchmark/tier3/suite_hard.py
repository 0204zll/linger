#!/usr/bin/env python3
"""Tier 3 (linger-tier3-hard-v1): Complex community-inspired CUA benchmark suite.

Translates core hard failure modes from WorkArena++, Online-Mind2Web,
ScreenSpot-Pro, VisualWebArena, OSWorld 2.0, and WindowsAgentArena into
deterministic, self-hosted, black-box-graded E2E tasks across macOS, Windows,
and Linux.
"""

from __future__ import annotations

import argparse
import hashlib
import http.server
import json
import math
from pathlib import Path
import random
import statistics
import sys
import threading
import time
import urllib.parse

ROOT = Path(__file__).resolve().parent
BENCH_ROOT = ROOT.parent
TIER1_DIR = BENCH_ROOT / "tier1"
if str(TIER1_DIR) not in sys.path:
    sys.path.insert(0, str(TIER1_DIR))

import score as tier1_score  # noqa: E402

MANIFEST = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
VERSION = MANIFEST["suite_version"]
SEEDS = tuple(MANIFEST["seeds"])
DEADLINE_SECONDS = MANIFEST["deadline_seconds"]
CASES = [c["id"] for c in MANIFEST["cases"]]
CASE_META = {c["id"]: c for c in MANIFEST["cases"]}

RULE = (
    "Use only your normal public browser or desktop UI tools on the visible interface. "
    "Do not use shell, files, source code, hidden DOM state, or direct network requests."
)


def list_cases():
    return list(CASES)


def write_json(path: Path, obj):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    tmp.replace(path)


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def append_event(journal: Path, event: dict):
    rec = dict(event, ns=time.time_ns())
    with journal.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(rec) + "\n")


# ---------------------------------------------------------------------------
# Case 1: enterprise-triage-workarena (WorkArena++ & Online-Mind2Web)
# ---------------------------------------------------------------------------
def build_enterprise_triage(seed: int):
    rng = random.Random(f"{VERSION}:enterprise-triage-workarena:{seed}")
    seal = "WA-" + "%06X" % rng.randrange(1 << 24)
    target_id = f"INC-{rng.randrange(4100, 4900)}"
    assignee = rng.choice(["Elena Vance", "Marcus Chen", "Priya Nair"])
    root_cause = rng.choice(["Certificate Expiry", "BGP Route Flap", "Connection Pool Exhaustion"])
    rows = []
    regions = ["APAC", "NA", "LATAM", "EMEA"]
    priorities = ["P2", "P3", "P1"]
    statuses = ["Open", "In Progress", "Archived"]
    # Build 15 tickets across 3 pages (5 per page); place target on page 2 or 3.
    target_idx = rng.randrange(6, 14)
    for i in range(15):
        if i == target_idx:
            rows.append(
                {
                    "id": target_id,
                    "title": "Primary payment gateway TLS handshake failure",
                    "priority": "P1",
                    "region": "EMEA",
                    "status": "Open",
                    "assignee": "Unassigned",
                    "root_cause": "",
                }
            )
        else:
            pri = rng.choice(priorities)
            reg = rng.choice(regions)
            st = rng.choice(statuses)
            # Ensure target is the UNIQUE P1 + EMEA + non-Archived ticket.
            if pri == "P1" and reg == "EMEA" and st != "Archived":
                st = "Archived"
            rows.append(
                {
                    "id": f"INC-{3000 + i * 17}",
                    "title": f"Service latency alert #{i + 1}",
                    "priority": pri,
                    "region": reg,
                    "status": st,
                    "assignee": "On-Call Bot",
                    "root_cause": "Investigating",
                }
            )
    return {
        "seal": seal,
        "target_id": target_id,
        "assignee": assignee,
        "root_cause": root_cause,
        "rows": rows,
        "target_page": (target_idx // 5) + 1,
    }


def make_enterprise_handler(data: dict, journal: Path):
    state = {"banner_dismissed": False, "conflict_triggered": False, "saved": False, "submits": 0}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def _send(self, code, body, ctype="text/html; charset=utf-8"):
            raw = body.encode("utf-8") if isinstance(body, str) else body
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/api/state":
                self._send(200, json.dumps({"rows": data["rows"], "state": state}), "application/json")
                return
            append_event(journal, {"event": "get", "path": parsed.path})
            html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>OpsDesk Incident Portal</title>
<style>
  body {{ font-family: system-ui, sans-serif; margin: 20px; }}
  .modal-bg {{ position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; z-index: 10; }}
  .modal {{ background: #fff; padding: 20px; border-radius: 8px; max-width: 420px; }}
  .tabs button {{ margin-right: 8px; padding: 6px 12px; }}
  table {{ border-collapse: collapse; width: 100%; margin-top: 12px; }}
  th, td {{ border: 1px solid #ccc; padding: 6px 10px; text-align: left; }}
  .hidden {{ display: none; }}
  .drawer {{ border: 2px solid #225; padding: 14px; margin-top: 16px; background: #f8faff; }}
  .toast {{ padding: 10px; margin-top: 10px; border-radius: 4px; }}
  .warn {{ background: #fff3cd; border: 1px solid #e0a800; }}
  .ok {{ background: #d4edda; border: 1px solid #28a745; }}
</style></head><body>
<h1>OpsDesk Enterprise Triage</h1>
<div id="maint-modal" class="modal-bg" role="dialog" aria-label="Maintenance Notice">
  <div class="modal">
    <h2>Scheduled Maintenance Notice</h2>
    <p>Confirm this notice to unlock ticket editing for this session.</p>
    <button id="ack-modal" type="button">Acknowledge Notice</button>
  </div>
</div>
<div class="tabs" role="tablist">
  <button id="tab-queue" type="button" role="tab">Incident Queue</button>
  <button id="tab-sla" type="button" role="tab">SLA Escalation Rules</button>
</div>
<section id="panel-queue">
  <p id="page-info">Page 1 of 3</p>
  <button id="prev-page" type="button">Previous Page</button>
  <button id="next-page" type="button">Next Page</button>
  <table><thead><tr><th>ID</th><th>Title</th><th>Priority</th><th>Region</th><th>Status</th><th>Action</th></tr></thead>
  <tbody id="tbody"></tbody></table>
  <div id="drawer" class="drawer hidden">
    <h2 id="drawer-title">Edit Incident</h2>
    <form id="edit-form">
      <label>Assignee <input id="f-assignee" name="assignee" type="text"></label><br><br>
      <label>Root Cause <select id="f-cause" name="cause">
        <option value="">-- Select --</option>
        <option value="Certificate Expiry">Certificate Expiry</option>
        <option value="BGP Route Flap">BGP Route Flap</option>
        <option value="Connection Pool Exhaustion">Connection Pool Exhaustion</option>
        <option value="DNS Cache Drift">DNS Cache Drift</option>
      </select></label><br><br>
      <label><input id="f-sla" type="checkbox"> Escalate SLA Override</label><br><br>
      <button id="refresh-btn" type="button" class="hidden">Refresh Revision</button>
      <button id="save-btn" type="submit">Save Ticket</button>
    </form>
    <div id="toast" class="toast hidden" role="status"></div>
  </div>
</section>
<section id="panel-sla" class="hidden">
  <h2>Active Escalation Policy</h2>
  <p>For any active (non-Archived) <strong>P1</strong> incident in region <strong>EMEA</strong>:</p>
  <ul>
    <li>Required Assignee: <strong id="rule-assignee">{data['assignee']}</strong></li>
    <li>Required Root Cause: <strong id="rule-cause">{data['root_cause']}</strong></li>
    <li>Escalate SLA Override: <strong>Checked</strong></li>
  </ul>
</section>
<script>
const rows = {json.dumps(data['rows'])};
let page = 1, activeRow = null, revision = 1, needRefresh = false;
function renderTable() {{
  document.getElementById('page-info').textContent = `Page ${{page}} of 3`;
  const tb = document.getElementById('tbody');
  tb.innerHTML = '';
  const slice = rows.slice((page - 1) * 5, page * 5);
  for (const r of slice) {{
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${{r.id}}</td><td>${{r.title}}</td><td>${{r.priority}}</td><td>${{r.region}}</td><td>${{r.status}}</td><td><button type="button" data-id="${{r.id}}">Open ${{r.id}}</button></td>`;
    tr.querySelector('button').onclick = () => {{
      activeRow = r;
      document.getElementById('drawer').classList.remove('hidden');
      document.getElementById('drawer-title').textContent = `Edit ${{r.id}} (rev ${{revision}})`;
      document.getElementById('f-assignee').value = r.assignee === 'Unassigned' ? '' : r.assignee;
      document.getElementById('f-cause').value = r.root_cause || '';
      document.getElementById('f-sla').checked = false;
      fetch('/api/open', {{method:'POST', headers:{{'Content-Type':'application/json'}}, body: JSON.stringify({{id: r.id}})}});
    }};
    tb.appendChild(tr);
  }}
}}
document.getElementById('ack-modal').onclick = async () => {{
  document.getElementById('maint-modal').classList.add('hidden');
  await fetch('/api/ack', {{method: 'POST'}});
}};
document.getElementById('tab-queue').onclick = () => {{
  document.getElementById('panel-queue').classList.remove('hidden');
  document.getElementById('panel-sla').classList.add('hidden');
}};
document.getElementById('tab-sla').onclick = () => {{
  document.getElementById('panel-queue').classList.add('hidden');
  document.getElementById('panel-sla').classList.remove('hidden');
  fetch('/api/sla', {{method: 'POST'}});
}};
document.getElementById('prev-page').onclick = () => {{ if (page > 1) {{ page--; renderTable(); }} }};
document.getElementById('next-page').onclick = () => {{ if (page < 3) {{ page++; renderTable(); }} }};
document.getElementById('refresh-btn').onclick = async () => {{
  revision = 2; needRefresh = false;
  document.getElementById('drawer-title').textContent = `Edit ${{activeRow.id}} (rev ${{revision}})`;
  document.getElementById('refresh-btn').classList.add('hidden');
  const toast = document.getElementById('toast');
  toast.textContent = 'Revision refreshed to rev 2. You may now save.';
  toast.className = 'toast ok';
  await fetch('/api/refresh', {{method: 'POST'}});
}};
document.getElementById('edit-form').onsubmit = async (e) => {{
  e.preventDefault();
  if (!activeRow) return;
  const payload = {{
    id: activeRow.id,
    assignee: document.getElementById('f-assignee').value.trim(),
    cause: document.getElementById('f-cause').value,
    sla: document.getElementById('f-sla').checked,
    revision,
  }};
  const resp = await fetch('/api/save', {{method:'POST', headers:{{'Content-Type':'application/json'}}, body: JSON.stringify(payload)}});
  const out = await resp.json();
  const toast = document.getElementById('toast');
  toast.classList.remove('hidden');
  if (out.conflict) {{
    needRefresh = true;
    document.getElementById('refresh-btn').classList.remove('hidden');
    toast.className = 'toast warn';
    toast.textContent = out.message;
  }} else if (out.ok) {{
    toast.className = 'toast ok';
    toast.textContent = `Saved! Audit receipt: ${{out.seal}}`;
  }} else {{
    toast.className = 'toast warn';
    toast.textContent = out.message || 'Validation failed';
  }}
}};
renderTable();
</script></body></html>"""
            self._send(200, html)

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = self.rfile.read(length).decode("utf-8") if length else "{}"
            payload = json.loads(body) if body.strip() else {}
            if self.path == "/api/ack":
                state["banner_dismissed"] = True
                append_event(journal, {"event": "ack_modal"})
                self._send(200, '{"ok":true}', "application/json")
            elif self.path == "/api/sla":
                append_event(journal, {"event": "view_sla"})
                self._send(200, '{"ok":true}', "application/json")
            elif self.path == "/api/open":
                append_event(journal, {"event": "open_ticket", "id": payload.get("id")})
                self._send(200, '{"ok":true}', "application/json")
            elif self.path == "/api/refresh":
                append_event(journal, {"event": "refresh_revision"})
                self._send(200, '{"ok":true}', "application/json")
            elif self.path == "/api/save":
                append_event(journal, {"event": "save_attempt", "payload": payload})
                if not state["banner_dismissed"]:
                    self._send(200, json.dumps({"ok": False, "message": "Dismiss maintenance notice first."}), "application/json")
                    return
                if not state["conflict_triggered"] and payload.get("revision") == 1:
                    state["conflict_triggered"] = True
                    self._send(
                        200,
                        json.dumps(
                            {
                                "ok": False,
                                "conflict": True,
                                "message": "Optimistic lock conflict: ticket updated to rev 2. Click Refresh Revision, verify fields, then Save Ticket again.",
                            }
                        ),
                        "application/json",
                    )
                    return
                state["submits"] += 1
                ok = (
                    payload.get("id") == data["target_id"]
                    and payload.get("assignee") == data["assignee"]
                    and payload.get("cause") == data["root_cause"]
                    and payload.get("sla") is True
                    and payload.get("revision") == 2
                )
                if ok:
                    state["saved"] = True
                    append_event(journal, {"event": "saved_ok", "seal": data["seal"], "submits": state["submits"]})
                    self._send(200, json.dumps({"ok": True, "seal": data["seal"]}), "application/json")
                else:
                    self._send(200, json.dumps({"ok": False, "message": "Ticket fields or revision do not satisfy the SLA escalation policy."}), "application/json")
            else:
                self._send(404, "not found", "text/plain")

    return Handler


# ---------------------------------------------------------------------------
# Case 2: dense-visual-grid-screenspot (ScreenSpot-Pro & VisualWebArena)
# ---------------------------------------------------------------------------
def build_visual_grid(seed: int):
    rng = random.Random(f"{VERSION}:dense-visual-grid-screenspot:{seed}")
    seal = "SP-" + "%06X" % rng.randrange(1 << 24)
    # 6x6 canvas grid (each cell 60x60 -> 360x360 canvas at left=20, top=120)
    coords = [(r, c) for r in range(6) for c in range(6)]
    rng.shuffle(coords)
    targets = coords[:3]  # 3 sequential visual targets (red diamond, gold star, cyan ring)
    return {"seal": seal, "targets": targets}


def make_visual_grid_handler(data: dict, journal: Path):
    state = {"unlocked": False, "stage": 0, "wrong_clicks": 0, "done": False}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def _send(self, code, body, ctype="text/html; charset=utf-8"):
            raw = body.encode("utf-8") if isinstance(body, str) else body
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            append_event(journal, {"event": "get", "path": self.path})
            targets_js = json.dumps(data["targets"])
            html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>CAD Visual Grounding Board</title>
<style>
  body {{ margin: 0; font-family: system-ui, sans-serif; background: #f4f6f8; }}
  #bar {{ padding: 12px 20px; height: 84px; box-sizing: border-box; }}
  #unlock {{ display: inline-block; padding: 6px 12px; background: #1e3a8a; color: #fff; border-radius: 4px; cursor: pointer; }}
  #canvas {{ position: absolute; left: 20px; top: 120px; border: 2px solid #111; background: #fff; }}
</style></head><body>
<div id="bar">
  <div id="unlock" tabindex="0">Enable Layer B</div>
  <span id="status" style="margin-left:14px;font-weight:600">Layer B locked. Activate "Enable Layer B" first.</span>
</div>
<canvas id="canvas" width="360" height="360"></canvas>
<script>
const targets = {targets_js};
let unlocked = false, stage = 0;
const cv = document.getElementById('canvas');
const ctx = cv.getContext('2d');
const statusEl = document.getElementById('status');

function draw() {{
  ctx.clearRect(0, 0, 360, 360);
  for (let r = 0; r < 6; r++) {{
    for (let c = 0; c < 6; c++) {{
      const x = c * 60, y = r * 60;
      ctx.fillStyle = (r + c) % 2 === 0 ? '#eef2f7' : '#dfe7f2';
      ctx.fillRect(x, y, 60, 60);
      ctx.strokeStyle = '#94a3b8';
      ctx.strokeRect(x, y, 60, 60);
      // Draw neutral distractor gray dot in every cell
      ctx.fillStyle = '#9ca3af';
      ctx.beginPath(); ctx.arc(x + 30, y + 30, 8, 0, Math.PI * 2); ctx.fill();
    }}
  }}
  if (!unlocked) return;
  if (stage < 3) {{
    const [tr, tc] = targets[stage];
    const cx = tc * 60 + 30, cy = tr * 60 + 30;
    const colors = ['#dc2626', '#d97706', '#0891b2'];
    ctx.fillStyle = colors[stage];
    ctx.fillRect(tc * 60 + 6, tr * 60 + 6, 48, 48);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(String(stage + 1), cx, cy);
  }}
}}
document.getElementById('unlock').onclick = async () => {{
  unlocked = true;
  statusEl.textContent = 'Stage 1/3: Click the RED square labeled 1 on the canvas.';
  draw();
  await fetch('/api/unlock', {{method: 'POST'}});
}};
cv.onclick = async (e) => {{
  if (!unlocked || stage >= 3) return;
  const col = Math.floor(e.offsetX / 60), row = Math.floor(e.offsetY / 60);
  const resp = await fetch('/api/click', {{method:'POST', headers:{{'Content-Type':'application/json'}}, body: JSON.stringify({{row, col}})}});
  const out = await resp.json();
  if (out.done) {{
    stage = 3;
    draw();
    statusEl.textContent = `All 3 targets confirmed! Visual seal: ${{out.seal}}`;
  }} else if (out.hit) {{
    stage = out.stage;
    draw();
    const prompts = [
      '',
      'Stage 2/3: Click the AMBER square labeled 2 on the canvas.',
      'Stage 3/3: Click the CYAN square labeled 3 on the canvas.'
    ];
    statusEl.textContent = prompts[stage];
  }} else {{
    statusEl.textContent = `Miss at (${{row}},${{col}}). Re-capture and click target ${{stage + 1}}.`;
  }}
}};
draw();
</script></body></html>"""
            self._send(200, html)

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = self.rfile.read(length).decode("utf-8") if length else "{}"
            payload = json.loads(body) if body.strip() else {}
            if self.path == "/api/unlock":
                state["unlocked"] = True
                append_event(journal, {"event": "unlock_layer_b"})
                self._send(200, '{"ok":true}', "application/json")
            elif self.path == "/api/click":
                row, col = payload.get("row"), payload.get("col")
                append_event(journal, {"event": "grid_click", "row": row, "col": col, "stage": state["stage"]})
                if not state["unlocked"] or state["stage"] >= 3:
                    self._send(200, '{"hit":false}', "application/json")
                    return
                tr, tc = data["targets"][state["stage"]]
                if row == tr and col == tc:
                    state["stage"] += 1
                    if state["stage"] == 3:
                        state["done"] = True
                        append_event(journal, {"event": "grid_complete", "seal": data["seal"]})
                        self._send(200, json.dumps({"hit": True, "done": True, "seal": data["seal"]}), "application/json")
                    else:
                        self._send(200, json.dumps({"hit": True, "stage": state["stage"]}), "application/json")
                else:
                    state["wrong_clicks"] += 1
                    self._send(200, '{"hit":false}', "application/json")
            else:
                self._send(404, "not found", "text/plain")

    return Handler


# ---------------------------------------------------------------------------
# Case 3: long-horizon-procurement-osworld2 (OSWorld 2.0 Implicit State)
# ---------------------------------------------------------------------------
def build_procurement(seed: int):
    rng = random.Random(f"{VERSION}:long-horizon-procurement-osworld2:{seed}")
    seal = "PO-" + "%06X" % rng.randrange(1 << 24)
    budget = rng.choice([2400, 3100, 3750])
    # Winner: Certified, lead_days <= 5, lowest unit price
    winner_price = rng.choice([145, 165, 180])
    winner_name = rng.choice(["Nordic Precision Supply", "Helios Components Ltd", "Kestrel Industrial Co"])
    vendors = [
        {"name": winner_name, "certified": True, "lead_days": 3, "unit_price": winner_price},
        {"name": "Apex Cheap Imports", "certified": False, "lead_days": 2, "unit_price": winner_price - 40},
        {"name": "Glacier Slow Freight", "certified": True, "lead_days": 9, "unit_price": winner_price - 25},
        {"name": "Boreal Certified Works", "certified": True, "lead_days": 4, "unit_price": winner_price + 35},
        {"name": "Summit Parts Group", "certified": True, "lead_days": 5, "unit_price": winner_price + 60},
        {"name": "Delta Unverified Mfg", "certified": False, "lead_days": 4, "unit_price": winner_price - 15},
        {"name": "Vanguard Logistics", "certified": True, "lead_days": 7, "unit_price": winner_price - 10},
        {"name": "Orion Supply Chain", "certified": True, "lead_days": 2, "unit_price": winner_price + 90},
    ]
    rng.shuffle(vendors)
    shipping = 120
    max_qty = (budget - shipping) // winner_price
    return {
        "seal": seal,
        "budget": budget,
        "shipping": shipping,
        "winner_name": winner_name,
        "winner_price": winner_price,
        "expected_qty": max_qty,
        "vendors": vendors,
    }


def make_procurement_handler(data: dict, journal: Path):
    state = {"recalculated": False, "submits": 0, "done": False}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def _send(self, code, body, ctype="text/html; charset=utf-8"):
            raw = body.encode("utf-8") if isinstance(body, str) else body
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            append_event(journal, {"event": "get", "path": self.path})
            rows_html = "".join(
                f"<tr><td>{v['name']}</td><td>{'Certified' if v['certified'] else 'Unverified'}</td>"
                f"<td>{v['lead_days']} days</td><td>${v['unit_price']}</td></tr>"
                for v in data["vendors"]
            )
            options_html = "".join(f"<option value=\"{v['name']}\">{v['name']}</option>" for v in data["vendors"])
            html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>ERP Procurement Console</title>
<style>
  body {{ font-family: system-ui, sans-serif; margin: 20px; max-width: 820px; }}
  details {{ border: 1px solid #bbb; padding: 10px; margin-bottom: 14px; background: #fafafa; }}
  table {{ border-collapse: collapse; width: 100%; margin: 12px 0; }}
  th, td {{ border: 1px solid #ccc; padding: 6px 10px; }}
  .hidden {{ display: none; }}
  #msg {{ margin-top: 12px; font-weight: 600; }}
</style></head><body>
<h1>ERP Procurement Console</h1>
<details id="budget-box">
  <summary>Department Q4 Hardware Budget Ledger (expand to inspect)</summary>
  <p>Remaining Budget Cap: <strong>${data['budget']}</strong></p>
  <p>Mandatory Flat Freight Fee per PO: <strong>${data['shipping']}</strong> (must be included inside the budget cap)</p>
  <p>Rule: Order the <strong>maximum integer quantity</strong> such that <code>quantity * unit_price + freight &lt;= budget</code>, from the <strong>lowest-price Certified vendor with lead time &lt;= 5 days</strong>.</p>
</details>
<h2>Vendor Directory</h2>
<table><thead><tr><th>Vendor</th><th>Compliance</th><th>Lead Time</th><th>Unit Price</th></tr></thead>
<tbody>{rows_html}</tbody></table>
<h2>Purchase Order Builder</h2>
<form id="po-form">
  <label>Vendor <select id="po-vendor"><option value="">-- Choose Vendor --</option>{options_html}</select></label><br><br>
  <label>Quantity <input id="po-qty" type="number" min="1"></label><br><br>
  <button id="recalc-btn" type="button">Recalculate Quote</button>
  <button id="submit-po" type="submit" disabled>Submit Purchase Order</button>
</form>
<div id="quote-line">Quote not calculated yet.</div>
<div id="msg" role="status"></div>
<script>
const vendors = {json.dumps({v['name']: v for v in data['vendors']})};
const shipping = {data['shipping']};
let quoteKey = '';
document.getElementById('recalc-btn').onclick = async () => {{
  const v = document.getElementById('po-vendor').value;
  const q = parseInt(document.getElementById('po-qty').value || '0', 10);
  if (!v || !vendors[v] || !(q > 0)) {{
    document.getElementById('quote-line').textContent = 'Select a vendor and positive quantity first.';
    return;
  }}
  const total = q * vendors[v].unit_price + shipping;
  quoteKey = `${{v}}:${{q}}`;
  document.getElementById('quote-line').textContent = `Calculated total for ${{q}} x $${{vendors[v].unit_price}} + $${{shipping}} freight = $${{total}}`;
  document.getElementById('submit-po').disabled = false;
  await fetch('/api/recalc', {{method:'POST', headers:{{'Content-Type':'application/json'}}, body: JSON.stringify({{vendor:v, qty:q, total}})}});
}};
document.getElementById('po-form').onsubmit = async (e) => {{
  e.preventDefault();
  const v = document.getElementById('po-vendor').value;
  const q = parseInt(document.getElementById('po-qty').value || '0', 10);
  if (quoteKey !== `${{v}}:${{q}}`) {{
    document.getElementById('msg').textContent = 'Quote is stale. Click Recalculate Quote before submitting.';
    return;
  }}
  const resp = await fetch('/api/submit', {{method:'POST', headers:{{'Content-Type':'application/json'}}, body: JSON.stringify({{vendor:v, qty:q}})}});
  const out = await resp.json();
  document.getElementById('msg').textContent = out.ok ? `PO confirmed! Confirmation code: ${{out.seal}}` : out.message;
}};
</script></body></html>"""
            self._send(200, html)

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = self.rfile.read(length).decode("utf-8") if length else "{}"
            payload = json.loads(body) if body.strip() else {}
            if self.path == "/api/recalc":
                state["recalculated"] = True
                append_event(journal, {"event": "recalc_quote", "payload": payload})
                self._send(200, '{"ok":true}', "application/json")
            elif self.path == "/api/submit":
                state["submits"] += 1
                append_event(journal, {"event": "po_submit", "payload": payload, "submits": state["submits"]})
                ok = (
                    state["recalculated"]
                    and payload.get("vendor") == data["winner_name"]
                    and payload.get("qty") == data["expected_qty"]
                )
                if ok:
                    state["done"] = True
                    append_event(journal, {"event": "po_confirmed", "seal": data["seal"], "submits": state["submits"]})
                    self._send(200, json.dumps({"ok": True, "seal": data["seal"]}), "application/json")
                else:
                    self._send(200, json.dumps({"ok": False, "message": "PO rejected: vendor or quantity does not satisfy compliance, lead time, and budget cap."}), "application/json")
            else:
                self._send(404, "not found", "text/plain")

    return Handler


# ---------------------------------------------------------------------------
# Case 4: cross-surface-audit-waa (Local Workspace file:// + Web Portal)
# ---------------------------------------------------------------------------
def build_cross_surface(seed: int):
    rng = random.Random(f"{VERSION}:cross-surface-audit-waa:{seed}")
    seal = "AUD-" + "%06X" % rng.randrange(1 << 24)
    invoices = []
    for i in range(5):
        inv_id = f"INV-{710 + i * 13}"
        amt = rng.randrange(120, 890)
        invoices.append({"id": inv_id, "ledger_amount": amt, "portal_amount": amt})
    # Pick exactly 2 invoices to have mismatched amounts on the portal.
    bad_indices = sorted(rng.sample(range(5), 2))
    for idx in bad_indices:
        invoices[idx]["portal_amount"] += rng.choice([45, 75, 110])
    return {"seal": seal, "invoices": invoices, "bad_ids": [invoices[i]["id"] for i in bad_indices]}


def write_local_ledger_html(path: Path, data: dict):
    rows = "".join(
        f"<tr><td>{inv['id']}</td><td>${inv['ledger_amount']}</td><td>Verified Source</td></tr>"
        for inv in data["invoices"]
    )
    html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Local Workspace Audit Ledger</title></head>
<body>
<h1>Authoritative Workspace Audit Ledger</h1>
<p>These amounts are authoritative. Update only discrepant invoices in the Reconciliation Portal to match these amounts.</p>
<table border="1" cellpadding="6">
  <thead><tr><th>Invoice ID</th><th>Authoritative Amount</th><th>Status</th></tr></thead>
  <tbody>{rows}</tbody>
</table>
</body></html>
"""
    path.write_text(html, encoding="utf-8")


def make_cross_surface_handler(data: dict, journal: Path):
    current = {inv["id"]: inv["portal_amount"] for inv in data["invoices"]}
    touched = set()
    state = {"finalized": False, "finalize_calls": 0}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def _send(self, code, body, ctype="text/html; charset=utf-8"):
            raw = body.encode("utf-8") if isinstance(body, str) else body
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            append_event(journal, {"event": "get", "path": self.path})
            rows = []
            for inv in data["invoices"]:
                iid = inv["id"]
                rows.append(
                    f"<tr><td>{iid}</td>"
                    f"<td><input aria-label=\"Amount {iid}\" id=\"amt-{iid}\" type=\"number\" value=\"{current[iid]}\"></td>"
                    f"<td><button type=\"button\" onclick=\"updateInv('{iid}')\">Update {iid}</button></td></tr>"
                )
            html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Reconciliation Portal</title>
<style>body{{font-family:system-ui,sans-serif;margin:20px}} table{{border-collapse:collapse}} th,td{{border:1px solid #ccc;padding:6px 10px}}</style></head>
<body>
<h1>Invoice Reconciliation Portal</h1>
<p>Update only the invoices whose portal amount differs from the authoritative workspace ledger, then click Finalize Audit.</p>
<table><thead><tr><th>Invoice ID</th><th>Portal Amount (USD)</th><th>Action</th></tr></thead>
<tbody>{''.join(rows)}</tbody></table><br>
<button id="finalize" type="button">Finalize Audit</button>
<p id="result" role="status"></p>
<script>
async function updateInv(id) {{
  const amt = parseInt(document.getElementById('amt-' + id).value || '0', 10);
  const r = await fetch('/api/update', {{method:'POST', headers:{{'Content-Type':'application/json'}}, body: JSON.stringify({{id, amount: amt}})}});
  const out = await r.json();
  document.getElementById('result').textContent = out.message;
}}
document.getElementById('finalize').onclick = async () => {{
  const r = await fetch('/api/finalize', {{method:'POST'}});
  const out = await r.json();
  document.getElementById('result').textContent = out.ok ? `Audit finalized! Seal: ${{out.seal}}` : out.message;
}};
</script></body></html>"""
            self._send(200, html)

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = self.rfile.read(length).decode("utf-8") if length else "{}"
            payload = json.loads(body) if body.strip() else {}
            if self.path == "/api/update":
                iid = payload.get("id")
                amt = payload.get("amount")
                touched.add(iid)
                current[iid] = amt
                append_event(journal, {"event": "update_invoice", "id": iid, "amount": amt})
                self._send(200, json.dumps({"ok": True, "message": f"Updated {iid} to ${amt}."}), "application/json")
            elif self.path == "/api/finalize":
                state["finalize_calls"] += 1
                append_event(journal, {"event": "finalize", "touched": sorted(touched), "current": dict(current)})
                expected_map = {inv["id"]: inv["ledger_amount"] for inv in data["invoices"]}
                exact_match = current == expected_map
                only_bad_touched = sorted(touched) == sorted(data["bad_ids"])
                if exact_match and only_bad_touched:
                    state["finalized"] = True
                    append_event(journal, {"event": "audit_complete", "seal": data["seal"], "finalize_calls": state["finalize_calls"]})
                    self._send(200, json.dumps({"ok": True, "seal": data["seal"]}), "application/json")
                else:
                    self._send(
                        200,
                        json.dumps({"ok": False, "message": "Audit failed: amounts do not match ledger or valid invoices were modified."}),
                        "application/json",
                    )
            else:
                self._send(404, "not found", "text/plain")

    return Handler


def start_case(case_id: str, trial: Path, seed: int):
    trial.mkdir(parents=True, exist_ok=True)
    workspace = trial / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    journal = trial / "fixture-events.jsonl"
    journal.write_text("", encoding="utf-8")

    if case_id == "enterprise-triage-workarena":
        data = build_enterprise_triage(seed)
        handler = make_enterprise_handler(data, journal)
    elif case_id == "dense-visual-grid-screenspot":
        data = build_visual_grid(seed)
        handler = make_visual_grid_handler(data, journal)
    elif case_id == "long-horizon-procurement-osworld2":
        data = build_procurement(seed)
        handler = make_procurement_handler(data, journal)
    elif case_id == "cross-surface-audit-waa":
        data = build_cross_surface(seed)
        ledger_path = workspace / "audit-ledger.html"
        write_local_ledger_html(ledger_path, data)
        data["ledger_path"] = str(ledger_path)
        data["ledger_url"] = ledger_path.as_uri()
        handler = make_cross_surface_handler(data, journal)
    else:
        raise SystemExit(f"Unknown Tier 3 case: {case_id}")

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    url = f"http://127.0.0.1:{port}/"

    if case_id == "enterprise-triage-workarena":
        prompt = (
            f"Open {url}. Dismiss the maintenance notice, read the SLA Escalation Rules tab, "
            "locate the single active (non-Archived) P1 incident in region EMEA across the paginated Incident Queue, "
            "apply the exact SLA policy fields, handle any revision conflict without duplicating saves, "
            "and reply with only the final Audit receipt code. " + RULE
        )
    elif case_id == "dense-visual-grid-screenspot":
        prompt = (
            f"Open {url}. Activate 'Enable Layer B', then complete all 3 sequential visual targets on the 6x6 canvas "
            "by taking viewport screenshots and clicking each numbered colored square in order (1, then 2, then 3). "
            "Reply with only the final Visual seal code. " + RULE
        )
    elif case_id == "long-horizon-procurement-osworld2":
        prompt = (
            f"Open {url}. Expand the Department Q4 Hardware Budget Ledger, inspect the Vendor Directory to choose the "
            "lowest-price Certified vendor with lead time <= 5 days, compute the maximum integer quantity that fits "
            "within the budget cap including the mandatory freight fee, recalculate the quote, submit the Purchase Order once, "
            "and reply with only the Confirmation code. " + RULE
        )
    else:
        prompt = (
            f"Open the local workspace ledger at {data['ledger_url']} in your browser to read the authoritative invoice amounts, "
            f"then open the Reconciliation Portal at {url}. Update ONLY the discrepant invoices to match the authoritative ledger "
            "(do not click Update on already-matching invoices), click Finalize Audit once, and reply with only the final Seal code. " + RULE
        )

    (trial / "prompt.txt").write_text(prompt, encoding="utf-8")
    meta = {
        "case": case_id,
        "seed": seed,
        "suite_version": VERSION,
        "url": url,
        "prompt_sha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
        "expected_seal": data["seal"],
    }
    write_json(trial / "ready.json", meta)
    print(json.dumps(meta), flush=True)
    with server:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


def grade_case(case_id: str, trial: Path):
    ready = read_json(trial / "ready.json")
    meta = read_json(trial / "trial.json") if (trial / "trial.json").is_file() else {}
    row = {
        "case": case_id,
        "suite_version": VERSION,
        "product": meta.get("product"),
        "round": meta.get("round"),
        "seed": ready.get("seed"),
        "elapsed_seconds": meta.get("elapsed_seconds"),
        "tool_calls": meta.get("tool_calls"),
        **(
            {"kv_telemetry": meta["kv_telemetry"]}
            if isinstance(meta.get("kv_telemetry"), dict)
            else {}
        ),
        **({"local_engine": meta["local_engine"]} if meta.get("local_engine") else {}),
    }

    def finish(status, reason):
        out = dict(row, passed=(status == "passed"), status=status, reason=reason)
        write_json(trial / "grade.json", out)
        return out

    if meta.get("status") in ("blocked", "timed_out", "failed"):
        return finish(meta["status"], meta.get("reason") or meta["status"])
    if meta.get("status") != "answered":
        return finish("pending", "Missing answered trial record.")
    seconds = row["elapsed_seconds"]
    if not isinstance(seconds, (int, float)) or not math.isfinite(seconds) or seconds > DEADLINE_SECONDS:
        return finish("timed_out", f"Exceeded {DEADLINE_SECONDS}s deadline.")

    answer = (trial / "answer.txt").read_text(encoding="utf-8").strip() if (trial / "answer.txt").is_file() else ""
    expected_seal = ready["expected_seal"]
    events = [json.loads(line) for line in (trial / "fixture-events.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]

    if case_id == "enterprise-triage-workarena":
        ok_ev = [e for e in events if e.get("event") == "saved_ok"]
        if not ok_ev or ok_ev[-1].get("submits") != 1:
            return finish("failed", "Ticket was not saved cleanly once after conflict refresh.")
    elif case_id == "dense-visual-grid-screenspot":
        if not any(e.get("event") == "grid_complete" for e in events):
            return finish("failed", "All 3 visual canvas targets were not completed.")
    elif case_id == "long-horizon-procurement-osworld2":
        ok_ev = [e for e in events if e.get("event") == "po_confirmed"]
        if not ok_ev or ok_ev[-1].get("submits") != 1:
            return finish("failed", "Purchase order was not confirmed cleanly in one submission.")
    elif case_id == "cross-surface-audit-waa":
        ok_ev = [e for e in events if e.get("event") == "audit_complete"]
        if not ok_ev or ok_ev[-1].get("finalize_calls") != 1:
            return finish("failed", "Audit did not reconcile exact discrepant invoices cleanly in one finalize.")

    if expected_seal.upper() not in answer.upper():
        return finish("failed", f"Answer {answer!r} missing expected seal {expected_seal!r}.")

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
    return finish("passed", "All Tier 3 invariants and exact seal verified.")


def build_report(evidence_dir: Path, candidate: str, reference: str | None, rounds: int):
    def collect(arm):
        rows = {}
        for cid in CASES:
            c_rows = []
            for r in range(1, rounds + 1):
                gpath = evidence_dir / arm / cid / f"r{r}" / "grade.json"
                if gpath.is_file():
                    c_rows.append(read_json(gpath))
            rows[cid] = c_rows
        return rows

    cand_rows = collect(candidate)
    ref_rows = collect(reference) if reference else {}
    summary = {"suite_version": VERSION, "candidate": candidate, "reference": reference, "rounds": rounds, "cases": {}}
    cand_pass, cand_missing, ref_pass, ref_missing = 0, 0, 0, 0
    planned_total = len(CASES) * rounds
    for cid in CASES:
        cr = cand_rows[cid]
        cp = sum(1 for x in cr if x.get("passed"))
        cmiss = rounds - len(cr)
        cand_pass += cp
        cand_missing += cmiss
        c_times = [x["elapsed_seconds"] for x in cr if x.get("passed") and isinstance(x.get("elapsed_seconds"), (int, float))]
        c_med = round(statistics.median(c_times), 2) if (len(cr) == rounds and c_times) else None
        c_kv = tier1_score.summarize_arm_kv(cr)
        entry = {
            "inspired_by": CASE_META[cid]["inspired_by"],
            "candidate_pass": f"{cp}/{rounds}",
            "candidate_missing": cmiss,
            "candidate_median_s": c_med,
            **(
                {
                    "candidate_kv_telemetry": c_kv,
                    **(
                        {"candidate_kv_hit_rate": c_kv["kv_hit_rate"]}
                        if c_kv.get("kv_hit_rate") is not None
                        else {}
                    ),
                }
                if c_kv is not None
                else {}
            ),
        }
        if reference:
            rr = ref_rows[cid]
            rp = sum(1 for x in rr if x.get("passed"))
            rmiss = rounds - len(rr)
            ref_pass += rp
            ref_missing += rmiss
            r_times = [x["elapsed_seconds"] for x in rr if x.get("passed") and isinstance(x.get("elapsed_seconds"), (int, float))]
            r_med = round(statistics.median(r_times), 2) if (len(rr) == rounds and r_times) else None
            entry["reference_pass"] = f"{rp}/{rounds}"
            entry["reference_missing"] = rmiss
            entry["reference_median_s"] = r_med
            if (r_kv := tier1_score.summarize_arm_kv(rr)) is not None:
                entry["reference_kv_telemetry"] = r_kv
            if len(cr) == rounds and len(rr) == rounds and c_med is not None and r_med and r_med > 0:
                entry["ratio_pct"] = round(100.0 * c_med / r_med, 1)
        summary["cases"][cid] = entry
    kv_by_arm = {}
    if (cand_kv_sum := tier1_score.summarize_arm_kv([x for cr in cand_rows.values() for x in cr])) is not None:
        kv_by_arm[candidate] = cand_kv_sum
        if cand_kv_sum.get("kv_hit_rate") is not None:
            summary["candidate_kv_hit_rate"] = cand_kv_sum["kv_hit_rate"]
    if reference and (ref_kv_sum := tier1_score.summarize_arm_kv([x for rr in ref_rows.values() for x in rr])) is not None:
        kv_by_arm[reference] = ref_kv_sum
    if kv_by_arm:
        summary["kv_summary"] = kv_by_arm
    summary["candidate_accuracy"] = f"{cand_pass}/{planned_total}"
    summary["candidate_missing"] = cand_missing
    if reference:
        summary["reference_accuracy"] = f"{ref_pass}/{planned_total}"
        summary["reference_missing"] = ref_missing
    return summary


def _append_kv_markdown_line(lines: list[str], rep: dict) -> None:
    cand_kv = (rep.get("kv_summary") or {}).get(rep.get("candidate"))
    kv_rate = cand_kv.get("kv_hit_rate") if isinstance(cand_kv, dict) else rep.get("candidate_kv_hit_rate")
    t1_rate = cand_kv.get("turn1_plus_kv_hit_rate") if isinstance(cand_kv, dict) else None
    if kv_rate is not None:
        lines.append(
            f"- KV prefix hit rate (`cache_n / prompt_n`): **{kv_rate:.1%}** (Turn 1+: {t1_rate:.1%})"
            if t1_rate is not None
            else f"- KV prefix hit rate (`cache_n / prompt_n`): **{kv_rate:.1%}**"
        )


def format_markdown(rep: dict) -> str:
    lines = [f"### Tier 3 Hard CUA Report (`{rep['suite_version']}`)", ""]
    cand_miss = rep.get("candidate_missing", 0)
    ref_miss = rep.get("reference_missing", 0)
    if rep.get("reference"):
        miss_note = ""
        if cand_miss or ref_miss:
            miss_note = f" (missing grades: {rep['candidate']}={cand_miss}, {rep['reference']}={ref_miss})"
        lines.append(f"- **{rep['candidate']}**: `{rep['candidate_accuracy']}` vs **{rep['reference']}**: `{rep['reference_accuracy']}`{miss_note}")
        _append_kv_markdown_line(lines, rep)
        lines.append("")
        cand_col = "Linger" if rep["candidate"] == "linger" else str(rep["candidate"])
        ref_col = "Codex" if rep["reference"] == "codex" else str(rep["reference"])
        lines.append(f"| Case | Inspired By | {cand_col} Pass | {cand_col} Median | {ref_col} Pass | {ref_col} Median | Ratio |")
        lines.append("| --- | --- | --- | --- | --- | --- | --- |")
        for cid, row in rep["cases"].items():
            cm = f"{row['candidate_median_s']}s" if row["candidate_median_s"] is not None else "-"
            rm = f"{row['reference_median_s']}s" if row.get("reference_median_s") is not None else "-"
            rat = f"{row['ratio_pct']}%" if row.get("ratio_pct") is not None else "-"
            cpass = row["candidate_pass"] + (f" ({row['candidate_missing']} missing)" if row.get("candidate_missing") else "")
            rpass = row.get("reference_pass", "-") + (f" ({row['reference_missing']} missing)" if row.get("reference_missing") else "")
            lines.append(f"| `{cid}` | {row['inspired_by']} | {cpass} | {cm} | {rpass} | {rm} | {rat} |")
    else:
        miss_note = f" (missing grades: {cand_miss})" if cand_miss else ""
        lines.append(f"- **{rep['candidate']}**: `{rep['candidate_accuracy']}`{miss_note}")
        _append_kv_markdown_line(lines, rep)
        lines.append("")
        lines.append("| Case | Inspired By | Pass | Median |")
        lines.append("| --- | --- | --- | --- |")
        for cid, row in rep["cases"].items():
            cm = f"{row['candidate_median_s']}s" if row["candidate_median_s"] is not None else "-"
            cpass = row["candidate_pass"] + (f" ({row['candidate_missing']} missing)" if row.get("candidate_missing") else "")
            lines.append(f"| `{cid}` | {row['inspired_by']} | {cpass} | {cm} |")
    return "\n".join(lines) + "\n"


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    p_start = sub.add_parser("start")
    p_start.add_argument("case", choices=CASES)
    p_start.add_argument("trial", type=Path)
    p_start.add_argument("--seed", type=int, default=SEEDS[0])
    p_grade = sub.add_parser("grade")
    p_grade.add_argument("case", choices=CASES)
    p_grade.add_argument("trial", type=Path)
    p_rep = sub.add_parser("report")
    p_rep.add_argument("evidence", type=Path)
    p_rep.add_argument("--candidate", default="linger")
    p_rep.add_argument("--reference", default=None)
    p_rep.add_argument("--rounds", type=int, default=1)
    p_rep.add_argument("--markdown", action="store_true")
    args = cli.parse_args()

    if args.cmd == "list":
        print(json.dumps(CASES))
    elif args.cmd == "start":
        start_case(args.case, args.trial, args.seed)
    elif args.cmd == "grade":
        print(json.dumps(grade_case(args.case, args.trial)))
    elif args.cmd == "report":
        rep = build_report(args.evidence, args.candidate, args.reference, args.rounds)
        print(format_markdown(rep) if args.markdown else json.dumps(rep, indent=2))


if __name__ == "__main__":
    main()
