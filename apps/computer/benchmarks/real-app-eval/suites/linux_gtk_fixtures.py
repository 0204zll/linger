#!/usr/bin/env python3
"""
linux_gtk_fixtures.py - Self-contained AT-SPI-accessible GTK3 desktop fixtures
for Linux daily CUA scenarios (L1-L7) on X11 / Xvfb + openbox.

Subcommands:
  calc        <state-dir>                                      (L1)
  editor      <state-dir> [--file <path>] [--save-dir <path>]  (L2, L3, L7)
  multiwindow <state-dir> <fileA> <fileB>                      (L4)
  filemgr     <state-dir> <sandbox-dir>                        (L5)
  canvas      <state-dir> <in-png> <out-png>                   (L6)

Each fixture prints one JSON line to stdout once mapped, then serves GTK events
until `<state-dir>/.fixture-stop` exists or SIGTERM/SIGINT arrives.
"""

import argparse
import ast
import json
import operator
import os
import signal
import struct
import zlib
from pathlib import Path

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

_ALLOWED_BINOPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
}
_ALLOWED_UNARYOPS = {
    ast.UAdd: operator.pos,
    ast.USub: operator.neg,
}


def safe_eval_arith(expr: str):
    tree = ast.parse(expr, mode="eval")

    def _eval(node):
        if isinstance(node, ast.Expression):
            return _eval(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
            return node.value
        if isinstance(node, ast.BinOp) and type(node.op) in _ALLOWED_BINOPS:
            return _ALLOWED_BINOPS[type(node.op)](_eval(node.left), _eval(node.right))
        if isinstance(node, ast.UnaryOp) and type(node.op) in _ALLOWED_UNARYOPS:
            return _ALLOWED_UNARYOPS[type(node.op)](_eval(node.operand))
        raise ValueError("unsupported arithmetic expression")

    return _eval(tree)


def append_event(state_dir: Path, event: str, **fields):
    journal = state_dir / "fixture-events.jsonl"
    with journal.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({"event": event, **fields}) + "\n")
        fh.flush()


def install_stop_watcher(state_dir: Path):
    stop_file = state_dir / ".fixture-stop"

    def _quit_immediately(*_args):
        os._exit(0)

    def _check():
        if stop_file.exists():
            os._exit(0)
        return True

    GLib.timeout_add(150, _check)
    signal.signal(signal.SIGTERM, _quit_immediately)
    signal.signal(signal.SIGINT, _quit_immediately)


def schedule_ready(payload: dict):
    def _emit():
        print(json.dumps(payload), flush=True)
        return False

    GLib.timeout_add(150, _emit)


