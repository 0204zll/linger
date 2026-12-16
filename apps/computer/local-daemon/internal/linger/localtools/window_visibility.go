package localtools

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
	"unicode"
)

const (
	windowStateVisible      = "visible"
	windowStateFullyCovered = "fully_covered"
	windowStateMinimized    = "minimized"
	windowStateAppHidden    = "app_hidden"
	windowStateOtherSpace   = "other_space"
	windowStateUnknown      = "unknown"
)

const (
	windowVisibilityCacheTTL = 500 * time.Millisecond
	maxCoveringApps          = 3
	maxCoveringAppRunes      = 64
)

// windowOcclusionRecheckDelay bounds the debounce pause before confirming a
// shared browser occlusion error so transient window switches do not false-trip.
var windowOcclusionRecheckDelay = 300 * time.Millisecond

// windowOcclusionInfo describes structured occlusion diagnostics surfaced to
// the Agent when a shared everyday browser window cannot be read or driven.
type windowOcclusionInfo struct {
	State              string   `json:"state"`
	Browser            string   `json:"browser,omitempty"`
	WindowID           int64    `json:"window_id,omitempty"`
	OcclusionSensitive bool     `json:"occlusion_sensitive"`
	CoveringApps       []string `json:"covering_apps,omitempty"`
}

// windowOcclusionMeta is attached to _meta.window_occlusion on get_window_state
// responses when a shared everyday browser window is currently invisible.
type windowOcclusionMeta struct {
	State              string `json:"state"`
	Blocked            bool   `json:"blocked"`
	OcclusionSensitive bool   `json:"occlusion_sensitive"`
}

type windowVisibilityCacheEntry struct {
	info    windowOcclusionInfo
	checked time.Time
}

type windowOcclusionError struct {
	info windowOcclusionInfo
}

func (e *windowOcclusionError) Error() string {
	return formatWindowOccludedText(e.info)
}

func (e *windowOcclusionError) Unwrap() error {
	return errNotSent
}

type rect2D struct {
	x0, y0, x1, y1 float64
}

func (r rect2D) area() float64 {
	if r.x1 <= r.x0 || r.y1 <= r.y0 {
		return 0
	}
	return (r.x1 - r.x0) * (r.y1 - r.y0)
}

func (r rect2D) intersects(o rect2D) bool {
	return r.x0 < o.x1 && o.x0 < r.x1 && r.y0 < o.y1 && o.y0 < r.y1
}

// subtractRect removes the overlapping portion of cover from base, returning
// up to four non-overlapping residual rectangles.
func subtractRect(base, cover rect2D) []rect2D {
	if !base.intersects(cover) {
		return []rect2D{base}
	}
	ix0 := max(base.x0, cover.x0)
	iy0 := max(base.y0, cover.y0)
	ix1 := min(base.x1, cover.x1)
	iy1 := min(base.y1, cover.y1)
	var out []rect2D
	if iy0 > base.y0 {
		out = append(out, rect2D{base.x0, base.y0, base.x1, iy0})
	}
	if iy1 < base.y1 {
		out = append(out, rect2D{base.x0, iy1, base.x1, base.y1})
	}
	if ix0 > base.x0 {
		out = append(out, rect2D{base.x0, iy0, ix0, iy1})
	}
	if ix1 < base.x1 {
		out = append(out, rect2D{ix1, iy0, base.x1, iy1})
	}
	return out
}

func rectFromListedWindow(w listedWindow) (rect2D, bool) {
	if w.Bounds.X == nil || w.Bounds.Y == nil || w.Bounds.Width < 2 || w.Bounds.Height < 2 {
		return rect2D{}, false
	}
	x0 := *w.Bounds.X
	y0 := *w.Bounds.Y
	return rect2D{x0: x0, y0: y0, x1: x0 + w.Bounds.Width, y1: y0 + w.Bounds.Height}, true
}

var coveringAppErrorCodeRe = regexp.MustCompile(`\b(?:COMPUTER|BROWSER|UI|FILE_URL)_[A-Z0-9_]+\b`)

func sanitizeCoveringAppName(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if unicode.IsControl(r) {
			b.WriteByte(' ')
			continue
		}
		b.WriteRune(r)
	}
	cleaned := coveringAppErrorCodeRe.ReplaceAllString(b.String(), "")
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	if cleaned == "" {
		return ""
	}
	runes := []rune(cleaned)
	if len(runes) > maxCoveringAppRunes {
		cleaned = string(runes[:maxCoveringAppRunes])
	}
	return strings.TrimSpace(cleaned)
}

func isVisibilityExcludedWindow(ctx context.Context, w listedWindow, helperPID int) bool {
	if isHelperMacWindowForHelperPID(ctx, w, helperPID) {
		return true
	}
	if isCuaDriverOverlayWindow(w, windowsWindowIdentity{}) {
		return true
	}
	if w.Layer != 0 {
		return true
	}
	if w.Bounds.Width < 2 || w.Bounds.Height < 2 {
		return true
	}
	return false
}

