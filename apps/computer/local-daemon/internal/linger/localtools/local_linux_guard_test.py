"""Unit tests for GNOME Overview and active window detection in local_linux.py."""
import importlib.util
import os
import subprocess
import unittest
from unittest import mock


def _load_local_linux():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "local_linux.py")
    spec = importlib.util.spec_from_file_location("local_linux_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


local_linux = _load_local_linux()


class _FakeVariant:
    def __init__(self, value):
        self._value = value

    def unpack(self):
        return self._value


class _FakeGio:
    class BusType:
        SESSION = "SESSION"

    class DBusCallFlags:
        NO_AUTO_START = 1

    def __init__(self, bus):
        self._bus = bus

    def bus_get_sync(self, bus_type, cancellable):
        assert bus_type == self.BusType.SESSION
        return self._bus


class _FakeGLib:
    @staticmethod
    def Variant(fmt, value):
        return (fmt, value)

    class VariantType:
        @staticmethod
        def new(sig):
            return sig


class GnomeOverviewActiveTests(unittest.TestCase):
    def test_gio_true_direct_and_nested_variant(self):
        for reply in (_FakeVariant((True,)), _FakeVariant((_FakeVariant(True),))):
            bus = mock.Mock()
            bus.call_sync.return_value = reply
            with mock.patch.object(local_linux, "Gio", _FakeGio(bus), create=True), \
                 mock.patch.object(local_linux, "GLib", _FakeGLib, create=True), \
                 mock.patch.object(local_linux.subprocess, "run") as run_mock:
                self.assertTrue(local_linux.gnome_overview_active())
                run_mock.assert_not_called()
                bus.call_sync.assert_called_once_with(
                    "org.gnome.Shell",
                    "/org/gnome/Shell",
                    "org.freedesktop.DBus.Properties",
                    "Get",
                    ("(ss)", ("org.gnome.Shell", "OverviewActive")),
                    "(v)",
                    _FakeGio.DBusCallFlags.NO_AUTO_START,
                    300,
                    None,
                )

    def test_gio_false(self):
        bus = mock.Mock()
        bus.call_sync.return_value = _FakeVariant((False,))
        with mock.patch.object(local_linux, "Gio", _FakeGio(bus), create=True), \
             mock.patch.object(local_linux, "GLib", _FakeGLib, create=True), \
             mock.patch.object(local_linux.subprocess, "run") as run_mock:
            self.assertFalse(local_linux.gnome_overview_active())
            run_mock.assert_not_called()

    def test_gio_service_unknown_or_timeout_returns_false(self):
        for exc in (RuntimeError("GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown"), TimeoutError("timed out")):
            bus = mock.Mock()
            bus.call_sync.side_effect = exc
            with mock.patch.object(local_linux, "Gio", _FakeGio(bus), create=True), \
                 mock.patch.object(local_linux, "GLib", _FakeGLib, create=True), \
                 mock.patch.object(local_linux.subprocess, "run") as run_mock:
                self.assertFalse(local_linux.gnome_overview_active())
                run_mock.assert_not_called()

    def test_missing_gio_returns_false_without_subprocesses(self):
        with mock.patch.object(local_linux, "Gio", None, create=True), \
             mock.patch.object(local_linux, "GLib", None, create=True), \
             mock.patch.object(local_linux.subprocess, "run") as run_mock:
            self.assertFalse(local_linux.gnome_overview_active())
            run_mock.assert_not_called()


class ActiveWindowTests(unittest.TestCase):
    def test_active_window_returns_empty_when_overview_active_even_if_x11_reports_window(self):
        gedit_reply = subprocess.CompletedProcess([], 0, stdout="16777348\n", stderr="")
        with mock.patch.object(local_linux, "gnome_overview_active", return_value=True), \
             mock.patch.object(local_linux.subprocess, "run", return_value=gedit_reply) as run_mock:
            self.assertEqual(local_linux.active_window(), "")
            run_mock.assert_not_called()

    def test_active_window_normalizes_x11_none_and_returns_window_when_overview_inactive(self):
        with mock.patch.object(local_linux, "gnome_overview_active", return_value=False):
            with mock.patch.object(local_linux.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout="0\n", stderr="")):
                self.assertEqual(local_linux.active_window(), "")
            with mock.patch.object(local_linux.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, stdout="", stderr="")):
                self.assertEqual(local_linux.active_window(), "")
            with mock.patch.object(local_linux.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout="16777348\n", stderr="")):
                self.assertEqual(local_linux.active_window(), "16777348")




class _FakeAtspiNamespace:
    DESKTOP_COORDS = 0
    WINDOW_COORDS = 1
    STATE_ACTIVE = 1
    STATE_ENABLED = 2
    STATE_SENSITIVE = 3
    STATE_SHOWING = 25
    STATE_FOCUSED = 12
    STATE_FOCUSABLE = 10
    STATE_SINGLE_LINE = 26
    STATE_EDITABLE = 7
    STATE_IS_DEFAULT = 8
    STATE_EXPANDABLE = 29
    STATE_HAS_POPUP = 30
    STATE_CHECKABLE = 31
    STATE_CHECKED = 4
    STATE_SELECTED = 24
    STATE_EXPANDED = 9
    STATE_BUSY = 15
    RELATION_LABELLED_BY = 4

    class Registry:
        @staticmethod
        def getDesktop(_idx):
            raise RuntimeError("AT-SPI registry unavailable")


class _FakeStateSet:
    def __init__(self, flags):
        self._flags = set(flags)

    def contains(self, flag):
        return flag in self._flags


class _FakeTextIface:
    def __init__(self, content, reported_count=None):
        self._content = content
        self.characterCount = len(content) if reported_count is None else reported_count
        self.calls = []

    def getText(self, start, end):
        self.calls.append((start, end))
        return self._content[start:] if end == -1 else self._content[start:end]


class _FakeRelation:
    def __init__(self, rel_type, targets):
        self._rel_type = rel_type
        self._targets = list(targets)

    def getRelationType(self):
        return self._rel_type

    def getNTargets(self):
        return len(self._targets)

    def getTarget(self, idx):
        return self._targets[idx]


