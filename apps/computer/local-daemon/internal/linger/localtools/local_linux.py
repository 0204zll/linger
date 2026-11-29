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
        raise RuntimeError("SCREEN_LOCKED: the screen is locked, so no input was sent; ask the user to unlock it")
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


def tree(root):
    """The window's shown nodes depth first, with the hidden ones that end a
    branch, and whether some were left out. The walk is bounded because each
    node costs a D-Bus call; a large web page still yields the browser toolbar
    and the top of the page."""
    result, seen, cut = [], set(), False
    def walk(node, depth):
        nonlocal cut
        identity = (node.app.bus_name, node.path)
        if identity in seen:
            return
        seen.add(identity)
        result.append(node)
        # A hidden node hides its subtree: SHOWING requires every ancestor to
        # show. Firefox keeps large hidden menus and panels ahead of the page.
        if depth > 0 and not node.getState().contains(pyatspi.STATE_SHOWING):
            return
        if depth >= DEPTH_CAP:
            cut = cut or node.childCount > 0
            return
        for child in node:
            if len(result) >= NODE_CAP:
                cut = True
                return
            walk(child, depth + 1)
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
            "org.freedesktop.DBus.Properties",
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
    c = ctypes
    x11 = c.CDLL("libX11.so.6")
    x11.XOpenDisplay.argtypes, x11.XOpenDisplay.restype = [c.c_char_p], c.c_void_p
    x11.XInternAtom.argtypes, x11.XInternAtom.restype = [c.c_void_p, c.c_char_p, c.c_int], c.c_ulong
    x11.XGetWindowProperty.argtypes = [c.c_void_p, c.c_ulong, c.c_ulong, c.c_long, c.c_long, c.c_int, c.c_ulong,
                                       c.POINTER(c.c_ulong), c.POINTER(c.c_int), c.POINTER(c.c_ulong), c.POINTER(c.c_ulong), c.POINTER(c.c_void_p)]
    x11.XFree.argtypes = [c.c_void_p]
    x11.XCloseDisplay.argtypes = [c.c_void_p]
    display = x11.XOpenDisplay(None)
    if not display:
        raise RuntimeError("no X11 display")
    try:
        atom = x11.XInternAtom(display, b"_GTK_FRAME_EXTENTS", 1)
        kind, size, count, rest, data = c.c_ulong(), c.c_int(), c.c_ulong(), c.c_ulong(), c.c_void_p()
        # 6 is XA_CARDINAL; format-32 values arrive as C longs.
        if atom and x11.XGetWindowProperty(display, int(window), atom, 0, 4, 0, 6, c.byref(kind), c.byref(size), c.byref(count), c.byref(rest), c.byref(data)) == 0 and data.value:
            if size.value == 32 and count.value == 4:
                values = c.cast(data, c.POINTER(c.c_long))
                left, top = values[0], values[2]
            x11.XFree(data)
    finally:
        x11.XCloseDisplay(display)
    return int(geometry["X"]) + left, int(geometry["Y"]) + top


def desktop_box(node, frame):
    """The node's screen rectangle as (x, y, width, height)."""
    component = node.queryComponent()
    box = component.getExtents(pyatspi.DESKTOP_COORDS)
    top = frame.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    if (top.x, top.y) != (0, 0):
        return box.x, box.y, box.width, box.height
    # GTK4 on X11 reports every control at the screen origin, so only its
    # position inside the window is real. A window that is truly at the
    # origin gets the same answer this way.
    window = active_window()
    if not window:
        raise RuntimeError("No active desktop window")
    x, y = window_origin(window)
    local = component.getExtents(pyatspi.WINDOW_COORDS)
    return x + local.x, y + local.y, local.width, local.height


def showing(node):
    state = node.getState()
    return state.contains(pyatspi.STATE_SHOWING) and enabled(state)


def focused(nodes):
    """The focused control and the end of its text, such as a field value or
    the last terminal output, so an input's effect reads back as text."""
    for node in nodes:
        if node.getState().contains(pyatspi.STATE_FOCUSED):
            item = {"role": node.getRoleName(), "name": node.name}
            try:
                text = node.queryText()
                tail = text.getText(max(0, text.characterCount - 1500), -1)
                # A document's final newline matters to the next edit; a
                # terminal's trailing blank screen does not.
                item["text_tail"] = tail.rstrip() if item["role"] == "terminal" else tail
            except NotImplementedError:
                pass
            return item
    return None