def run_calc(args):
    state_dir = Path(args.state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    win = Gtk.Window(title="Linger GTK Calculator")
    win.set_default_size(320, 400)
    win.connect("destroy", Gtk.main_quit)

    vbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
    vbox.set_margin_top(12)
    vbox.set_margin_bottom(12)
    vbox.set_margin_start(12)
    vbox.set_margin_end(12)
    win.add(vbox)

    expr_state = {"expr": "", "display": "0"}
    display = Gtk.Entry()
    display.set_editable(False)
    display.set_alignment(1.0)
    display.set_text("0")
    display.get_accessible().set_name("Calculator Display")
    vbox.pack_start(display, False, False, 4)

    def update_disp(val: str):
        expr_state["display"] = val
        display.set_text(val)

    def press_token(tok: str):
        append_event(state_dir, "calc_key", token=tok)
        if tok == "C":
            expr_state["expr"] = ""
            update_disp("0")
            return
        if tok == "=":
            try:
                cleaned = expr_state["expr"].replace("\u00d7", "*").replace("\u00f7", "/")
                if not cleaned or any(c not in "0123456789+-*/.() " for c in cleaned):
                    raise ValueError("invalid")
                val = safe_eval_arith(cleaned)
                if isinstance(val, float) and val.is_integer():
                    val = int(val)
                expr_state["expr"] = str(val)
                update_disp(str(val))
                append_event(state_dir, "calc_eval", result=str(val))
            except Exception:
                expr_state["expr"] = ""
                update_disp("Error")
            return
        expr_state["expr"] += tok
        update_disp(expr_state["expr"])

    grid = Gtk.Grid(
        row_spacing=6,
        column_spacing=6,
        row_homogeneous=True,
        column_homogeneous=True,
    )
    vbox.pack_start(grid, True, True, 4)
    rows = [
        ["7", "8", "9", "/"],
        ["4", "5", "6", "*"],
        ["1", "2", "3", "-"],
        ["C", "0", "=", "+"],
    ]
    for r, row in enumerate(rows):
        for c, tok in enumerate(row):
            btn = Gtk.Button(label=tok)
            btn.connect("clicked", lambda _w, t=tok: press_token(t))
            grid.attach(btn, c, r, 1, 1)

    def on_key(_w, ev):
        kv = Gdk.keyval_name(ev.keyval) or ""
        mapping = {
            "Return": "=",
            "KP_Enter": "=",
            "equal": "=",
            "Escape": "C",
            "plus": "+",
            "KP_Add": "+",
            "minus": "-",
            "KP_Subtract": "-",
            "asterisk": "*",
            "KP_Multiply": "*",
            "slash": "/",
            "KP_Divide": "/",
        }
        if kv in mapping:
            press_token(mapping[kv])
            return True
        if len(kv) == 1 and kv.isdigit():
            press_token(kv)
            return True
        if kv.startswith("KP_") and len(kv) == 4 and kv[3].isdigit():
            press_token(kv[3])
            return True
        return False

    win.connect("key-press-event", on_key)
    win.show_all()
    install_stop_watcher(state_dir)
    schedule_ready({"fixture": "calc", "pid": os.getpid(), "titles": ["Linger GTK Calculator"]})
    Gtk.main()


def build_editor_window(
    state_dir: Path,
    file_path: str = "",
    default_save_dir: str = "/tmp",
    title_override: str = "",
):
    current_path = {"path": file_path or ""}
    title = title_override or (
        os.path.basename(file_path) if file_path else "Untitled - Linger GTK Editor"
    )
    win = Gtk.Window(title=title)
    win.set_default_size(640, 440)

    vbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
    vbox.set_margin_top(8)
    vbox.set_margin_bottom(8)
    vbox.set_margin_start(8)
    vbox.set_margin_end(8)
    win.add(vbox)

    toolbar = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
    save_btn = Gtk.Button(label="Save")
    save_as_btn = Gtk.Button(label="Save As")
    find_btn = Gtk.Button(label="Find & Replace")
    status_lbl = Gtk.Label(label="Ready")
    toolbar.pack_start(save_btn, False, False, 2)
    toolbar.pack_start(save_as_btn, False, False, 2)
    toolbar.pack_start(find_btn, False, False, 2)
    toolbar.pack_end(status_lbl, False, False, 4)
    vbox.pack_start(toolbar, False, False, 2)

    fr_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
    find_entry = Gtk.Entry()
    find_entry.set_placeholder_text("Find")
    find_entry.get_accessible().set_name("Find")
    replace_entry = Gtk.Entry()
    replace_entry.set_placeholder_text("Replace")
    replace_entry.get_accessible().set_name("Replace")
    replace_all_btn = Gtk.Button(label="Replace All")
    close_fr_btn = Gtk.Button(label="Close Find")
    fr_box.pack_start(find_entry, True, True, 2)
    fr_box.pack_start(replace_entry, True, True, 2)
    fr_box.pack_start(replace_all_btn, False, False, 2)
    fr_box.pack_start(close_fr_btn, False, False, 2)
    vbox.pack_start(fr_box, False, False, 2)

    scroll = Gtk.ScrolledWindow()
    text_view = Gtk.TextView()
    text_view.set_wrap_mode(Gtk.WrapMode.WORD_CHAR)
    text_view.get_accessible().set_name("Editor Document")
    buf = text_view.get_buffer()
    if file_path and os.path.isfile(file_path):
        buf.set_text(Path(file_path).read_text(encoding="utf-8"))
    scroll.add(text_view)
    vbox.pack_start(scroll, True, True, 4)

    def get_all_text() -> str:
        return buf.get_text(buf.get_start_iter(), buf.get_end_iter(), True)

    def write_to_path(dst: str):
        Path(dst).parent.mkdir(parents=True, exist_ok=True)
        Path(dst).write_text(get_all_text(), encoding="utf-8")
        current_path["path"] = dst
        win.set_title(os.path.basename(dst))
        status_lbl.set_text(f"Saved: {os.path.basename(dst)}")
        append_event(state_dir, "editor_save", path=dst)

    def open_save_dialog():
        dlg = Gtk.FileChooserDialog(
            title="Save File",
            parent=win,
            action=Gtk.FileChooserAction.SAVE,
        )
        dlg.add_buttons(
            Gtk.STOCK_CANCEL,
            Gtk.ResponseType.CANCEL,
            Gtk.STOCK_SAVE,
            Gtk.ResponseType.OK,
        )
        dlg.set_do_overwrite_confirmation(False)
        dlg.set_current_folder(default_save_dir)
        dlg.set_current_name(
            os.path.basename(current_path["path"])
            if current_path["path"]
            else "untitled.txt"
        )
        resp = dlg.run()
        chosen = dlg.get_filename()
        dlg.destroy()
        if resp == Gtk.ResponseType.OK and chosen:
            write_to_path(chosen)

    def do_save(_w=None):
        if current_path["path"]:
            write_to_path(current_path["path"])
        else:
            open_save_dialog()

    def do_replace_all(_w=None):
        needle = find_entry.get_text()
        repl = replace_entry.get_text()
        if not needle:
            return
        cur = get_all_text()
        count = cur.count(needle)
        updated = cur.replace(needle, repl)
        buf.set_text(updated)
        status_lbl.set_text(f"Replaced {count} occurrences")
        append_event(
            state_dir, "editor_replace_all", needle=needle, repl=repl, count=count
        )

    def show_fr(_w=None):
        fr_box.show_all()
        find_entry.grab_focus()

    save_btn.connect("clicked", do_save)
    save_as_btn.connect("clicked", lambda _w: open_save_dialog())
    find_btn.connect("clicked", show_fr)
    replace_all_btn.connect("clicked", do_replace_all)
    close_fr_btn.connect("clicked", lambda _w: fr_box.hide())

    def on_key(_w, ev):
        ctrl = bool(ev.state & Gdk.ModifierType.CONTROL_MASK)
        shift = bool(ev.state & Gdk.ModifierType.SHIFT_MASK)
        kv = (Gdk.keyval_name(ev.keyval) or "").lower()
        if ctrl and shift and kv == "s":
            open_save_dialog()
            return True
        if ctrl and kv == "s":
            do_save()
            return True
        if ctrl and kv in ("h", "f"):
            show_fr()
            return True
        return False

    win.connect("key-press-event", on_key)
    win.show_all()
    fr_box.hide()
    text_view.grab_focus()
    return win


def run_editor(args):
    state_dir = Path(args.state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    win = build_editor_window(
        state_dir, file_path=args.file or "", default_save_dir=args.save_dir or "/tmp"
    )
    win.connect("destroy", Gtk.main_quit)
    install_stop_watcher(state_dir)
    schedule_ready({"fixture": "editor", "pid": os.getpid(), "titles": [win.get_title()]})
    Gtk.main()


def run_multiwindow(args):
    state_dir = Path(args.state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    # Build WindowB first and WindowA (DO_NOT_TOUCH) second so WindowA starts focused on top.
    win_b = build_editor_window(
        state_dir,
        file_path=args.file_b,
        title_override=os.path.basename(args.file_b),
    )
    win_a = build_editor_window(
        state_dir,
        file_path=args.file_a,
        title_override=os.path.basename(args.file_a),
    )
    win_a.move(40, 60)
    win_b.move(720, 60)
    win_a.present()
    win_a.connect("destroy", Gtk.main_quit)
    win_b.connect("destroy", Gtk.main_quit)
    install_stop_watcher(state_dir)
    schedule_ready(
        {
            "fixture": "multiwindow",
            "pid": os.getpid(),
            "titles": [win_a.get_title(), win_b.get_title()],
        }
    )
    Gtk.main()


def run_filemgr(args):
    state_dir = Path(args.state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    root = Path(args.sandbox_dir).resolve()
    cur_dir = {"dir": root}

    win = Gtk.Window(title=f"Linger Files - {root.name}")
    win.set_default_size(620, 420)
    win.connect("destroy", Gtk.main_quit)

    vbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
    vbox.set_margin_top(8)
    vbox.set_margin_bottom(8)
    vbox.set_margin_start(8)
    vbox.set_margin_end(8)
    win.add(vbox)

    path_lbl = Gtk.Label(label=str(root))
    path_lbl.set_xalign(0.0)
    vbox.pack_start(path_lbl, False, False, 2)

    bar = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
    up_btn = Gtk.Button(label="Up")
    open_btn = Gtk.Button(label="Open")
    new_folder_btn = Gtk.Button(label="New Folder")
    rename_btn = Gtk.Button(label="Rename")
    bar.pack_start(up_btn, False, False, 2)
    bar.pack_start(open_btn, False, False, 2)
    bar.pack_start(new_folder_btn, False, False, 2)
    bar.pack_start(rename_btn, False, False, 2)
    vbox.pack_start(bar, False, False, 2)

    store = Gtk.ListStore(str, str)
    tree = Gtk.TreeView(model=store)
    tree.get_accessible().set_name("Directory Listing")
    for idx, col_title in enumerate(["Name", "Type"]):
        renderer = Gtk.CellRendererText()
        col = Gtk.TreeViewColumn(col_title, renderer, text=idx)
        tree.append_column(col)

    scroll = Gtk.ScrolledWindow()
    scroll.add(tree)
    vbox.pack_start(scroll, True, True, 4)

    def refresh():
        store.clear()
        path_lbl.set_text(str(cur_dir["dir"]))
        win.set_title(f"Linger Files - {cur_dir['dir'].name}")
        for entry in sorted(
            cur_dir["dir"].iterdir(), key=lambda p: (not p.is_dir(), p.name)
        ):
            store.append([entry.name, "Folder" if entry.is_dir() else "File"])

    def selected_name():
        sel = tree.get_selection()
        model, it = sel.get_selected()
        return model[it][0] if it else None

    def prompt_text_dialog(title: str, initial: str = ""):
        dlg = Gtk.Dialog(title=title, transient_for=win, flags=0)
        dlg.add_buttons(
            Gtk.STOCK_CANCEL,
            Gtk.ResponseType.CANCEL,
            Gtk.STOCK_OK,
            Gtk.ResponseType.OK,
        )
        box = dlg.get_content_area()
        entry = Gtk.Entry()
        entry.set_text(initial)
        entry.set_activates_default(True)
        entry.get_accessible().set_name("Name Input")
        box.add(entry)
        dlg.set_default_response(Gtk.ResponseType.OK)
        dlg.show_all()
        resp = dlg.run()
        val = entry.get_text().strip()
        dlg.destroy()
        return val if resp == Gtk.ResponseType.OK and val else None

    def do_open(_w=None):
        name = selected_name()
        if not name:
            return
        nxt = (cur_dir["dir"] / name).resolve()
        if nxt.is_dir() and (nxt == root or root in nxt.parents):
            cur_dir["dir"] = nxt
            append_event(state_dir, "filemgr_open", path=str(nxt))
            refresh()

    def do_up(_w=None):
        if cur_dir["dir"] != root:
            cur_dir["dir"] = cur_dir["dir"].parent
            refresh()

    def do_new_folder(_w=None):
        name = prompt_text_dialog("Create New Folder", "NewFolder")
        if name and "/" not in name and name not in (".", ".."):
            target = cur_dir["dir"] / name
            target.mkdir(parents=False, exist_ok=True)
            append_event(state_dir, "filemgr_mkdir", path=str(target))
            refresh()

    def do_rename(_w=None):
        old = selected_name()
        if not old:
            return
        new_name = prompt_text_dialog("Rename Item", old)
        if new_name and "/" not in new_name and new_name not in (".", ".."):
            (cur_dir["dir"] / old).rename(cur_dir["dir"] / new_name)
            append_event(state_dir, "filemgr_rename", old=old, new=new_name)
            refresh()

    up_btn.connect("clicked", do_up)
    open_btn.connect("clicked", do_open)
    new_folder_btn.connect("clicked", do_new_folder)
    rename_btn.connect("clicked", do_rename)
    tree.connect("row-activated", lambda *_a: do_open())

    def on_key(_w, ev):
        ctrl = bool(ev.state & Gdk.ModifierType.CONTROL_MASK)
        shift = bool(ev.state & Gdk.ModifierType.SHIFT_MASK)
        kv = Gdk.keyval_name(ev.keyval) or ""
        if ctrl and shift and kv.lower() == "n":
            do_new_folder()
            return True
        if kv == "F2":
            do_rename()
            return True
        return False

    win.connect("key-press-event", on_key)
    refresh()
    win.show_all()
    install_stop_watcher(state_dir)
    schedule_ready({"fixture": "filemgr", "pid": os.getpid(), "titles": [win.get_title()]})
    Gtk.main()


def write_rgb_png(path_out: Path, width: int, height: int, brightness_delta: int):
    def chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        for x in range(width):
            r = max(0, min(255, int((x / width) * 120) + 40 + brightness_delta))
            g = max(0, min(255, int((y / height) * 110) + 40 + brightness_delta))
            b = max(0, min(255, 90 + brightness_delta))
            raw.extend((r, g, b))
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw)))
        + chunk(b"IEND", b"")
    )
    path_out.parent.mkdir(parents=True, exist_ok=True)
    path_out.write_bytes(png)