class _FakeComponent:
    def __init__(self, rect):
        self._rect = rect

    def getExtents(self, _coord):
        from types import SimpleNamespace
        x, y, w, h = self._rect
        return SimpleNamespace(x=x, y=y, width=w, height=h)


class _FakeApp:
    def __init__(self, pid, name="Editor", bus_name=":1.77", windows=()):
        self._pid = pid
        self.name = name
        self.bus_name = bus_name
        self._windows = list(windows)
        for w in self._windows:
            w.app = self

    def get_process_id(self):
        return self._pid

    @property
    def childCount(self):
        return len(self._windows)

    def getChildAtIndex(self, idx):
        return self._windows[idx]

    def __iter__(self):
        return iter(self._windows)

    def getRoleName(self):
        return "application"


class _FakeNode:
    def __init__(self, role, name="", states=(), text_value=None, reported_count=None, relations=(), parent=None, children=(), path="/node", rect=None, attrs=()):
        self._role = role
        self.name = name
        self._states = _FakeStateSet(states)
        self._text_iface = _FakeTextIface(text_value, reported_count=reported_count) if text_value is not None else None
        self._relations = list(relations)
        self.parent = parent
        self._children = list(children)
        self.path = path
        self._rect = rect
        self._attrs = list(attrs)
        self.app = None
        for c in self._children:
            c.parent = self

    @property
    def childCount(self):
        return len(self._children)

    def getChildAtIndex(self, idx):
        return self._children[idx]

    def __iter__(self):
        return iter(self._children)

    def getRoleName(self):
        return self._role

    def getState(self):
        return self._states

    def getRelationSet(self):
        return self._relations

    def getAttributes(self):
        return list(self._attrs)

    def queryText(self):
        if self._text_iface is None:
            raise NotImplementedError
        return self._text_iface

    def queryComponent(self):
        if self._rect is None:
            raise NotImplementedError
        return _FakeComponent(self._rect)


def _invoke_semantic_ui(payload):
    """Drive production native_action('semantic-ui', ...) and capture its RPC reply."""
    import json
    captured = []
    with (
        mock.patch.object(local_linux, "missing", None),
        mock.patch.object(local_linux, "reply", side_effect=captured.append),
    ):
        ret = local_linux.native_action("semantic-ui", [json.dumps(payload)])
        assert ret is None
    assert len(captured) == 1
    return captured[0]