# Roles a person acts on. Their names and values make the window readable as
# text, so the Agent can act by element instead of by screenshot coordinates.
ACTIONABLE = {
    "push button", "toggle button", "check box", "radio button", "menu", "menu item",
    "check menu item", "radio menu item", "page tab", "link", "combo box", "list item",
    "table cell", "tree item", "spin button", "slider", "icon", "terminal",
}
TEXT_CAP, ELEMENT_CAP = 300, 250
MENU_ROLES = ("menu", "menu item", "check menu item")
DOCUMENT_ROLES = ("document web", "document frame")
STATIC_TEXT_ROLES = frozenset(("label", "text"))
WRAPPER_ROLES = frozenset(("panel", "filler", "grouping", "section", "box", "viewport", "scroll pane"))
# A request carries a value and the field's current value in one 64 KiB
# argument, and JSON can double each of them.
VALUE_CAP = 16000


def child_label(node, depth=0):
    """GTK rows and sidebar items carry their text in a child label."""
    for child in node:
        if child.getRoleName() in ("label", "text") and child.name:
            return child.name
        if depth < 1:
            found = child_label(child, depth + 1)
            if found:
                return found
    return ""


def _redundant_actionable_text(node, role, name):
    """Report whether a plain static text/label leaf repeats an enclosing
    actionable control's name through transparent wrapper containers."""
    if role not in STATIC_TEXT_ROLES or not name:
        return False
    ancestor = node.parent
    hops = 0
    while ancestor is not None and hops < 4:
        anc_role = ancestor.getRoleName()
        if anc_role in ACTIONABLE:
            anc_name = ancestor.name or child_label(ancestor)
            return anc_name == name
        if anc_role not in WRAPPER_ROLES:
            return False
        ancestor = ancestor.parent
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


def element(node, ref):
    role, name = node.getRoleName(), node.name
    state = node.getState()
    parent = node.parent
    if role == "label" and parent is not None and parent.getRoleName() in ACTIONABLE:
        return None  # Already the name of its control.
    if not state.contains(pyatspi.STATE_EDITABLE) and _redundant_actionable_text(node, role, name):
        return None  # Already carried by an enclosing actionable control.
    if not name and role in ACTIONABLE and role != "terminal":
        name = child_label(node)
        if not name and not state.contains(pyatspi.STATE_EDITABLE):
            return None
    item = {"ref": ref, "role": role, "name": name}
    if state.contains(pyatspi.STATE_EDITABLE) or role == "terminal":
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
        except NotImplementedError:
            pass
    elif role not in ACTIONABLE and not name:
        return None
    elif role not in ACTIONABLE and role not in ("label", "heading", "text", "status bar"):
        return None
    flags = [label for flag, label in ((pyatspi.STATE_FOCUSED, "focused"), (pyatspi.STATE_CHECKED, "checked"), (pyatspi.STATE_SELECTED, "selected"), (pyatspi.STATE_EXPANDED, "expanded")) if state.contains(flag)]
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


