package localtools

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// macLookupTimeout bounds the short system lookups below, which only add
// detail to a result and must never hold a call.
const macLookupTimeout = 3 * time.Second

// floatingPanelLayer is NSFloatingWindowLevel. A floating utility panel stays
// above ordinary windows without holding modal focus over the app's main window.
const floatingPanelLayer = 3

// modalPanelLayer is NSModalPanelWindowLevel. A window at this level is a
// modal dialog: it stays above the app's ordinary windows and takes the
// app's input until it closes.
const modalPanelLayer = 8

// minVisiblePanelSide excludes tiny tooltips, badges, and degenerate helper
// windows at elevated window levels, matching includeAppWindow.
const minVisiblePanelSide = 40.0

// minVisibleWindowAlpha excludes transparent helper/overlay windows that still
// appear in CGWindowListCopyWindowInfo with kCGWindowListOptionOnScreenOnly.
const minVisibleWindowAlpha = 0.01

// modalPanel is one visible floating or modal panel of an app.
type modalPanel struct {
	WindowID float64  `json:"window_id"`
	Title    string   `json:"title"`
	Layer    int      `json:"layer,omitempty"`
	Width    float64  `json:"width,omitempty"`
	Height   float64  `json:"height,omitempty"`
	Alpha    *float64 `json:"alpha,omitempty"`
}

const modalPanelScript = `ObjC.import('CoreGraphics');
function run(argv) {
	const pid = Number(argv[0]);
	const layers = new Set(argv.slice(1).map(Number));
	const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0);
	const list = raw ? (ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || []) : [];
	const out = [];
	for (const w of list) {
		if (w.kCGWindowOwnerPID !== pid || !layers.has(w.kCGWindowLayer)) continue;
		if (w.kCGWindowIsOnscreen === false) continue;
		const alpha = typeof w.kCGWindowAlpha === 'number' ? w.kCGWindowAlpha : 1;
		if (alpha <= 0.01) continue;
		const b = w.kCGWindowBounds || {};
		const width = Number(b.Width || 0), height = Number(b.Height || 0);
		if (width <= 40 || height <= 40) continue;
		out.push({window_id: w.kCGWindowNumber, title: w.kCGWindowName || '', layer: w.kCGWindowLayer, width: width, height: height, alpha: alpha});
	}
	return JSON.stringify(out);
}`

const windowDisplayScript = `ObjC.import('CoreGraphics');
function run(argv) {
	const pid = Number(argv[0]), wid = Number(argv[1]);
	const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionIncludingWindow, wid);
	const list = raw ? (ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || []) : [];
	if (!list.length) return JSON.stringify({found: false});
	const w = list[0];
	if (w.kCGWindowOwnerPID !== pid) return JSON.stringify({found: false});
	const b = w.kCGWindowBounds || {};
	const alpha = typeof w.kCGWindowAlpha === 'number' ? w.kCGWindowAlpha : 1;
	return JSON.stringify({
		found: true,
		on_screen: w.kCGWindowIsOnscreen === true,
		layer: Number(w.kCGWindowLayer || 0),
		alpha: alpha,
		width: Number(b.Width || 0),
		height: Number(b.Height || 0)
	});
}`

type windowDisplayInfo struct {
	Found    bool    `json:"found"`
	OnScreen bool    `json:"on_screen"`
	Layer    int     `json:"layer"`
	Alpha    float64 `json:"alpha"`
	Width    float64 `json:"width"`
	Height   float64 `json:"height"`
}

