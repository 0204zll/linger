"""Bundled native X11 driver. Runs as the signed-in user, never via Control API.

It reads windows through AT-SPI and sends input through xdotool. No model code
or selectors are accepted. Native setTextContents is deliberately excluded: its
undo behavior differs from a user replacement in the pinned Mousepad capability
probe. The Computer owns this process and its selection children as one process
group. User apps are launched through the user's systemd manager and survive a
tool session ending.
"""
import base64
import ctypes
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from urllib.parse import urlsplit, unquote

# Answers go to a private copy of stdout; fd 1 becomes stderr, so a child
# such as xdotool never writes a line the daemon would take as an answer.
protocol = sys.stdout


outcome = "unsupported"
stage = threading.Lock()
request_number = 0
finished = False


def screen_locked():
    # Input sent to a locked screen reaches the lock dialog, such as its
    # password field, never the Agent's window. Each desktop names its own
    # screen saver service; a desktop without one reads as unlocked.
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    except Exception:
        return False
    for service in ("org.gnome.ScreenSaver", "org.freedesktop.ScreenSaver", "org.cinnamon.ScreenSaver", "org.xfce.ScreenSaver"):
        try:
            active = bus.call_sync(service, "/" + service.replace(".", "/"), service, "GetActive", None, GLib.VariantType.new("(b)"), Gio.DBusCallFlags.NO_AUTO_START, 1000, None)
        except Exception:
            continue
        if active.unpack()[0]:
            return True
    return False


def begin_input():
    # From here on a failure leaves the input outcome unknown.
    global outcome
    if screen_locked():
        raise RuntimeError(SCREEN_LOCKED_MSG)
    with stage:
        outcome = "unknown"


def watchdog(number):
    # A hung accessibility bus blocks inside a D-Bus call. Report the current
    # stage before the daemon kills this process, which would read as an
    # unknown outcome even when no input was sent. Holding the lock until exit
    # keeps a later input from starting.
    stage.acquire()
    # The request may have been answered while this timer waited.
    if finished or number != request_number:
        stage.release()
        return
    reply({"status": outcome, "error": "The accessibility bus did not answer in time", "restart": True})
    exit_driver()


NODE_CAP, DEPTH_CAP = 1500, 30
LARGE_CONTAINER_ROLES = frozenset(("table", "tree table", "tree", "list"))
LARGE_CONTAINER_CHILD_CAP = 20
TOP_WINDOW_ROLES = ("frame", "dialog", "file chooser", "alert")
ATSPI_TIMEOUT_MS = 1200
ATSPI_STARTUP_TIMEOUT_MS = 3000
TREE_WALK_BUDGET_SECONDS = 4.0
GTK_FILE_CHOOSER_ROLE = "GtkFileChooserDialog"
_DBUS_PROPS = "org.freedesktop.DBus.Properties"
_ATSPI_ACC = "org.a11y.atspi.Accessible"
_ATSPI_TXT = "org.a11y.atspi.Text"
_ATSPI_CMP = "org.a11y.atspi.Component"
FILE_CHOOSER_READ_BUDGET_SECONDS = 1.2
FILE_CHOOSER_ATSPI_TIMEOUT_MS = 450
FILE_CHOOSER_ATSPI_STARTUP_MS = 900
FILE_CHOOSER_SETTLE_TIMEOUT = 22.0
FILE_CHOOSER_IDLE_GRACE = 1.2
FILE_CHOOSER_CACHE_CAP = 2000
DBUS_PEER_PING_TIMEOUT_MS = 250
DBUS_MIN_PING_SLICE_MS = 35
SCREEN_LOCKED_MSG = "SCREEN_LOCKED: the screen is locked, so no input was sent; ask the user to unlock it"
STALE_RES = {"status": "stale_before_input"}
AMBIG_ENTRY_RES = {"status": "unsupported", "error": "File chooser has multiple editable fields; target the specific AT-SPI field"}


def _dbus_call(conn, canc, deadline, bus, path, iface, method, params=None, sig=None, flags=0, min_ms=20):
    rem = int((deadline - time.monotonic()) * 1000)
    if rem < min_ms or (canc is not None and canc.is_cancelled()):
        raise TimeoutError("dbus deadline expired")
    glib = globals().get("GLib")
    vt = glib.VariantType.new(sig) if (sig and glib is not None) else None
    res = conn.call_sync(bus, path, iface, method, params, vt, flags, rem, canc)
    return res.unpack()[0] if (sig and res is not None) else res