def main(request):
    global outcome
    if set(request) - {"kind", "target", "ref", "value", "expected_value"}:
        raise RuntimeError("Unexpected UI driver argument")
    parts = request["target"].split(":")
    if len(parts) != 2 or parts[0] != "atspi" or not (parts[1].isdigit() or parts[1] == "active"):
        raise RuntimeError("Invalid AT-SPI target")
    active_win = ""
    if parts[1] == "active":
        # The Agent sees screenshots, not process IDs; resolve the focused window.
        active_win = active_window()
        found = subprocess.run(["xdotool", "getwindowpid", active_win], capture_output=True, text=True, timeout=5) if active_win else subprocess.CompletedProcess([], 1, stdout="", stderr="")
        if found.returncode == 0 and found.stdout.strip().isdigit():
            pid = int(found.stdout.strip())
        else:
            # A freshly opened window can lack X focus. Use the one application
            # whose accessible frame is active, then give its window focus.
            apps = list(pyatspi.Registry.getDesktop(0))
            active = [a for a in apps if any(w.getRoleName() == "frame" and w.getState().contains(pyatspi.STATE_ACTIVE) for w in a)]
            if not active:
                # Otherwise the one ordinary application with a visible frame.
                shell = {"xfdesktop", "xfce4-panel", "xfwm4", "xfce4-session", "xfsettingsd"}
                active = [a for a in apps if a.name not in shell and any(w.getRoleName() == "frame" and showing(w) for w in a)]
            if len(active) != 1:
                raise RuntimeError("No single active desktop window")
            pid = active[0].get_process_id()
            windows = subprocess.run(["xdotool", "search", "--onlyvisible", "--pid", str(pid)], capture_output=True, text=True, timeout=5).stdout.split()
            if len(windows) != 1:
                raise RuntimeError("Active desktop window is ambiguous")
            active_win = windows[0]
            # A read never moves focus; only input claims the window.
            if request["kind"] not in ("state", "observe"):
                subprocess.run(["xdotool", "windowactivate", "--sync", windows[0]], check=True, timeout=5)
    else:
        pid = int(parts[1])
    apps = [a for a in pyatspi.Registry.getDesktop(0) if a.get_process_id() == pid]
    if len(apps) != 1:
        raise RuntimeError("AT-SPI process is unavailable or ambiguous")
    windows = [w for w in apps[0] if w.getRoleName() in ("frame", "dialog", "file chooser", "alert") and showing(w)]
    # The active window takes the input, such as an alert over Save As, or a
    # main window beside a Find dialog. One process can own several windows.
    frames = [w for w in windows if w.getState().contains(pyatspi.STATE_ACTIVE)]
    if not frames:
        # Without one, a modal dialog takes the input; otherwise the one frame.
        frames = [w for w in windows if w.getRoleName() != "frame"] or windows
    if len(frames) != 1:
        raise RuntimeError("AT-SPI window is unavailable or ambiguous")
    frame = frames[0]
    nodes, truncated = tree(frame)
    menu_open = any(n.getRoleName() in MENU_ROLES[1:] and showing(n) for n in nodes)
    def reference(node):
        return {"bus": node.app.bus_name, "window": frame.path, "path": node.path, "pid": pid}
    if request["kind"] == "observe":
        state, candidates = [], []
        for node in nodes:
            if not showing(node):
                continue
            role, name = node.getRoleName(), node.name
            if name:
                state.append(role + " " + name)
            candidate = {"ref": reference(node), "description": role + " " + name}
            if node.getState().contains(pyatspi.STATE_EDITABLE):
                if menu_open:
                    continue
                text = node.queryText()
                value = text.getText(0, -1)
                if len(value) != text.characterCount or len(value.encode()) > VALUE_CAP:
                    continue
                candidate.update(action="set_value", value=value, value_complete=True)
            elif role in MENU_ROLES + ("push button",):
                try:
                    action = node.queryAction()
                    indexes = [i for i in range(action.nActions) if action.getName(i) in ("click", "press", "activate")]
                    if len(indexes) != 1:
                        continue
                    candidate.update(action="click", action_index=indexes[0])
                except NotImplementedError:
                    continue
            else:
                continue
            candidates.append(candidate)
        return {"id": str(uuid.uuid4()), "target": request["target"], "window_ref": reference(frame), "window": frame.name, "focused": focused(nodes), "state_text": "\n".join(state), "candidates": candidates}
    if request["kind"] == "state":
        collected = []
        for node in nodes:
            # Disabled controls stay listed so the Agent knows they exist.
            if node is frame or not node.getState().contains(pyatspi.STATE_SHOWING):
                continue
            item = element(node, reference(node))
            if item is None:
                continue
            collected.append(item)
        compacted = compact_elements(collected)
        omitted = max(0, len(compacted) - ELEMENT_CAP)
        elements = compacted[:ELEMENT_CAP]
        # A page still loading has a busy document, or, while the browser waits
        # for the server, a shown tab frame with no document yet. Reading it
        # now would show the page before it.
        loading = any(n.getState().contains(pyatspi.STATE_SHOWING) and (
            (n.getRoleName() in DOCUMENT_ROLES and n.getState().contains(pyatspi.STATE_BUSY))
            or (n.getRoleName() == "internal frame" and not any(c.getRoleName() in DOCUMENT_ROLES for c in n))) for n in nodes)
        reply_state = {"window": frame.name, "app": apps[0].name, "focused": focused(nodes), "elements": elements, "omitted": omitted, "truncated": truncated, "loading": loading, "window_id": active_win}
        if not elements:
            reply_state["accessibility_off"] = accessibility_is_off()
        return reply_state
    def click_centre(node):
        # A centre click, like a person's, never blocks on a modal dialog the
        # control opens, unlike an AT-SPI doAction call on GTK. An open menu
        # covers other controls, so only a menu control may be clicked then.
        global outcome
        if menu_open and node.getRoleName() not in MENU_ROLES:
            return {"status": "stale_before_input"}
        x, y, width, height = desktop_box(node, frame)
        active = active_pid()
        if width <= 0 or height <= 0 or active != str(pid):
            return {"status": "stale_before_input"}
        begin_input()
        try:
            desktop_click(x + width // 2, y + height // 2)
        except Exception:
            return {"status": "unknown", "error": "Desktop click outcome is unknown"}
        outcome = "confirmed"
        return {"status": "confirmed"}
    if request["kind"] not in ("press", "apply"):
        raise RuntimeError("Unsupported UI driver method")
    matches = [n for n in nodes if reference(n) == request["ref"] and n.getState().contains(pyatspi.STATE_SHOWING)]
    if len(matches) != 1:
        return {"status": "stale_before_input"}
    node = matches[0]
    if not enabled(node.getState()):
        # Observations list disabled controls, so this is not a stale number.
        return {"status": "unsupported", "error": "the control is disabled; do the step that enables it first"}
    if request["kind"] == "press":
        return click_centre(node)
    if "value" in request:
        if menu_open:
            return {"status": "stale_before_input"}
        value = request["value"]
        if not isinstance(value, str) or len(value.encode()) > VALUE_CAP:
            return {"status": "unsupported", "error": "Desktop literal exceeds input capability"}
        if node.queryText().getText(0, -1) != request.get("expected_value"):
            return {"status": "stale_before_input"}
        # Pasting preserves Unicode and application undo.
        active = active_pid()
        if active != str(pid):
            return {"status": "stale_before_input"}
        if not node.getState().contains(pyatspi.STATE_FOCUSED):
            if not node.queryComponent().grabFocus():
                return {"status": "stale_before_input"}
            # GTK selects part of some fields just after focus arrives, such
            # as a file name without its extension; let that finish first.
            time.sleep(0.2)
        if len(value.encode()) > 65536:
            return {"status": "unsupported", "error": "text exceeds 64 KiB"}
        begin_input()
        try:
            desktop_key("ctrl+a", clear_modifiers=True)
            if not whole_selection(node):
                time.sleep(0.2)
                desktop_key("ctrl+a", clear_modifiers=True)
            if not whole_selection(node):
                # The GTK file chooser name field ignores select-all; typing
                # now would insert the value into the old name.
                desktop_key("End", "shift+Home", clear_modifiers=True)
            if not whole_selection(node):
                return {"status": "unsupported", "error": "the field's text could not be selected, so it was left unchanged; clear it with press_key and type_text"}
            if value:
                paste_text(value)
            else:
                desktop_key("BackSpace")
        except Exception:
            return {"status": "unknown", "error": "Desktop replacement outcome is unknown"}
        outcome = "confirmed"
        actual = node.queryText().getText(0, -1)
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
        # There is no event loop to keep the AT-SPI cache current, so
        # dispatch the signals queued since the last request, which would
        # otherwise pile up in this long-lived process, and clear the cache.
        events = GLib.MainContext.default()
        while events.pending():
            events.iteration(False)
        pyatspi.Registry.getDesktop(0).clearCache()
        result = main(json.loads(line))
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
    missing = None
except Exception as error:
    missing = str(error)


rpc_id = None
clipboards = []
held_button = None
held_keys = []


def normalize_key(chord):
    aliases = {"pagedown": "Next", "page_down": "Next", "pageup": "Prior", "page_up": "Prior",
               "enter": "Return", "return": "Return", "escape": "Escape", "esc": "Escape",
               "backspace": "BackSpace", "delete": "Delete", "tab": "Tab", "space": "space",
               "up": "Up", "down": "Down", "left": "Left", "right": "Right", "home": "Home", "end": "End"}
    aliases.update({"pgdn": "Next", "pgup": "Prior", "ins": "Insert", "del": "Delete"})
    modifiers = {"ctrl": "Control_L", "control": "Control_L", "alt": "Alt_L", "shift": "Shift_L", "super": "Super_L", "win": "Super_L", "meta": "Super_L"}
    x11 = ctypes.CDLL("libX11.so.6")
    x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
    x11.XStringToKeysym.restype = ctypes.c_ulong
    parts = chord.split("+")
    normalized = []
    for part in parts:
        key = modifiers.get(part.lower(), aliases.get(part.lower(), part))
        if len(parts) > 1 and len(key) == 1 and key.isalpha():
            # In a chord a letter names its key: ctrl+A is ctrl+a, not
            # ctrl+shift+a.
            key = key.lower()
        # Key names are case-sensitive in X11: f5 is F5, insert is Insert.
        key = next((name for name in (key, key.capitalize(), key.upper()) if name and x11.XStringToKeysym(name.encode())), None)
        if not key:
            raise ValueError("unknown X11 key: " + part)
        normalized.append(key)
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


def _get_x11():
    global _x11_handle
    if _x11_handle is None:
        lib = ctypes.CDLL("libX11.so.6")
        lib.XOpenDisplay.argtypes, lib.XOpenDisplay.restype = [ctypes.c_char_p], ctypes.c_void_p
        lib.XGetWindowProperty.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long, ctypes.c_int, ctypes.c_ulong,
            ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p),
        ]
        lib.XFree.argtypes = [ctypes.c_void_p]
        lib.XCloseDisplay.argtypes = [ctypes.c_void_p]
        _x11_handle = lib
    return _x11_handle


