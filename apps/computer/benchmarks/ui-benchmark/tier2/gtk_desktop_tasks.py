"""Self-contained Linux GTK3 desktop fixtures for Tier 2 (suite3os)."""

import ctypes as ct
import ctypes.util
import json
import os
from pathlib import Path
import time


def _load_gtk():
    gtk = ct.CDLL(ctypes.util.find_library("gtk-3") or "libgtk-3.so.0")
    gobj = ct.CDLL(ctypes.util.find_library("gobject-2.0") or "libgobject-2.0.so.0")
    glib = ct.CDLL(ctypes.util.find_library("glib-2.0") or "libglib-2.0.so.0")

    def fn(lib, name, result, *args):
        func = getattr(lib, name)
        func.restype = result
        func.argtypes = args
        return func

    return gtk, gobj, glib, fn


def _append_event(journal_path, event, **fields):
    with Path(journal_path).open("a", encoding="utf-8") as handle:
        print(json.dumps(dict(ns=time.time_ns(), event=event, **fields)), file=handle, flush=True)


def run_editor_form(out_dir, output_file, title, prompt_text, expected_text, stop, on_ready=None):
    """Show a GTK3 window with a prompt label, text entry, and Save button."""
    gtk, gobj, glib, fn = _load_gtk()
    p, s, i, u = ct.c_void_p, ct.c_char_p, ct.c_int, ct.c_uint

    fn(glib, "g_set_prgname", None, s)(b"Linger Suite3OS Fixture")
    fn(glib, "g_set_application_name", None, s)(b"Linger Suite3OS Fixture")
    if not fn(gtk, "gtk_init_check", i, p, p)(None, None):
        raise RuntimeError("No X11/GTK display available")

    window = fn(gtk, "gtk_window_new", p, i)(0)
    fn(gtk, "gtk_window_set_title", None, p, s)(window, title.encode("utf-8"))
    fn(gtk, "gtk_window_set_default_size", None, p, i, i)(window, 460, 200)

    col = fn(gtk, "gtk_box_new", p, i, i)(1, 10)
    fn(gtk, "gtk_container_add", None, p, p)(window, col)
    pack = fn(gtk, "gtk_box_pack_start", None, p, p, i, i, u)

    label = fn(gtk, "gtk_label_new", p, s)(prompt_text.encode("utf-8"))
    entry = fn(gtk, "gtk_entry_new", p)()
    save_btn = fn(gtk, "gtk_button_new_with_label", p, s)(b"Save")
    status = fn(gtk, "gtk_label_new", p, s)(b"Ready")
    pack(col, label, 0, 1, 6)
    pack(col, entry, 0, 1, 6)
    pack(col, save_btn, 0, 1, 6)
    pack(col, status, 0, 1, 6)

    get_text = fn(gtk, "gtk_entry_get_text", s, p)
    set_label = fn(gtk, "gtk_label_set_text", None, p, s)
    connect = fn(gobj, "g_signal_connect_data", ct.c_ulong, p, s, p, p, p, i)
    journal = Path(out_dir) / "fixture-events.jsonl"

    @ct.CFUNCTYPE(None, p, p)
    def on_save(_widget, _data):
        raw = get_text(entry)
        text = raw.decode("utf-8") if raw else ""
        Path(output_file).parent.mkdir(parents=True, exist_ok=True)
        Path(output_file).write_text(text + "\n", encoding="utf-8")
        matched = text.strip() == expected_text.strip()
        _append_event(journal, "save", text=text, matched=matched)
        set_label(status, b"Saved" if matched else b"Saved (mismatch)")

    connect(save_btn, b"clicked", on_save, None, None, 0)
    fn(gtk, "gtk_widget_show_all", None, p)(window)
    _append_event(journal, "shown", title=title, pid=os.getpid())
    if on_ready is not None:
        on_ready()

    main_iteration = fn(gtk, "gtk_main_iteration_do", i, i)
    events_pending = fn(gtk, "gtk_events_pending", i)
    while not stop.is_set():
        while events_pending():
            main_iteration(0)
        stop.wait(0.01)