// evaluateWindowVisibility computes the geometric visibility state and up to
// three front-to-back covering app names for targetWindowID from a full
// window-server snapshot.
func evaluateWindowVisibility(ctx context.Context, windows []listedWindow, targetWindowID float64, helperPID int) (state string, coveringApps []string) {
	if targetWindowID <= 0 || len(windows) == 0 {
		return windowStateUnknown, nil
	}
	targetIdx := slices.IndexFunc(windows, func(w listedWindow) bool {
		return w.WindowID == targetWindowID
	})
	if targetIdx < 0 {
		return windowStateUnknown, nil
	}
	target := windows[targetIdx]
	if target.Minimized {
		return windowStateMinimized, nil
	}
	if target.OnCurrentSpace != nil && !*target.OnCurrentSpace {
		return windowStateOtherSpace, nil
	}
	if !target.IsOnScreen {
		return windowStateAppHidden, nil
	}
	targetRect, ok := rectFromListedWindow(target)
	if !ok {
		return windowStateUnknown, nil
	}
	var above []listedWindow
	for _, w := range windows {
		if w.WindowID == target.WindowID {
			continue
		}
		if !w.IsOnScreen || w.Minimized {
			continue
		}
		if w.OnCurrentSpace != nil && !*w.OnCurrentSpace {
			continue
		}
		if w.ZIndex <= target.ZIndex {
			continue
		}
		if isVisibilityExcludedWindow(ctx, w, helperPID) {
			continue
		}
		if _, hasRect := rectFromListedWindow(w); !hasRect {
			continue
		}
		above = append(above, w)
	}
	if len(above) == 0 {
		return windowStateVisible, nil
	}
	slices.SortStableFunc(above, func(a, b listedWindow) int {
		return b.ZIndex - a.ZIndex
	})
	uncovered := []rect2D{targetRect}
	seenApp := map[string]bool{}
	for _, w := range above {
		coverRect, ok := rectFromListedWindow(w)
		if !ok || !targetRect.intersects(coverRect) {
			continue
		}
		var next []rect2D
		touched := false
		for _, piece := range uncovered {
			if piece.intersects(coverRect) {
				touched = true
				next = append(next, subtractRect(piece, coverRect)...)
			} else {
				next = append(next, piece)
			}
		}
		uncovered = next
		if touched && len(coveringApps) < maxCoveringApps {
			if name := sanitizeCoveringAppName(w.AppName); name != "" {
				key := strings.ToLower(name)
				if !seenApp[key] {
					seenApp[key] = true
					coveringApps = append(coveringApps, name)
				}
			}
		}
		if len(uncovered) == 0 {
			break
		}
	}
	var remainingArea float64
	for _, piece := range uncovered {
		remainingArea += piece.area()
	}
	if remainingArea <= 0 {
		return windowStateFullyCovered, coveringApps
	}
	return windowStateVisible, nil
}

func isWindowInvisibleState(state string, occlusionSensitive bool) bool {
	switch state {
	case windowStateMinimized, windowStateAppHidden, windowStateOtherSpace:
		return true
	case windowStateFullyCovered:
		return occlusionSensitive
	default:
		return false
	}
}

func isValidWindowOcclusionState(state string) bool {
	switch state {
	case windowStateVisible, windowStateFullyCovered, windowStateMinimized, windowStateAppHidden, windowStateOtherSpace, windowStateUnknown:
		return true
	default:
		return false
	}
}

// hasPopulatedWebContent reports whether a full browser window accessibility
// tree contains an AXWebArea or Document root with at least one descendant row.
func hasPopulatedWebContent(tree string) bool {
	rows := strings.Split(tree, "\n")
	indent := func(row string) int { return len(row) - len(strings.TrimLeft(row, " ")) }
	webIndent := -1
	for _, row := range rows {
		if strings.TrimSpace(row) == "" {
			continue
		}
		curIndent := indent(row)
		if webIndent >= 0 {
			if curIndent > webIndent {
				return true
			}
			webIndent = -1
		}
		trimmed := strings.TrimLeft(row, " -+~")
		if strings.Contains(row, "] AXWebArea") || strings.HasPrefix(trimmed, "AXWebArea") ||
			strings.Contains(row, "] Document") || strings.HasPrefix(trimmed, "Document") {
			webIndent = curIndent
		}
	}
	return false
}