def window_is_terminal(window):
    """Report whether the single X11 window belongs to a terminal emulator by
    reading its WM_CLASS property directly via libX11 instead of scanning all
    desktop windows."""
    if not window:
        return False
    try:
        x11 = _get_x11()
        display = x11.XOpenDisplay(None)
        if display:
            try:
                c = ctypes
                kind, fmt, count, rest, data = c.c_ulong(), c.c_int(), c.c_ulong(), c.c_ulong(), c.c_void_p()
                # 67 is XA_WM_CLASS, 31 is XA_STRING.
                if x11.XGetWindowProperty(display, int(window), 67, 0, 128, 0, 31, c.byref(kind), c.byref(fmt), c.byref(count), c.byref(rest), c.byref(data)) == 0 and data.value:
                    try:
                        if fmt.value == 8 and count.value > 0:
                            raw = c.string_at(data.value, count.value).decode("latin1", errors="ignore")
                            parts = [p for p in raw.split("\x00") if p]
                            return any(_TERMINAL_CLASS_RE.search(part) for part in parts)
                    finally:
                        x11.XFree(data)
                return False
            finally:
                x11.XCloseDisplay(display)
    except Exception:
        pass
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


def paste_text(value):
    global clipboards
    chord, final_return, selections = "ctrl+v", False, ("clipboard",)
    active = active_window()
    if window_is_terminal(active):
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
    if value:
        desktop_key(chord, clear_modifiers=True)
    if final_return:
        desktop_key("Return", clear_modifiers=True)