def run_canvas(args):
    state_dir = Path(args.state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    in_png = Path(args.in_png)
    out_png = Path(args.out_png)
    if not in_png.exists():
        write_rgb_png(in_png, 240, 160, 0)

    win = Gtk.Window(title="Linger Image Adjuster")
    win.set_default_size(460, 340)
    win.connect("destroy", Gtk.main_quit)

    vbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
    vbox.set_margin_top(12)
    vbox.set_margin_bottom(12)
    vbox.set_margin_start(12)
    vbox.set_margin_end(12)
    win.add(vbox)

    area = Gtk.DrawingArea()
    area.set_size_request(240, 160)
    slider_val = {"v": 0}

    def on_draw(_w, cr):
        delta = slider_val["v"] / 255.0
        cr.set_source_rgb(
            max(0.0, min(1.0, 0.35 + delta)),
            max(0.0, min(1.0, 0.35 + delta)),
            max(0.0, min(1.0, 0.40 + delta)),
        )
        cr.rectangle(0, 0, 240, 160)
        cr.fill()
        return False

    area.connect("draw", on_draw)
    vbox.pack_start(area, True, True, 4)

    lbl = Gtk.Label(label="Brightness / Saturation: 0%")
    vbox.pack_start(lbl, False, False, 2)

    scale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, -100, 100, 5)
    scale.set_value(0)
    scale.set_draw_value(True)
    scale.get_accessible().set_name("Brightness Slider")

    def on_change(w):
        val = int(round(w.get_value()))
        slider_val["v"] = val
        lbl.set_text(f"Brightness / Saturation: {val:+d}%")
        area.queue_draw()
        append_event(state_dir, "slider_change", value=val)

    scale.connect("value-changed", on_change)
    vbox.pack_start(scale, False, False, 4)

    export_btn = Gtk.Button(label="Export")
    status = Gtk.Label(label="Not exported")

    def on_export(_w):
        val = slider_val["v"]
        write_rgb_png(out_png, 240, 160, int(val * 1.1))
        status.set_text(f"Exported ({val:+d}%)")
        append_event(state_dir, "canvas_export", value=val, out=str(out_png))

    export_btn.connect("clicked", on_export)
    vbox.pack_start(export_btn, False, False, 4)
    vbox.pack_start(status, False, False, 2)

    win.show_all()
    install_stop_watcher(state_dir)
    schedule_ready(
        {"fixture": "canvas", "pid": os.getpid(), "titles": ["Linger Image Adjuster"]}
    )
    Gtk.main()


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)

    p1 = sub.add_parser("calc")
    p1.add_argument("state_dir")

    p2 = sub.add_parser("editor")
    p2.add_argument("state_dir")
    p2.add_argument("--file", default="")
    p2.add_argument("--save-dir", default="/tmp")

    p3 = sub.add_parser("multiwindow")
    p3.add_argument("state_dir")
    p3.add_argument("file_a")
    p3.add_argument("file_b")

    p4 = sub.add_parser("filemgr")
    p4.add_argument("state_dir")
    p4.add_argument("sandbox_dir")

    p5 = sub.add_parser("canvas")
    p5.add_argument("state_dir")
    p5.add_argument("in_png")
    p5.add_argument("out_png")

    args = parser.parse_args()
    if args.cmd == "calc":
        run_calc(args)
    elif args.cmd == "editor":
        run_editor(args)
    elif args.cmd == "multiwindow":
        run_multiwindow(args)
    elif args.cmd == "filemgr":
        run_filemgr(args)
    elif args.cmd == "canvas":
        run_canvas(args)


if __name__ == "__main__":
    main()