// windowContentGone reports whether a browser get_window_state result lacks
// readable web page content based strictly on structured degradation or
// missing/empty AXWebArea/Document structure.
func windowContentGone(result json.RawMessage, fullTreeRead bool) bool {
	if len(result) == 0 || isEmptyWindowStateResult(result) {
		return true
	}
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Degraded string `json:"degraded_reason"`
			Tree     string `json:"tree_markdown"`
		} `json:"structuredContent"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError {
		return false
	}
	if strings.TrimSpace(parsed.Structured.Degraded) != "" {
		return true
	}
	if !fullTreeRead {
		return false
	}
	if strings.TrimSpace(parsed.Structured.Tree) != "" {
		return !hasPopulatedWebContent(parsed.Structured.Tree)
	}
	var textParts []string
	for _, part := range parsed.Content {
		if part.Type == "text" && strings.TrimSpace(part.Text) != "" {
			textParts = append(textParts, part.Text)
		}
	}
	if len(textParts) == 0 {
		return true
	}
	return !hasPopulatedWebContent(strings.Join(textParts, "\n"))
}

func formatWindowOccludedText(info windowOcclusionInfo) string {
	browser := info.Browser
	if browser == "" {
		browser = "browser"
	}
	var situation, fix string
	switch info.State {
	case windowStateFullyCovered:
		if len(info.CoveringApps) > 0 {
			situation = fmt.Sprintf("the Computer's window in the user's everyday %s (window_id=%d) is completely covered by %s, so the browser paused rendering and accessibility updates for it", browser, info.WindowID, strings.Join(info.CoveringApps, ", "))
		} else {
			situation = fmt.Sprintf("the Computer's window in the user's everyday %s (window_id=%d) is completely covered by other windows, so the browser paused rendering and accessibility updates for it", browser, info.WindowID)
		}
		fix = "Ask the user to move or resize the covering window slightly so even a small corner or edge of that browser window is visible on screen (it does not need to stay focused in the foreground)."
	case windowStateMinimized:
		situation = fmt.Sprintf("the Computer's window in the user's everyday %s (window_id=%d) is minimized", browser, info.WindowID)
		fix = "Ask the user to unminimize that browser window from the Dock or taskbar (it may remain behind other windows as long as part of it is visible)."
	case windowStateAppHidden:
		situation = fmt.Sprintf("the user's everyday %s window (window_id=%d) is hidden or minimized", browser, info.WindowID)
		fix = "Ask the user to unhide or unminimize that browser window (for example from the Dock) and leave a small corner of it visible before switching back to their work."
	case windowStateOtherSpace:
		situation = fmt.Sprintf("the Computer's window in the user's everyday %s (window_id=%d) is on another desktop (Space), or the user is currently inside a full-screen app", browser, info.WindowID)
		fix = "Ask the user to exit full-screen mode or move that browser window to the current desktop (Space) via Mission Control, leaving at least a small edge visible."
	default:
		situation = fmt.Sprintf("the Computer's window in the user's everyday %s (window_id=%d) is currently not visible", browser, info.WindowID)
		fix = "Ask the user to make at least a small part of that browser window visible on the current desktop."
	}
	msg := fmt.Sprintf("COMPUTER_WINDOW_OCCLUDED: %s. Nothing was sent. %s Tell the user what is happening, what has been completed so far, and how to fix it, then end your turn without calling launch_app or bring_to_front. Once the user replies, continue in the same window with await ui.humanPage().", situation, fix)
	if info.OcclusionSensitive {
		msg += fmt.Sprintf(" Optionally mention that if they want 100%%-covered background browsing later, they can quit %s when convenient so Linger launches it with background visibility enabled next time.", browser)
	}
	return msg
}

func windowOccludedToolResult(info windowOcclusionInfo) json.RawMessage {
	encoded, _ := json.Marshal(map[string]any{
		"isError": true,
		"content": []any{map[string]string{"type": "text", "text": formatWindowOccludedText(info)}},
		"structuredContent": map[string]any{
			"outcome":          "not_dispatched",
			"code":             "COMPUTER_WINDOW_OCCLUDED",
			"window_occlusion": info,
		},
	})
	return encoded
}

func withWindowOcclusionMeta(result json.RawMessage, metaInfo windowOcclusionMeta) json.RawMessage {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["window_occlusion"] = metaInfo
	reply["_meta"] = meta
	encoded, err := json.Marshal(reply)
	if err != nil {
		return result
	}
	return encoded
}

func (c *cuaSession) sharedBrowserWindowMeta(pid, window any) (pidInt int, windowID float64, browser string, occlusionSensitive bool, ok bool) {
	if c == nil || c.op == nil || c.op.manager == nil {
		return 0, 0, "", false, false
	}
	pidVal, hasPID := asFloat64(pid)
	if !hasPID || pidVal <= 0 {
		return 0, 0, "", false, false
	}
	pidInt = int(pidVal)
	shared, found := c.op.manager.sharedWindowOf(pidInt)
	if !found {
		return 0, 0, "", false, false
	}
	widVal, hasWid := asFloat64(window)
	if !hasWid || widVal <= 0 {
		widVal = shared.latest()
	}
	if widVal <= 0 || !slices.Contains(shared.Windows, widVal) {
		return 0, 0, "", false, false
	}
	return pidInt, widVal, shared.Browser, shared.OcclusionSensitive, true
}

func (c *cuaSession) listAllVisibilityWindows(ctx context.Context) ([]listedWindow, error) {
	if c == nil || c.client == nil {
		return nil, nil
	}
	result, err := c.client.request(ctx, "tools/call", map[string]any{
		"name":      "list_windows",
		"arguments": map[string]any{},
	})
	if err != nil {
		return nil, err
	}
	var listed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(result, &listed); err != nil || listed.IsError {
		return nil, err
	}
	c.recordWindowSpaceState(listed.Structured.Windows)
	return listed.Structured.Windows, nil
}

func (c *cuaSession) inspectSharedWindowVisibility(ctx context.Context, pid int, windowID float64, browser string, occlusionSensitive bool, bypassCache bool) windowOcclusionInfo {
	info := windowOcclusionInfo{
		State:              windowStateUnknown,
		Browser:            browser,
		WindowID:           int64(windowID),
		OcclusionSensitive: occlusionSensitive,
	}
	if runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		return info
	}
	key := windowKey{pid: int64(pid), window: int64(windowID)}
	if !bypassCache {
		c.mu.Lock()
		cached, hit := c.visCache[key]
		c.mu.Unlock()
		if hit && time.Since(cached.checked) < windowVisibilityCacheTTL {
			out := cached.info
			out.Browser = browser
			out.OcclusionSensitive = occlusionSensitive
			return out
		}
	}
	windows, err := c.listAllVisibilityWindows(ctx)
	if err != nil || len(windows) == 0 {
		return info
	}
	helperPID := 0
	if c.windowShare != nil {
		helperPID = c.windowShare.helperPID()
	}
	state, coveringApps := evaluateWindowVisibility(ctx, windows, windowID, helperPID)
	info.State = state
	info.CoveringApps = coveringApps
	c.mu.Lock()
	if c.visCache == nil {
		c.visCache = map[windowKey]windowVisibilityCacheEntry{}
	}
	c.visCache[key] = windowVisibilityCacheEntry{info: info, checked: time.Now()}
	c.mu.Unlock()
	return info
}

func (c *cuaSession) clearVisibilityCache(pid int, windowID float64) {
	c.mu.Lock()
	delete(c.visCache, windowKey{pid: int64(pid), window: int64(windowID)})
	c.mu.Unlock()
}

// checkSharedBrowserOcclusion evaluates the B2 interception formula for a
// shared everyday browser window, confirming blocked states once after
// windowOcclusionRecheckDelay (300 ms) so transient window transitions do not
// cause false positives.
func (c *cuaSession) checkSharedBrowserOcclusion(ctx context.Context, pid, window any, isAction bool, contentGone bool) (info windowOcclusionInfo, invisible bool, blocked bool) {
	pidInt, wid, browser, occlusionSensitive, ok := c.sharedBrowserWindowMeta(pid, window)
	if !ok {
		return windowOcclusionInfo{}, false, false
	}
	if runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		return windowOcclusionInfo{State: windowStateUnknown, Browser: browser, WindowID: int64(wid), OcclusionSensitive: occlusionSensitive}, false, false
	}
	eval := func(bypass bool) (windowOcclusionInfo, bool, bool) {
		cur := c.inspectSharedWindowVisibility(ctx, pidInt, wid, browser, occlusionSensitive, bypass)
		inv := isWindowInvisibleState(cur.State, occlusionSensitive)
		if !inv {
			return cur, false, false
		}
		if isAction {
			return cur, true, true
		}
		return cur, true, contentGone
	}
	info, invisible, blocked = eval(false)
	if !blocked {
		return info, invisible, false
	}
	if windowOcclusionRecheckDelay > 0 {
		if err := sleepContext(ctx, windowOcclusionRecheckDelay); err != nil {
			return info, invisible, false
		}
	}
	c.clearVisibilityCache(pidInt, wid)
	return eval(true)
}

func (c *cuaSession) occlusionTarget(arguments map[string]any) (any, any) {
	if arguments == nil {
		return nil, nil
	}
	if p, w := c.targetWindow(arguments); p > 0 || w > 0 {
		var pid, wid any
		if p > 0 {
			pid = float64(p)
		}
		if w > 0 {
			wid = float64(w)
		} else if alt := arguments["windowId"]; alt != nil {
			wid = alt
		}
		return pid, wid
	}
	wid := arguments["window_id"]
	if wid == nil {
		wid = arguments["windowId"]
	}
	return arguments["pid"], wid
}