def run_two_window_transfer(out_dir, source_title, target_title, token_text, completion_code, output_file, stop, on_ready=None):
    """Show two GTK3 windows (source read-only + target form) for window-switch / clipboard tasks."""
    gtk, gobj, glib, fn = _load_gtk()
    p, s, i, u = ct.c_void_p, ct.c_char_p, ct.c_int, ct.c_uint

    fn(glib, "g_set_prgname", None, s)(b"Linger Suite3OS Fixture")
    fn(glib, "g_set_application_name", None, s)(b"Linger Suite3OS Fixture")
    if not fn(gtk, "gtk_init_check", i, p, p)(None, None):
        raise RuntimeError("No X11/GTK display available")

    pack = fn(gtk, "gtk_box_pack_start", None, p, p, i, i, u)
    connect = fn(gobj, "g_signal_connect_data", ct.c_ulong, p, s, p, p, p, i)
    get_text = fn(gtk, "gtk_entry_get_text", s, p)
    set_label = fn(gtk, "gtk_label_set_text", None, p, s)
    journal = Path(out_dir) / "fixture-events.jsonl"

    src_win = fn(gtk, "gtk_window_new", p, i)(0)
    fn(gtk, "gtk_window_set_title", None, p, s)(src_win, source_title.encode("utf-8"))
    fn(gtk, "gtk_window_set_default_size", None, p, i, i)(src_win, 360, 140)
    fn(gtk, "gtk_window_move", None, p, i, i)(src_win, 40, 60)
    src_box = fn(gtk, "gtk_box_new", p, i, i)(1, 8)
    fn(gtk, "gtk_container_add", None, p, p)(src_win, src_box)
    src_label = fn(gtk, "gtk_label_new", p, s)(f"Token: {token_text}".encode("utf-8"))
    pack(src_box, src_label, 1, 1, 8)

    dst_win = fn(gtk, "gtk_window_new", p, i)(0)
    fn(gtk, "gtk_window_set_title", None, p, s)(dst_win, target_title.encode("utf-8"))
    fn(gtk, "gtk_window_set_default_size", None, p, i, i)(dst_win, 400, 180)
    fn(gtk, "gtk_window_move", None, p, i, i)(dst_win, 440, 60)
    dst_box = fn(gtk, "gtk_box_new", p, i, i)(1, 8)
    fn(gtk, "gtk_container_add", None, p, p)(dst_win, dst_box)
    dst_label = fn(gtk, "gtk_label_new", p, s)(b"Enter token from source window and click Confirm:")
    dst_entry = fn(gtk, "gtk_entry_new", p)()
    dst_btn = fn(gtk, "gtk_button_new_with_label", p, s)(b"Confirm")
    dst_status = fn(gtk, "gtk_label_new", p, s)(b"Waiting")
    pack(dst_box, dst_label, 0, 1, 6)
    pack(dst_box, dst_entry, 0, 1, 6)
    pack(dst_box, dst_btn, 0, 1, 6)
    pack(dst_box, dst_status, 0, 1, 6)

    @ct.CFUNCTYPE(None, p, p)
    def on_confirm(_widget, _data):
        raw = get_text(dst_entry)
        text = raw.decode("utf-8") if raw else ""
        matched = text.strip() == token_text.strip()
        _append_event(journal, "confirm", text=text, matched=matched)
        if output_file:
            Path(output_file).parent.mkdir(parents=True, exist_ok=True)
            Path(output_file).write_text(text + "\n", encoding="utf-8")
        if matched:
            set_label(dst_status, f"Complete {completion_code}".encode("utf-8"))
        else:
            set_label(dst_status, b"Mismatch")

    connect(dst_btn, b"clicked", on_confirm, None, None, 0)
    fn(gtk, "gtk_widget_show_all", None, p)(src_win)
    fn(gtk, "gtk_widget_show_all", None, p)(dst_win)
    _append_event(journal, "shown", title=source_title, pid=os.getpid())
    _append_event(journal, "shown", title=target_title, pid=os.getpid())
    if on_ready is not None:
        on_ready()

    main_iteration = fn(gtk, "gtk_main_iteration_do", i, i)
    events_pending = fn(gtk, "gtk_events_pending", i)
    while not stop.is_set():
        while events_pending():
            main_iteration(0)
        stop.wait(0.01)