APPS = {
    "firefox": ["firefox"], "libreoffice-writer": ["libreoffice", "--writer"],
    "libreoffice-calc": ["libreoffice", "--calc"], "libreoffice-impress": ["libreoffice", "--impress"],
    "gnome-text-editor": ["gnome-text-editor"], "gedit": ["gedit"], "nautilus": ["nautilus"],
    "gnome-terminal": ["gnome-terminal"], "mousepad": ["mousepad"], "thunar": ["thunar"], "xfce4-terminal": ["xfce4-terminal"],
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
    if name in {"active-window", "window-title"}:
        # A desktop without an active window reads as empty, so a launch
        # from it can still be checked: any window that appears is new.
        window = active_window()
        if not window or name == "active-window":
            return window.encode()
        return command(["xdotool", "getwindowname", window])
    if name == "semantic-ui":
        answer(args[0])
        return None
    if name == "run":
        if not args or args[0] not in APPS or len(args) > 2:
            raise ValueError("unsupported application")
        argv = list(APPS[args[0]])
        if len(args) == 2:
            if not os.path.isabs(args[1]) or "\0" in args[1]: raise ValueError("application path must be absolute")
            argv.append(args[1])
        if not shutil.which(argv[0]): raise ValueError("application is not installed: " + args[0])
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
        if len(args) != 1 or not args[0] or any(not part for part in args[0].split("+")): raise ValueError("invalid key")
        key = normalize_key(args[0])
        begin_input()
        desktop_key(key)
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
