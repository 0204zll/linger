"""Linux GTK3 native desktop fixture matching panel.swift and win_fixture.ps1."""

import ctypes as ct
import ctypes.util
import json
import os
import time

from fixture import CASES, announce, dataset


def run(task, out, stop, code_override=None, on_ready=None):
    gtk = ct.CDLL(ctypes.util.find_library("gtk-3") or "libgtk-3.so.0")
    gobj = ct.CDLL(ctypes.util.find_library("gobject-2.0") or "libgobject-2.0.so.0")
    glib = ct.CDLL(ctypes.util.find_library("glib-2.0") or "libglib-2.0.so.0")
    p = ct.c_void_p
    s = ct.c_char_p
    i = ct.c_int
    u = ct.c_uint

    def fn(lib, name, result, *args):
        func = getattr(lib, name)
        func.restype = result
        func.argtypes = args
        return func

    fn(glib, "g_set_prgname", None, s)(b"Linger UI Benchmark")
    fn(glib, "g_set_application_name", None, s)(b"Linger UI Benchmark")
    if not fn(gtk, "gtk_init_check", i, p, p)(None, None):
        raise RuntimeError("No native display")

    window = fn(gtk, "gtk_window_new", p, i)(0)
    title = CASES[task]["target"]
    fn(gtk, "gtk_window_set_title", None, p, s)(window, title.encode())
    fn(gtk, "gtk_window_set_default_size", None, p, i, i)(window, 390, 170)

    box = fn(gtk, "gtk_box_new", p, i, i)
    col = box(1, 12)
    row = box(0, 6)
    fn(gtk, "gtk_container_add", None, p, p)(window, col)
    pack = fn(gtk, "gtk_box_pack_start", None, p, p, i, i, u)
    label = fn(gtk, "gtk_label_new", p, s)(b"")
    pack(col, label, 1, 1, 8)
    pack(col, row, 1, 1, 6)

    set_label = fn(gtk, "gtk_label_set_text", None, p, s)
    button = fn(gtk, "gtk_button_new_with_label", p, s)
    connect = fn(gobj, "g_signal_connect_data", ct.c_ulong, p, s, p, p, p, i)

    code = code_override if code_override is not None else dataset(task)[0]
    choices = ["Amber", "Blue", "Green"]
    stage = 0
    buttons = {}

    def log(event, **fields):
        with (out / "fixture-events.jsonl").open("a", encoding="utf-8") as handle:
            print(json.dumps(dict(ns=time.time_ns(), event=event, **fields)), file=handle, flush=True)

    def expected():
        return choices[(sum(map(ord, code)) + stage * 2) % 3]

    def render():
        if task != "long-desk":
            text = "Reference: " + code
        elif stage < 5:
            text = "Stage %d. Choose %s" % (stage + 1, expected())
        else:
            text = "Complete " + code
        set_label(label, text.encode())

    @ct.CFUNCTYPE(None, p, p)
    def click(widget, _):
        nonlocal stage
        if task != "long-desk":
            log("confirm")
            return
        name = buttons[widget]
        correct = stage < 5 and name == expected()
        log("click", stage=stage + 1, choice=name, correct=correct)
        if correct:
            stage += 1
            render()

    for name in choices if task == "long-desk" else ["Confirm"]:
        btn = button(name.encode())
        buttons[btn] = name
        connect(btn, b"clicked", click, None, None, 0)
        pack(row, btn, 1, 1, 6)

    render()
    fn(gtk, "gtk_widget_show_all", None, p)(window)
    main_iteration = fn(gtk, "gtk_main_iteration_do", i, i)
    events_pending = fn(gtk, "gtk_events_pending", i)
    while events_pending():
        main_iteration(0)

    window_id = None
    try:
        gdk = ct.CDLL(ctypes.util.find_library("gdk-3") or "libgdk-3.so.0")
        gdk_win = fn(gtk, "gtk_widget_get_window", p, p)(window)
        if gdk_win:
            xid = int(fn(gdk, "gdk_x11_window_get_xid", ct.c_ulong, p)(gdk_win))
            if xid > 0:
                window_id = xid
    except Exception:
        window_id = None

    shown_fields = dict(title=title)
    ready_fields = dict(ready=True, pid=os.getpid(), title=title, app="Linger UI Benchmark")
    if window_id is not None:
        shown_fields["window_id"] = window_id
        ready_fields["window_id"] = window_id
    log("shown", **shown_fields)
    announce(out, ready_fields, task)
    if on_ready is not None:
        on_ready()

    while not stop.is_set():
        while events_pending():
            main_iteration(0)
        stop.wait(0.01)