// lookupWindowDisplayInfo queries CoreGraphics metadata for a single window of
// pid to distinguish invisible, tiny, or floating overlays from blocking windows.
var lookupWindowDisplayInfo = func(ctx context.Context, pid int, windowID float64) (windowDisplayInfo, bool) {
	if runtime.GOOS != "darwin" || pid <= 0 || windowID <= 0 {
		return windowDisplayInfo{}, false
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", windowDisplayScript, strconv.Itoa(pid), strconv.FormatInt(int64(windowID), 10)).Output()
	if err != nil {
		return windowDisplayInfo{}, false
	}
	var info windowDisplayInfo
	if json.Unmarshal(out, &info) != nil || !info.Found {
		return windowDisplayInfo{}, false
	}
	return info, true
}

// nonBlockingOverlayWindow reports whether CoreGraphics proves windowID cannot
// be a visible blocking window (off-screen, transparent, tiny, or floating).
func nonBlockingOverlayWindow(ctx context.Context, pid int, windowID float64) bool {
	info, ok := lookupWindowDisplayInfo(ctx, pid, windowID)
	if !ok {
		return false
	}
	if !info.OnScreen || info.Alpha <= minVisibleWindowAlpha {
		return true
	}
	if info.Width <= minVisiblePanelSide || info.Height <= minVisiblePanelSide {
		return true
	}
	return info.Layer == floatingPanelLayer
}

func panelVisible(panel modalPanel) bool {
	if panel.Alpha != nil && *panel.Alpha <= minVisibleWindowAlpha {
		return false
	}
	if (panel.Width > 0 || panel.Height > 0) && (panel.Width <= minVisiblePanelSide || panel.Height <= minVisiblePanelSide) {
		return false
	}
	return true
}

func panelIsModal(panel modalPanel) bool {
	return panel.Layer == 0 || panel.Layer == modalPanelLayer
}

func panelIsOverlay(panel modalPanel) bool {
	return panel.Layer == 0 || panel.Layer == modalPanelLayer || panel.Layer == floatingPanelLayer
}

// modalPanels lists an app's visible floating and modal panels. Cua
// list_windows lists only layer-0 windows and a window's screenshot shows only
// that window, so a dialog an input opened is in neither: Bambu Studio's Send
// print job dialog was open while the Agent, seeing the main window unchanged,
// clicked the button that opens it again. A failed lookup lists none.
var modalPanels = func(ctx context.Context, pid int) []modalPanel {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", modalPanelScript, strconv.Itoa(pid), strconv.Itoa(modalPanelLayer), strconv.Itoa(floatingPanelLayer)).Output()
	if err != nil {
		return nil
	}
	var panels []modalPanel
	if json.Unmarshal(out, &panels) != nil {
		return nil
	}
	return panels
}

// isModalPanel reports whether window is a visible floating or modal panel of
// the app (layer 3 or layer 8). Cua's front-window checks and bring_to_front
// only know ordinary layer-0 windows, so both levels take app-level fronting.
func isModalPanel(ctx context.Context, pid, window any) bool {
	number, ok := pid.(float64)
	id, named := window.(float64)
	if !ok || !named {
		return false
	}
	for _, panel := range modalPanels(ctx, int(number)) {
		if panel.WindowID == id && panelVisible(panel) && panelIsOverlay(panel) {
			return true
		}
	}
	return false
}

// modalPanelNote names the app's open modal dialogs other than the window a
// call addressed, or is empty when there is none. Floating utility panels
// (layer 3), transparent or tiny helper windows, and untitled sibling overlays
// beside an already-addressed modal dialog are omitted so they do not mislead
// the Agent into thinking a non-blocking overlay is holding input.
func modalPanelNote(ctx context.Context, pid, window any) string {
	number, ok := pid.(float64)
	if !ok {
		return ""
	}
	panels := modalPanels(ctx, int(number))
	addressingModal := false
	for _, panel := range panels {
		if panel.WindowID == window && panelVisible(panel) && panelIsModal(panel) {
			addressingModal = true
			break
		}
	}
	var open []string
	for _, panel := range panels {
		if panel.WindowID == window || !panelVisible(panel) || !panelIsModal(panel) {
			continue
		}
		if addressingModal && strings.TrimSpace(panel.Title) == "" {
			continue
		}
		entry := fmt.Sprintf("window_id %v %q", panel.WindowID, panel.Title)
		if panel.Width > 0 && panel.Height > 0 {
			entry += fmt.Sprintf(" (%.0fx%.0f)", panel.Width, panel.Height)
		}
		open = append(open, entry)
	}
	if len(open) == 0 {
		return ""
	}
	return "This app has an open dialog: " + strings.Join(open, ", ") +
		". list_windows and a screenshot of another window do not show it. If your target did not respond or you expect a dialog, read it with get_window_state and that window_id; if it is an empty or non-interactive overlay, ignore it and continue with the target window."
}

// lsappListPID finds a running app in `lsappinfo list` output by its bundle
// path, or by the bundle's file name with or without ".app". open -a takes
// that file name while lsappinfo resolves only the display name, so an app
// whose two names differ, as BambuStudio.app "Bambu Studio" does, started
// and was then reported as not started.
func lsappListPID(list, app string) int {
	path := ""
	for line := range strings.SplitSeq(list, "\n") {
		line = strings.TrimSpace(line)
		if value, ok := strings.CutPrefix(line, `bundle path="`); ok {
			path = strings.TrimSuffix(value, `"`)
			continue
		}
		value, ok := strings.CutPrefix(line, "pid = ")
		if !ok || path == "" {
			continue
		}
		base := filepath.Base(path)
		matches := path == app || strings.EqualFold(base, app) || strings.EqualFold(strings.TrimSuffix(base, ".app"), app)
		field, _, _ := strings.Cut(value, " ")
		path = ""
		if pid, err := strconv.Atoi(field); matches && err == nil && pid > 0 {
			return pid
		}
	}
	return 0
}

const appPathScript = `ObjC.import('Foundation');
function run(argv) {
	const want = argv[0].toLowerCase();
	const fm = $.NSFileManager.defaultManager;
	const home = ObjC.unwrap($.NSHomeDirectory());
	for (const dir of ['/Applications', home + '/Applications', '/System/Applications', '/Applications/Utilities', '/System/Applications/Utilities']) {
		const items = ObjC.deepUnwrap(fm.contentsOfDirectoryAtPathError(dir, null)) || [];
		for (const item of items) {
			if (!item.endsWith('.app')) continue;
			const bundle = $.NSBundle.bundleWithPath(dir + '/' + item);
			if (bundle.isNil()) continue;
			for (const key of ['CFBundleDisplayName', 'CFBundleName']) {
				const value = bundle.objectForInfoDictionaryKey(key);
				if (!value.isNil() && ObjC.unwrap(value).toLowerCase() === want) return dir + '/' + item;
			}
		}
	}
	return '';
}`

// appPathByName finds an installed app by the name its bundle declares, for a
// name open -a does not know. It is empty when no app declares the name.
var appPathByName = func(ctx context.Context, name string) string {
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", appPathScript, name).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