def _open_a11y_dbus_connection(deadline):
    gio, glib = globals().get("Gio"), globals().get("GLib")
    rem = deadline - time.monotonic()
    if gio is None or glib is None or rem <= 0.015:
        return None, None, None
    canc = gio.Cancellable.new() if hasattr(gio, "Cancellable") else None
    tmr = threading.Timer(rem, canc.cancel) if canc is not None else None
    if tmr is not None:
        tmr.daemon = True
        tmr.start()
    conn = None
    try:
        if canc is not None and canc.is_cancelled():
            raise TimeoutError
        sbus = gio.bus_get_sync(gio.BusType.SESSION, canc)
        addr = _dbus_call(sbus, canc, deadline, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress", sig="(s)", flags=gio.DBusCallFlags.NO_AUTO_START, min_ms=16)
        if not addr or int((deadline - time.monotonic()) * 1000) <= 15 or (canc is not None and canc.is_cancelled()):
            raise TimeoutError
        conn = gio.DBusConnection.new_for_address_sync(addr, gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, canc)
        if time.monotonic() >= deadline or (canc is not None and canc.is_cancelled()):
            raise TimeoutError
        return conn, canc, tmr
    except Exception:
        _close_a11y_dbus_connection(conn, canc, tmr)
        return None, None, None


def _close_a11y_dbus_connection(conn, canc, tmr):
    try:
        if conn is not None:
            conn.close_sync(canc)
    except Exception:
        pass
    finally:
        if tmr is not None:
            tmr.cancel()


def _find_pid_a11y_buses(conn, canc, target_pid, deadline):
    gio, glib = globals().get("Gio"), globals().get("GLib")
    apps = _dbus_call(conn, canc, deadline, "org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root", _ATSPI_ACC, "GetChildren", sig="(a(so))", flags=gio.DBusCallFlags.NONE, min_ms=16)
    matched = []
    for abus, apath in apps:
        if not abus:
            continue
        if int((deadline - time.monotonic()) * 1000) <= 15 or (canc is not None and canc.is_cancelled()):
            return matched, False
        try:
            bpid = int(_dbus_call(conn, canc, deadline, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetConnectionUnixProcessID", params=glib.Variant("(s)", (abus,)), sig="(u)", flags=gio.DBusCallFlags.NONE, min_ms=16))
            if bpid == int(target_pid):
                matched.append((abus, apath or "/org/a11y/atspi/accessible/root"))
        except Exception:
            if time.monotonic() >= deadline or (canc is not None and canc.is_cancelled()):
                return matched, False
    return matched, True


def _dbus_peer_ping_pid(target_pid, timeout_ms=DBUS_PEER_PING_TIMEOUT_MS):
    gio, glib = globals().get("Gio"), globals().get("GLib")
    if not target_pid or int(target_pid) <= 0 or gio is None or glib is None:
        return None
    deadline = time.monotonic() + (max(50, int(timeout_ms)) / 1000.0)
    conn, canc, tmr = _open_a11y_dbus_connection(deadline)
    if conn is None:
        return None
    sent = False
    try:
        matched, full = _find_pid_a11y_buses(conn, canc, target_pid, deadline)
        if not matched:
            return None
        for abus, _ in matched:
            rem = int((deadline - time.monotonic()) * 1000)
            if rem < DBUS_MIN_PING_SLICE_MS or (canc is not None and canc.is_cancelled()):
                return None
            sent = True
            conn.call_sync(abus, "/org/a11y/atspi/accessible/root", "org.freedesktop.DBus.Peer", "Ping", None, None, gio.DBusCallFlags.NONE, rem, canc)
            if time.monotonic() >= deadline or (canc is not None and canc.is_cancelled()):
                return False
        return None if (not full and not sent) else True
    except Exception:
        return False if sent else None
    finally:
        _close_a11y_dbus_connection(conn, canc, tmr)


def _atspi_cache_oversized(target_pid, max_items=FILE_CHOOSER_CACHE_CAP, timeout_ms=260):
    gio, glib = globals().get("Gio"), globals().get("GLib")
    if gio is None or glib is None or not target_pid or int(target_pid) <= 0:
        return False
    dl = time.monotonic() + (max(60, int(timeout_ms)) / 1000.0)
    conn, canc, tmr = _open_a11y_dbus_connection(dl)
    if conn is None:
        return True
    nf = gio.DBusCallFlags.NONE
    try:
        matched, _ = _find_pid_a11y_buses(conn, canc, target_pid, dl)
        q = []
        for ab, ap in matched:
            for wb, wp in reversed(_dbus_call(conn, canc, dl, ab, ap, _ATSPI_ACC, "GetChildren", sig="(a(so))", flags=nf)):
                if _dbus_call(conn, canc, dl, wb or ab, wp, _ATSPI_ACC, "GetRoleName", sig="(s)", flags=nf) in ("dialog", "file chooser"):
                    q.append((wb or ab, wp))
        if not q:
            return True
        seen = 0
        while q:
            if seen >= 260 or int((dl - time.monotonic()) * 1000) < 20 or (canc is not None and canc.is_cancelled()):
                return True
            nb, np = q.pop(0)
            seen += 1
            if _dbus_call(conn, canc, dl, nb, np, _ATSPI_ACC, "GetRoleName", sig="(s)", flags=nf) in ("table", "tree", "tree table", "list", "list box"):
                cv = _dbus_call(conn, canc, dl, nb, np, _DBUS_PROPS, "Get", params=glib.Variant("(ss)", (_ATSPI_ACC, "ChildCount")), sig="(v)", flags=nf)
                if int((cv.unpack() if hasattr(cv, "unpack") else cv) or 0) > max_items:
                    return True
                continue
            for cb, cp in _dbus_call(conn, canc, dl, nb, np, _ATSPI_ACC, "GetChildren", sig="(a(so))", flags=nf):
                q.append((cb or nb, cp))
        return False
    except Exception:
        return True
    finally:
        _close_a11y_dbus_connection(conn, canc, tmr)


def _set_atspi_timeout(call_ms, startup_ms):
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
        Atspi.set_timeout(int(call_ms), int(startup_ms))
    except Exception:
        pass


def _configure_atspi_timeout():
    """Raise libatspi's default 800 ms per-call D-Bus timeout so busy GTK/file
    dialogs (such as GtkFileChooserDialog populating a large directory) do not
    fail with dbind timeouts or childCount == -1."""
    _set_atspi_timeout(ATSPI_TIMEOUT_MS, ATSPI_STARTUP_TIMEOUT_MS)


def _iter_children(node, limit=None, deadline=None):
    """Yield children of an AT-SPI node without bulk-fetching huge tables,
    skipping individual vanished or transiently failing children and honoring
    any wall-clock walk deadline."""
    if deadline is not None and time.monotonic() >= deadline:
        return
    if hasattr(node, "getChildAtIndex") and hasattr(node, "childCount"):
        try:
            count = int(node.childCount)
        except Exception:
            return
        if count <= 0:
            return
        stop = min(count, limit) if limit is not None else count
        for idx in range(stop):
            if deadline is not None and time.monotonic() >= deadline:
                return
            try:
                child = node.getChildAtIndex(idx)
            except Exception:
                continue
            if child is not None:
                yield child
        return
    emitted = 0
    try:
        iterator = iter(node)
    except Exception:
        return
    while True:
        if deadline is not None and time.monotonic() >= deadline:
            return
        if limit is not None and emitted >= limit:
            break
        try:
            child = next(iterator)
        except StopIteration:
            break
        except Exception:
            break
        emitted += 1
        if child is not None:
            yield child


def _safe_app_pid(app):
    try:
        return int(app.get_process_id())
    except Exception:
        return -1


def _collect_atspi_windows(app, deadline=None):
    """Collect visible top-level windows/dialogs for app, tolerating transient
    errors on individual sibling children."""
    found = []
    for w in _iter_children(app, deadline=deadline):
        if deadline is not None and time.monotonic() >= deadline:
            break
        try:
            if w.getRoleName() in TOP_WINDOW_ROLES and showing(w):
                found.append(w)
        except Exception:
            continue
    return found


def tree(root, deadline=None):
    """The window's shown nodes depth first, with the hidden ones that end a
    branch, and whether some were left out. The walk is bounded because each
    node costs a D-Bus call; a large web page still yields the browser toolbar
    and the top of the page."""
    result, seen, cut = [], set(), False
    if deadline is None:
        deadline = time.monotonic() + TREE_WALK_BUDGET_SECONDS
    def walk(node, depth):
        nonlocal cut
        if depth > 0 and time.monotonic() >= deadline:
            cut = True
            return
        try:
            identity = (node.app.bus_name, node.path)
        except Exception:
            return
        if identity in seen:
            return
        seen.add(identity)
        result.append(node)
        # A hidden node hides its subtree: SHOWING requires every ancestor to
        # show. Firefox keeps large hidden menus and panels ahead of the page.
        if depth > 0:
            try:
                if not node.getState().contains(pyatspi.STATE_SHOWING):
                    return
            except Exception:
                return
        if time.monotonic() >= deadline:
            cut = True
            return
        try:
            child_count = int(node.childCount)
        except Exception:
            child_count = 0
        if depth >= DEPTH_CAP:
            cut = cut or child_count > 0
            return
        if time.monotonic() >= deadline:
            cut = True
            return
        child_limit = None
        try:
            role = node.getRoleName()
        except Exception:
            role = ""
        if role in LARGE_CONTAINER_ROLES and child_count > LARGE_CONTAINER_CHILD_CAP:
            child_limit = LARGE_CONTAINER_CHILD_CAP
            cut = True
        for child in _iter_children(node, limit=child_limit, deadline=deadline):
            if len(result) >= NODE_CAP or time.monotonic() >= deadline:
                cut = True
                return
            walk(child, depth + 1)
        if time.monotonic() >= deadline:
            cut = True
    walk(root, 0)
    return result, cut


def gnome_overview_active():
    """Whether GNOME Shell's Activities Overview is open.

    On GNOME 42 X11, clearing Overview search with a single Escape can restore
    _NET_ACTIVE_WINDOW to a background window while Overview stays open and
    still captures raw keyboard input. Query org.gnome.Shell OverviewActive over
    the session D-Bus (NO_AUTO_START, 300 ms timeout); non-GNOME desktops or an
    unavailable bus return False cleanly.
    """
    gio = globals().get("Gio")
    glib = globals().get("GLib")
    if gio is None or glib is None:
        return False
    try:
        bus = gio.bus_get_sync(gio.BusType.SESSION, None)
        result = bus.call_sync(
            "org.gnome.Shell",
            "/org/gnome/Shell",
            _DBUS_PROPS,
            "Get",
            glib.Variant("(ss)", ("org.gnome.Shell", "OverviewActive")),
            glib.VariantType.new("(v)"),
            gio.DBusCallFlags.NO_AUTO_START,
            300,
            None,
        )
        value = result.unpack()[0]
        if hasattr(value, "unpack"):
            value = value.unpack()
        return bool(value)
    except Exception:
        return False


def active_window():
    """The active X11 window, or "" when the desktop has none (e.g. right
    after a GNOME login) or GNOME Shell's Activities Overview is open."""
    if gnome_overview_active():
        return ""
    found = subprocess.run(["xdotool", "getactivewindow"], capture_output=True, text=True, timeout=5)
    window = found.stdout.strip() if found.returncode == 0 else ""
    return "" if window == "0" else window


def active_pid():
    """The process of the active window, or "" when there is none."""
    window = active_window()
    if not window:
        return ""
    found = subprocess.run(["xdotool", "getwindowpid", window], capture_output=True, text=True, timeout=5)
    return found.stdout.strip() if found.returncode == 0 else ""


def enabled(state):
    # GTK4 reports a usable control as SENSITIVE alone; GTK3, Qt and Firefox
    # set ENABLED with it, and a disabled control has neither.
    return state.contains(pyatspi.STATE_ENABLED) or state.contains(pyatspi.STATE_SENSITIVE)


def window_origin(window):
    """The screen position of an X11 window's content: the window position
    plus the client-side shadow GTK draws inside it (_GTK_FRAME_EXTENTS)."""
    geometry = dict(line.split("=", 1) for line in command(["xdotool", "getwindowgeometry", "--shell", window]).decode().split())
    left = top = 0
    ext = _with_x11(lambda x11, dpy: _x11_read_ulong_list(x11, dpy, window, b"_GTK_FRAME_EXTENTS", 6), None)
    if ext is None:
        raise RuntimeError("no X11 display")
    if len(ext) >= 4:
        left, top = ext[0], ext[2]
    return int(geometry["X"]) + left, int(geometry["Y"]) + top


def desktop_box(node, frame, target_win=""):
    """The node's screen rectangle as (x, y, width, height)."""
    component = node.queryComponent()
    box = component.getExtents(pyatspi.DESKTOP_COORDS)
    top = frame.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    if (top.x, top.y) != (0, 0):
        return box.x, box.y, box.width, box.height
    # GTK4 on X11 reports every control at the screen origin, so only its
    # position inside the window is real. A window that is truly at the
    # origin gets the same answer this way.
    window = target_win or active_window()
    if not window:
        raise RuntimeError("No active desktop window")
    x, y = window_origin(window)
    local = component.getExtents(pyatspi.WINDOW_COORDS)
    return x + local.x, y + local.y, local.width, local.height


def showing(node):
    state = node.getState()
    return state.contains(pyatspi.STATE_SHOWING) and enabled(state)


def _focused_info(node):
    """Build focused control summary for a node already known to hold STATE_FOCUSED."""
    try:
        item = {"role": node.getRoleName(), "name": node.name}
    except Exception:
        return None
    try:
        text = node.queryText()
        tail = text.getText(max(0, text.characterCount - 1500), -1)
        # A document's final newline matters to the next edit; a
        # terminal's trailing blank screen does not.
        item["text_tail"] = tail.rstrip() if item["role"] == "terminal" else tail
    except Exception:
        pass
    return item


def focused(nodes, deadline=None):
    """The focused control and the end of its text, such as a field value or
    the last terminal output, so an input's effect reads back as text."""
    for node in nodes:
        if deadline is not None and time.monotonic() >= deadline:
            return None
        try:
            if not node.getState().contains(pyatspi.STATE_FOCUSED):
                continue
        except Exception:
            continue
        item = _focused_info(node)
        if item is not None:
            return item
    return None


# Roles a person acts on. Their names and values make the window readable as
# text, so the Agent can act by element instead of by screenshot coordinates.
ACTIONABLE = {
    "push button", "toggle button", "check box", "radio button", "menu", "menu item",
    "check menu item", "radio menu item", "page tab", "link", "combo box", "list item",
    "table cell", "tree item", "spin button", "slider", "icon", "terminal",
}
# Icon-only controls (such as GTK headerbar/toolbar buttons) often omit an
# accessible name; keep them clickable when they expose real geometry without
# flooding the list with empty spreadsheet cells or anonymous containers.
UNNAMED_ICON_ROLES = frozenset((
    "push button", "toggle button", "check box", "radio button",
    "menu item", "check menu item", "radio menu item",
    "link", "combo box", "spin button", "slider", "icon",
))
TEXT_CAP, ELEMENT_CAP = 300, 250
MENU_ROLES = ("menu", "menu item", "check menu item")
DOCUMENT_ROLES = ("document web", "document frame")
STATIC_TEXT_ROLES = frozenset(("label", "text"))
READONLY_VALUED_ROLES = frozenset(("text", "entry", "spin button", "status bar", "statusbar"))
WRAPPER_ROLES = frozenset(("panel", "filler", "grouping", "section", "box", "viewport", "scroll pane"))
# A request carries a value and the field's current value in one 64 KiB
# argument, and JSON can double each of them.
VALUE_CAP = 16000


def child_label(node, depth=0, deadline=None):
    """GTK rows, sidebar items, and icon buttons carry text in child labels or icons."""
    for child in _iter_children(node, limit=LARGE_CONTAINER_CHILD_CAP, deadline=deadline):
        child_role = _safe_role_name(child)
        child_name = _safe_node_name(child)
        if child_role in ("label", "text") and child_name:
            return child_name
        if child_role in ("image", "icon"):
            desc = ""
            try:
                desc = (getattr(child, "description", "") or "").strip()
            except Exception:
                desc = ""
            text = child_name.strip() or desc
            if text:
                return text
        if depth < 1:
            found = child_label(child, depth + 1, deadline=deadline)
            if found:
                return found
    return ""


def _attr_label(node):
    """Extract a human-meaningful fallback label from AT-SPI object attributes."""
    try:
        attrs = node.getAttributes()
    except Exception:
        return ""
    if not attrs:
        return ""
    parsed = {}
    for entry in attrs:
        if isinstance(entry, str) and ":" in entry:
            key, val = entry.split(":", 1)
            val = val.strip()
            if val:
                parsed[key.strip().lower()] = val
    for key in ("accessible-name", "tooltip", "description", "icon-name", "name", "id"):
        if key in parsed:
            return parsed[key]
    return ""


def _relation_label(node, deadline=None):
    pa = globals().get("pyatspi")
    tt = getattr(pa, "RELATION_LABELLED_BY", None) if pa is not None else None
    if tt is None or (deadline is not None and time.monotonic() >= deadline):
        return ""
    try:
        rels = node.getRelationSet() or ()
    except Exception:
        return ""
    for rel in rels:
        if deadline is not None and time.monotonic() >= deadline:
            break
        try:
            if rel.getRelationType() != tt:
                continue
            n = min(int(rel.getNTargets()), 4)
        except Exception:
            continue
        for idx in range(n):
            try:
                nm = _safe_node_name(rel.getTarget(idx)).strip()
                if nm:
                    return nm
            except Exception:
                continue
    return ""


def _state_has_attr(state, attr_name):
    flag = getattr(globals().get("pyatspi"), attr_name, None)
    try:
        return bool(flag is not None and state.contains(flag))
    except Exception:
        return False


def _window_local_box(node):
    """Return a positive (x, y, width, height) box for an AT-SPI node, or None."""
    try:
        component = node.queryComponent()
    except Exception:
        return None
    for coord_space in (pyatspi.WINDOW_COORDS, pyatspi.DESKTOP_COORDS):
        try:
            box = component.getExtents(coord_space)
            if box.width > 0 and box.height > 0:
                return int(box.x), int(box.y), int(box.width), int(box.height)
        except Exception:
            continue
    return None


def _redundant_actionable_text(node, role, name, deadline=None):
    """Report whether a plain static text/label leaf repeats an enclosing
    actionable control's name through transparent wrapper containers."""
    if role not in STATIC_TEXT_ROLES or not name:
        return False
    try:
        ancestor = node.parent
    except Exception:
        return False
    hops = 0
    while ancestor is not None and hops < 4:
        anc_role = _safe_role_name(ancestor)
        if anc_role in ACTIONABLE:
            anc_name = _safe_node_name(ancestor) or child_label(ancestor, deadline=deadline)
            return anc_name == name
        if anc_role not in WRAPPER_ROLES:
            return False
        try:
            ancestor = ancestor.parent
        except Exception:
            return False
        hops += 1
    return False


def _is_plain_static_text(item):
    return (
        item.get("role") in STATIC_TEXT_ROLES
        and not item.get("editable")
        and "value" not in item
        and not item.get("states")
    )


def _parent_container_key(item):
    ref = item.get("ref")
    if not isinstance(ref, dict):
        return None
    path = ref.get("path", "")
    parent_path = path.rsplit("/", 1)[0] if "/" in path else ""
    return (ref.get("bus"), ref.get("window"), parent_path)


def compact_elements(elements):
    """Deduplicate redundant static text leaves and merge adjacent plain static
    text leaves in the same container while preserving all interactive,
    editable, valued, and stateful controls verbatim."""
    compacted = []
    for item in elements:
        if not _is_plain_static_text(item):
            compacted.append(item)
            continue
        text = " ".join(item.get("name", "").split())
        if not text:
            continue
        if compacted:
            prev = compacted[-1]
            prev_text = " ".join(prev.get("name", "").split())
            if prev_text == text:
                continue
            if _is_plain_static_text(prev) and _parent_container_key(prev) == _parent_container_key(item):
                combined = prev["name"].rstrip() + " " + text
                if len(combined) <= TEXT_CAP:
                    compacted[-1] = {**prev, "name": combined}
                    continue
        compacted.append(item)
    return compacted


def element(node, ref, deadline=None):
    role, name = node.getRoleName(), node.name
    state = node.getState()
    parent = node.parent
    is_editable = state.contains(pyatspi.STATE_EDITABLE)
    if role == "label" and parent is not None and _safe_role_name(parent) in ACTIONABLE:
        return None  # Already the name of its control.
    if not is_editable and _redundant_actionable_text(node, role, name, deadline=deadline):
        return None  # Already carried by an enclosing actionable control.
    if not name and (is_editable or role in READONLY_VALUED_ROLES or (role in ACTIONABLE and role != "terminal")):
        if role in ACTIONABLE and role != "terminal":
            name = child_label(node, deadline=deadline)
        if not name:
            name = _relation_label(node, deadline=deadline)
        if not name:
            name = (getattr(node, "description", "") or "").strip()
        if not name:
            name = _attr_label(node)
        if not name and not is_editable and role not in READONLY_VALUED_ROLES:
            if role not in UNNAMED_ICON_ROLES:
                return None
            box = _window_local_box(node)
            if box is None:
                return None
            bx, by, _, _ = box
            name = f"(unnamed {role} at {bx},{by})" if bx >= 0 and by >= 0 else f"(unnamed {role})"
    item = {"ref": ref, "role": role, "name": name}
    if is_editable or role == "terminal":
        try:
            text = node.queryText()
            value = text.getText(0, -1)
            if role == "terminal":
                value = value.rstrip()
            # A terminal's latest output is at its end.
            cut = "…" + value[-TEXT_CAP:].rstrip() if role == "terminal" else value[:TEXT_CAP] + "…"
            item["value"] = value if len(value) <= TEXT_CAP else cut
            item["value_complete"] = len(value) == text.characterCount and len(value) <= TEXT_CAP
            if role != "terminal":
                item["editable"] = True
        except Exception:
            pass
    elif role in READONLY_VALUED_ROLES:
        is_readout = (
            role != "text"
            or _state_has_attr(state, "STATE_FOCUSABLE")
            or _state_has_attr(state, "STATE_SINGLE_LINE")
        )
        if is_readout:
            try:
                text = node.queryText()
                total_chars = int(getattr(text, "characterCount", 0) or 0)
                if total_chars > 0:
                    sample = text.getText(0, min(total_chars, TEXT_CAP + 1))
                else:
                    sample = text.getText(0, TEXT_CAP + 1)
                if sample != "" and sample != name:
                    is_complete = (len(sample) == total_chars and total_chars <= TEXT_CAP) if total_chars > 0 else (len(sample) <= TEXT_CAP)
                    item["value"] = sample if is_complete else sample[:TEXT_CAP] + "…"
                    item["value_complete"] = is_complete
            except Exception:
                pass
        if "value" not in item:
            if role not in ACTIONABLE and not name:
                return None
            if role not in ACTIONABLE and role not in ("label", "heading", "text", "status bar"):
                return None
    elif role not in ACTIONABLE and not name:
        return None
    elif role not in ACTIONABLE and role not in ("label", "heading", "text", "status bar"):
        return None
    state_pairs = [
        (pyatspi.STATE_FOCUSED, "focused"),
        (getattr(pyatspi, "STATE_IS_DEFAULT", None), "default"),
        (pyatspi.STATE_CHECKED, "checked"),
        (pyatspi.STATE_SELECTED, "selected"),
        (pyatspi.STATE_EXPANDED, "expanded"),
    ]
    flags = [label for flag, label in state_pairs if flag is not None and state.contains(flag)]
    if not enabled(state):
        flags.append("disabled")
    if flags:
        item["states"] = flags
    return item


def whole_selection(node):
    """Whether select-all took the field's whole text. Widgets that do not
    report selections count as selected; the exact readback still checks."""
    try:
        text = node.queryText()
        if text.characterCount == 0:
            return True
        return text.getNSelections() == 1 and tuple(text.getSelection(0)) == (0, text.characterCount)
    except NotImplementedError:
        return True


def _try_whole_selection(node):
    """Check whole_selection(node), treating transient AT-SPI timeouts as
    unverified (False) instead of raising into an unknown replacement outcome."""
    try:
        return whole_selection(node)
    except Exception:
        return False


def _atspi_frame_rect(frame):
    """Return (x, y, width, height) for an AT-SPI top-level frame, or None."""
    try:
        box = frame.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
        if box.width > 0 and box.height > 0:
            return int(box.x), int(box.y), int(box.width), int(box.height)
    except Exception:
        pass
    try:
        box = frame.queryComponent().getExtents(pyatspi.WINDOW_COORDS)
        if box.width > 0 and box.height > 0:
            return int(box.x), int(box.y), int(box.width), int(box.height)
    except Exception:
        pass
    return None


def _frame_area(frame):
    rect = _atspi_frame_rect(frame)
    return rect[2] * rect[3] if rect is not None else 0


def _pick_best_x11_window(win_ids):
    """Deterministically choose the frontmost or largest visible X11 window from win_ids."""
    cleaned = [str(w).strip() for w in win_ids if str(w).strip().isdigit() and int(str(w).strip()) > 0]
    if not cleaned:
        return ""
    if len(cleaned) == 1:
        return cleaned[0]
    stack = _x11_client_list_stacking()
    if stack:
        stack_pos = {str(w): idx for idx, w in enumerate(stack)}
        ranked = [w for w in cleaned if w in stack_pos]
        if ranked:
            return max(ranked, key=lambda w: stack_pos[w])
    def _area(w):
        geom = _window_geometry(w)
        return geom[2] * geom[3] if geom is not None else 0
    return max(cleaned, key=lambda w: (_area(w), int(w)))


def _has_state(node, flag):
    try:
        return node.getState().contains(flag)
    except Exception:
        return False


def _safe_showing(node):
    try:
        return showing(node)
    except Exception:
        return False


def _safe_role_name(node):
    try:
        return node.getRoleName()
    except Exception:
        return ""


def _safe_node_name(node):
    try:
        return node.name or ""
    except Exception:
        return ""


def _frame_geom_distance(node, target_geom):
    if target_geom is None or target_geom[2] <= 0 or target_geom[3] <= 0:
        return None
    rect = _atspi_frame_rect(node)
    if rect is None:
        return None
    wx, wy, ww, wh = target_geom
    fx, fy, fw, fh = rect
    if (fx, fy) != (0, 0):
        return abs(fx - wx) + abs(fy - wy) + abs(fw - ww) + abs(fh - wh)
    return abs(fw - ww) + abs(fh - wh)


def _select_atspi_frame(windows, target_win="", pid=0):
    """Resolve one AT-SPI frame deterministically without misselecting sibling or parent windows."""
    if not windows:
        raise RuntimeError("AT-SPI window is unavailable or ambiguous")
    candidates = list(windows)
    if target_win:
        is_dialog = _window_is_dialog(target_win)
        err_msg = "AT-SPI dialog window is unavailable or ambiguous" if is_dialog else "AT-SPI window is unavailable or ambiguous"
        raw_title = _window_title(target_win)
        target_title = raw_title.strip()
        geom = _window_geometry(target_win)
        has_geom = geom is not None and geom[2] > 0 and geom[3] > 0
        if not target_title and not has_geom:
            if not is_dialog and len(candidates) == 1 and _safe_role_name(candidates[0]) == "frame":
                return candidates[0]
            raise RuntimeError(err_msg)
        parent_wid = _window_transient_for(target_win)
        parent_str = str(parent_wid) if parent_wid > 0 and str(parent_wid) != str(target_win) else ""
        parent_title = _window_title(parent_str).strip() if parent_str else ""
        parent_geom = _window_geometry(parent_str) if parent_str else None

        filtered = []
        for w in candidates:
            w_name = _safe_node_name(w).strip()
            w_role = _safe_role_name(w)
            if is_dialog and target_title and w_name and w_name != target_title:
                continue
            if parent_str and w_role == "frame":
                if parent_title and w_name == parent_title and w_name != target_title:
                    continue
                p_dist = _frame_geom_distance(w, parent_geom)
                t_dist = _frame_geom_distance(w, geom)
                if p_dist is not None and p_dist <= 20 and (t_dist is None or t_dist > 20):
                    continue
            filtered.append(w)
        if not filtered:
            raise RuntimeError(err_msg)
        candidates = filtered

        if raw_title:
            exact = [w for w in candidates if _safe_node_name(w) == raw_title]
            if len(exact) == 1:
                return exact[0]
            if len(exact) > 1:
                candidates = exact
            else:
                trimmed = [w for w in candidates if _safe_node_name(w).strip() == target_title]
                if len(trimmed) == 1:
                    return trimmed[0]
                if len(trimmed) > 1:
                    candidates = trimmed

        if has_geom:
            scored = sorted(((d, w) for w in candidates if (d := _frame_geom_distance(w, geom)) is not None), key=lambda p: p[0])
            if scored and scored[0][0] <= 120 and (len(scored) == 1 or scored[0][0] < scored[1][0]):
                return scored[0][1]

        raise RuntimeError(err_msg)

    if len(candidates) == 1:
        return candidates[0]
    active_frames = [w for w in candidates if _has_state(w, pyatspi.STATE_ACTIVE)]
    if len(active_frames) == 1:
        return active_frames[0]
    if len(active_frames) > 1:
        candidates = active_frames
    dialogs = [w for w in candidates if _safe_role_name(w) != "frame"]
    if len(dialogs) == 1:
        return dialogs[0]
    if len(dialogs) > 1:
        candidates = dialogs
    if pid > 0:
        for wid in reversed(_x11_client_list_stacking()):
            if _window_pid(wid) != pid:
                continue
            title = _window_title(wid)
            if not title:
                continue
            matched = [w for w in candidates if _safe_node_name(w).strip() == title.strip()]
            if len(matched) == 1:
                return matched[0]
            break
    candidates.sort(key=lambda w: (-_frame_area(w), 0 if _safe_node_name(w).strip() else 1, getattr(w, "path", "") or ""))
    return candidates[0]


def main(request):
    global outcome
    if set(request) - {"kind", "target", "ref", "value", "expected_value", "window_id"}:
        raise RuntimeError("Unexpected UI driver argument")
    parts = request["target"].split(":")
    if len(parts) != 2 or parts[0] != "atspi" or not (parts[1].isdigit() or parts[1] == "active"):
        raise RuntimeError("Invalid AT-SPI target")
    explicit_win = ""
    if "window_id" in request and request["window_id"] not in (None, ""):
        raw_wid = str(request["window_id"]).strip()
        if not raw_wid.isdigit() or int(raw_wid) <= 0:
            raise RuntimeError("Invalid window_id")
        explicit_win = str(int(raw_wid))
    active_win = ""
    if explicit_win:
        if not _window_exists(explicit_win):
            raise RuntimeError(f"COMPUTER_WINDOW_NOT_FOUND: window_id {explicit_win} does not exist")
        active_win = explicit_win
        actual_pid = _window_pid(explicit_win)
        xe = _xres_window_pid(explicit_win)
        if xe is not None and (xe <= 0 or (actual_pid > 0 and actual_pid != xe)):
            actual_pid = xe if xe > 0 else 0
        if parts[1] == "active":
            if actual_pid <= 0:
                raise RuntimeError(f"COMPUTER_WINDOW_NOT_FOUND: window_id {explicit_win} has no accessible process")
            pid = actual_pid
        else:
            pid = int(parts[1])
            if actual_pid != pid:
                if actual_pid > 0:
                    raise RuntimeError(f"COMPUTER_WINDOW_MISMATCH: window_id {explicit_win} belongs to pid {actual_pid}, not {pid}")
                raise RuntimeError(f"COMPUTER_WINDOW_MISMATCH: cannot verify owner pid for window_id {explicit_win} (expected pid {pid})")
    elif parts[1] == "active":
        # The Agent sees screenshots, not process IDs; resolve the focused window.
        active_win = active_window()
        pid = _window_pid(active_win) if active_win else 0
        if pid <= 0 and not (active_win and _window_role(active_win) == GTK_FILE_CHOOSER_ROLE):
            # A freshly opened window can lack X focus. Use the one application
            # whose accessible frame is active, then give its window focus.
            try:
                pyatspi.Registry.getDesktop(0).clearCache()
            except Exception:
                pass
            try:
                apps = list(pyatspi.Registry.getDesktop(0))
            except Exception as reg_err:
                raise RuntimeError("No single active desktop window") from reg_err
            active = [a for a in apps if any(_has_state(w, pyatspi.STATE_ACTIVE) for w in _collect_atspi_windows(a))]
            if not active:
                # Otherwise the one ordinary application with a visible frame.
                shell = {"xfdesktop", "xfce4-panel", "xfwm4", "xfce4-session", "xfsettingsd"}
                active = [a for a in apps if _safe_node_name(a) not in shell and bool(_collect_atspi_windows(a))]
            if len(active) != 1:
                raise RuntimeError("No single active desktop window")
            pid = _safe_app_pid(active[0])
            if pid <= 0:
                raise RuntimeError("No single active desktop window")
            win_ids = subprocess.run(["xdotool", "search", "--onlyvisible", "--pid", str(pid)], capture_output=True, text=True, timeout=5).stdout.split()
            if not win_ids:
                raise RuntimeError("No single active desktop window")
            active_win = _pick_best_x11_window(win_ids)
            if not active_win:
                raise RuntimeError("Active desktop window is ambiguous")
            # A read never moves focus; only input claims the window.
            if request["kind"] not in ("state", "observe"):
                subprocess.run(["xdotool", "windowactivate", "--sync", active_win], check=True, timeout=5)
    else:
        pid = int(parts[1])
        current_active = active_window()
        if current_active and _window_pid(current_active) == pid:
            active_win = current_active
        else:
            try:
                found_ids = subprocess.run(["xdotool", "search", "--onlyvisible", "--pid", str(pid)], capture_output=True, text=True, timeout=5).stdout.split()
                if found_ids:
                    active_win = _pick_best_x11_window(found_ids)
            except Exception:
                active_win = ""
            if not active_win:
                x11_matches = [str(w) for w in _enumerate_x11_windows() if _window_pid(w) == pid]
                if x11_matches:
                    active_win = _pick_best_x11_window(x11_matches)
    if request["kind"] in ("press", "apply") and isinstance(request.get("ref"), dict) and "x11_chooser" in request["ref"]:
        if active_win and pid <= 0:
            pid = _verified_window_pid(active_win)
        return _handle_x11_file_chooser_action(request, active_win, pid)
    is_targeted = parts[1] != "active" or bool(explicit_win)
    is_gtk_chooser = bool(active_win and _window_role(active_win) == GTK_FILE_CHOOSER_ROLE)
    walk_budget = FILE_CHOOSER_READ_BUDGET_SECONDS if (request["kind"] == "state" and is_gtk_chooser) else TREE_WALK_BUDGET_SECONDS
    read_deadline = time.monotonic() + walk_budget
    cache_cleared = [False]
    def _resolve_pid_windows(target_pid):
        if globals().get("pyatspi") is None:
            return None, []
        if not cache_cleared[0]:
            cache_cleared[0] = True
            try:
                pyatspi.Registry.getDesktop(0).clearCache()
            except Exception:
                pass
        matched_apps = [a for a in pyatspi.Registry.getDesktop(0) if _safe_app_pid(a) == target_pid]
        if not matched_apps:
            return None, []
        for candidate in matched_apps:
            if time.monotonic() >= read_deadline:
                break
            wins = _collect_atspi_windows(candidate, deadline=read_deadline)
            if wins:
                return candidate, wins
        return matched_apps[0], []
    def _is_active_x11_window(win_id):
        if not win_id:
            return False
        try:
            return active_window() == str(win_id)
        except Exception:
            return False
    def _plain_x11_window_state(win_id, owner_pid):
        res_name, res_class = _window_wm_class(win_id)
        app_label = res_class or res_name or (_proc_comm(owner_pid) if owner_pid > 0 else "")
        return {
            "window": _window_title(win_id),
            "app": app_label,
            "pid": owner_pid,
            "focused": None,
            "elements": [],
            "omitted": 0,
            "truncated": False,
            "loading": False,
            "window_id": win_id,
            "active": _is_active_x11_window(win_id),
            "accessibility_off": accessibility_is_off(),
        }
    def _x11_state_fallback(win_id, target_pid):
        if _window_role(win_id) == GTK_FILE_CHOOSER_ROLE:
            return _x11_gtk_file_chooser_state(win_id, target_pid, is_targeted=is_targeted)
        return _plain_x11_window_state(win_id, target_pid)

    if is_gtk_chooser:
        vpid = _verified_window_pid(active_win)
        if vpid <= 0 or (is_targeted and pid > 0 and vpid != pid):
            return _x11_gtk_file_chooser_state(active_win, pid if is_targeted else 0, is_targeted=is_targeted) if request["kind"] == "state" else dict(STALE_RES)
        pid = vpid
    if request["kind"] == "state" and is_gtk_chooser:
        if not _gtk_chooser_atspi_usable(pid):
            return _x11_gtk_file_chooser_state(active_win, pid if is_targeted else 0, is_targeted=is_targeted)
        _set_atspi_timeout(FILE_CHOOSER_ATSPI_TIMEOUT_MS, FILE_CHOOSER_ATSPI_STARTUP_MS)
    elif request["kind"] == "state" and active_win:
        ping_res = _dbus_peer_ping_pid(pid)
        if ping_res is False:
            if not is_targeted:
                for _ in range(5):
                    time.sleep(0.07)
                    cur_win = active_window()
                    if cur_win and _window_role(cur_win) == GTK_FILE_CHOOSER_ROLE:
                        return _x11_gtk_file_chooser_state(cur_win, 0, is_targeted=False)
            if _dbus_peer_ping_pid(pid) is False:
                return _x11_state_fallback(active_win, pid)
    try:
        try:
            app, windows = _resolve_pid_windows(pid)
            if app is None:
                if request["kind"] == "state" and active_win and (is_targeted or is_gtk_chooser):
                    return _x11_state_fallback(active_win, pid if is_targeted else 0)
                if is_targeted:
                    raise RuntimeError(f"COMPUTER_WINDOW_NOT_FOUND: no accessible window found for pid {pid}")
                raise RuntimeError("AT-SPI process is unavailable or ambiguous")
            if not windows and not is_gtk_chooser and time.monotonic() < read_deadline:
                # A busy GTK application can transiently report childCount == -1 on its
                # first read; clear the AT-SPI cache and retry once before failing.
                time.sleep(0.15)
                try:
                    pyatspi.Registry.getDesktop(0).clearCache()
                except Exception:
                    pass
                retry_app, retry_windows = _resolve_pid_windows(pid)
                if retry_app is not None and retry_windows:
                    app, windows = retry_app, retry_windows
            if not windows and (is_targeted or is_gtk_chooser):
                if request["kind"] == "state" and active_win:
                    return _x11_state_fallback(active_win, pid if is_targeted else 0)
                raise RuntimeError(f"COMPUTER_WINDOW_NOT_FOUND: no visible window found for pid {pid}")
            frame = _select_atspi_frame(windows, target_win=active_win, pid=pid)
            nodes, truncated = tree(frame, deadline=read_deadline)
        except Exception as read_exc:
            msg = str(read_exc)
            if request["kind"] == "state" and is_gtk_chooser and not msg.startswith(("COMPUTER_WINDOW_NOT_FOUND", "COMPUTER_WINDOW_MISMATCH")):
                return _x11_gtk_file_chooser_state(active_win, pid if is_targeted else 0, is_targeted=is_targeted)
            raise
        def reference(node):
            return {"bus": node.app.bus_name, "window": frame.path, "path": node.path, "pid": pid}
        if request["kind"] == "state":
            collected = []
            focused_item = None
            loading = False
            timed_out = False
            for node in nodes:
                if time.monotonic() >= read_deadline:
                    truncated = True
                    timed_out = True
                    break
                try:
                    node_state = node.getState()
                except Exception:
                    continue
                if focused_item is None and node_state.contains(pyatspi.STATE_FOCUSED):
                    focused_item = _focused_info(node)
                # Disabled controls stay listed so the Agent knows they exist.
                if node is frame or not node_state.contains(pyatspi.STATE_SHOWING):
                    continue
                if not loading:
                    try:
                        n_role = node.getRoleName()
                        if n_role in DOCUMENT_ROLES and node_state.contains(pyatspi.STATE_BUSY):
                            loading = True
                        elif n_role == "internal frame":
                            has_doc = any(_safe_role_name(c) in DOCUMENT_ROLES for c in _iter_children(node, deadline=read_deadline))
                            if not has_doc:
                                if time.monotonic() >= read_deadline:
                                    truncated = True
                                    timed_out = True
                                else:
                                    loading = True
                    except Exception:
                        pass
                try:
                    item = element(node, reference(node), deadline=read_deadline)
                except Exception:
                    continue
                if item is None:
                    continue
                collected.append(item)
            if time.monotonic() >= read_deadline:
                timed_out = True
            compacted = compact_elements(collected)
            omitted = max(0, len(compacted) - ELEMENT_CAP)
            elements = compacted[:ELEMENT_CAP]
            if is_gtk_chooser and (timed_out or not elements):
                return _x11_gtk_file_chooser_state(active_win, pid if is_targeted else 0, is_targeted=is_targeted)
            is_active = True if not is_targeted else _is_active_x11_window(active_win)
            win_title = _safe_node_name(frame) or (_window_title(active_win) if active_win else "")
            reply_state = {"window": win_title, "app": _safe_node_name(app), "pid": pid, "focused": focused_item, "elements": elements, "omitted": omitted, "truncated": truncated, "loading": loading, "window_id": active_win, "active": is_active}
            if not elements:
                reply_state["accessibility_off"] = accessibility_is_off()
            return reply_state
    finally:
        if request["kind"] == "state" and is_gtk_chooser:
            _set_atspi_timeout(ATSPI_TIMEOUT_MS, ATSPI_STARTUP_TIMEOUT_MS)
    menu_open = False
    for n in nodes:
        if time.monotonic() >= read_deadline:
            break
        if _safe_role_name(n) in MENU_ROLES[1:] and _has_state(n, pyatspi.STATE_SHOWING) and _safe_showing(n):
            menu_open = True
            break
    if request["kind"] == "observe":
        state, candidates = [], []
        for node in nodes:
            if time.monotonic() >= read_deadline:
                break
            if not _safe_showing(node):
                continue
            try:
                role, name = node.getRoleName(), node.name
            except Exception:
                continue
            if name:
                state.append(role + " " + name)
            candidate = {"ref": reference(node), "description": role + " " + name}
            if _has_state(node, pyatspi.STATE_EDITABLE):
                if menu_open:
                    continue
                try:
                    text = node.queryText()
                    value = text.getText(0, -1)
                    if len(value) != text.characterCount or len(value.encode()) > VALUE_CAP:
                        continue
                except Exception:
                    continue
                candidate.update(action="set_value", value=value, value_complete=True)
            elif role in MENU_ROLES + ("push button",):
                try:
                    action = node.queryAction()
                    indexes = [i for i in range(action.nActions) if action.getName(i) in ("click", "press", "activate")]
                    if len(indexes) != 1:
                        continue
                    candidate.update(action="click", action_index=indexes[0])
                except Exception:
                    continue
            else:
                continue
            candidates.append(candidate)
        return {"id": str(uuid.uuid4()), "target": request["target"], "window_ref": reference(frame), "window": _safe_node_name(frame), "focused": focused(nodes, deadline=read_deadline), "state_text": "\n".join(state), "candidates": candidates}
    def click_centre(node):
        # A centre click, like a person's, never blocks on a modal dialog the
        # control opens, unlike an AT-SPI doAction call on GTK. An open menu
        # covers other controls, so only a menu control may be clicked then.
        global outcome
        if menu_open and node.getRoleName() not in MENU_ROLES:
            return dict(STALE_RES)
        x, y, width, height = desktop_box(node, frame, active_win)
        active = active_pid()
        if width <= 0 or height <= 0 or active != str(pid):
            return dict(STALE_RES)
        if active_win and active_window() != active_win:
            return dict(STALE_RES)
        chooser_confirm_or_cancel = bool(active_win and _window_role(active_win) == GTK_FILE_CHOOSER_ROLE and _is_gtk_file_chooser_response_button(node))
        start_ticks = _proc_start_ticks(pid) if chooser_confirm_or_cancel else None
        begin_input()
        try:
            desktop_click(x + width // 2, y + height // 2)
        except Exception:
            return {"status": "unknown", "error": "Desktop click outcome is unknown"}
        with stage:
            outcome = "confirmed"
        if chooser_confirm_or_cancel:
            closed = _await_file_chooser_settle(active_win, pid, expected_start_ticks=start_ticks)
            if not closed:
                return {"status": "dialog_open", "dialog_closed": False, "error": "Confirmation click was sent, but the file dialog remained open; observe the dialog before continuing"}
            return {"status": "confirmed", "dialog_closed": True}
        return {"status": "confirmed"}
    if request["kind"] not in ("press", "apply"):
        raise RuntimeError("Unsupported UI driver method")
    matches = []
    for n in nodes:
        try:
            if reference(n) == request["ref"] and n.getState().contains(pyatspi.STATE_SHOWING):
                matches.append(n)
        except Exception:
            continue
    if len(matches) != 1:
        return dict(STALE_RES)
    node = matches[0]
    if not enabled(node.getState()):
        # Observations list disabled controls, so this is not a stale number.
        return {"status": "unsupported", "error": "the control is disabled; do the step that enables it first"}
    if request["kind"] == "press":
        return click_centre(node)
    if "value" in request:
        if menu_open:
            return dict(STALE_RES)
        value = request["value"]
        if not isinstance(value, str) or len(value.encode()) > VALUE_CAP:
            return {"status": "unsupported", "error": "Desktop literal exceeds input capability"}
        try:
            current_value = node.queryText().getText(0, -1)
        except Exception:
            return {"status": "unsupported", "error": "the field could not be read before replacement; observe and try again"}
        if current_value != request.get("expected_value"):
            return dict(STALE_RES)
        # Pasting preserves Unicode and application undo.
        active = active_pid()
        if active != str(pid):
            return dict(STALE_RES)
        if active_win and active_window() != active_win:
            return dict(STALE_RES)
        try:
            is_focused = node.getState().contains(pyatspi.STATE_FOCUSED)
        except Exception:
            return dict(STALE_RES)
        if not is_focused:
            try:
                grabbed = node.queryComponent().grabFocus()
            except Exception:
                grabbed = False
            if not grabbed:
                return dict(STALE_RES)
            # GTK selects part of some fields just after focus arrives, such
            # as a file name without its extension; let that finish first.
            time.sleep(0.2)
        if len(value.encode()) > 65536:
            return {"status": "unsupported", "error": "text exceeds 64 KiB"}
        if screen_locked():
            raise RuntimeError(SCREEN_LOCKED_MSG)
        # Run non-mutating selection shortcuts and read-only whole_selection()
        # verification before begin_input() so an AT-SPI timeout during selection
        # returns a recoverable refusal instead of write-latching
        # COMPUTER_ACTION_UNKNOWN when no text was modified.
        selected = False
        try:
            desktop_key("ctrl+a", clear_modifiers=True)
            selected = _try_whole_selection(node)
            if not selected:
                time.sleep(0.2)
                desktop_key("ctrl+a", clear_modifiers=True)
                selected = _try_whole_selection(node)
            if not selected:
                # The GTK file chooser name field ignores select-all; typing
                # now would insert the value into the old name.
                desktop_key("End", "shift+Home", clear_modifiers=True)
                selected = _try_whole_selection(node)
            if not selected:
                time.sleep(0.15)
                selected = _try_whole_selection(node)
        except Exception:
            selected = False
        if not selected:
            return {"status": "unsupported", "error": "the field's text could not be selected, so it was left unchanged; clear it with press_key and type_text"}
        if active_pid() != str(pid) or (active_win and active_window() != active_win):
            return dict(STALE_RES)
        begin_input()
        try:
            if value:
                paste_text(value)
            else:
                desktop_key("BackSpace")
        except Exception:
            return {"status": "unknown", "error": "Desktop replacement outcome is unknown"}
        with stage:
            outcome = "confirmed"
        try:
            actual = node.queryText().getText(0, -1)
        except Exception:
            return {"status": "confirmed", "error": "Exact readback could not be verified after replacement; observe the window state"}
        if actual != value:
            return {"status": "confirmed", "error": "Exact readback failed after replacement; the field now reads " + json.dumps(actual[:TEXT_CAP], ensure_ascii=False)}
    elif node.getRoleName() in MENU_ROLES + ("push button",):
        return click_centre(node)
    else:
        return {"status": "unsupported"}
    return {"status": "confirmed"}


def answer(line):
    global outcome, finished, request_number
    with stage:
        outcome, finished = "unsupported", False
        request_number += 1
        timer = threading.Timer(40, watchdog, (request_number,))
    timer.daemon = True
    timer.start()
    restart = False
    try:
        # Dispatch queued GLib signals and clear AT-SPI cache best-effort so a
        # temporarily unavailable accessibility bus still reaches X11 fallbacks.
        req_payload = json.loads(line)
        try:
            if "GLib" in globals() and GLib is not None:
                events = GLib.MainContext.default()
                while events.pending():
                    events.iteration(False)
        except Exception:
            pass
        result = main(req_payload)
    except RuntimeError as error:
        # This program's own refusals, such as an ambiguous active window.
        result = {"status": outcome, "error": str(error)}
    except Exception as error:
        # The bus connection may be gone, as after a session bus restart.
        # This process exits instead of answering later requests on it.
        result, restart = {"status": outcome, "error": str(error), "restart": True}, True
    with stage:
        timer.cancel()
        finished = True
        reply(result)
    if restart:
        exit_driver()


# Starting Python and importing pyatspi takes longer than most requests, so
# the daemon keeps this process for the whole Operation.
try:
    import pyatspi
    from gi.repository import Gio, GLib
    _configure_atspi_timeout()
    missing = None
except Exception as error:
    missing = str(error)


rpc_id = None
clipboards = []
held_button = None
held_keys = []


def _x11_keysym(name):
    return _get_x11().XStringToKeysym(name.encode())


def split_key_combo(chord):
    """Split a '+'-delimited key chord while preserving literal '+' keys such as '+' or 'ctrl++'."""
    if not isinstance(chord, str):
        raise ValueError("invalid key")
    if chord == " ":
        return ["space"]
    trimmed = chord.strip()
    if not trimmed:
        raise ValueError("invalid key")
    if trimmed == "+":
        return ["+"]
    if trimmed.endswith("++"):
        head = trimmed[:-2]
        if not head:
            raise ValueError("invalid key")
        parts = head.split("+")
        if any(not part.strip() for part in parts):
            raise ValueError("invalid key")
        return [part.strip() for part in parts] + ["+"]
    parts = trimmed.split("+")
    if any(not part.strip() for part in parts):
        raise ValueError("invalid key")
    return [part.strip() for part in parts]


def normalize_key(chord):
    aliases = {
        "pagedown": "Next", "page_down": "Next", "pgdn": "Next",
        "pageup": "Prior", "page_up": "Prior", "pgup": "Prior",
        "enter": "Return", "return": "Return",
        "escape": "Escape", "esc": "Escape",
        "backspace": "BackSpace", "delete": "Delete", "del": "Delete",
        "ins": "Insert", "insert": "Insert",
        "tab": "Tab", "space": "space", " ": "space",
        "up": "Up", "arrowup": "Up",
        "down": "Down", "arrowdown": "Down",
        "left": "Left", "arrowleft": "Left",
        "right": "Right", "arrowright": "Right",
        "home": "Home", "end": "End",
        "+": "plus", "-": "minus", "=": "equal",
    }
    modifiers = {
        "ctrl": "Control_L", "control": "Control_L",
        "cmd": "Control_L", "command": "Control_L",
        "alt": "Alt_L", "option": "Alt_L", "opt": "Alt_L",
        "shift": "Shift_L",
        "super": "Super_L", "win": "Super_L", "meta": "Super_L",
    }
    chord_modifiers = {
        **modifiers,
        "super": "Control_L",
        "meta": "Control_L",
    }
    dedup_modifiers = frozenset(("Control_L", "Alt_L", "Shift_L", "Super_L"))
    parts = split_key_combo(chord)
    is_chord = len(parts) > 1
    normalized = []
    for idx, part in enumerate(parts):
        lower = part.lower()
        # In chords, map cmd/command/super/meta -> Control_L and option/opt -> Alt_L
        # so cross-OS shortcuts work on Linux without triggering WM overview/lock.
        # Keep bare Super/meta mapped to Super_L so GNOME Overview recovery works.
        if is_chord and idx < len(parts) - 1:
            key = chord_modifiers.get(lower, aliases.get(lower, part))
        else:
            key = modifiers.get(lower, aliases.get(lower, part))
        if is_chord and len(key) == 1 and key.isalpha():
            # In a chord a letter names its key: ctrl+A is ctrl+a, not
            # ctrl+shift+a.
            key = key.lower()
        # Key names are case-sensitive in X11: f5 is F5, insert is Insert.
        resolved = next((name for name in (key, key.capitalize(), key.upper()) if name and _x11_keysym(name)), None)
        if not resolved:
            raise ValueError("unknown X11 key: " + part)
        if is_chord and idx < len(parts) - 1 and resolved in dedup_modifiers and resolved in normalized:
            continue
        normalized.append(resolved)
    return "+".join(normalized)


def send_rpc(value):
    protocol.write(json.dumps(value, ensure_ascii=False) + "\n")
    protocol.flush()


def reply(value):
    send_rpc({"jsonrpc": "2.0", "id": rpc_id, "result": {"content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}]}})


def command(args, **kwargs):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15, **kwargs).stdout


def release_input():
    global held_button, held_keys
    if held_button:
        subprocess.run(["xdotool", "mouseup", held_button], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        held_button = None
    if held_keys:
        subprocess.run(["xdotool", "keyup", "--", *held_keys], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        held_keys = []


def exit_driver():
    try:
        release_input()
        _close_last_launch()
    finally:
        os._exit(0)


def desktop_key(*keys, clear_modifiers=False):
    global held_keys
    held_keys = list(keys)
    try:
        result = subprocess.run(["xdotool", "key", *(["--clearmodifiers"] if clear_modifiers else []), "--", *keys], check=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=15)
        if b"No such key name" in result.stdout:
            raise ValueError("unknown key")
    finally:
        release_input()


def desktop_click(x, y):
    global held_button
    held_button = "1"
    try:
        command(["xdotool", "mousemove", str(x), str(y), "click", "1"])
    finally:
        release_input()


def stop_driver(*_):
    try:
        release_input()
        _close_last_launch()
    finally:
        raise SystemExit(0)


# Window classes of terminal emulators, matched case-insensitively: xterm,
# GNOME Terminal, Ptyxis, Konsole, kitty, Alacritty, Tilix, Terminator,
# WezTerm, foot and rxvt.
TERMINAL_CLASSES = "term|ptyxis|konsole|kitty|alacritty|tilix|wezterm|^foot|rxvt"
_TERMINAL_CLASS_RE = re.compile(TERMINAL_CLASSES, re.IGNORECASE)
_x11_handle = None


_X11_ERROR_HANDLER_TYPE = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)


def _x11_ignore_error(_display, _event):
    return 0


# Keep a module-level reference so GC never frees the C callback passed to XSetErrorHandler.
_x11_error_handler = _X11_ERROR_HANDLER_TYPE(_x11_ignore_error)


def _get_x11():
    global _x11_handle
    if _x11_handle is None:
        c = ctypes
        vp, ul, cl, ci, cu, cp, P = c.c_void_p, c.c_ulong, c.c_long, c.c_int, c.c_uint, c.c_char_p, c.POINTER
        lib = c.CDLL("libX11.so.6")
        lib.XSetErrorHandler.argtypes, lib.XSetErrorHandler.restype = [_X11_ERROR_HANDLER_TYPE], vp
        lib.XSetErrorHandler(_x11_error_handler)
        lib.XOpenDisplay.argtypes, lib.XOpenDisplay.restype = [cp], vp
        lib.XDefaultRootWindow.argtypes, lib.XDefaultRootWindow.restype = [vp], ul
        lib.XInternAtom.argtypes, lib.XInternAtom.restype = [vp, cp, ci], ul
        lib.XGetWindowProperty.argtypes = [vp, ul, ul, cl, cl, ci, ul, P(ul), P(ci), P(ul), P(ul), P(vp)]
        lib.XGetGeometry.argtypes, lib.XGetGeometry.restype = [vp, ul, P(ul), P(ci), P(ci), P(cu), P(cu), P(cu), P(cu)], ci
        lib.XTranslateCoordinates.argtypes, lib.XTranslateCoordinates.restype = [vp, ul, ul, ci, ci, P(ci), P(ci), P(ul)], ci
        lib.XStringToKeysym.argtypes, lib.XStringToKeysym.restype = [cp], ul
        lib.XFree.argtypes = lib.XCloseDisplay.argtypes = [vp]
        _x11_handle = lib
    return _x11_handle


def _x11_read_ulong_list(x11, display, wid, prop_name, req_type):
    atom = x11.XInternAtom(display, prop_name, 1)
    if not atom:
        return []
    c = ctypes
    kind, fmt, count, rest, data = c.c_ulong(), c.c_int(), c.c_ulong(), c.c_ulong(), c.c_void_p()
    if x11.XGetWindowProperty(display, int(wid), atom, 0, 4096, 0, req_type, c.byref(kind), c.byref(fmt), c.byref(count), c.byref(rest), c.byref(data)) != 0 or not data.value:
        return []
    try:
        if fmt.value != 32 or count.value == 0:
            return []
        values = c.cast(data, c.POINTER(c.c_ulong))
        return [int(values[i]) for i in range(count.value)]
    finally:
        x11.XFree(data)


def _x11_read_string_prop(x11, display, wid, atom, req_type, encoding="utf-8"):
    if not atom:
        return ""
    c = ctypes
    kind, fmt, count, rest, data = c.c_ulong(), c.c_int(), c.c_ulong(), c.c_ulong(), c.c_void_p()
    if x11.XGetWindowProperty(display, int(wid), atom, 0, 1024, 0, req_type, c.byref(kind), c.byref(fmt), c.byref(count), c.byref(rest), c.byref(data)) != 0 or not data.value:
        return ""
    try:
        if fmt.value != 8 or count.value == 0:
            return ""
        return c.string_at(data.value, count.value).decode(encoding, errors="replace")
    finally:
        x11.XFree(data)


def _with_x11(fn, default=None):
    try:
        x11 = _get_x11()
        display = x11.XOpenDisplay(None)
        if not display:
            return default
        try:
            return fn(x11, display)
        finally:
            x11.XCloseDisplay(display)
    except Exception:
        return default


def _x11_client_list_stacking():
    def _read(x11, dpy):
        root = x11.XDefaultRootWindow(dpy)
        wids = _x11_read_ulong_list(x11, dpy, root, b"_NET_CLIENT_LIST_STACKING", 33) or _x11_read_ulong_list(x11, dpy, root, b"_NET_CLIENT_LIST", 33)
        return [w for w in wids if w > 0]
    return _with_x11(_read, [])


def _x11_window_has_any_atom(wid, prop_name, atom_names):
    def _read(x11, dpy):
        atoms = set(_x11_read_ulong_list(x11, dpy, wid, prop_name, 4))
        return bool(atoms) and any((t := x11.XInternAtom(dpy, n, 1)) and t in atoms for n in atom_names)
    return _with_x11(_read, False)


def _window_is_shell(wid):
    return _x11_window_has_any_atom(wid, b"_NET_WM_WINDOW_TYPE", (
        b"_NET_WM_WINDOW_TYPE_DESKTOP",
        b"_NET_WM_WINDOW_TYPE_DOCK",
        b"_NET_WM_WINDOW_TYPE_SPLASH",
    ))


def _window_is_hidden(wid):
    return _x11_window_has_any_atom(wid, b"_NET_WM_STATE", (b"_NET_WM_STATE_HIDDEN",))


def _window_pid(wid):
    if not wid:
        return 0
    vals = _with_x11(lambda x11, dpy: _x11_read_ulong_list(x11, dpy, wid, b"_NET_WM_PID", 6), [])
    if vals and vals[0] > 0:
        return int(vals[0])
    try:
        found = subprocess.run(["xdotool", "getwindowpid", str(wid)], capture_output=True, text=True, timeout=5)
        if found.returncode == 0 and found.stdout.strip().isdigit():
            return int(found.stdout.strip())
    except Exception:
        pass
    return 0


def _window_title(wid):
    if not wid:
        return ""
    def _read(x11, dpy):
        u8, nm = x11.XInternAtom(dpy, b"UTF8_STRING", 1), x11.XInternAtom(dpy, b"_NET_WM_NAME", 1)
        if u8 and nm:
            t = _x11_read_string_prop(x11, dpy, wid, nm, u8, "utf-8").strip("\x00")
            if t:
                return t
        return _x11_read_string_prop(x11, dpy, wid, 39, 31, "latin1").strip("\x00")
    title = _with_x11(_read, "")
    if title:
        return title
    try:
        found = subprocess.run(["xdotool", "getwindowname", str(wid)], capture_output=True, text=True, timeout=5)
        if found.returncode == 0:
            return found.stdout.rstrip("\r\n")
    except Exception:
        pass
    return ""


def _window_wm_class(wid):
    if not wid:
        return "", ""
    raw = _with_x11(lambda x11, dpy: _x11_read_string_prop(x11, dpy, wid, 67, 31, "latin1"), "")
    parts = [p for p in raw.split("\x00") if p]
    return (parts[0], parts[1]) if len(parts) >= 2 else ((parts[0], parts[0]) if parts else ("", ""))


_xres_handle = False


class _XResClientIdSpec(ctypes.Structure):
    _fields_ = [("client", ctypes.c_ulong), ("mask", ctypes.c_ulong)]


class _XResClientIdValue(ctypes.Structure):
    _fields_ = [("spec", _XResClientIdSpec), ("length", ctypes.c_long), ("value", ctypes.POINTER(ctypes.c_uint32))]


def _get_xres():
    global _xres_handle
    if _xres_handle is False:
        try:
            lib = ctypes.CDLL("libXRes.so.1")
            lib.XResQueryClientIds.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.POINTER(_XResClientIdSpec), ctypes.POINTER(ctypes.c_long), ctypes.POINTER(ctypes.POINTER(_XResClientIdValue))]
            lib.XResQueryClientIds.restype = ctypes.c_int
            lib.XResClientIdsDestroy.argtypes = [ctypes.c_long, ctypes.POINTER(_XResClientIdValue)]
            lib.XResClientIdsDestroy.restype = None
            _xres_handle = lib
        except Exception:
            _xres_handle = None
    return _xres_handle


def _xres_window_pid(wid):
    if not wid:
        return 0
    xres = _get_xres()
    if xres is None:
        return None
    def _read(_x11, dpy):
        spec, num_ids, cids = _XResClientIdSpec(client=int(wid), mask=2), ctypes.c_long(0), ctypes.POINTER(_XResClientIdValue)()
        if xres.XResQueryClientIds(dpy, 1, ctypes.byref(spec), ctypes.byref(num_ids), ctypes.byref(cids)) != 0:
            return None
        found = 0
        if num_ids.value > 0 and cids:
            try:
                for idx in range(num_ids.value):
                    if (cids[idx].spec.mask & 2) and cids[idx].length > 0 and cids[idx].value:
                        found = int(cids[idx].value[0])
                        break
            finally:
                xres.XResClientIdsDestroy(num_ids.value, cids)
        return found if found > 0 else 0
    return _with_x11(_read, None)


def _atspi_corroborates_window_pid(candidate_pid, wid):
    if not candidate_pid or int(candidate_pid) <= 0 or not wid or globals().get("pyatspi") is None:
        return False
    try:
        wg = _window_geometry(wid)
        if wg is None or wg[2] <= 0 or wg[3] <= 0:
            return False
        for ow in _enumerate_x11_windows():
            if str(ow) != str(wid) and _window_pid(str(ow)) != int(candidate_pid) and _window_geometry(str(ow)) == wg:
                return False
        for app in pyatspi.Registry.getDesktop(0):
            if _safe_app_pid(app) == int(candidate_pid):
                for win in _collect_atspi_windows(app, deadline=time.monotonic() + 0.35):
                    r = _atspi_frame_rect(win)
                    if r is not None and sum(abs(a - b) for a, b in zip(r, wg)) <= 24:
                        return True
    except Exception:
        return False
    return False


def _verified_window_pid(wid):
    """Return independently verified owner PID (> 0) for X11 window wid, or 0."""
    if not wid:
        return 0
    prop_pid, xres_pid = _window_pid(wid), _xres_window_pid(wid)
    if xres_pid is not None:
        if xres_pid <= 0 or (prop_pid > 0 and prop_pid != xres_pid):
            return 0
        return int(xres_pid)
    if prop_pid <= 0:
        return 0
    if _atspi_corroborates_window_pid(prop_pid, wid):
        return int(prop_pid)
    parent_wid = _window_transient_for(wid)
    if parent_wid > 0 and str(parent_wid) != str(wid) and _window_pid(str(parent_wid)) == prop_pid:
        if _atspi_corroborates_window_pid(prop_pid, str(parent_wid)):
            return int(prop_pid)
    return 0


def _window_role(wid):
    def _read(x11, dpy):
        ra = x11.XInternAtom(dpy, b"WM_WINDOW_ROLE", 1)
        if not ra:
            return ""
        r = _x11_read_string_prop(x11, dpy, wid, ra, 31, "latin1").strip("\x00")
        if r:
            return r
        u8 = x11.XInternAtom(dpy, b"UTF8_STRING", 1)
        return _x11_read_string_prop(x11, dpy, wid, ra, u8, "utf-8").strip("\x00") if u8 else ""
    return _with_x11(_read, "") if wid else ""


def _window_transient_for(wid):
    vals = _with_x11(lambda x11, dpy: _x11_read_ulong_list(x11, dpy, wid, b"WM_TRANSIENT_FOR", 33), []) if wid else []
    return int(vals[0]) if vals and int(vals[0]) > 0 else 0


def _window_is_dialog(wid):
    if not wid:
        return False
    if _x11_window_has_any_atom(wid, b"_NET_WM_WINDOW_TYPE", (b"_NET_WM_WINDOW_TYPE_DIALOG",)):
        return True
    if _x11_window_has_any_atom(wid, b"_NET_WM_STATE", (b"_NET_WM_STATE_MODAL",)):
        return True
    return _window_transient_for(wid) > 0


def _proc_stat_info(pid):
    if not pid or int(pid) <= 0:
        return None
    try:
        with open(f"/proc/{int(pid)}/stat", "r", encoding="utf-8", errors="replace") as fh:
            raw = fh.read()
        rparen = raw.rfind(")")
        if rparen < 0:
            return None
        fields = raw[rparen + 2:].split()
        if len(fields) < 20 or fields[0] in ("Z", "X", "x"):
            return None
        return fields[0], int(fields[11]) + int(fields[12]), int(fields[19])
    except Exception:
        return None


def _proc_start_ticks(pid):
    info = _proc_stat_info(pid)
    return info[2] if info is not None else None


def _proc_is_cpu_busy(pid, sample_sec=0.05):
    first = _proc_stat_info(pid)
    if first is None:
        return False
    time.sleep(max(0.01, sample_sec))
    second = _proc_stat_info(pid)
    if second is None or second[2] != first[2]:
        return False
    return (second[1] - first[1]) >= 2


def _gtk_chooser_atspi_usable(pid):
    if globals().get("pyatspi") is None or not pid or int(pid) <= 0:
        return False
    if _dbus_peer_ping_pid(pid, timeout_ms=DBUS_PEER_PING_TIMEOUT_MS) is False:
        return False
    if _proc_is_cpu_busy(pid, sample_sec=0.05):
        return False
    return not _atspi_cache_oversized(pid, max_items=FILE_CHOOSER_CACHE_CAP, timeout_ms=260)


def _gio_read_entry_text(conn, canc, dl, nb, np, gio, glib):
    cc = _dbus_call(conn, canc, dl, nb, np, _DBUS_PROPS, "Get", params=glib.Variant("(ss)", (_ATSPI_TXT, "CharacterCount")), sig="(v)", flags=gio.DBusCallFlags.NONE)
    cc = int((cc.unpack() if hasattr(cc, "unpack") else cc) or 0)
    if cc <= 0:
        return "", 0
    return _dbus_call(conn, canc, dl, nb, np, _ATSPI_TXT, "GetText", params=glib.Variant("(ii)", (0, min(cc, VALUE_CAP + 1))), sig="(s)", flags=gio.DBusCallFlags.NONE), cc


def _gio_entry_is_search(conn, canc, dl, nb, np, role, anc, nf):
    if role in ("search", "search box", "search text") or any(a in ("split pane", "search bar", "tool bar", "toolbar") for a in anc):
        return True
    try:
        at = _dbus_call(conn, canc, dl, nb, np, _ATSPI_ACC, "GetAttributes", sig="(a{ss})", flags=nf) or {}
        if any("search" in str(at.get(k, "")).lower() for k in ("id", "class", "widget-name", "xml-roles", "tag")):
            return True
    except Exception:
        pass
    try:
        for cb, cp in _dbus_call(conn, canc, dl, nb, np, _ATSPI_ACC, "GetChildren", sig="(a(so))", flags=nf):
            if _dbus_call(conn, canc, dl, cb or nb, cp, _ATSPI_ACC, "GetRoleName", sig="(s)", flags=nf) == "icon":
                return True
    except Exception:
        pass
    return False


def _gio_find_gtk_chooser_entry(target_pid, timeout_ms=550):
    gio, glib = globals().get("Gio"), globals().get("GLib")
    if gio is None or glib is None or not target_pid or int(target_pid) <= 0:
        return None
    dl = time.monotonic() + (max(60, int(timeout_ms)) / 1000.0)
    conn, canc, tmr = _open_a11y_dbus_connection(dl)
    if conn is None:
        return None
    pa = globals().get("pyatspi")
    eb, sb, fb = 1 << int(getattr(pa, "STATE_EDITABLE", 7)), 1 << int(getattr(pa, "STATE_SHOWING", 25)), 1 << int(getattr(pa, "STATE_FOCUSED", 12))
    lr, nf = {int(getattr(pa, "RELATION_LABELLED_BY", 2)), 2, 4}, gio.DBusCallFlags.NONE
    try:
        matched, _ = _find_pid_a11y_buses(conn, canc, target_pid, dl)
        q = []
        for ab, ap in matched:
            for wb, wp in reversed(_dbus_call(conn, canc, dl, ab, ap, _ATSPI_ACC, "GetChildren", sig="(a(so))", flags=nf)):
                wr = _dbus_call(conn, canc, dl, wb or ab, wp, _ATSPI_ACC, "GetRoleName", sig="(s)", flags=nf)
                if wr in ("dialog", "file chooser"):
                    q.append((wb or ab, wp, (wr,)))
        ents, seen = [], 0
        while q and seen < 260:
            if int((dl - time.monotonic()) * 1000) <= 20 or (canc is not None and canc.is_cancelled()):
                break
            nb, np, anc = q.pop(0)
            seen += 1
            nr = _dbus_call(conn, canc, dl, nb, np, _ATSPI_ACC, "GetRoleName", sig="(s)", flags=nf)
            if nr in ("table", "tree", "tree table", "list", "list box", "search bar", "tool bar", "toolbar"):
                continue
            sw = _dbus_call(conn, canc, dl, nb, np, _ATSPI_ACC, "GetState", sig="(au)", flags=nf)
            low = int(sw[0]) if sw else 0
            if (low & eb) and (low & sb):
                if _gio_entry_is_search(conn, canc, dl, nb, np, nr, anc, nf):
                    continue
                try:
                    rels = _dbus_call(conn, canc, dl, nb, np, _ATSPI_ACC, "GetRelationSet", sig="(a(ua(so)))", flags=nf)
                    lbl = any(int(rt) in lr and bool(rtg) for rt, rtg in rels)
                except Exception:
                    lbl = False
                try:
                    tv, cc = _gio_read_entry_text(conn, canc, dl, nb, np, gio, glib)
                except Exception:
                    continue
                ents.append({"bus": nb, "path": np, "value": tv, "complete": len(tv) == cc and cc <= TEXT_CAP and len(tv.encode("utf-8")) <= VALUE_CAP, "focused": bool(low & fb), "labelled": lbl})
                continue
            for cb, cp in _dbus_call(conn, canc, dl, nb, np, _ATSPI_ACC, "GetChildren", sig="(a(so))", flags=nf):
                q.append((cb or nb, cp, anc + (nr,)))
        if not ents:
            return None
        pool = [e for e in ents if e["labelled"]] or ents
        return pool[0] if len(pool) == 1 else {"ambiguous": True}
    except Exception:
        return None
    finally:
        _close_a11y_dbus_connection(conn, canc, tmr)


def _gio_read_and_focus_entry(entry_ref, grab_focus=False, timeout_ms=220):
    gio, glib = globals().get("Gio"), globals().get("GLib")
    nb = (entry_ref.get("bus") or "") if isinstance(entry_ref, dict) else ""
    np = (entry_ref.get("path") or "") if isinstance(entry_ref, dict) else ""
    if gio is None or glib is None or not nb or not np:
        return None, False
    dl = time.monotonic() + (max(60, int(timeout_ms)) / 1000.0)
    conn, canc, tmr = _open_a11y_dbus_connection(dl)
    if conn is None:
        return None, False
    fb = 1 << int(getattr(globals().get("pyatspi"), "STATE_FOCUSED", 12))
    nf = gio.DBusCallFlags.NONE
    try:
        if grab_focus:
            _dbus_call(conn, canc, dl, nb, np, _ATSPI_CMP, "GrabFocus", sig="(b)", flags=nf)
        sw = _dbus_call(conn, canc, dl, nb, np, _ATSPI_ACC, "GetState", sig="(au)", flags=nf)
        tv, _ = _gio_read_entry_text(conn, canc, dl, nb, np, gio, glib)
        return tv, bool((int(sw[0]) if sw else 0) & fb)
    except Exception:
        return None, False
    finally:
        _close_a11y_dbus_connection(conn, canc, tmr)


def _chooser_window_still_open(ws):
    if not ws:
        return False
    try:
        if not _window_exists(ws):
            return False
        ow = {str(w) for w in _enumerate_x11_windows()}
        return not (ow and ws not in ow)
    except Exception:
        return True


def _await_file_chooser_settle(dialog_win, pid, expected_start_ticks=None, timeout=FILE_CHOOSER_SETTLE_TIMEOUT):
    ws = str(dialog_win).strip()
    if not ws:
        return True
    dl = time.monotonic() + max(0.0, min(float(timeout), FILE_CHOOSER_SETTLE_TIMEOUT))
    fs = _proc_stat_info(pid)
    if expected_start_ticks is not None and fs is not None and fs[2] != expected_start_ticks:
        return not _chooser_window_still_open(ws)
    lt = fs[1] if fs is not None else None
    idle = None
    while time.monotonic() < dl:
        time.sleep(0.08)
        if not _chooser_window_still_open(ws):
            return True
        sn = _proc_stat_info(pid)
        if sn is None or (expected_start_ticks is not None and sn[2] != expected_start_ticks):
            return not _chooser_window_still_open(ws)
        if lt is not None and sn[1] <= lt:
            if idle is None:
                idle = time.monotonic()
            elif (time.monotonic() - idle) >= FILE_CHOOSER_IDLE_GRACE:
                return not _chooser_window_still_open(ws)
        else:
            idle = None
        lt = sn[1]
    return not _chooser_window_still_open(ws)


def _empty_chooser_state(ws, fpid, check_active=True):
    rn, rc = _window_wm_class(ws)
    try:
        act = (active_window() == ws) if check_active else True
    except Exception:
        act = not check_active
    return {"window": _window_title(ws) or GTK_FILE_CHOOSER_ROLE, "app": rc or rn or (_proc_comm(fpid) if fpid > 0 else ""), "pid": fpid, "focused": None, "elements": [], "omitted": 0, "truncated": False, "loading": False, "window_id": ws, "active": act, "accessibility_off": accessibility_is_off()}


def _x11_gtk_file_chooser_state(win_id, target_pid, is_targeted=False):
    ws = str(win_id).strip()
    vpid = _verified_window_pid(ws)
    if vpid <= 0 or (target_pid and int(target_pid) > 0 and vpid != int(target_pid)):
        if is_targeted:
            xpid = _xres_window_pid(ws)
            actual = vpid or (int(xpid) if xpid and xpid > 0 else 0)
            if actual > 0 and target_pid and actual != int(target_pid):
                raise RuntimeError(f"COMPUTER_WINDOW_MISMATCH: window_id {ws} belongs to pid {actual}, not {target_pid}")
            raise RuntimeError(f"COMPUTER_WINDOW_MISMATCH: cannot verify owner pid for window_id {ws} (expected pid {target_pid})")
        return _empty_chooser_state(ws, _window_pid(ws), check_active=True)
    st = _proc_start_ticks(vpid)
    if st is None:
        return _empty_chooser_state(ws, int(vpid), check_active=is_targeted)
    rn, rc = _window_wm_class(ws)
    try:
        act = True if not is_targeted else (active_window() == ws)
    except Exception:
        act = not is_targeted
    ge = _gio_find_gtk_chooser_entry(vpid) if not _proc_is_cpu_busy(vpid, sample_sec=0.03) else None
    pref = {"x11_chooser": "path", "window": ws, "pid": int(vpid), "start_ticks": st}
    cref = {"x11_chooser": "confirm", "window": ws, "pid": int(vpid), "start_ticks": st}
    xref = {"x11_chooser": "cancel", "window": ws, "pid": int(vpid), "start_ticks": st}
    loc = {"ref": pref, "role": "text", "name": "Location", "value_complete": True, "editable": True}
    fmeta = None
    if isinstance(ge, dict) and ge.get("ambiguous"):
        pref["ambiguous_entry"] = True
    elif ge is not None:
        pref["atspi_entry"] = {"bus": ge["bus"], "path": ge["path"]}
        rv = ge["value"]
        loc["value"] = rv if len(rv) <= TEXT_CAP else rv[:TEXT_CAP] + "…"
        loc["value_complete"] = bool(ge["complete"])
        if ge["focused"]:
            loc["states"] = ["focused"]
            fmeta = {"role": "text", "name": "Location", "text_tail": rv[-1500:]}
    return {"window": _window_title(ws) or GTK_FILE_CHOOSER_ROLE, "app": rc or rn or _proc_comm(vpid), "pid": int(vpid), "focused": fmeta, "elements": [loc, {"ref": cref, "role": "push button", "name": "Confirm", "states": ["default"]}, {"ref": xref, "role": "push button", "name": "Cancel"}], "omitted": 0, "truncated": False, "loading": False, "window_id": ws, "active": act, "accessibility_off": False}


def stage_clipboard_text(value):
    paste_text(value, send_keys=False)


def read_clipboard_bytes():
    obs = subprocess.run(["xclip", "-selection", "clipboard", "-out"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2)
    return obs.stdout if obs.returncode == 0 else None


def _clipboard_matches(value):
    try:
        return read_clipboard_bytes() == value.encode("utf-8")
    except Exception:
        return False


def _verify_chooser_target(ewin, epid, estart):
    if estart is None:
        return False
    try:
        cw = active_window()
    except Exception:
        return False
    if not cw or cw != ewin or _verified_window_pid(cw) != epid:
        return False
    cs = _proc_start_ticks(epid)
    return cs is not None and cs == estart and _window_role(cw) == GTK_FILE_CHOOSER_ROLE


def _is_gtk_file_chooser_response_button(node):
    if _safe_role_name(node) != "push button":
        return False
    try:
        st = node.getState()
        if (df := getattr(pyatspi, "STATE_IS_DEFAULT", None)) is not None and st.contains(df):
            return True
        if any((fl := getattr(pyatspi, k, None)) is not None and st.contains(fl) for k in ("STATE_EXPANDABLE", "STATE_HAS_POPUP", "STATE_CHECKABLE")):
            return False
    except Exception:
        pass
    cur = getattr(node, "parent", None)
    for depth in range(6):
        if cur is None:
            break
        role = _safe_role_name(cur)
        if role in ("tool bar", "scroll pane", "split pane", "table", "tree table", "list", "page tab list"):
            return False
        try:
            vals = " ".join(v.lower() for a in (cur.getAttributes() or ()) if isinstance(a, str) and ":" in a for k, v in (a.split(":", 1),) if k.strip().lower() in ("class", "id"))
        except Exception:
            vals = ""
        if any(t in vals for t in ("pathbar", "path-bar", "toolbar", "places", "sidebar")):
            return False
        if "action-area" in vals or (depth == 0 and role in ("header bar", "title bar")):
            return True
        cur = getattr(cur, "parent", None)
    return False


def _handle_x11_file_chooser_action(request, active_win, pid):
    global outcome
    ref = request.get("ref") or {}
    ctrl, rwin, rstart = ref.get("x11_chooser"), str(ref.get("window", "")).strip(), ref.get("start_ticks")
    if rstart is None:
        return dict(STALE_RES)
    try:
        rstart, rpid = int(rstart), int(ref.get("pid", 0) or 0)
    except (TypeError, ValueError):
        return dict(STALE_RES)
    if not rwin or rpid <= 0 or pid <= 0 or rpid != pid or (active_win and str(active_win).strip() != rwin) or not _verify_chooser_target(rwin, rpid, rstart):
        return dict(STALE_RES)

    if request["kind"] == "apply":
        if ctrl != "path":
            return {"status": "unsupported"}
        if ref.get("ambiguous_entry"):
            return dict(AMBIG_ENTRY_RES)
        val = request.get("value")
        if not isinstance(val, str) or len(val.encode("utf-8")) > VALUE_CAP:
            return {"status": "unsupported", "error": "Desktop literal exceeds input capability"}
        exp = request.get("expected_value", "")
        had_obs = isinstance(ref.get("atspi_entry"), dict)
        eref = ref.get("atspi_entry") if had_obs else None
        if eref is None and not _proc_is_cpu_busy(rpid, sample_sec=0.03):
            fe = _gio_find_gtk_chooser_entry(rpid)
            if isinstance(fe, dict) and fe.get("ambiguous"):
                return dict(AMBIG_ENTRY_RES)
            if fe is not None:
                eref = {"bus": fe["bus"], "path": fe["path"]}
        if eref is not None:
            ct, foc = _gio_read_and_focus_entry(eref, grab_focus=False)
            if ct is not None:
                if had_obs and ct != exp:
                    return dict(STALE_RES)
                if not foc:
                    _, foc = _gio_read_and_focus_entry(eref, grab_focus=True)
                    if not foc:
                        return {"status": "unsupported", "error": "Location entry could not be focused"}
                    time.sleep(0.2)
        elif exp not in (None, ""):
            return dict(STALE_RES)
        if screen_locked():
            raise RuntimeError(SCREEN_LOCKED_MSG)
        if not _verify_chooser_target(rwin, rpid, rstart):
            return dict(STALE_RES)
        if val:
            stage_clipboard_text(val)
            if not _verify_chooser_target(rwin, rpid, rstart):
                clear_clipboards()
                return dict(STALE_RES)
            if not _clipboard_matches(val):
                clear_clipboards()
                return {"status": "unsupported", "error": "Clipboard contents changed before paste"}
        try:
            desktop_key("End", "shift+Home", clear_modifiers=True)
        except Exception:
            if val:
                clear_clipboards()
            return {"status": "unsupported", "error": "Location entry text could not be selected"}
        if eref is not None:
            _, sf = _gio_read_and_focus_entry(eref, grab_focus=False, timeout_ms=120)
            if sf is False and _dbus_peer_ping_pid(rpid, timeout_ms=80) is True:
                if val:
                    clear_clipboards()
                return dict(STALE_RES)
        if screen_locked():
            if val:
                clear_clipboards()
            raise RuntimeError(SCREEN_LOCKED_MSG)
        if not _verify_chooser_target(rwin, rpid, rstart):
            if val:
                clear_clipboards()
            return dict(STALE_RES)
        if val and not _clipboard_matches(val):
            clear_clipboards()
            return {"status": "unsupported", "error": "Clipboard contents changed before paste"}
        with stage:
            outcome = "unknown"
        try:
            desktop_key("ctrl+v" if val else "BackSpace", clear_modifiers=True)
        except Exception:
            return {"status": "unknown", "error": "Desktop replacement outcome is unknown"}
        with stage:
            outcome = "confirmed"
        if eref is None and not _proc_is_cpu_busy(rpid, sample_sec=0.04):
            fa = _gio_find_gtk_chooser_entry(rpid)
            if isinstance(fa, dict) and not fa.get("ambiguous"):
                eref = {"bus": fa["bus"], "path": fa["path"]}
        atxt = None
        if eref is not None:
            atxt, _ = _gio_read_and_focus_entry(eref, grab_focus=False)
            if atxt is not None and atxt != val:
                time.sleep(0.08)
                atxt, _ = _gio_read_and_focus_entry(eref, grab_focus=False)
        if atxt is None:
            return {"status": "confirmed", "readback_verified": False, "note": "Location input was queued while directory enumeration is busy; click Confirm next without re-typing or relying on an unrepainted screenshot."}
        if atxt != val:
            return {"status": "confirmed", "error": "Exact readback failed after replacement; the field now reads " + json.dumps(atxt[:TEXT_CAP], ensure_ascii=False)}
        return {"status": "confirmed", "readback_verified": True}

    if request["kind"] == "press":
        if ctrl not in ("confirm", "cancel", "path"):
            return {"status": "unsupported"}
        if screen_locked():
            raise RuntimeError(SCREEN_LOCKED_MSG)
        if not _verify_chooser_target(rwin, rpid, rstart):
            return dict(STALE_RES)
        if ctrl == "path":
            eref = ref.get("atspi_entry") if isinstance(ref.get("atspi_entry"), dict) else None
            if eref is None and not _proc_is_cpu_busy(rpid, sample_sec=0.02):
                fe = _gio_find_gtk_chooser_entry(rpid)
                if isinstance(fe, dict) and not fe.get("ambiguous"):
                    eref = {"bus": fe["bus"], "path": fe["path"]}
            if eref is not None:
                _gio_read_and_focus_entry(eref, grab_focus=True)
            with stage:
                outcome = "confirmed"
            return {"status": "confirmed"}
        with stage:
            outcome = "unknown"
        try:
            desktop_key("Return" if ctrl == "confirm" else "Escape", clear_modifiers=True)
        except Exception:
            return {"status": "unknown", "error": "Desktop click outcome is unknown"}
        with stage:
            outcome = "confirmed"
        if not _await_file_chooser_settle(rwin, rpid, expected_start_ticks=rstart):
            return {"status": "dialog_open", "dialog_closed": False, "error": "Confirmation input was sent, but the file dialog remained open; observe the dialog before continuing"}
        return {"status": "confirmed", "dialog_closed": True}
    return {"status": "unsupported"}


def _window_geometry(wid):
    if not wid:
        return None
    def _read(x11, dpy):
        c = ctypes
        root, child = c.c_ulong(), c.c_ulong()
        rx, ry, dx, dy = c.c_int(), c.c_int(), c.c_int(), c.c_int()
        w, h, bd, dp = c.c_uint(), c.c_uint(), c.c_uint(), c.c_uint()
        if x11.XGetGeometry(dpy, int(wid), c.byref(root), c.byref(rx), c.byref(ry), c.byref(w), c.byref(h), c.byref(bd), c.byref(dp)) != 0:
            if x11.XTranslateCoordinates(dpy, int(wid), root.value, 0, 0, c.byref(dx), c.byref(dy), c.byref(child)) != 0:
                return int(dx.value), int(dy.value), int(w.value), int(h.value)
            return int(rx.value), int(ry.value), int(w.value), int(h.value)
        return None
    g = _with_x11(_read, None)
    if g is not None:
        return g
    try:
        found = subprocess.run(["xdotool", "getwindowgeometry", "--shell", str(wid)], capture_output=True, text=True, timeout=5)
        if found.returncode == 0:
            geo = dict(line.split("=", 1) for line in found.stdout.split() if "=" in line)
            return int(geo["X"]), int(geo["Y"]), int(geo["WIDTH"]), int(geo["HEIGHT"])
    except Exception:
        pass
    return None


def _proc_comm(pid):
    if not pid or pid <= 0:
        return ""
    try:
        with open(f"/proc/{int(pid)}/comm", "r", encoding="utf-8", errors="replace") as f:
            return f.read().strip()
    except OSError:
        return ""


def _atspi_app_names():
    names = {}
    if "pyatspi" not in globals():
        return names
    try:
        desktop = pyatspi.Registry.getDesktop(0)
    except Exception:
        return names
    for app in _iter_children(desktop):
        pid = _safe_app_pid(app)
        name = _safe_node_name(app)
        if pid > 0 and name:
            names[int(pid)] = name
    return names


def _enumerate_x11_windows():
    """Return top-level X11 window IDs in bottom-to-top order."""
    wids = _x11_client_list_stacking()
    if wids:
        return list(dict.fromkeys(wids))
    if shutil.which("wmctrl"):
        try:
            found = subprocess.run(["wmctrl", "-lp"], capture_output=True, text=True, timeout=5)
            if found.returncode == 0:
                parsed = []
                for line in found.stdout.splitlines():
                    cols = line.split()
                    if cols:
                        try:
                            wid = int(cols[0], 16)
                            if wid > 0:
                                parsed.append(wid)
                        except ValueError:
                            continue
                if parsed:
                    return list(dict.fromkeys(parsed))
        except Exception:
            pass
    try:
        found = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", ""], capture_output=True, text=True, timeout=5)
        if found.returncode == 0:
            parsed = [int(tok) for tok in found.stdout.split() if tok.isdigit() and int(tok) > 0]
            return list(dict.fromkeys(parsed))
    except Exception:
        pass
    return []


def list_x11_windows():
    """List open X11 desktop windows with pid, title, app_name, bounds, and active flag."""
    active_win = active_window()
    wids = _enumerate_x11_windows()
    if active_win.isdigit() and int(active_win) > 0 and int(active_win) not in wids:
        wids.append(int(active_win))
    atspi_names = _atspi_app_names()
    windows = []
    for idx, wid in enumerate(wids):
        if _window_is_shell(wid):
            continue
        geom = _window_geometry(wid)
        if geom is None and not _window_exists(wid):
            # Transient window disappeared after enumeration; skip cleanly.
            continue
        pid = _window_pid(wid)
        title = _window_title(wid)
        res_name, res_class = _window_wm_class(wid)
        app_name = atspi_names.get(pid) or res_class or res_name or _proc_comm(pid)
        is_active = active_win == str(wid)
        entry = {
            "window_id": wid,
            "pid": pid,
            "title": title,
            "app_name": app_name,
            "is_on_screen": not _window_is_hidden(wid),
            "active": is_active,
            "z_index": len(wids) + 1 if is_active else idx + 1,
        }
        if geom is not None:
            gx, gy, gw, gh = geom
            entry["bounds"] = {"x": gx, "y": gy, "width": gw, "height": gh}
        windows.append(entry)
    windows.sort(key=lambda item: (1 if item["active"] else 0, item["z_index"], item["window_id"]), reverse=True)
    return windows


def _window_exists(wid):
    found = subprocess.run(["xdotool", "getwindowgeometry", str(wid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    return found.returncode == 0


FOCUS_SETTLE_TIMEOUT = 1.5
FOCUS_SETTLE_POLL = 0.05


def focus_x11_window(wid_str, expected_pid_str=""):
    """Validate and activate an X11 window by ID, respecting screen lock and journal invariants."""
    global outcome
    wid_clean = str(wid_str).strip()
    if not wid_clean.isdigit() or int(wid_clean) <= 0:
        raise ValueError("invalid window_id")
    wid_clean = str(int(wid_clean))
    expected_pid = 0
    if expected_pid_str:
        pid_clean = str(expected_pid_str).strip()
        if not pid_clean.isdigit() or int(pid_clean) <= 0:
            raise ValueError("invalid pid")
        expected_pid = int(pid_clean)
    if not _window_exists(wid_clean):
        raise ValueError("window_id " + wid_clean + " not found")
    if expected_pid > 0:
        actual_pid = _window_pid(wid_clean)
        if actual_pid != expected_pid:
            if actual_pid > 0:
                raise ValueError(f"window_id {wid_clean} belongs to pid {actual_pid}, not {expected_pid}")
            raise ValueError(f"cannot verify owner pid for window_id {wid_clean} (expected pid {expected_pid})")
    begin_input()
    if active_window() == wid_clean:
        return wid_clean.encode()
    subprocess.run(["xdotool", "windowactivate", wid_clean], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
    deadline = time.monotonic() + FOCUS_SETTLE_TIMEOUT
    while True:
        current = active_window()
        if current == wid_clean:
            return wid_clean.encode()
        if time.monotonic() >= deadline:
            break
        time.sleep(FOCUS_SETTLE_POLL)
    current = active_window()
    if current == wid_clean:
        return wid_clean.encode()
    # xdotool windowactivate completed and X11 reported the resulting active
    # window, so the outcome is known (for example, a modal dialog blocked the
    # parent window from taking focus). Mark status as failed rather than
    # unknown so the Operation is not permanently write-latched.
    with stage:
        outcome = "failed"
    if current:
        title = _window_title(current)
        detail = f'window_id {current} "{title}"' if title else f"window_id {current}"
        raise RuntimeError(
            f"window_id {wid_clean} could not be focused because {detail} remained active "
            f"(a modal dialog may be blocking it); act on the active window first"
        )
    raise RuntimeError(f"window_id {wid_clean} did not become the active window")


def window_is_terminal(window):
    """Report whether the single X11 window belongs to a terminal emulator by
    reading its WM_CLASS property directly via libX11 instead of scanning all
    desktop windows."""
    if not window:
        return False
    res_name, res_class = _window_wm_class(window)
    if res_name or res_class:
        return any(_TERMINAL_CLASS_RE.search(part) for part in (res_name, res_class) if part)
    terminals = subprocess.run(["xdotool", "search", "--class", TERMINAL_CLASSES], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=5).stdout.split()
    return window in terminals


def accessibility_is_off():
    found = subprocess.run(["gsettings", "get", "org.gnome.desktop.interface", "toolkit-accessibility"], capture_output=True, text=True, timeout=5) if shutil.which("gsettings") else None
    return bool(found and found.returncode == 0 and found.stdout.strip() == "false")


def clear_clipboards():
    global clipboards
    for owner in clipboards:
        try:
            owner.terminate()
            owner.wait(timeout=3)
        except Exception:
            try:
                owner.kill()
            except Exception:
                pass
    clipboards = []


def paste_text(value, send_keys=True):
    global clipboards
    chord, final_return, selections = "ctrl+v", False, ("clipboard",)
    active = active_window() if send_keys else ""
    if send_keys and window_is_terminal(active):
        # Terminals differ in their paste chord, and ctrl+v in a shell inserts
        # the next key literally. Every one pastes on shift+Insert, some from
        # the primary selection, so both selections hold the text. Other
        # windows keep their primary selection: a GTK field that loses it
        # also drops the selected text that the paste should replace.
        chord, selections = "shift+Insert", ("clipboard", "primary")
        if value.endswith("\n"):
            value, final_return = value[:-1], True
    clear_clipboards()
    for selection in selections:
        # -quiet stays in the foreground: no detached selection owner escapes
        # the Computer-owned process tree. It stays alive until replacement or
        # cleanup.
        owner = subprocess.Popen(["xclip", "-quiet", "-selection", selection, "-in"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        owner.stdin.write(value.encode("utf-8"))
        owner.stdin.close()
        clipboards.append(owner)
    deadline = time.monotonic() + 3
    for selection in selections:
        while True:
            observed = subprocess.run(["xclip", "-selection", selection, "-out"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3)
            if observed.returncode == 0 and observed.stdout == value.encode("utf-8"):
                break
            if time.monotonic() > deadline:
                raise RuntimeError("clipboard readback mismatch; text was not pasted")
            time.sleep(.02)
    if not send_keys:
        return
    if value:
        desktop_key(chord, clear_modifiers=True)
    if final_return:
        desktop_key("Return", clear_modifiers=True)


APPS = {
    "firefox": ["firefox"],
    "chromium": ["chromium"],
    "chromium-browser": ["chromium-browser"],
    "google-chrome": ["google-chrome"],
    "libreoffice-writer": ["libreoffice", "--writer"],
    "libreoffice-calc": ["libreoffice", "--calc"],
    "libreoffice-impress": ["libreoffice", "--impress"],
    "gnome-text-editor": ["gnome-text-editor"],
    "gedit": ["gedit"],
    "gnome-calculator": ["gnome-calculator"],
    "galculator": ["galculator"],
    "eog": ["eog"],
    "evince": ["evince"],
    "nautilus": ["nautilus"],
    "gnome-terminal": ["gnome-terminal"],
    "mousepad": ["mousepad"],
    "thunar": ["thunar"],
    "xfce4-terminal": ["xfce4-terminal"],
}


LAUNCH_SETTLE_SECONDS = 0.8
LAUNCH_POLL_INTERVAL = 0.02
LAUNCH_STDERR_RAW_LIMIT = 65536
LAUNCH_ERROR_TEXT_LIMIT = 500
JOURNAL_STDOUT_SOCKET = "/run/systemd/journal/stdout"
JOURNAL_PROBE_RETRIES = 6
JOURNAL_READ_RETRIES = 6
JOURNAL_RETRY_INTERVAL = 0.03

# Benign dynamic-loader preload noise emitted by every subprocess when
# /etc/ld.so.preload references a missing library. Filtered before deciding
# whether meaningful stderr exists and before truncating error text.
_LD_PRELOAD_NOISE_RE = re.compile(r"^ERROR:\s+ld\.so:\s+object\s+.+\s+cannot be preloaded\b")


class LaunchError(RuntimeError):
    """A desktop launch failed with a confirmed exit status or exec error."""


last_launch = None
_journal_sink_ready = None


def _close_last_launch():
    global last_launch
    if last_launch is not None:
        err_file = last_launch.get("stderr_file")
        if err_file is not None:
            try:
                err_file.close()
            except OSError:
                pass
        last_launch = None


def _compact_stderr(text):
    lines = [s for line in text.splitlines() if (s := line.strip()) and not _LD_PRELOAD_NOISE_RE.match(s)]
    summary = "; ".join(lines)
    if len(summary) > LAUNCH_ERROR_TEXT_LIMIT:
        summary = "…" + summary[-(LAUNCH_ERROR_TEXT_LIMIT - 1):]
    return summary


def _read_file_stderr(err_file, limit=LAUNCH_STDERR_RAW_LIMIT):
    if err_file is None:
        return ""
    try:
        size = os.fstat(err_file.fileno()).st_size
        if size <= 0:
            return ""
        err_file.seek(max(0, size - limit))
        raw = err_file.read(limit)
    except OSError:
        return ""
    return _compact_stderr(raw.decode("utf-8", errors="replace"))


def _open_journal_stream(tag):
    """Open a systemd-journald stdout stream socket matching sd_journal_stream_fd()."""
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(JOURNAL_STDOUT_SOCKET)
        sock.shutdown(socket.SHUT_RD)
        # Standard 7-line header: identifier, unit_id, priority (3=LOG_ERR),
        # level_prefix (0), forward_to_syslog/kmsg/console (0).
        sock.sendall(f"{tag}\n\n3\n0\n0\n0\n0\n".encode("ascii"))
        return sock
    except OSError:
        sock.close()
        raise


def _query_journal_raw(tag, env=None, lines=200):
    try:
        result = subprocess.run(
            ["journalctl", "--user", "-q", "--no-pager", "-o", "cat", "-t", tag, "-n", str(lines)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            timeout=2,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return result.stdout.decode("utf-8", errors="replace") if result.returncode == 0 and result.stdout else ""


def _read_journal_stderr(tag, env=None, retries=JOURNAL_READ_RETRIES):
    if not tag:
        return ""
    saw_noise_only = False
    for attempt in range(max(1, retries)):
        raw = _query_journal_raw(tag, env=env)
        if raw.strip():
            compacted = _compact_stderr(raw)
            if compacted:
                return compacted
            # Allow one brief tick for a trailing error line after preload noise.
            if saw_noise_only or attempt + 1 >= retries:
                return ""
            saw_noise_only = True
        if attempt + 1 < retries:
            time.sleep(JOURNAL_RETRY_INTERVAL)
    return ""


def _journal_sink_available(env=None):
    """Verify once per driver session that journald stream entries are readable."""
    global _journal_sink_ready
    if _journal_sink_ready is not None:
        return _journal_sink_ready
    path = env.get("PATH") if env else None
    if not shutil.which("journalctl", path=path) or not os.path.exists(JOURNAL_STDOUT_SOCKET):
        _journal_sink_ready = False
        return False
    probe_tag = "linger-probe-" + uuid.uuid4().hex[:16]
    try:
        with _open_journal_stream(probe_tag) as sock:
            sock.sendall(b"ok\n")
    except OSError:
        _journal_sink_ready = False
        return False
    for attempt in range(max(1, JOURNAL_PROBE_RETRIES)):
        if "ok" in _query_journal_raw(probe_tag, env=env, lines=5).splitlines():
            _journal_sink_ready = True
            return True
        if attempt + 1 < JOURNAL_PROBE_RETRIES:
            time.sleep(JOURNAL_RETRY_INTERVAL)
    _journal_sink_ready = False
    return False


def _format_exit_error(label, returncode, stderr_text):
    status = f"killed by signal {-returncode}" if returncode < 0 else f"exited with status {returncode}"
    return f"{label} failed ({status}): {stderr_text}" if stderr_text else f"{label} failed ({status})"


def _systemd_user_bus_has_owner():
    if "Gio" not in globals() or "GLib" not in globals():
        return False
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        owned = bus.call_sync(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "NameHasOwner",
            GLib.Variant("(s)", ("org.freedesktop.systemd1",)),
            GLib.VariantType.new("(b)"),
            Gio.DBusCallFlags.NO_AUTO_START,
            300,
            None,
        )
        return bool(owned.unpack()[0])
    except Exception:
        return False


def _systemd_user_reachable(env):
    """Report whether systemd-run --user can reach an active user manager.

    Checks both the user manager's private socket and D-Bus NameHasOwner for
    org.freedesktop.systemd1 (without triggering activation) so containers and
    sessions with a broken user bus fall back to detached launch cleanly.
    """
    if not shutil.which("systemd-run", path=env.get("PATH")):
        return False
    runtime_dir = env.get("XDG_RUNTIME_DIR")
    if not runtime_dir:
        return False
    private_sock = os.path.join(runtime_dir, "systemd", "private")
    try:
        if not stat.S_ISSOCK(os.stat(private_sock).st_mode):
            return False
    except OSError:
        return False
    return _systemd_user_bus_has_owner()


def launch_env():
    """Environment for launched desktop applications.

    Preserves the session environment and fills standard XDG_RUNTIME_DIR and
    DBUS_SESSION_BUS_ADDRESS defaults when the user bus socket exists, so
    desktop launchers and snapd tracking scopes can reach systemd --user.
    """
    env = os.environ.copy()
    runtime_dir = env.get("XDG_RUNTIME_DIR")
    if not runtime_dir:
        candidate = f"/run/user/{os.getuid()}"
        try:
            info = os.stat(candidate)
            if stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid():
                runtime_dir = candidate
                env["XDG_RUNTIME_DIR"] = runtime_dir
        except OSError:
            pass
    if not env.get("DBUS_SESSION_BUS_ADDRESS") and runtime_dir:
        bus_path = os.path.join(runtime_dir, "bus")
        try:
            if stat.S_ISSOCK(os.stat(bus_path).st_mode):
                env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=" + bus_path
        except OSError:
            pass
    return env


def _systemd_scope_command(args):
    # Launch inside a transient user .scope under app.slice rather than a
    # transient .service:
    # - Matches the systemd XDG desktop app layout (app-<launcher>-<id>.scope),
    #   preserving the caller's environment and allowing Snap apps (such as
    #   Ubuntu's snap Firefox) to create their snap.<pkg>.<app>-<uuid>.scope
    #   tracking cgroup instead of failing inside a non-snap .service unit.
    # - Scopes keep all descendants alive after short-lived launchers like
    #   xdg-open/gio exit, without needing KillMode=process, and survive the
    #   driver process group or daemon stopping.
    return [
        "systemd-run", "--user", "--scope", "--quiet", "--collect",
        "--slice=app.slice",
        "--unit=app-linger-" + uuid.uuid4().hex + ".scope",
        "--", *args,
    ]


def _open_stderr_sink(env):
    """Return (stderr_fd_obj, close_after_spawn, journal_tag, err_file).

    Prefers a native systemd-journald stream socket when journalctl --user
    readback is verified: zero /tmp disk growth over long-lived GUI app
    lifetimes, zero SIGPIPE, zero SIG_IGN inheritance, and zero relay processes.
    Falls back to an unlinked TemporaryFile on non-systemd/container hosts or
    when user journal readback is unavailable.
    """
    if _journal_sink_available(env=env):
        tag = "linger-launch-" + uuid.uuid4().hex[:16]
        try:
            return _open_journal_stream(tag), True, tag, None
        except OSError:
            pass
    err_file = tempfile.TemporaryFile()
    return err_file, False, None, err_file


def _spawn_and_settle(argv, env, label, settle_seconds=None):
    if settle_seconds is None:
        settle_seconds = LAUNCH_SETTLE_SECONDS
    stderr_target, close_after_spawn, journal_tag, err_file = _open_stderr_sink(env)
    try:
        proc = subprocess.Popen(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=stderr_target,
            env=env,
            start_new_session=True,
            close_fds=True,
        )
    except OSError as error:
        stderr_target.close()
        raise LaunchError(f"{label} failed to start: {error}") from error
    if close_after_spawn:
        # The child owns its dup'd fd 2 connected to journald; close the parent
        # socket immediately so the driver retains no fd to the stream.
        stderr_target.close()

    deadline = time.monotonic() + max(0.0, settle_seconds)
    rc = proc.poll()
    while rc is None and time.monotonic() < deadline:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(LAUNCH_POLL_INTERVAL, remaining))
        rc = proc.poll()
    if rc is not None and rc != 0:
        if journal_tag is not None:
            stderr_text = _read_journal_stderr(journal_tag, env=env)
        else:
            stderr_text = _read_file_stderr(err_file)
            err_file.close()
        return proc, rc, stderr_text, None, None

    if rc is None:
        # Reap a long-lived child if it exits later while the driver is still
        # running, avoiding zombie entries without blocking launch().
        threading.Thread(target=proc.wait, daemon=True).start()
    return proc, rc, "", err_file, journal_tag


def launch(args, settle_seconds=None):
    global last_launch
    _close_last_launch()
    env = launch_env()
    label = os.path.basename(args[0]) if args else "launch"
    argv = _systemd_scope_command(args) if _systemd_user_reachable(env) else args
    proc, rc, stderr_text, err_file, journal_tag = _spawn_and_settle(
        argv, env, label, settle_seconds=settle_seconds
    )
    if rc is not None and rc != 0:
        raise LaunchError(_format_exit_error(label, rc, stderr_text))

    last_launch = {
        "label": label,
        "proc": proc,
        "stderr_file": err_file,
        "journal_tag": journal_tag,
        "env": env,
    }


def launch_error(mode="open"):
    """Diagnostic failure detail for the most recent launch(), if any.

    Only inspects stderr once the launched process has actually exited. A still-
    running process (for example cold-start Firefox taking >8s) must not pollute
    a timeout with harmless startup stderr or ld.so.preload warnings.
    """
    if last_launch is None:
        return ""
    proc = last_launch["proc"]
    rc = proc.poll()
    if rc is None:
        return ""
    label = last_launch["label"]
    journal_tag = last_launch.get("journal_tag")
    if journal_tag is not None:
        stderr_text = _read_journal_stderr(journal_tag, env=last_launch.get("env"), retries=2)
    else:
        stderr_text = _read_file_stderr(last_launch.get("stderr_file"))
    if rc != 0:
        return _format_exit_error(label, rc, stderr_text)
    if mode == "open" and stderr_text:
        return stderr_text
    return ""


def native_action(name, args):
    global outcome, held_button, held_keys
    if name == "probe":
        if os.environ.get("XDG_SESSION_TYPE") == "wayland":
            raise ValueError("Local Linux desktop requires the signed-in user's X11 session; Wayland is not supported")
        if not os.environ.get("DISPLAY"):
            raise ValueError("Local Linux desktop requires DISPLAY; start the Computer from the signed-in user's X11 session")
        for executable in ["xdotool", "import", "xclip"]:
            if not shutil.which(executable):
                raise ValueError("Local Linux desktop dependency is missing: " + executable)
        if missing:
            raise ValueError("Local Linux AT-SPI is unavailable: " + missing)
        command(["xdotool", "getdisplaygeometry"])
        return b"ready"
    if name == "reset":
        release_input()
        clear_clipboards()
        _close_last_launch()
        return b"ok"
    if name == "launch-error":
        mode = args[0] if args else "open"
        return launch_error(mode).encode("utf-8")
    if name == "screenshot":
        return command(["import", "-window", "root", "png:-"])
    if name == "accessibility":
        # GNOME's switch, off by default: Firefox and Chrome then expose no
        # controls at all. Other desktops have no such setting to report.
        return b"off" if accessibility_is_off() else b""
    if name == "list-windows":
        return json.dumps(list_x11_windows(), ensure_ascii=False).encode("utf-8")
    if name == "window-pid":
        if args and str(args[0]).strip():
            raw_wid = str(args[0]).strip()
            if not raw_wid.isdigit() or int(raw_wid) <= 0:
                raise ValueError("invalid window_id")
            wid = str(int(raw_wid))
            if not _window_exists(wid):
                return b""
        else:
            wid = active_window()
        if not wid:
            return b""
        pid = _window_pid(wid)
        return str(pid).encode() if pid > 0 else b""
    if name in {"active-window", "window-title"}:
        # A desktop without an active window reads as empty, so a launch
        # from it can still be checked: any window that appears is new.
        if name == "window-title" and args and str(args[0]).strip():
            raw_wid = str(args[0]).strip()
            if not raw_wid.isdigit() or int(raw_wid) <= 0:
                raise ValueError("invalid window_id")
            window = str(int(raw_wid))
        else:
            window = active_window()
        if not window or name == "active-window":
            return window.encode()
        return command(["xdotool", "getwindowname", window])
    if name == "semantic-ui":
        answer(args[0])
        return None
    if name == "focus-window":
        if not args or len(args) > 2:
            raise ValueError("focus-window requires window_id")
        focused_win = focus_x11_window(args[0], args[1] if len(args) == 2 else "")
        outcome = "confirmed"
        return focused_win
    if name == "run":
        if not args or args[0] not in APPS or len(args) > 2:
            raise ValueError("unsupported application")
        argv = list(APPS[args[0]])
        if len(args) == 2:
            if not os.path.isabs(args[1]) or "\0" in args[1]: raise ValueError("application path must be absolute")
            argv.append(args[1])
        if not shutil.which(argv[0]):
            alt = {"chromium": "chromium-browser", "chromium-browser": "chromium"}.get(args[0])
            if alt and shutil.which(alt):
                argv[0] = alt
            else:
                raise ValueError("application is not installed: " + args[0])
        begin_input(); launch(argv)
    elif name == "open":
        uri = urlsplit(args[0])
        if uri.scheme not in {"http", "https", "file"}: raise ValueError("unsupported URL scheme")
        if uri.scheme == "file":
            path = os.path.realpath(unquote(uri.path))
            if uri.netloc or os.path.commonpath([path, os.path.expanduser("~")]) != os.path.expanduser("~"):
                raise ValueError("local URL must be inside the user's home")
        elif not uri.netloc: raise ValueError("web URL must have a host")
        if not shutil.which("xdg-open"): raise ValueError("URL launcher is not installed: xdg-open")
        begin_input(); launch(["xdg-open", args[0]])
    elif name == "type":
        if len(args) != 1: raise ValueError("type requires text")
        # Refuse before begin_input: oversized text sends nothing.
        if len(args[0].encode()) > 65536: raise ValueError("text exceeds 64 KiB")
        begin_input(); paste_text(args[0])
    elif name in {"click", "move", "drag"}:
        width, height = map(int, command(["xdotool", "getdisplaygeometry"]).split())
        coordinates = list(map(int, args[:4] if name == "drag" else args[:2]))
        if len(coordinates) != (4 if name == "drag" else 2): raise ValueError("missing coordinates")
        if any(x < 0 or x >= (width if i % 2 == 0 else height) for i, x in enumerate(coordinates)):
            raise ValueError("coordinates are outside the screenshot")
        argv = ["xdotool", "mousemove", str(coordinates[0]), str(coordinates[1])]
        if name == "click":
            button = {"left": "1", "middle": "2", "right": "3"}.get(args[2] if len(args) == 3 else "left")
            if not button: raise ValueError("invalid button")
            argv += ["click", button]
        if name == "drag":
            argv += ["mousedown", "1", "sleep", "0.15"]
            for n in range(1, 21):
                argv += ["mousemove", str(round(coordinates[0]+(coordinates[2]-coordinates[0])*n/20)), str(round(coordinates[1]+(coordinates[3]-coordinates[1])*n/20)), "sleep", "0.02"]
            argv += ["mouseup", "1"]
        begin_input()
        held_button = "1" if name == "drag" else button if name == "click" else None
        try:
            command(argv)
        finally:
            release_input()
    elif name == "key":
        if len(args) != 1:
            raise ValueError("invalid key")
        key = normalize_key(args[0])
        chooser_win = ""
        chooser_pid = 0
        chooser_start = None
        if key in ("Return", "KP_Enter", "Escape"):
            cur_win = active_window()
            if cur_win and _window_role(cur_win) == GTK_FILE_CHOOSER_ROLE:
                chooser_win = cur_win
                chooser_pid = _verified_window_pid(cur_win) or _window_pid(cur_win)
                chooser_start = _proc_start_ticks(chooser_pid)
        begin_input()
        desktop_key(key)
        outcome = "confirmed"
        if chooser_win:
            closed = _await_file_chooser_settle(chooser_win, chooser_pid, expected_start_ticks=chooser_start)
            if not closed:
                return b"dialog_open"
        return b""
    elif name == "scroll":
        direction, count = args[0], int(args[1])
        if direction not in {"up", "down"} or not 1 <= count <= 100: raise ValueError("invalid scroll")
        # The wheel scrolls whatever is under the pointer; a pointer left on
        # the top bar or another window would scroll nothing the Agent sees.
        window = active_window()
        if window:
            geometry = dict(line.split("=", 1) for line in command(["xdotool", "getwindowgeometry", "--shell", window]).decode().split())
            pointer = dict(line.split("=", 1) for line in command(["xdotool", "getmouselocation", "--shell"]).decode().split())
            left, top, width, height = (int(geometry[k]) for k in ("X", "Y", "WIDTH", "HEIGHT"))
            x, y = int(pointer["X"]), int(pointer["Y"])
            if not (left <= x < left + width and top <= y < top + height):
                begin_input(); command(["xdotool", "mousemove", str(left + width // 2), str(top + height // 2)])
        begin_input(); command(["xdotool", "click", "--repeat", str(count), "4" if direction == "up" else "5"])
    else:
        raise ValueError("unsupported native desktop command")
    outcome = "confirmed"
    return b""


def run_server():
    global rpc_id, outcome
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request: continue
        rpc_id = request["id"]
        method = request.get("method")
        if method == "initialize":
            send_rpc({"jsonrpc":"2.0","id":rpc_id,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"linger-native-linux","version":"1"}}})
        elif method == "tools/list":
            send_rpc({"jsonrpc":"2.0","id":rpc_id,"result":{"tools":[{"name":"action","inputSchema":{"type":"object"}}]}})
        elif method == "tools/call":
            outcome = "unsupported"
            try:
                if request["params"]["name"] != "action": raise ValueError("unknown tool")
                values = request["params"]["arguments"]
                result = native_action(values["command"], values.get("args", []))
                if result is not None: reply({"status":"confirmed","output_base64":base64.b64encode(result).decode()})
            except LaunchError as error:
                # A confirmed non-zero exit or exec failure during launch means
                # the failure is known (not an unknown input outcome), so the
                # action journal stays unblocked and the real error surfaces.
                reply({"status":"failed","error":str(error)})
            except Exception as error:
                reply({"status":outcome,"error":str(error)})
        else:
            send_rpc({"jsonrpc":"2.0","id":rpc_id,"error":{"code":-32601,"message":"method not found"}})


if __name__ == "__main__":
    protocol = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)
    signal.signal(signal.SIGTERM, stop_driver)
    signal.signal(signal.SIGINT, stop_driver)
    run_server()