class ReadOnlyDisplayAndDialogTests(unittest.TestCase):
    def test_reset_native_action_succeeds_without_name_error(self):
        with (
            mock.patch.object(local_linux, "release_input") as rel_mock,
            mock.patch.object(local_linux, "clear_clipboards") as clr_mock,
            mock.patch.object(local_linux, "_close_last_launch") as close_mock,
        ):
            self.assertEqual(local_linux.native_action("reset", []), b"ok")
            rel_mock.assert_called_once()
            clr_mock.assert_called_once()
            close_mock.assert_called_once()

    def test_readonly_focusable_display_bounded_read_completeness_and_labelled_by(self):
        ns = _FakeAtspiNamespace()
        huge = "9" * 2_000_000
        disp = _FakeNode(
            "text",
            name="Calculator Display",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_FOCUSABLE),
            text_value=huge,
        )
        lbl_total = _FakeNode("label", name="Total", states=(ns.STATE_SHOWING,))
        rel_total = _FakeRelation(ns.RELATION_LABELLED_BY, [lbl_total])
        unnamed_readonly = _FakeNode(
            "text",
            name="",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_FOCUSABLE),
            text_value="17",
            relations=[rel_total],
        )
        short_read_mismatch = _FakeNode(
            "text",
            name="Partial Readout",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_FOCUSABLE),
            text_value="17",
            reported_count=5,
        )
        save_btn = _FakeNode(
            "push button",
            name="Save",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_IS_DEFAULT),
        )
        with mock.patch.dict(local_linux.__dict__, {"pyatspi": ns}):
            item_huge = local_linux.element(disp, {"path": "/disp"})
            self.assertEqual(disp._text_iface.calls, [(0, local_linux.TEXT_CAP + 1)])
            self.assertEqual(len(item_huge["value"]), local_linux.TEXT_CAP + 1)
            self.assertFalse(item_huge["value_complete"])
            self.assertNotIn("editable", item_huge)

            item_total = local_linux.element(unnamed_readonly, {"path": "/total"})
            self.assertEqual(item_total["name"], "Total")
            self.assertEqual(item_total["value"], "17")
            self.assertTrue(item_total["value_complete"])
            self.assertNotIn("editable", item_total)

            item_partial = local_linux.element(short_read_mismatch, {"path": "/partial"})
            self.assertFalse(item_partial["value_complete"])

            btn_item = local_linux.element(save_btn, {"path": "/save"})
            self.assertEqual(btn_item["states"], ["default"])

    def test_dialog_matching_strictness_missing_metadata_and_normal_window_title_suffix(self):
        ns = _FakeAtspiNamespace()
        prefs_dialog = _FakeNode("dialog", name="Preferences", states=(ns.STATE_SHOWING,), rect=(50, 50, 500, 400))
        parent_frame = _FakeNode("frame", name="Untitled - Editor", states=(ns.STATE_SHOWING,), rect=(0, 0, 1200, 800))
        untitled_geom_frame = _FakeNode("frame", name="", states=(ns.STATE_SHOWING,), rect=(200, 150, 420, 260))

        # Target dialog is "Export", AT-SPI only has "Preferences" -> refuse.
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": ns}),
            mock.patch.object(local_linux, "_window_is_dialog", return_value=True),
            mock.patch.object(local_linux, "_window_transient_for", return_value=100),
            mock.patch.object(local_linux, "_window_title", side_effect=lambda w: "Export" if str(w) == "200" else "Untitled - Editor"),
            mock.patch.object(local_linux, "_window_geometry", return_value=(300, 200, 400, 300)),
        ):
            with self.assertRaisesRegex(RuntimeError, "unavailable or ambiguous"):
                local_linux._select_atspi_frame([prefs_dialog], target_win="200", pid=77)
            with self.assertRaisesRegex(RuntimeError, "unavailable or ambiguous"):
                local_linux._select_atspi_frame([parent_frame], target_win="200", pid=77)

        # Target dialog missing BOTH title and geometry -> must fail closed and never pick unrelated "Preferences".
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": ns}),
            mock.patch.object(local_linux, "_window_is_dialog", return_value=True),
            mock.patch.object(local_linux, "_window_transient_for", return_value=0),
            mock.patch.object(local_linux, "_window_title", return_value=""),
            mock.patch.object(local_linux, "_window_geometry", return_value=None),
        ):
            with self.assertRaisesRegex(RuntimeError, "unavailable or ambiguous"):
                local_linux._select_atspi_frame([prefs_dialog], target_win="202", pid=77)
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": ns}),
            mock.patch.object(local_linux, "_window_is_dialog", return_value=False),
            mock.patch.object(local_linux, "_window_transient_for", return_value=0),
            mock.patch.object(local_linux, "_window_title", return_value=""),
            mock.patch.object(local_linux, "_window_geometry", return_value=None),
        ):
            with self.assertRaisesRegex(RuntimeError, "unavailable or ambiguous"):
                local_linux._select_atspi_frame([prefs_dialog], target_win="203", pid=77)

        # Untitled transient window whose geometry matches an untitled AT-SPI frame resolves cleanly.
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": ns}),
            mock.patch.object(local_linux, "_window_is_dialog", return_value=True),
            mock.patch.object(local_linux, "_window_transient_for", return_value=100),
            mock.patch.object(local_linux, "_window_title", side_effect=lambda w: "" if str(w) == "201" else "Untitled - Editor"),
            mock.patch.object(local_linux, "_window_geometry", side_effect=lambda w: (200, 150, 420, 260) if str(w) == "201" else (0, 0, 1200, 800)),
        ):
            picked = local_linux._select_atspi_frame([parent_frame, untitled_geom_frame], target_win="201", pid=77)
            self.assertIs(picked, untitled_geom_frame)

        # Normal non-dialog window with exact geometry match and changed title suffix (e.g. unsaved *) resolves cleanly.
        editor_frame = _FakeNode("frame", name="report.txt - Editor", states=(ns.STATE_SHOWING,), rect=(80, 90, 1100, 760))
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": ns}),
            mock.patch.object(local_linux, "_window_is_dialog", return_value=False),
            mock.patch.object(local_linux, "_window_transient_for", return_value=0),
            mock.patch.object(local_linux, "_window_title", return_value="*report.txt - Editor"),
            mock.patch.object(local_linux, "_window_geometry", return_value=(80, 90, 1100, 760)),
        ):
            self.assertIs(local_linux._select_atspi_frame([editor_frame], target_win="100", pid=77), editor_frame)

    def test_healthy_gtk_file_chooser_preserves_controls_including_disabled_buttons_and_checks_cancel_close(self):
        ns = _FakeAtspiNamespace()
        name_entry = _FakeNode(
            "text", name="Name",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_EDITABLE, ns.STATE_FOCUSED),
            text_value="", path="/entry",
        )
        refresh_btn = _FakeNode(
            "push button", name="Refresh",
            states=(ns.STATE_SHOWING,), path="/refresh", rect=(40, 40, 80, 28),
        )
        cancel_btn = _FakeNode(
            "push button", name="Cancel",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING), path="/cancel", rect=(140, 40, 80, 28),
        )
        save_btn = _FakeNode(
            "push button", name="Save",
            states=(ns.STATE_SHOWING, ns.STATE_IS_DEFAULT), path="/save", rect=(240, 40, 80, 28),
        )
        action_area = _FakeNode(
            "filler", name="",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING),
            children=[cancel_btn, save_btn], path="/action_area", attrs=["class:dialog-action-area"],
        )
        chooser_win = _FakeNode(
            "file chooser", name="Save File",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_ACTIVE),
            children=[name_entry, refresh_btn, action_area], path="/win", rect=(100, 100, 600, 400),
        )
        app = _FakeApp(77, name="Editor", windows=[chooser_win])
        for n in (name_entry, refresh_btn, action_area, cancel_btn, save_btn):
            n.app = app

        class _HealthyAtspi(_FakeAtspiNamespace):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    class _Desk(list):
                        def clearCache(self):
                            return None
                    return _Desk([app])

        # Healthy chooser with ONLY disabled buttons also keeps its AT-SPI tree rather than downgrading to X11.
        dis_name_entry = _FakeNode(
            "text", name="Name",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_EDITABLE, ns.STATE_FOCUSABLE),
            path="/name_dis", rect=(120, 130, 220, 28),
        )
        dis_save_btn = _FakeNode(
            "push button", name="Save",
            states=(ns.STATE_SHOWING, ns.STATE_IS_DEFAULT),
            path="/save_dis", rect=(460, 110, 80, 28),
        )
        disabled_only_win = _FakeNode(
            "file chooser", name="Save File",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_ACTIVE),
            children=[dis_name_entry, dis_save_btn], path="/win_dis", rect=(100, 100, 600, 400),
        )
        app_dis = _FakeApp(77, name="Editor", windows=[disabled_only_win])
        dis_name_entry.app = dis_save_btn.app = app_dis

        class _DisabledBtnAtspi(_FakeAtspiNamespace):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    class _Desk(list):
                        def clearCache(self):
                            return None
                    return _Desk([app_dis])

        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _DisabledBtnAtspi}),
            mock.patch.object(local_linux, "Gio", None, create=True),
            mock.patch.object(local_linux, "GLib", None, create=True),
            mock.patch.object(local_linux, "active_window", return_value="4194330"),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=77),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_window_is_dialog", return_value=True),
            mock.patch.object(local_linux, "_window_transient_for", return_value=0),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_window_geometry", return_value=(100, 100, 600, 400)),
            mock.patch.object(local_linux, "_proc_is_cpu_busy", return_value=False),
        ):
            st_dis = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertEqual([e["name"] for e in st_dis["elements"]], ["Name", "Save"])

        for n in (name_entry, refresh_btn, action_area, cancel_btn, save_btn):
            n.app = app
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _HealthyAtspi}),
            mock.patch.object(local_linux, "Gio", None, create=True),
            mock.patch.object(local_linux, "GLib", None, create=True),
            mock.patch.object(local_linux, "active_window", return_value="4194330"),
            mock.patch.object(local_linux, "active_pid", return_value="77"),
            mock.patch.object(local_linux, "_window_exists", return_value=True),
            mock.patch.object(local_linux, "_enumerate_x11_windows", return_value=[4194330]),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=77),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_window_is_dialog", return_value=True),
            mock.patch.object(local_linux, "_window_transient_for", return_value=0),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_window_geometry", return_value=(100, 100, 600, 400)),
            mock.patch.object(local_linux, "window_origin", return_value=(100, 100)),
            mock.patch.object(local_linux, "_proc_stat_info", return_value=("S", 10, 5000)),
            mock.patch.object(local_linux, "_proc_is_cpu_busy", return_value=False),
            mock.patch.object(local_linux, "screen_locked", return_value=False),
            mock.patch.object(local_linux, "desktop_click", return_value=None),
            mock.patch.object(local_linux.time, "sleep", return_value=None),
        ):
            state = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertEqual([e["name"] for e in state["elements"]], ["Name", "Refresh", "Cancel", "Save"])
            cancel_ref = [e["ref"] for e in state["elements"] if e["name"] == "Cancel"][0]
            # Pressing non-default AT-SPI Cancel while dialog remains open must return dialog_open!
            press_cancel = _invoke_semantic_ui({"kind": "press", "target": "atspi:active", "ref": cancel_ref})
            self.assertEqual(press_cancel["status"], "dialog_open")
            self.assertFalse(press_cancel["dialog_closed"])

    def test_focus_shift_missing_start_ticks_and_clipboard_tampering_abort_before_ctrl_v(self):
        # 1. Focus shifts during screen_locked() check immediately before ctrl+v -> must abort!
        active_holder = {"win": "17"}
        key_events = []
        clip_holder = {"bytes": b""}
        lock_calls = {"n": 0}

        def fake_key(*keys, clear_modifiers=False):
            key_events.append((active_holder["win"], keys, clear_modifiers))

        def fake_screen_locked():
            lock_calls["n"] += 1
            if lock_calls["n"] == 2:
                active_holder["win"] = "18"
            return False

        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _FakeAtspiNamespace()}),
            mock.patch.object(local_linux, "Gio", None, create=True),
            mock.patch.object(local_linux, "GLib", None, create=True),
            mock.patch.object(local_linux, "active_window", side_effect=lambda: active_holder["win"]),
            mock.patch.object(local_linux, "_window_pid", side_effect=lambda w: 77 if str(w) == "17" else 88),
            mock.patch.object(local_linux, "_xres_window_pid", side_effect=lambda w: 77 if str(w) == "17" else 88),
            mock.patch.object(local_linux, "_window_role", side_effect=lambda w: "GtkFileChooserDialog" if str(w) == "17" else ""),
            mock.patch.object(local_linux, "_window_wm_class", return_value=("editor", "Editor")),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_proc_stat_info", return_value=("S", 10, 5000)),
            mock.patch.object(local_linux, "screen_locked", side_effect=fake_screen_locked),
            mock.patch.object(local_linux, "stage_clipboard_text", side_effect=lambda v: clip_holder.__setitem__("bytes", v.encode("utf-8"))),
            mock.patch.object(local_linux, "read_clipboard_bytes", side_effect=lambda: clip_holder["bytes"]),
            mock.patch.object(local_linux, "clear_clipboards") as clear_mock,
            mock.patch.object(local_linux, "desktop_key", side_effect=fake_key),
        ):
            state = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertEqual([e["name"] for e in state["elements"]], ["Location", "Confirm", "Cancel"])
            res = _invoke_semantic_ui({
                "kind": "apply",
                "target": "atspi:active",
                "ref": state["elements"][0]["ref"],
                "value": "report.txt",
                "expected_value": "",
            })
            self.assertEqual(res["status"], "stale_before_input")
            self.assertEqual(key_events, [("17", ("End", "shift+Home"), True)])
            clear_mock.assert_called()

        # 2. Unreadable start_ticks (None) fails closed on both state and apply!
        active_holder["win"] = "17"
        key_events.clear()
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _FakeAtspiNamespace()}),
            mock.patch.object(local_linux, "Gio", None, create=True),
            mock.patch.object(local_linux, "GLib", None, create=True),
            mock.patch.object(local_linux, "active_window", return_value="17"),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=77),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_window_wm_class", return_value=("editor", "Editor")),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_proc_stat_info", return_value=None),
            mock.patch.object(local_linux, "accessibility_is_off", return_value=False),
            mock.patch.object(local_linux, "desktop_key", side_effect=fake_key),
        ):
            st_nostat = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertEqual(st_nostat["elements"], [])
            res_nostat = _invoke_semantic_ui({
                "kind": "apply",
                "target": "atspi:active",
                "ref": {"x11_chooser": "path", "window": "17", "pid": 77, "start_ticks": 5000},
                "value": "report.txt",
                "expected_value": "",
            })
            self.assertEqual(res_nostat["status"], "stale_before_input")
            self.assertEqual(key_events, [])

        # 3. Clipboard tampered after selection before ctrl+v -> aborts without sending ctrl+v!
        key_events.clear()
        tamper_after_select = {"tampered": False}

        def key_tamper(*keys, clear_modifiers=False):
            key_events.append(("17", keys, clear_modifiers))
            if keys == ("End", "shift+Home"):
                tamper_after_select["tampered"] = True

        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _FakeAtspiNamespace()}),
            mock.patch.object(local_linux, "Gio", None, create=True),
            mock.patch.object(local_linux, "GLib", None, create=True),
            mock.patch.object(local_linux, "active_window", return_value="17"),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=77),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_window_wm_class", return_value=("editor", "Editor")),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_proc_stat_info", return_value=("S", 10, 5000)),
            mock.patch.object(local_linux, "screen_locked", return_value=False),
            mock.patch.object(local_linux, "stage_clipboard_text", return_value=None),
            mock.patch.object(local_linux, "read_clipboard_bytes", side_effect=lambda: b"hijacked" if tamper_after_select["tampered"] else b"report.txt"),
            mock.patch.object(local_linux, "clear_clipboards") as clear_mock2,
            mock.patch.object(local_linux, "desktop_key", side_effect=key_tamper),
        ):
            res_clip = _invoke_semantic_ui({
                "kind": "apply",
                "target": "atspi:active",
                "ref": {"x11_chooser": "path", "window": "17", "pid": 77, "start_ticks": 5000},
                "value": "report.txt",
                "expected_value": "",
            })
            self.assertEqual(res_clip["status"], "unsupported")
            self.assertIn("Clipboard contents changed", res_clip.get("error", ""))
            self.assertEqual(key_events, [("17", ("End", "shift+Home"), True)])
            clear_mock2.assert_called()

    def test_spoofed_pid_rejected_on_healthy_and_x11_branches_and_same_title_fallback_rejected(self):
        ns = _FakeAtspiNamespace()
        entry = _FakeNode("text", name="Name", states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_EDITABLE), text_value="a.txt", path="/e")
        chooser_win = _FakeNode("file chooser", name="Save File", states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_ACTIVE), children=[entry], path="/w", rect=(100, 100, 600, 400))
        app = _FakeApp(77, name="Editor", windows=[chooser_win])
        entry.app = app

        class _HealthyAtspi(_FakeAtspiNamespace):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    class _Desk(list):
                        def clearCache(self):
                            return None
                    return _Desk([app])

        # Healthy GTK chooser branch: window 30 claims _NET_WM_PID=77, XRes reports true owner PID=88 -> rejected!
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _HealthyAtspi}),
            mock.patch.object(local_linux, "Gio", None, create=True),
            mock.patch.object(local_linux, "GLib", None, create=True),
            mock.patch.object(local_linux, "_window_exists", return_value=True),
            mock.patch.object(local_linux, "active_window", return_value="30"),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=88),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_window_wm_class", return_value=("spoof", "Spoof")),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_proc_is_cpu_busy", return_value=False),
            mock.patch.object(local_linux, "accessibility_is_off", return_value=False),
        ):
            targeted_healthy = _invoke_semantic_ui({"kind": "state", "target": "atspi:77"})
            self.assertIn("COMPUTER_WINDOW_MISMATCH", targeted_healthy.get("error", ""))
            untargeted_healthy = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertEqual(untargeted_healthy["elements"], [])

        # XRes unavailable (None): spoofed window 30 has same title "Save File" at (700, 500, 300, 200) -> MUST NOT match PID 77's window at (100, 100, 600, 400)!
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _HealthyAtspi}),
            mock.patch.object(local_linux, "Gio", None, create=True),
            mock.patch.object(local_linux, "GLib", None, create=True),
            mock.patch.object(local_linux, "_enumerate_x11_windows", return_value=[10, 30]),
            mock.patch.object(local_linux, "active_window", return_value="30"),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=None),
            mock.patch.object(local_linux, "_window_geometry", side_effect=lambda w: (700, 500, 300, 200) if str(w) == "30" else (100, 100, 600, 400)),
            mock.patch.object(local_linux, "_window_transient_for", return_value=0),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_window_wm_class", return_value=("spoof", "Spoof")),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_proc_is_cpu_busy", return_value=False),
            mock.patch.object(local_linux, "accessibility_is_off", return_value=False),
        ):
            self.assertEqual(local_linux._verified_window_pid("30"), 0)
            same_title_res = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertEqual(same_title_res["elements"], [])

    def test_unverified_readback_open_dialog_and_geometry_timeout_fail_closed(self):
        key_calls = []
        dialog_open_holder = {"open": True}
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _FakeAtspiNamespace()}),
            mock.patch.object(local_linux, "Gio", None, create=True),
            mock.patch.object(local_linux, "GLib", None, create=True),
            mock.patch.object(local_linux, "active_window", side_effect=lambda: "4194330" if dialog_open_holder["open"] else "4194307"),
            mock.patch.object(local_linux, "_window_exists", side_effect=lambda w: dialog_open_holder["open"] if str(w) == "4194330" else True),
            mock.patch.object(local_linux, "_enumerate_x11_windows", side_effect=lambda: [4194307, 4194330] if dialog_open_holder["open"] else [4194307]),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=77),
            mock.patch.object(local_linux, "_window_role", side_effect=lambda w: "GtkFileChooserDialog" if str(w) == "4194330" else ""),
            mock.patch.object(local_linux, "_window_wm_class", return_value=("editor", "Editor")),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_proc_stat_info", return_value=("S", 15, 9000)),
            mock.patch.object(local_linux, "screen_locked", return_value=False),
            mock.patch.object(local_linux, "stage_clipboard_text", return_value=None),
            mock.patch.object(local_linux, "read_clipboard_bytes", return_value=b"/tmp/report.txt"),
            mock.patch.object(local_linux, "desktop_key", side_effect=lambda *k, clear_modifiers=False: key_calls.append((k, clear_modifiers))),
            mock.patch.object(local_linux.time, "sleep", return_value=None),
        ):
            state = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertNotIn("value", state["elements"][0])

            applied = _invoke_semantic_ui({
                "kind": "apply",
                "target": "atspi:active",
                "ref": state["elements"][0]["ref"],
                "value": "/tmp/report.txt",
                "expected_value": "",
            })
            self.assertEqual(applied["status"], "confirmed")
            self.assertIs(applied.get("readback_verified"), False)

            state_after = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertNotIn("value", state_after["elements"][0])

            still_open = _invoke_semantic_ui({
                "kind": "press",
                "target": "atspi:active",
                "ref": state_after["elements"][1]["ref"],
            })
            self.assertEqual(still_open["status"], "dialog_open")
            self.assertFalse(still_open["dialog_closed"])

            # Geometry timeout in _window_exists must be treated as still open, never closed!
            import subprocess as sp
            with mock.patch.object(local_linux, "_window_exists", side_effect=sp.TimeoutExpired(cmd="xdotool", timeout=5)):
                timeout_open = _invoke_semantic_ui({
                    "kind": "press",
                    "target": "atspi:active",
                    "ref": state_after["elements"][2]["ref"],
                })
                self.assertEqual(timeout_open["status"], "dialog_open")
                self.assertFalse(timeout_open["dialog_closed"])

            def close_on_return(*keys, clear_modifiers=False):
                key_calls.append((keys, clear_modifiers))
                if keys == ("Return",):
                    dialog_open_holder["open"] = False

            with mock.patch.object(local_linux, "desktop_key", side_effect=close_on_return):
                closed_res = _invoke_semantic_ui({
                    "kind": "press",
                    "target": "atspi:active",
                    "ref": state_after["elements"][1]["ref"],
                })
                self.assertEqual(closed_res["status"], "confirmed")
                self.assertTrue(closed_res["dialog_closed"])

            dialog_open_holder["open"] = True
            with (
                mock.patch.object(local_linux, "_proc_is_cpu_busy", return_value=True),
                mock.patch.object(local_linux, "read_clipboard_bytes", return_value=b"/tmp/busy.txt"),
                mock.patch.object(local_linux, "_gio_find_gtk_chooser_entry") as gio_find_mock,
            ):
                st_busy = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
                ap_busy = _invoke_semantic_ui({
                    "kind": "apply",
                    "target": "atspi:active",
                    "ref": st_busy["elements"][0]["ref"],
                    "value": "/tmp/busy.txt",
                    "expected_value": "",
                })
                self.assertEqual(ap_busy["status"], "confirmed")
                self.assertIs(ap_busy.get("readback_verified"), False)
                gio_find_mock.assert_not_called()

    def test_dbus_peer_ping_shared_deadline_and_cancellable_slow_close(self):
        ping_count = {"n": 0}
        fake_clock = {"t": 100.0}

        class _SlowConnGio:
            class BusType:
                SESSION = "SESSION"
            class DBusCallFlags:
                NONE = 0
                NO_AUTO_START = 1
            class DBusConnectionFlags:
                AUTHENTICATION_CLIENT = 1
                MESSAGE_BUS_CONNECTION = 2
            class Cancellable:
                def __init__(self):
                    self._cancelled = False
                    self._on_cancel = []
                @classmethod
                def new(cls):
                    return cls()
                def cancel(self):
                    self._cancelled = True
                    for cb in list(self._on_cancel):
                        cb()
                def is_cancelled(self):
                    return self._cancelled
            @staticmethod
            def bus_get_sync(_bt, _canc):
                b = mock.Mock()
                b.call_sync.return_value = _FakeVariant(("unix:path=/tmp/a11y",))
                return b
            class DBusConnection:
                @staticmethod
                def new_for_address_sync(_addr, _flags, _obs, _canc):
                    fake_clock["t"] += 2.0
                    c = mock.Mock()
                    def on_call(_dest, _path, iface, method, *_rest):
                        if iface == "org.freedesktop.DBus.Peer" and method == "Ping":
                            ping_count["n"] += 1
                        return _FakeVariant(([],))
                    c.call_sync.side_effect = on_call
                    return c

        with (
            mock.patch.object(local_linux, "Gio", _SlowConnGio, create=True),
            mock.patch.object(local_linux, "GLib", _FakeGLib, create=True),
            mock.patch.object(local_linux.time, "monotonic", side_effect=lambda: fake_clock["t"]),
        ):
            res = local_linux._dbus_peer_ping_pid(77, timeout_ms=250)
            self.assertIsNone(res)
            self.assertEqual(ping_count["n"], 0)

        # Slow close_sync(canc) must receive the active Gio.Cancellable BEFORE the timer is cancelled!
        import threading, time as real_time
        close_args = []

        class _SlowCloseConn:
            def close_sync(self, canc):
                close_args.append(canc)
                ev = threading.Event()
                if canc is not None:
                    canc._on_cancel.append(ev.set)
                ev.wait(timeout=0.5)

        canc_obj = _SlowConnGio.Cancellable.new()
        tmr = threading.Timer(0.06, canc_obj.cancel)
        tmr.daemon = True
        t0 = real_time.monotonic()
        tmr.start()
        local_linux._close_a11y_dbus_connection(_SlowCloseConn(), canc_obj, tmr)
        elapsed_ms = (real_time.monotonic() - t0) * 1000.0
        self.assertEqual(close_args, [canc_obj])
        self.assertTrue(canc_obj.is_cancelled())
        self.assertLess(elapsed_ms, 220.0)

    def test_real_gio_chooser_entry_finder_excludes_labelled_search_box_and_rejects_ambiguity(self):
        # Exercises the real _gio_find_gtk_chooser_entry when BOTH search box and filename entry carry RELATION_LABELLED_BY!
        ed_show = (1 << 7) | (1 << 25)
        foc_bit = 1 << 12
        fields = {
            "/search": {"text": "", "focused": True},
            "/name": {"text": "draft.txt", "focused": False},
        }
        focused_path = {"cur": "/search"}
        search_has_icon = {"yes": True}

        class _FakeConn:
            def close_sync(self, _canc):
                return None

        class _FakeGio:
            class DBusCallFlags:
                NONE = 0

        def fake_dbus_call(_conn, _canc, _dl, _bus, path, iface, method, params=None, sig=None, flags=0):
            if path == "/root" and method == "GetChildren":
                return [(":1.77", "/dlg")]
            if path == "/dlg" and method == "GetRoleName":
                return "file chooser"
            if path == "/dlg" and method == "GetChildren":
                return [(":1.77", "/search"), (":1.77", "/name")]
            if path in ("/search", "/name"):
                if method == "GetRoleName":
                    return "text"
                if method == "GetState":
                    bits = ed_show | (foc_bit if fields[path]["focused"] else 0)
                    return [bits, 0]
                if method == "GetAttributes":
                    return {}
                if method == "GetChildren":
                    return [(":1.77", "/search_icon")] if (path == "/search" and search_has_icon["yes"]) else []
                if method == "GetRelationSet":
                    return [(2, [(":1.77", path + "_lbl")])]
                if iface == "org.a11y.atspi.Component" and method == "GrabFocus":
                    for k in fields:
                        fields[k]["focused"] = (k == path)
                    focused_path["cur"] = path
                    return True
                if iface == "org.freedesktop.DBus.Properties" and method == "Get":
                    return _FakeVariant(len(fields[path]["text"]))
                if iface == "org.a11y.atspi.Text" and method == "GetText":
                    return fields[path]["text"]
            if path == "/search_icon" and method == "GetRoleName":
                return "icon"
            return []

        def fake_key(*keys, clear_modifiers=False):
            if keys == ("ctrl+v",):
                fields[focused_path["cur"]]["text"] = "report.txt"

        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _FakeAtspiNamespace()}),
            mock.patch.object(local_linux, "Gio", _FakeGio, create=True),
            mock.patch.object(local_linux, "GLib", _FakeGLib, create=True),
            mock.patch.object(local_linux, "_open_a11y_dbus_connection", side_effect=lambda _dl: (_FakeConn(), None, None)),
            mock.patch.object(local_linux, "_find_pid_a11y_buses", return_value=([(":1.77", "/root")], True)),
            mock.patch.object(local_linux, "_dbus_call", side_effect=fake_dbus_call),
            mock.patch.object(local_linux, "active_window", return_value="4194330"),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=77),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_window_wm_class", return_value=("editor", "Editor")),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_proc_stat_info", return_value=("S", 10, 5000)),
            mock.patch.object(local_linux, "_proc_is_cpu_busy", return_value=False),
            mock.patch.object(local_linux, "screen_locked", return_value=False),
            mock.patch.object(local_linux, "stage_clipboard_text", return_value=None),
            mock.patch.object(local_linux, "read_clipboard_bytes", return_value=b"report.txt"),
            mock.patch.object(local_linux, "clear_clipboards", return_value=None),
            mock.patch.object(local_linux, "desktop_key", side_effect=fake_key),
            mock.patch.object(local_linux.time, "sleep", return_value=None),
        ):
            state = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertEqual(state["elements"][0]["value"], "draft.txt")

            applied = _invoke_semantic_ui({
                "kind": "apply",
                "target": "atspi:active",
                "ref": state["elements"][0]["ref"],
                "value": "report.txt",
                "expected_value": "draft.txt",
            })
            self.assertEqual(applied, {"status": "confirmed", "readback_verified": True})
            self.assertEqual(fields["/name"]["text"], "report.txt")
            self.assertEqual(fields["/search"]["text"], "")

            # If two indistinguishable labelled editable entries exist with zero search markers, refuse before input!
            fields["/name"] = {"text": "draft.txt", "focused": False}
            fields["/search"] = {"text": "", "focused": True}
            focused_path["cur"] = "/search"
            search_has_icon["yes"] = False
            ambig_state = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertNotIn("value", ambig_state["elements"][0])
            ambig_apply = _invoke_semantic_ui({
                "kind": "apply",
                "target": "atspi:active",
                "ref": ambig_state["elements"][0]["ref"],
                "value": "report.txt",
                "expected_value": "",
            })
            self.assertEqual(ambig_apply["status"], "unsupported")
            self.assertEqual(fields["/name"]["text"], "draft.txt")
            self.assertEqual(fields["/search"]["text"], "")

    def test_oversized_chooser_catches_17th_child_and_skips_cold_pyatspi_cache(self):
        calls = []
        get_desktop_calls = {"n": 0}

        class _CountingAtspi(_FakeAtspiNamespace):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    get_desktop_calls["n"] += 1
                    raise AssertionError("pyatspi.Registry.getDesktop must not run on oversized chooser fallback")

        class _FakeConn:
            def close_sync(self, _c):
                return None

        class _FakeGio:
            class DBusCallFlags:
                NONE = 0

        children_17 = [(":1.9", f"/panel_{i}") for i in range(16)] + [(":1.9", "/tbl_17")]

        def fake_dbus_call(_conn, _canc, _dl, _bus, path, iface, method, params=None, sig=None, flags=0):
            calls.append((path, iface, method))
            self.assertNotEqual((iface, method), ("org.a11y.atspi.Cache", "GetItems"))
            if path == "/root" and method == "GetChildren":
                return [(":1.9", "/dlg")]
            if path == "/dlg" and method == "GetRoleName":
                return "file chooser"
            if path == "/dlg" and method == "GetChildren":
                return children_17
            if path.startswith("/panel_"):
                return "panel" if method == "GetRoleName" else []
            if path == "/tbl_17" and method == "GetRoleName":
                return "table"
            if path == "/tbl_17" and iface == "org.freedesktop.DBus.Properties" and method == "Get":
                return _FakeVariant(current_count["n"])
            return []

        current_count = {"n": 12}
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _CountingAtspi}),
            mock.patch.object(local_linux, "Gio", _FakeGio, create=True),
            mock.patch.object(local_linux, "GLib", _FakeGLib, create=True),
            mock.patch.object(local_linux, "_open_a11y_dbus_connection", side_effect=lambda _dl: (_FakeConn(), None, None)),
            mock.patch.object(local_linux, "_find_pid_a11y_buses", return_value=([(":1.9", "/root")], True)),
            mock.patch.object(local_linux, "_dbus_call", side_effect=fake_dbus_call),
            mock.patch.object(local_linux, "_dbus_peer_ping_pid", return_value=True),
            mock.patch.object(local_linux, "_proc_is_cpu_busy", return_value=False),
            mock.patch.object(local_linux, "active_window", return_value="4194330"),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=77),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_window_wm_class", return_value=("editor", "Editor")),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_proc_stat_info", return_value=("S", 10, 5000)),
        ):
            self.assertFalse(local_linux._atspi_cache_oversized(77, max_items=2000))
            current_count["n"] = 10438
            self.assertTrue(local_linux._atspi_cache_oversized(77, max_items=2000))
            # Production semantic-ui state read on oversized chooser must NOT invoke pyatspi.Registry.getDesktop!
            st = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            self.assertEqual([e["name"] for e in st["elements"]], ["Location", "Confirm", "Cancel"])
            self.assertEqual(get_desktop_calls["n"], 0)

    def test_gtk_file_chooser_non_closing_push_buttons_confirm_immediately_without_settle(self):
        ns = _FakeAtspiNamespace()
        create_folder_btn = _FakeNode(
            "push button", name="Create Folder",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING),
            path="/create_folder", rect=(120, 130, 32, 28),
        )
        toolbar = _FakeNode(
            "tool bar", name="",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING),
            children=[create_folder_btn], path="/toolbar",
        )
        crumb_btn = _FakeNode(
            "push button", name="Documents",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING),
            path="/crumb", rect=(170, 130, 80, 28),
        )
        pathbar = _FakeNode(
            "panel", name="",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING),
            children=[crumb_btn], path="/pathbar", attrs=["class:GtkPathBar"],
        )
        menu_btn = _FakeNode(
            "push button", name="Options",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_HAS_POPUP),
            path="/options", rect=(260, 110, 32, 28),
        )
        cancel_btn = _FakeNode(
            "push button", name="Cancel",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING),
            path="/cancel", rect=(320, 110, 80, 28),
        )
        save_btn = _FakeNode(
            "push button", name="Save",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_IS_DEFAULT),
            path="/save", rect=(420, 110, 80, 28),
        )
        header_bar = _FakeNode(
            "header bar", name="",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING),
            children=[menu_btn, cancel_btn, save_btn], path="/header",
        )
        chooser_win = _FakeNode(
            "file chooser", name="Save File",
            states=(ns.STATE_ENABLED, ns.STATE_SENSITIVE, ns.STATE_SHOWING, ns.STATE_ACTIVE),
            children=[header_bar, toolbar, pathbar], path="/win", rect=(100, 100, 600, 400),
        )
        app = _FakeApp(77, name="Editor", windows=[chooser_win])
        for n in (create_folder_btn, toolbar, crumb_btn, pathbar, menu_btn, cancel_btn, save_btn, header_bar):
            n.app = app

        class _ChooserAtspi(_FakeAtspiNamespace):
            class Registry:
                @staticmethod
                def getDesktop(_idx):
                    class _Desk(list):
                        def clearCache(self):
                            return None
                    return _Desk([app])

        settle_calls = []
        with (
            mock.patch.dict(local_linux.__dict__, {"pyatspi": _ChooserAtspi}),
            mock.patch.object(local_linux, "Gio", None, create=True),
            mock.patch.object(local_linux, "GLib", None, create=True),
            mock.patch.object(local_linux, "active_window", return_value="4194330"),
            mock.patch.object(local_linux, "active_pid", return_value="77"),
            mock.patch.object(local_linux, "_window_pid", return_value=77),
            mock.patch.object(local_linux, "_xres_window_pid", return_value=77),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_window_wm_class", return_value=("editor", "Editor")),
            mock.patch.object(local_linux, "_window_title", return_value="Save File"),
            mock.patch.object(local_linux, "_window_geometry", return_value=(100, 100, 600, 400)),
            mock.patch.object(local_linux, "window_origin", return_value=(100, 100)),
            mock.patch.object(local_linux, "_proc_stat_info", return_value=("S", 10, 5000)),
            mock.patch.object(local_linux, "_proc_is_cpu_busy", return_value=False),
            mock.patch.object(local_linux, "screen_locked", return_value=False),
            mock.patch.object(local_linux, "desktop_click", return_value=None),
            mock.patch.object(local_linux, "_await_file_chooser_settle", side_effect=lambda *a, **kw: (settle_calls.append((a, kw)), True)[1]),
        ):
            self.assertFalse(local_linux._is_gtk_file_chooser_response_button(create_folder_btn))
            self.assertFalse(local_linux._is_gtk_file_chooser_response_button(crumb_btn))
            self.assertFalse(local_linux._is_gtk_file_chooser_response_button(menu_btn))
            self.assertTrue(local_linux._is_gtk_file_chooser_response_button(cancel_btn))
            self.assertTrue(local_linux._is_gtk_file_chooser_response_button(save_btn))
            state = _invoke_semantic_ui({"kind": "state", "target": "atspi:active"})
            refs = {e["name"]: e["ref"] for e in state["elements"]}
            for btn_name in ("Create Folder", "Documents", "Options"):
                res = _invoke_semantic_ui({"kind": "press", "target": "atspi:active", "ref": refs[btn_name]})
                self.assertEqual(res, {"status": "confirmed"}, f"{btn_name} should confirm immediately")
            self.assertEqual(len(settle_calls), 0)

            save_res = _invoke_semantic_ui({"kind": "press", "target": "atspi:active", "ref": refs["Save"]})
            self.assertEqual(save_res, {"status": "confirmed", "dialog_closed": True})
            self.assertEqual(len(settle_calls), 1)

    def test_x11_file_chooser_action_resolves_verified_pid_when_net_wm_pid_absent(self):
        captured = {}

        def fake_handle(req, awin, pid):
            captured["req"] = req
            captured["active_win"] = awin
            captured["pid"] = pid
            return {"status": "confirmed", "dialog_closed": True}

        ref = {"x11_chooser": "confirm", "window": "4194330", "pid": 88, "start_ticks": 5000}
        with (
            mock.patch.object(local_linux, "active_window", return_value="4194330"),
            mock.patch.object(local_linux, "_window_pid", return_value=0),
            mock.patch.object(local_linux, "_verified_window_pid", return_value=88),
            mock.patch.object(local_linux, "_window_role", return_value="GtkFileChooserDialog"),
            mock.patch.object(local_linux, "_handle_x11_file_chooser_action", side_effect=fake_handle),
        ):
            res = _invoke_semantic_ui({"kind": "press", "target": "atspi:active", "ref": ref})
        self.assertEqual(res, {"status": "confirmed", "dialog_closed": True})
        self.assertEqual(captured["active_win"], "4194330")
        self.assertEqual(captured["pid"], 88)


if __name__ == "__main__":
    unittest.main()
