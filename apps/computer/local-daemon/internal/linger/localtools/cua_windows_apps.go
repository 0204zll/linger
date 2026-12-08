package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

// windowsWindowIdentity captures OS-level process, class, owner, and hosted
// CoreWindow / XAML Islands metadata for a top-level HWND without relying on
// localized window titles.
type windowsWindowIdentity struct {
	Exists            bool
	Visible           bool
	Minimized         bool
	PID               int64
	ClassName         string
	OwnerWindowID     int64
	ExeBase           string
	AUMID             string
	HostedPID         int64
	HostedWindowID    int64
	HostedExeBase     string
	HostedAUMID       string
	XamlChildWindowID int64
}

var (
	windowsInspectWindow     = windowsInspectWindowOS
	windowsProcessExeBase    = windowsProcessExeBaseOS
	windowsPostDialogOK      = windowsPostDialogOKOS
	windowsSystemDirectory   = windowsSystemDirectoryOS
	windowsLaunchPollDelay   = 120 * time.Millisecond
	windowsLaunchPollMax     = 2400 * time.Millisecond
	windowsDialogSettleDelay = 150 * time.Millisecond
)

const windowsMenuCleanupTimeout = 500 * time.Millisecond

// windowsTransientPopupClasses lists ephemeral popup, menu, IME, and helper
// window classes that must not be surfaced as standalone top-level application
// windows or owned modal dialogs. WinUI 3 menu flyouts open in a transient
// PopupWindowSiteBridge HWND whose UIA subtree is already inline in the parent
// window and which destroys itself as soon as an item is invoked.
var windowsTransientPopupClasses = map[string]bool{
	"Microsoft.UI.Content.PopupWindowSiteBridge": true,
	"Xaml_WindowedPopupClass":                    true,
	"#32768":                                     true,
	"ComboLBox":                                  true,
	"tooltips_class32":                           true,
	"PseudoConsoleWindow":                        true,
	"DummyDWMListenerWindow":                     true,
	"ThumbnailDeviceHelperWnd":                   true,
	"IME":                                        true,
	"MSCTFIME UI":                                true,
}

// windowsShellBackgroundClasses lists persistent Windows desktop and taskbar
// shell HWNDs owned by explorer.exe that are not user application windows or
// modal dialogs.
var windowsShellBackgroundClasses = map[string]bool{
	"Shell_TrayWnd":          true,
	"Shell_SecondaryTrayWnd": true,
	"Progman":                true,
	"WorkerW":                true,
}

func isTransientWindowsPopupClass(className string) bool {
	return windowsTransientPopupClasses[strings.TrimSpace(className)]
}

func isWindowsShellBackgroundClass(className string) bool {
	return windowsShellBackgroundClasses[strings.TrimSpace(className)]
}

func isCuaDriverOverlayWindow(item listedWindow, id windowsWindowIdentity) bool {
	for _, rawExe := range []string{id.ExeBase, item.AppName} {
		trimmed := strings.TrimSpace(rawExe)
		if trimmed == "" {
			continue
		}
		base := filepath.Base(strings.ReplaceAll(trimmed, `\`, `/`))
		if strings.EqualFold(base, "cua-driver.exe") || strings.EqualFold(base, "cua-driver") {
			return true
		}
	}
	cls := strings.TrimSpace(id.ClassName)
	title := strings.TrimSpace(item.Title)
	return strings.HasPrefix(cls, "Cua.AgentCursorOverlay") || strings.HasPrefix(title, "Cua.AgentCursorOverlay")
}

func isExcludedWindowsBackgroundWindow(item listedWindow, id windowsWindowIdentity) bool {
	return isTransientWindowsPopupClass(id.ClassName) ||
		isWindowsShellBackgroundClass(id.ClassName) ||
		isCuaDriverOverlayWindow(item, id)
}

func isWindowsCandidateOwnedByTarget(candID, targetID windowsWindowIdentity, targetWid int64) bool {
	if candID.ClassName == "ApplicationFrameWindow" {
		return false
	}
	if candID.OwnerWindowID > 0 && targetWid > 0 && candID.OwnerWindowID != targetWid {
		return false
	}
	if candID.HostedPID > 0 && candID.HostedPID != targetID.HostedPID {
		return false
	}
	return true
}

func isWindowsXamlIslandChildClass(className string, hasPrimary bool) bool {
	switch strings.TrimSpace(className) {
	case "Microsoft.UI.Content.DesktopChildSiteBridge", "DesktopWindowXamlSource":
		return true
	case "Windows.UI.Composition.DesktopWindowContentBridge":
		return !hasPrimary
	default:
		return false
	}
}

func (c *cuaSession) targetOS() string {
	if c != nil && c.goos != "" {
		return c.goos
	}
	return runtime.GOOS
}

type canonicalWindowsAppSpec struct {
	canonicalName  string
	aliases        []string
	exeNames       []string
	aumidPrefixes  []string
	allowedClasses []string
	aumid          string
	fallbackAUMID  string
	win32Path      string
}

func normalizedWindowsSystemDir() string {
	dir := strings.TrimSpace(windowsSystemDirectory())
	if dir == "" {
		return ""
	}
	return strings.TrimRight(strings.ReplaceAll(dir, "/", `\`), `\`)
}

func (s *canonicalWindowsAppSpec) resolveWin32Path() string {
	if s == nil || s.win32Path == "" {
		return ""
	}
	if strings.EqualFold(s.win32Path, "explorer.exe") {
		if sysDir := normalizedWindowsSystemDir(); sysDir != "" {
			return sysDir + `\explorer.exe`
		}
	}
	return s.win32Path
}

func isSystemCalculatorLauncherPath(rawPath string) bool {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return false
	}
	cleaned := strings.ReplaceAll(trimmed, "/", `\`)
	base := strings.ToLower(filepath.Base(strings.ReplaceAll(cleaned, `\`, `/`)))
	if base != "calc.exe" && base != "calc" {
		return false
	}
	if !strings.Contains(cleaned, `\`) {
		return true
	}
	sysDir := strings.ToLower(normalizedWindowsSystemDir())
	if sysDir == "" {
		return false
	}
	lowClean := strings.ToLower(cleaned)
	return lowClean == sysDir+`\system32\`+base ||
		lowClean == sysDir+`\syswow64\`+base ||
		lowClean == sysDir+`\`+base
}

var canonicalWindowsApps = []canonicalWindowsAppSpec{
	{
		canonicalName: "Calculator",
		aliases:       []string{"calculator", "calc", "calculatorapp", "win32calc", "mscalculator"},
		exeNames:      []string{"calculatorapp.exe", "calc.exe", "win32calc.exe"},
		aumidPrefixes: []string{"microsoft.windowscalculator"},
		aumid:         "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
	},
	{
		canonicalName: "Notepad",
		aliases:       []string{"notepad", "windowsnotepad"},
		exeNames:      []string{"notepad.exe"},
		aumidPrefixes: []string{"microsoft.windowsnotepad"},
		aumid:         "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
		win32Path:     "notepad.exe",
	},
	{
		canonicalName:  "File Explorer",
		aliases:        []string{"fileexplorer", "windowsexplorer", "explorer", "microsoft.windows.explorer"},
		exeNames:       []string{"explorer.exe"},
		allowedClasses: []string{"CabinetWClass", "ExploreWClass"},
		win32Path:      "explorer.exe",
		fallbackAUMID:  "Microsoft.Windows.Explorer",
	},
	{
		canonicalName: "Settings",
		aliases:       []string{"settings", "windowssettings", "systemsettings", "mssettings", "immersivecontrolpanel"},
		exeNames:      []string{"systemsettings.exe"},
		aumidPrefixes: []string{"windows.immersivecontrolpanel"},
		aumid:         "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
	},
	{
		canonicalName: "Paint",
		aliases:       []string{"paint", "mspaint", "microsoftpaint"},
		exeNames:      []string{"mspaint.exe"},
		aumidPrefixes: []string{"microsoft.paint"},
		aumid:         "Microsoft.Paint_8wekyb3d8bbwe!App",
		win32Path:     "mspaint.exe",
	},
	{
		canonicalName: "Photos",
		aliases:       []string{"photos", "microsoftphotos", "msphotos", "microsoft.photos"},
		exeNames:      []string{"photos.exe", "microsoft.photos.exe"},
		aumidPrefixes: []string{"microsoft.windows.photos", "microsoft.onedrive.photos"},
		aumid:         "Microsoft.Windows.Photos_8wekyb3d8bbwe!App",
		fallbackAUMID: "Microsoft.OneDrive.Photos_8wekyb3d8bbwe!OneDrive.App",
	},
	{
		canonicalName: "Windows Terminal",
		aliases:       []string{"terminal", "windowsterminal", "wt"},
		exeNames:      []string{"windowsterminal.exe"},
		aumidPrefixes: []string{"microsoft.windowsterminal"},
		aumid:         "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App",
		win32Path:     "wt.exe",
	},
	{
		canonicalName: "PowerShell",
		aliases:       []string{"powershell", "windowspowershell"},
		exeNames:      []string{"powershell.exe", "pwsh.exe"},
		aumidPrefixes: []string{"microsoft.powershell"},
		win32Path:     "powershell.exe",
	},
	{
		canonicalName: "PowerShell",
		aliases:       []string{"pwsh"},
		exeNames:      []string{"pwsh.exe", "powershell.exe"},
		aumidPrefixes: []string{"microsoft.powershell"},
		aumid:         "Microsoft.PowerShell_8wekyb3d8bbwe!App",
		win32Path:     "pwsh.exe",
	},
	{
		canonicalName: "Command Prompt",
		aliases:       []string{"cmd", "commandprompt"},
		exeNames:      []string{"cmd.exe"},
		win32Path:     "cmd.exe",
	},
}

func normalizeWindowsAppToken(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return ""
	}
	if strings.ContainsAny(s, `/\`) {
		s = strings.ToLower(filepath.Base(strings.ReplaceAll(s, `\`, `/`)))
	}
	s = strings.TrimSuffix(s, ":")
	s = strings.TrimSuffix(s, ".exe")
	s = strings.TrimSuffix(s, ".app")
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r == ' ' || r == '-' || r == '_' || r == '\t' {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func resolveCanonicalWindowsAppSpec(raw string) *canonicalWindowsAppSpec {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	lowerRaw := strings.ToLower(trimmed)
	// Strip URI path/query suffixes for scheme invocations such as ms-settings:about.
	if scheme, _, hasColon := strings.Cut(lowerRaw, ":"); hasColon && !strings.ContainsAny(scheme, `/\ `) && len(scheme) > 1 {
		if scheme == "ms-settings" || scheme == "calculator" || scheme == "ms-calculator" || scheme == "ms-photos" {
			lowerRaw = scheme
		}
	}
	norm := normalizeWindowsAppToken(lowerRaw)
	for i := range canonicalWindowsApps {
		spec := &canonicalWindowsApps[i]
		for _, prefix := range spec.aumidPrefixes {
			if lowerRaw == prefix || strings.HasPrefix(lowerRaw, prefix+"_") || strings.HasPrefix(lowerRaw, prefix+"!") {
				return spec
			}
		}
		if slices.Contains(spec.aliases, norm) {
			return spec
		}
	}
	return nil
}

func isApplicationFrameHostName(name string) bool {
	return normalizeWindowsAppToken(name) == "applicationframehost"
}

func windowsWindowMatchesAppQuery(rawQuery string, spec *canonicalWindowsAppSpec, item listedWindow, id windowsWindowIdentity) bool {
	if item.WindowID <= 0 || isExcludedWindowsBackgroundWindow(item, id) {
		return false
	}
	if spec != nil {
		if len(spec.allowedClasses) > 0 && id.ClassName != "" {
			if !slices.ContainsFunc(spec.allowedClasses, func(cls string) bool { return strings.EqualFold(cls, id.ClassName) }) {
				return false
			}
		}
		for _, candAUMID := range []string{id.HostedAUMID, id.AUMID} {
			low := strings.ToLower(strings.TrimSpace(candAUMID))
			if low == "" {
				continue
			}
			for _, prefix := range spec.aumidPrefixes {
				if low == prefix || strings.HasPrefix(low, prefix+"_") || strings.HasPrefix(low, prefix+"!") {
					return true
				}
			}
		}
		for _, candExe := range []string{id.HostedExeBase, id.ExeBase} {
			low := strings.ToLower(strings.TrimSpace(candExe))
			if low == "" || isApplicationFrameHostName(low) {
				continue
			}
			if slices.ContainsFunc(spec.exeNames, func(want string) bool { return strings.EqualFold(want, low) }) {
				return true
			}
		}
		if id.HostedExeBase == "" && id.ExeBase == "" && !isApplicationFrameHostName(item.AppName) {
			appNorm := normalizeWindowsAppToken(item.AppName)
			if appNorm != "" {
				for _, want := range spec.exeNames {
					if normalizeWindowsAppToken(want) == appNorm {
						return true
					}
				}
			}
		}
		return false
	}

	queryNorm := normalizeWindowsAppToken(rawQuery)
	if queryNorm == "" {
		return false
	}
	queryLow := strings.ToLower(strings.TrimSpace(rawQuery))
	for _, candAUMID := range []string{id.HostedAUMID, id.AUMID} {
		low := strings.ToLower(strings.TrimSpace(candAUMID))
		if low == "" {
			continue
		}
		if low == queryLow || strings.HasPrefix(low, queryLow+"_") || strings.HasPrefix(low, queryLow+"!") || normalizeWindowsAppToken(low) == queryNorm {
			return true
		}
	}
	for _, candExe := range []string{id.HostedExeBase, id.ExeBase} {
		if candExe == "" || isApplicationFrameHostName(candExe) {
			continue
		}
		exeNorm := normalizeWindowsAppToken(candExe)
		if exeNorm == queryNorm || (len(queryNorm) >= 3 && strings.Contains(exeNorm, queryNorm)) {
			return true
		}
	}
	if id.HostedExeBase == "" && id.ExeBase == "" && !isApplicationFrameHostName(item.AppName) {
		appNorm := normalizeWindowsAppToken(item.AppName)
		if appNorm != "" && (appNorm == queryNorm || (len(queryNorm) >= 3 && strings.Contains(appNorm, queryNorm))) {
			return true
		}
	}
	return false
}

func (c *cuaSession) dispatchWindowsDriverCall(ctx context.Context, name string, arguments map[string]any) (json.RawMessage, error) {
	switch name {
	case "list_windows":
		return c.callWindowsListWindows(ctx, arguments)
	case "launch_app":
		return c.callWindowsLaunchApp(ctx, arguments)
	case "hotkey":
		return c.callWindowsHotkey(ctx, arguments)
	case "set_value":
		return c.callWindowsSetValue(ctx, arguments)
	case "click":
		return c.callWindowsClick(ctx, arguments)
	default:
		return c.client.request(ctx, "tools/call", map[string]any{"name": name, "arguments": arguments})
	}
}

func (c *cuaSession) callWindowsListWindows(ctx context.Context, arguments map[string]any) (json.RawMessage, error) {
	result, err := c.client.request(ctx, "tools/call", map[string]any{"name": "list_windows", "arguments": arguments})
	if err != nil || failed(result) {
		return result, err
	}
	appFilter, _ := arguments["app"].(string)
	appFilter = strings.TrimSpace(appFilter)
	spec := resolveCanonicalWindowsAppSpec(appFilter)

	result, keptCount := filterWindowsListWindowsResult(result, func(_ map[string]any, item listedWindow) bool {
		id := windowsInspectWindow(int64(item.PID), int64(item.WindowID))
		if isExcludedWindowsBackgroundWindow(item, id) {
			return false
		}
		if appFilter != "" && (spec != nil || isApplicationFrameHostName(id.ExeBase) || isApplicationFrameHostName(item.AppName)) {
			return windowsWindowMatchesAppQuery(appFilter, spec, item, id)
		}
		return true
	})

	if arguments["pid"] == nil && appFilter != "" && keptCount == 0 {
		allArgs := map[string]any{"session": arguments["session"]}
		if onScreen, ok := arguments["on_screen_only"]; ok {
			allArgs["on_screen_only"] = onScreen
		}
		allRes, allErr := c.client.request(ctx, "tools/call", map[string]any{"name": "list_windows", "arguments": allArgs})
		if allErr == nil && !failed(allRes) {
			matchedRes, matchedCount := filterWindowsListWindowsResult(allRes, func(_ map[string]any, item listedWindow) bool {
				id := windowsInspectWindow(int64(item.PID), int64(item.WindowID))
				return windowsWindowMatchesAppQuery(appFilter, spec, item, id)
			})
			if matchedCount > 0 {
				return matchedRes, nil
			}
		}
	}
	return result, nil
}

func syncWindowsLegacyList(sc map[string]any, keptIDs map[int64]bool) {
	rawLegacy, exists := sc["_legacy_windows"]
	if !exists {
		return
	}
	legacySlice, ok := rawLegacy.([]any)
	if !ok {
		delete(sc, "_legacy_windows")
		return
	}
	filtered := make([]any, 0, len(legacySlice))
	for _, entry := range legacySlice {
		if m, isMap := entry.(map[string]any); isMap {
			if widFloat, okW := asFloat64(m["window_id"]); okW && keptIDs[int64(widFloat)] {
				filtered = append(filtered, entry)
			}
		}
	}
	sc["_legacy_windows"] = filtered
}

func filterWindowsListWindowsResult(result json.RawMessage, keep func(raw map[string]any, item listedWindow) bool) (json.RawMessage, int) {
	var envelope map[string]any
	if json.Unmarshal(result, &envelope) != nil {
		return result, 0
	}
	sc, _ := envelope["structuredContent"].(map[string]any)
	if sc == nil {
		return result, 0
	}
	rawSlice, ok := sc["windows"].([]any)
	if !ok {
		return result, 0
	}
	kept := make([]any, 0, len(rawSlice))
	keptIDs := make(map[int64]bool, len(rawSlice))
	changed := false
	onScreenCount := 0
	appsSeen := map[string]bool{}
	var lines []string
	for _, entry := range rawSlice {
		rawMap, _ := entry.(map[string]any)
		encoded, marshalErr := json.Marshal(entry)
		if marshalErr != nil {
			kept = append(kept, entry)
			continue
		}
		var item listedWindow
		if json.Unmarshal(encoded, &item) != nil {
			kept = append(kept, entry)
			continue
		}
		if !keep(rawMap, item) {
			changed = true
			continue
		}
		kept = append(kept, entry)
		keptIDs[int64(item.WindowID)] = true
		if item.IsOnScreen {
			onScreenCount++
		}
		appKey := strings.ToLower(strings.TrimSpace(item.AppName))
		if appKey == "" && item.PID > 0 {
			appKey = fmt.Sprintf("pid:%d", int64(item.PID))
		}
		if appKey != "" {
			appsSeen[appKey] = true
		}
		line := fmt.Sprintf("- %s (pid %d) %q [window_id: %d]", item.AppName, int64(item.PID), item.Title, int64(item.WindowID))
		if !item.IsOnScreen {
			line += " [off-screen]"
		}
		lines = append(lines, line)
	}
	if !changed {
		return result, len(kept)
	}
	sc["windows"] = kept
	syncWindowsLegacyList(sc, keptIDs)
	if _, hasCount := sc["count"]; hasCount {
		sc["count"] = len(kept)
	}
	envelope["structuredContent"] = sc
	summary := fmt.Sprintf("Found %d window(s) across %d app(s); %d on-screen.", len(kept), len(appsSeen), onScreenCount)
	if len(lines) > 0 {
		summary += "\n" + strings.Join(lines, "\n")
	}
	envelope["content"] = []any{map[string]any{"type": "text", "text": summary}}
	rebuilt, err := json.Marshal(envelope)
	if err != nil {
		return result, len(kept)
	}
	return rebuilt, len(kept)
}

func hasNonEmptySliceField(arguments map[string]any, key string) bool {
	switch v := arguments[key].(type) {
	case []any:
		return len(v) > 0
	case []string:
		return len(v) > 0
	default:
		return false
	}
}

func windowsLaunchSelector(arguments map[string]any) string {
	for _, key := range []string{"aumid", "bundle_id", "name", "path", "launch_path"} {
		if s, ok := arguments[key].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func buildWindowsLaunchAttempts(arguments map[string]any, spec *canonicalWindowsAppSpec) []map[string]any {
	if spec == nil {
		return []map[string]any{arguments}
	}
	// Preserve caller-supplied explicit AUMID or executable path when already
	// given, except when path/launch_path names the Windows system calc.exe stub.
	rawPath, _ := arguments["path"].(string)
	rawLaunchPath, _ := arguments["launch_path"].(string)
	rawAUMID, _ := arguments["aumid"].(string)
	if strings.TrimSpace(rawAUMID) != "" {
		return []map[string]any{arguments}
	}
	explicitPath := strings.TrimSpace(rawPath)
	if explicitPath == "" {
		explicitPath = strings.TrimSpace(rawLaunchPath)
	}
	if explicitPath != "" && (spec.canonicalName != "Calculator" || !isSystemCalculatorLauncherPath(explicitPath)) {
		return []map[string]any{arguments}
	}

	hasTargets := hasNonEmptySliceField(arguments, "urls") || hasNonEmptySliceField(arguments, "additional_arguments")
	makeBase := func() map[string]any {
		cloned := maps.Clone(arguments)
		delete(cloned, "name")
		delete(cloned, "bundle_id")
		delete(cloned, "aumid")
		delete(cloned, "path")
		delete(cloned, "launch_path")
		return cloned
	}

	var attempts []map[string]any
	addAUMID := func(aumid string) {
		if aumid == "" {
			return
		}
		m := makeBase()
		m["aumid"] = aumid
		attempts = append(attempts, m)
	}
	addPath := func(exePath string) {
		if exePath == "" {
			return
		}
		m := makeBase()
		m["path"] = exePath
		attempts = append(attempts, m)
	}

	winPath := spec.resolveWin32Path()
	if hasTargets && winPath != "" {
		addPath(winPath)
		addAUMID(spec.aumid)
		addAUMID(spec.fallbackAUMID)
	} else {
		addAUMID(spec.aumid)
		addAUMID(spec.fallbackAUMID)
		addPath(winPath)
	}
	if len(attempts) == 0 {
		return []map[string]any{arguments}
	}
	return attempts
}

func (c *cuaSession) listVisibleWindowsSnapshot(ctx context.Context, pid int64, session any) ([]listedWindow, bool) {
	if ctx.Err() != nil {
		return nil, false
	}
	args := map[string]any{"session": session}
	if pid > 0 {
		args["pid"] = float64(pid)
	}
	res, err := c.client.request(ctx, "tools/call", map[string]any{
		"name":      "list_windows",
		"arguments": args,
	})
	if err != nil || failed(res) {
		return nil, false
	}
	var parsed struct {
		Structured struct {
			Windows *[]listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(res, &parsed) != nil || parsed.Structured.Windows == nil {
		return nil, false
	}
	if pid <= 0 {
		return *parsed.Structured.Windows, true
	}
	filtered := make([]listedWindow, 0, len(*parsed.Structured.Windows))
	for _, w := range *parsed.Structured.Windows {
		if w.PID <= 0 || int64(w.PID) == pid {
			if w.PID <= 0 {
				w.PID = float64(pid)
			}
			filtered = append(filtered, w)
		}
	}
	return filtered, true
}

func (c *cuaSession) callWindowsLaunchApp(ctx context.Context, arguments map[string]any) (json.RawMessage, error) {
	selector := windowsLaunchSelector(arguments)
	spec := resolveCanonicalWindowsAppSpec(selector)

	preExisting := map[int64]bool{}
	if selector != "" {
		if wins, ok := c.listVisibleWindowsSnapshot(ctx, 0, arguments["session"]); ok {
			for _, w := range wins {
				if w.WindowID > 0 && w.IsOnScreen {
					preExisting[int64(w.WindowID)] = true
				}
			}
		}
	}

	attempts := buildWindowsLaunchAttempts(arguments, spec)
	var result json.RawMessage
	var err error
	for _, attempt := range attempts {
		result, err = c.client.request(ctx, "tools/call", map[string]any{"name": "launch_app", "arguments": attempt})
		if err != nil {
			return result, err
		}
		if !failed(result) {
			break
		}
	}
	if err != nil || failed(result) {
		return result, err
	}

	return c.resolveWindowsLaunchAppWindows(ctx, selector, spec, preExisting, arguments["session"], result), nil
}

func (c *cuaSession) resolveWindowsLaunchAppWindows(
	ctx context.Context,
	selector string,
	spec *canonicalWindowsAppSpec,
	preExisting map[int64]bool,
	session any,
	result json.RawMessage,
) json.RawMessage {
	var envelope map[string]any
	if json.Unmarshal(result, &envelope) != nil {
		return result
	}
	sc, _ := envelope["structuredContent"].(map[string]any)
	if sc == nil {
		return result
	}

	launchedPIDFloat, _ := asFloat64(sc["pid"])
	launchedPID := int64(launchedPIDFloat)
	launchedSharedHost := false
	if launchedPID > 0 && isSharedWindowsHostName(windowsProcessExeBase(launchedPID), spec) {
		launchedSharedHost = true
	}
	for _, key := range []string{"app_name", "name", "executable"} {
		if s, _ := sc[key].(string); isSharedWindowsHostName(s, spec) {
			launchedSharedHost = true
		}
	}

	extractValid := func(rawWins []any) (freshRaw []any, freshItems []listedWindow, existingRaw []any, existingItems []listedWindow) {
		for _, entry := range rawWins {
			encoded, err := json.Marshal(entry)
			if err != nil {
				continue
			}
			var item listedWindow
			if json.Unmarshal(encoded, &item) != nil || item.WindowID <= 0 {
				continue
			}
			if item.PID <= 0 && launchedPID > 0 {
				item.PID = float64(launchedPID)
			}
			id := windowsInspectWindow(int64(item.PID), int64(item.WindowID))
			if launchedPID > 0 && int64(item.PID) == launchedPID &&
				(isSharedWindowsHostName(id.ExeBase, spec) || isSharedWindowsHostName(item.AppName, spec)) {
				launchedSharedHost = true
			}
			if isExcludedWindowsBackgroundWindow(item, id) {
				continue
			}
			if spec != nil || selector != "" {
				matched := windowsWindowMatchesAppQuery(selector, spec, item, id)
				if !matched && spec == nil && launchedPID > 0 && int64(item.PID) == launchedPID &&
					!isApplicationFrameHostName(id.ExeBase) && !isApplicationFrameHostName(item.AppName) {
					matched = true
				}
				if !matched {
					continue
				}
			}
			if !preExisting[int64(item.WindowID)] {
				freshRaw = append(freshRaw, entry)
				freshItems = append(freshItems, item)
			} else {
				existingRaw = append(existingRaw, entry)
				existingItems = append(existingItems, item)
			}
		}
		return
	}

	finalizeKept := func(rawWins, keptRaw []any, keptItems []listedWindow) json.RawMessage {
		winPID := int64(keptItems[0].PID)
		if winPID > 0 && winPID != launchedPID {
			sc["pid"] = winPID
		}
		if len(keptRaw) != len(rawWins) || (winPID > 0 && winPID != launchedPID) {
			keptIDs := make(map[int64]bool, len(keptItems))
			for _, item := range keptItems {
				keptIDs[int64(item.WindowID)] = true
			}
			sc["windows"] = keptRaw
			syncWindowsLegacyList(sc, keptIDs)
			envelope["structuredContent"] = sc
			if updated, err := json.Marshal(envelope); err == nil {
				return updated
			}
		}
		return result
	}

	rawWins, _ := sc["windows"].([]any)
	freshRaw, freshItems, existingRaw, existingItems := extractValid(rawWins)
	if len(freshItems) > 0 {
		return finalizeKept(rawWins, freshRaw, freshItems)
	}
	if len(existingItems) > 0 && len(preExisting) == 0 {
		return finalizeKept(rawWins, existingRaw, existingItems)
	}

	// Either 0 matching windows were returned (calc.exe delegating to
	// ApplicationFrameHost.exe, explorer.exe delegating to an existing shell host,
	// or a UWP frame still mapping) or only pre-existing windows were seen so far.
	deadline := time.Now().Add(windowsLaunchPollMax)
	for poll := 0; ; poll++ {
		all, _ := c.listVisibleWindowsSnapshot(ctx, 0, session)
		var freshMatches []listedWindow
		var existingMatches []listedWindow
		for _, w := range all {
			if !w.IsOnScreen || w.WindowID <= 0 {
				continue
			}
			id := windowsInspectWindow(int64(w.PID), int64(w.WindowID))
			if launchedPID > 0 && int64(w.PID) == launchedPID &&
				(isSharedWindowsHostName(id.ExeBase, spec) || isSharedWindowsHostName(w.AppName, spec)) {
				launchedSharedHost = true
			}
			if isExcludedWindowsBackgroundWindow(w, id) {
				continue
			}
			matched := false
			if spec != nil || selector != "" {
				matched = windowsWindowMatchesAppQuery(selector, spec, w, id)
			}
			if !matched && spec == nil && launchedPID > 0 && int64(w.PID) == launchedPID &&
				!isApplicationFrameHostName(id.ExeBase) && !isApplicationFrameHostName(w.AppName) {
				matched = true
			}
			if !matched {
				continue
			}
			if !preExisting[int64(w.WindowID)] {
				freshMatches = append(freshMatches, w)
			} else {
				existingMatches = append(existingMatches, w)
			}
		}
		chosen := freshMatches
		if len(chosen) == 0 && poll >= 1 && len(existingMatches) > 0 {
			chosen = existingMatches
		}
		if len(chosen) > 0 {
			ownerPID := int64(chosen[0].PID)
			var winMaps []any
			var winLines []string
			keptIDs := map[int64]bool{}
			for _, w := range chosen {
				if int64(w.PID) != ownerPID {
					continue
				}
				wid := int64(w.WindowID)
				keptIDs[wid] = true
				winMaps = append(winMaps, map[string]any{
					"window_id":    wid,
					"pid":          ownerPID,
					"title":        w.Title,
					"app_name":     w.AppName,
					"is_on_screen": w.IsOnScreen,
					"layer":        w.Layer,
					"z_index":      w.ZIndex,
					"bounds":       w.Bounds,
				})
				winLines = append(winLines, fmt.Sprintf("- %q [window_id: %d]", w.Title, wid))
			}
			sc["pid"] = ownerPID
			sc["running"] = true
			sc["windows"] = winMaps
			syncWindowsLegacyList(sc, keptIDs)
			envelope["structuredContent"] = sc
			displayName := selector
			if spec != nil && spec.canonicalName != "" {
				displayName = spec.canonicalName
			}
			text := fmt.Sprintf("Launched %s (pid %d) in background.\n\nWindows:\n%s", displayName, ownerPID, strings.Join(winLines, "\n"))
			envelope["content"] = []any{map[string]any{"type": "text", "text": text}}
			if updated, err := json.Marshal(envelope); err == nil {
				return updated
			}
			return result
		}
		if time.Now().After(deadline) || sleepContext(ctx, windowsLaunchPollDelay) != nil {
			break
		}
	}
	if len(existingItems) > 0 {
		return finalizeKept(rawWins, existingRaw, existingItems)
	}
	if len(rawWins) > 0 || launchedSharedHost {
		sc["windows"] = []any{}
		syncWindowsLegacyList(sc, nil)
		displayName := selector
		if displayName == "" {
			displayName = "application"
		}
		if spec != nil && spec.canonicalName != "" {
			displayName = spec.canonicalName
		}
		var text string
		if launchedSharedHost {
			delete(sc, "pid")
			text = fmt.Sprintf("Launched %s in background (no window mapped yet).", displayName)
		} else if launchedPID > 0 {
			text = fmt.Sprintf("Launched %s (pid %d) in background (no window mapped yet).", displayName, launchedPID)
		} else {
			text = fmt.Sprintf("Launched %s in background (no window mapped yet).", displayName)
		}
		envelope["structuredContent"] = sc
		if _, hasContent := envelope["content"]; hasContent {
			envelope["content"] = []any{map[string]any{"type": "text", "text": text}}
		}
		if updated, err := json.Marshal(envelope); err == nil {
			return updated
		}
	}
	return result
}

func isSharedWindowsHostName(name string, spec *canonicalWindowsAppSpec) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return false
	}
	if isApplicationFrameHostName(trimmed) {
		return true
	}
	base := filepath.Base(strings.ReplaceAll(trimmed, `\`, `/`))
	return strings.EqualFold(base, "explorer.exe") || (strings.EqualFold(base, "explorer") && spec != nil)
}

func isWindowsMissingXAMLAcceleratorError(result json.RawMessage) bool {
	if !failed(result) {
		return false
	}
	return resultTextContains(result, "could not find a UIA AcceleratorKey") ||
		strings.Contains(string(result), "could not find a UIA AcceleratorKey")
}

func isWindowsPostMessageWin32HotkeyResult(result json.RawMessage) bool {
	if failed(result) {
		return false
	}
	return resultTextContains(result, "via PostMessage (Win32 target)")
}

type windowsTopMenuCandidate struct {
	token     string
	elemID    string
	hasInvoke bool
	ordinal   int
}

func preferredMenuForHotkey(rawKeys any) (preferredID string, preferredOrdinal int) {
	var lastKey string
	switch typed := rawKeys.(type) {
	case []any:
		if len(typed) > 0 {
			lastKey, _ = typed[len(typed)-1].(string)
		}
	case []string:
		if len(typed) > 0 {
			lastKey = typed[len(typed)-1]
		}
	}
	switch strings.ToLower(strings.TrimSpace(lastKey)) {
	case "s", "n", "o", "p", "w":
		return "File", 0
	case "h", "f", "z", "y", "x", "c", "v", "a", "g", "delete":
		return "Edit", 1
	case "=", "+", "-", "0", "f11":
		return "View", 2
	default:
		return "", -1
	}
}

func extractSnapshotIDFromWindowState(result json.RawMessage) (snapshotID, treeText string) {
	var reply struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Structured struct {
			SnapshotID string `json:"snapshot_id"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &reply) != nil {
		return "", ""
	}
	var texts []string
	for _, part := range reply.Content {
		if part.Type == "text" && strings.TrimSpace(part.Text) != "" {
			texts = append(texts, part.Text)
		}
	}
	treeText = strings.Join(texts, "\n")
	snapshotID = strings.TrimSpace(reply.Structured.SnapshotID)
	if snapshotID == "" {
		if _, after, ok := strings.Cut(treeText, "snapshot_id="); ok {
			fields := strings.Fields(after)
			if len(fields) > 0 {
				snapshotID = fields[0]
			}
		}
	}
	return snapshotID, treeText
}

func stripSnapshotRowIndex(row string) string {
	row = strings.TrimSpace(row)
	for _, mark := range []string{"- ", "+ ", "~ "} {
		row = strings.TrimPrefix(row, mark)
	}
	if strings.HasPrefix(row, "[") {
		if idx, after, ok := strings.Cut(row[1:], "] "); ok && idx != "" && strings.Trim(idx, "0123456789") == "" {
			return after
		}
	}
	return row
}

func rowHasRole(body, role string) bool {
	return body == role || strings.HasPrefix(body, role+" ") || strings.HasPrefix(body, role+"[")
}

func parseRowBracketMeta(line string) (elemID string, hasInvoke, hasExpand, isDisabled bool) {
	meta := extractTrailingBracketAttrs(stripSnapshotRowIndex(line))
	if meta == "" {
		return "", false, false, false
	}
	for _, tok := range splitAttrsOutsideQuotes(meta) {
		switch {
		case tok == "disabled" || tok == "disabled=true":
			isDisabled = true
		case strings.HasPrefix(tok, "id="):
			val := strings.TrimPrefix(tok, "id=")
			elemID = strings.Trim(val, `"`)
		case strings.HasPrefix(tok, "actions=[") && strings.HasSuffix(tok, "]"):
			actList := tok[len("actions=[") : len(tok)-1]
			for act := range strings.SplitSeq(actList, ",") {
				switch strings.TrimSpace(act) {
				case "invoke":
					hasInvoke = true
				case "expand":
					hasExpand = true
				}
			}
		}
	}
	return elemID, hasInvoke, hasExpand, isDisabled
}

func isSystemMenuBarRow(body string) bool {
	meta := extractTrailingBracketAttrs(body)
	if meta == "" {
		return false
	}
	for _, tok := range splitAttrsOutsideQuotes(meta) {
		switch {
		case strings.HasPrefix(tok, "id="):
			val := strings.Trim(strings.TrimPrefix(tok, "id="), `"`)
			if strings.EqualFold(val, "SystemMenuBar") {
				return true
			}
		case strings.HasPrefix(tok, "automation_id="):
			val := strings.Trim(strings.TrimPrefix(tok, "automation_id="), `"`)
			if strings.EqualFold(val, "SystemMenuBar") {
				return true
			}
		}
	}
	return false
}

func extractTopMenuTokensForHotkey(snapshotID, treeText string, rawKeys any) []string {
	if snapshotID == "" || strings.TrimSpace(treeText) == "" {
		return nil
	}
	lines := strings.Split(treeText, "\n")
	var appMenus []windowsTopMenuCandidate
	titleBarIndent := -1
	systemMenuBarIndent := -1
	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" {
			continue
		}
		indent := len(rawLine) - len(strings.TrimLeft(rawLine, " \t"))
		if titleBarIndent >= 0 && indent <= titleBarIndent {
			titleBarIndent = -1
		}
		if systemMenuBarIndent >= 0 && indent <= systemMenuBarIndent {
			systemMenuBarIndent = -1
		}
		unmarked := trimmed
		for _, mark := range []string{"- ", "+ ", "~ "} {
			unmarked = strings.TrimPrefix(unmarked, mark)
		}
		if rowHasRole(unmarked, "TitleBar") {
			titleBarIndent = indent
			continue
		}
		if rowHasRole(unmarked, "MenuBar") {
			if isSystemMenuBarRow(unmarked) {
				systemMenuBarIndent = indent
			}
			continue
		}
		idx, row, ok := snapshotRow(trimmed)
		if !ok {
			continue
		}
		body := stripSnapshotRowIndex(row)
		if rowHasRole(body, "TitleBar") {
			titleBarIndent = indent
			continue
		}
		if rowHasRole(body, "MenuBar") {
			if isSystemMenuBarRow(body) {
				systemMenuBarIndent = indent
			}
			continue
		}
		if !rowHasRole(body, "MenuItem") {
			continue
		}
		elemID, hasInvoke, hasExpand, isDisabled := parseRowBracketMeta(body)
		if isDisabled || !hasExpand {
			continue
		}
		// Skip the Win32 caption system menu (`TitleBar` / `SystemMenuBar` -> unnamed ID MenuItem)
		// even when the app exposes both `invoke` and `expand` on the system menu icon.
		if elemID == "" && (titleBarIndent >= 0 || systemMenuBarIndent >= 0) {
			continue
		}
		appMenus = append(appMenus, windowsTopMenuCandidate{
			token:     snapshotID + ":" + idx,
			elemID:    elemID,
			hasInvoke: hasInvoke,
			ordinal:   len(appMenus),
		})
	}
	if len(appMenus) == 0 {
		return nil
	}
	prefID, prefOrd := preferredMenuForHotkey(rawKeys)
	slices.SortStableFunc(appMenus, func(a, b windowsTopMenuCandidate) int {
		aRank := menuCandidateRank(a, prefID, prefOrd)
		bRank := menuCandidateRank(b, prefID, prefOrd)
		if aRank != bRank {
			return aRank - bRank
		}
		return a.ordinal - b.ordinal
	})
	const maxMenuAttempts = 3
	limit := min(len(appMenus), maxMenuAttempts)
	tokens := make([]string, 0, limit)
	for i := range limit {
		tokens = append(tokens, appMenus[i].token)
	}
	return tokens
}

func menuCandidateRank(c windowsTopMenuCandidate, prefID string, prefOrd int) int {
	if prefID != "" && strings.EqualFold(c.elemID, prefID) {
		return 0
	}
	if prefOrd >= 0 && c.elemID == "" && c.ordinal == prefOrd {
		return 1
	}
	if c.hasInvoke {
		return 2
	}
	return 3
}

func (c *cuaSession) expandWindowsMenuAndRetryHotkey(
	ctx context.Context,
	pid, menuWindowID, hotkeyWindowID int64,
	hotkeyArgs map[string]any,
) (json.RawMessage, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	session := hotkeyArgs["session"]
	readRes, readErr := c.client.request(ctx, "tools/call", map[string]any{
		"name": "get_window_state",
		"arguments": map[string]any{
			"pid":                float64(pid),
			"window_id":          float64(menuWindowID),
			"include_screenshot": false,
			"max_elements":       float64(500),
			"session":            session,
		},
	})
	if readErr != nil {
		if ctx.Err() != nil {
			return nil, false, ctx.Err()
		}
		return nil, false, nil
	}
	if failed(readRes) {
		return nil, false, nil
	}
	snapID, treeText := extractSnapshotIDFromWindowState(readRes)
	menuTokens := extractTopMenuTokensForHotkey(snapID, treeText, hotkeyArgs["keys"])
	if len(menuTokens) == 0 {
		c.snapshots.forgetWindow(float64(pid), float64(menuWindowID))
		return nil, false, nil
	}
	clickedAny := false
	for _, tok := range menuTokens {
		if ctx.Err() != nil {
			break
		}
		clickRes, clickErr := c.client.request(ctx, "tools/call", map[string]any{
			"name": "click",
			"arguments": map[string]any{
				"pid":           float64(pid),
				"window_id":     float64(menuWindowID),
				"element_token": tok,
				"session":       session,
			},
		})
		if clickErr != nil {
			if errors.Is(clickErr, errOutcomeUnknown) {
				c.snapshots.forgetWindow(float64(pid), float64(menuWindowID))
				return nil, false, clickErr
			}
			if ctx.Err() != nil {
				break
			}
			continue
		}
		if failed(clickRes) {
			continue
		}
		clickedAny = true
		if ctx.Err() != nil {
			break
		}
		retryArgs := maps.Clone(hotkeyArgs)
		retryArgs["pid"] = float64(pid)
		retryArgs["window_id"] = float64(hotkeyWindowID)
		delete(retryArgs, "target")
		retryRes, retryErr := c.client.request(ctx, "tools/call", map[string]any{
			"name":      "hotkey",
			"arguments": retryArgs,
		})
		if retryErr != nil {
			if errors.Is(retryErr, errOutcomeUnknown) {
				c.snapshots.forgetWindow(float64(pid), float64(menuWindowID))
				return nil, false, retryErr
			}
			if ctx.Err() != nil {
				break
			}
			continue
		}
		if !failed(retryRes) {
			c.snapshots.forgetWindow(float64(pid), float64(menuWindowID))
			return retryRes, true, nil
		}
	}
	if clickedAny {
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), windowsMenuCleanupTimeout)
		_, escErr := c.client.request(cleanupCtx, "tools/call", map[string]any{
			"name": "press_key",
			"arguments": map[string]any{
				"pid":       float64(pid),
				"window_id": float64(menuWindowID),
				"key":       "Escape",
				"session":   session,
			},
		})
		cancel()
		if escErr != nil && errors.Is(escErr, errOutcomeUnknown) {
			c.snapshots.forgetWindow(float64(pid), float64(menuWindowID))
			return nil, false, escErr
		}
	}
	c.snapshots.forgetWindow(float64(pid), float64(menuWindowID))
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	return nil, false, nil
}

func isWindowsModifierKeyName(k string) bool {
	switch strings.ToLower(strings.TrimSpace(k)) {
	case "ctrl", "control", "alt", "option", "opt", "shift", "cmd", "command", "super", "meta", "win":
		return true
	default:
		return false
	}
}

func hasWindowsHotkeyModifier(rawKeys any) bool {
	checkToken := func(tok string) bool {
		if isWindowsModifierKeyName(tok) {
			return true
		}
		if strings.Contains(tok, "+") {
			for part := range strings.SplitSeq(tok, "+") {
				if isWindowsModifierKeyName(part) {
					return true
				}
			}
		}
		return false
	}
	switch typed := rawKeys.(type) {
	case []any:
		if len(typed) < 2 {
			if len(typed) == 1 {
				s, _ := typed[0].(string)
				return strings.Contains(s, "+") && checkToken(s)
			}
			return false
		}
		for _, elem := range typed[:len(typed)-1] {
			if s, ok := elem.(string); ok && checkToken(s) {
				return true
			}
		}
	case []string:
		if len(typed) < 2 {
			return len(typed) == 1 && strings.Contains(typed[0], "+") && checkToken(typed[0])
		}
		for _, s := range typed[:len(typed)-1] {
			if checkToken(s) {
				return true
			}
		}
	case string:
		return strings.Contains(typed, "+") && checkToken(typed)
	}
	return false
}

func (c *cuaSession) extractKnownWindowsHotkeyTarget(arguments map[string]any) (pid, windowID int64) {
	pid, windowID = c.targetWindow(arguments)
	if (pid <= 0 || windowID <= 0) && arguments["target"] != nil {
		if tMap, ok := arguments["target"].(map[string]any); ok {
			if p, okP := asFloat64(tMap["pid"]); okP && pid <= 0 {
				pid = int64(p)
			}
			if w, okW := asFloat64(tMap["window_id"]); okW && windowID <= 0 {
				windowID = int64(w)
			}
		}
	}
	return pid, windowID
}

func (c *cuaSession) resolveWindowsHotkeyTarget(ctx context.Context, arguments map[string]any) (pid, windowID int64) {
	pid, windowID = c.extractKnownWindowsHotkeyTarget(arguments)
	if pid > 0 && windowID <= 0 {
		if wins, ok := c.listVisibleWindowsSnapshot(ctx, pid, arguments["session"]); ok {
			for _, w := range wins {
				if int64(w.PID) == pid && w.IsOnScreen && w.WindowID > 0 {
					id := windowsInspectWindow(pid, int64(w.WindowID))
					if !isExcludedWindowsBackgroundWindow(w, id) {
						windowID = int64(w.WindowID)
						break
					}
				}
			}
		}
	}
	return pid, windowID
}

func (c *cuaSession) tryWindowsXamlChildHotkey(
	ctx context.Context,
	pid, outerWindowID, xamlChildWindowID int64,
	arguments map[string]any,
) (json.RawMessage, bool, error) {
	xamlArgs := maps.Clone(arguments)
	xamlArgs["pid"] = float64(pid)
	xamlArgs["window_id"] = float64(xamlChildWindowID)
	delete(xamlArgs, "target")
	xamlRes, xamlErr := c.client.request(ctx, "tools/call", map[string]any{"name": "hotkey", "arguments": xamlArgs})
	if xamlErr != nil {
		if errors.Is(xamlErr, errOutcomeUnknown) {
			c.snapshots.forgetWindow(float64(pid), float64(outerWindowID))
			return nil, false, xamlErr
		}
		return nil, false, nil
	}
	if !failed(xamlRes) {
		c.snapshots.forgetWindow(float64(pid), float64(outerWindowID))
		return xamlRes, true, nil
	}
	if isWindowsMissingXAMLAcceleratorError(xamlRes) {
		retryRes, ok, expandErr := c.expandWindowsMenuAndRetryHotkey(ctx, pid, outerWindowID, xamlChildWindowID, xamlArgs)
		if expandErr != nil {
			return nil, false, expandErr
		}
		if ok {
			return retryRes, true, nil
		}
	}
	return nil, false, nil
}

func (c *cuaSession) callWindowsHotkey(ctx context.Context, arguments map[string]any) (json.RawMessage, error) {
	// For modifier chords when window_id is already known on a hybrid Win32 +
	// XAML Islands window (such as Windows 11 Paint or File Explorer), try the
	// XAML Islands child HWND first so outer Win32 PostMessage(WM_KEYDOWN) never
	// types a bare character into a focused text field before XAML handles it.
	knownPID, knownWindowID := c.extractKnownWindowsHotkeyTarget(arguments)
	hasMod := hasWindowsHotkeyModifier(arguments["keys"])
	triedXamlChild := false
	if knownPID > 0 && knownWindowID > 0 && hasMod {
		id := windowsInspectWindow(knownPID, knownWindowID)
		if id.Exists && id.PID == knownPID && id.XamlChildWindowID > 0 && id.XamlChildWindowID != knownWindowID {
			triedXamlChild = true
			xamlRes, handled, xamlErr := c.tryWindowsXamlChildHotkey(ctx, knownPID, knownWindowID, id.XamlChildWindowID, arguments)
			if xamlErr != nil {
				return nil, xamlErr
			}
			if handled {
				return xamlRes, nil
			}
		}
	}

	result, err := c.client.request(ctx, "tools/call", map[string]any{"name": "hotkey", "arguments": arguments})
	if err != nil {
		return result, err
	}

	needMissingXAML := isWindowsMissingXAMLAcceleratorError(result)
	needHybridFallback := !triedXamlChild && hasMod && isWindowsPostMessageWin32HotkeyResult(result)
	if !needMissingXAML && !needHybridFallback {
		return result, nil
	}

	pid, windowID := knownPID, knownWindowID
	if pid <= 0 || windowID <= 0 {
		pid, windowID = c.resolveWindowsHotkeyTarget(ctx, arguments)
	}
	if pid <= 0 || windowID <= 0 {
		return result, nil
	}

	if needMissingXAML {
		retryRes, ok, expandErr := c.expandWindowsMenuAndRetryHotkey(ctx, pid, windowID, windowID, arguments)
		if expandErr != nil {
			return nil, expandErr
		}
		if ok {
			return retryRes, nil
		}
		return result, nil
	}

	if needHybridFallback {
		id := windowsInspectWindow(pid, windowID)
		if id.Exists && id.PID == pid && id.XamlChildWindowID > 0 && id.XamlChildWindowID != windowID {
			xamlRes, handled, xamlErr := c.tryWindowsXamlChildHotkey(ctx, pid, windowID, id.XamlChildWindowID, arguments)
			if xamlErr != nil {
				return nil, xamlErr
			}
			if handled {
				return xamlRes, nil
			}
		}
	}
	return result, nil
}

func isWindowsCommonFileDialogTree(text string) bool {
	if !strings.Contains(text, "FileNameControlHost") &&
		!strings.Contains(text, "FileTypeControlHost") &&
		!strings.Contains(text, "SaveDialogLabel") {
		return false
	}
	for line := range strings.SplitSeq(text, "\n") {
		trimmed := strings.TrimSpace(line)
		for _, mark := range []string{"- ", "+ ", "~ "} {
			trimmed = strings.TrimPrefix(trimmed, mark)
		}
		elemID, _, _, _ := parseRowBracketMeta(trimmed)
		switch elemID {
		case "FileNameControlHost", "FileTypeControlHost", "SaveDialogLabel":
			return true
		}
	}
	return false
}

func windowsDialogMapKey(pid, window any) (string, bool) {
	p, okP := asFloat64(pid)
	w, okW := asFloat64(window)
	if !okP || !okW || p <= 0 || w <= 0 {
		return "", false
	}
	return fmt.Sprintf("%d:%d", int64(p), int64(w)), true
}

func (c *cuaSession) markWindowsFileDialog(pid, window any) {
	if c == nil {
		return
	}
	key, ok := windowsDialogMapKey(pid, window)
	if !ok {
		return
	}
	c.mu.Lock()
	if c.winFileDialogs == nil {
		c.winFileDialogs = map[string]bool{}
	}
	c.winFileDialogs[key] = true
	c.mu.Unlock()
}

func (c *cuaSession) isKnownWindowsFileDialog(pid, window any) bool {
	if c == nil {
		return false
	}
	key, ok := windowsDialogMapKey(pid, window)
	if !ok {
		return false
	}
	c.mu.Lock()
	known := c.winFileDialogs[key]
	c.mu.Unlock()
	if known {
		return true
	}
	if c.snapshots == nil {
		return false
	}
	for _, r := range c.snapshots.currentRows(pid, window) {
		rID, _, _, _ := parseRowBracketMeta(stripSnapshotRowIndex(r))
		switch rID {
		case "FileNameControlHost", "FileTypeControlHost", "SaveDialogLabel":
			return true
		}
	}
	return false
}

// normalizeWindowsWindowState normalizes structural Win32 Common Item Dialog
// (#32770) controls using OS-canonical AutomationIds across both full and delta
// reads so dialog helpers work identically across every Windows display language:
//  1. Shell folder-view property cells (`id=System.*`) inside `#32770` expose
//     `ControlType.Edit` even though they are read-only metadata columns;
//     rewriting their display role to `Text` prevents selecting a folder row's
//     name column instead of the dialog's `FileNameControlHost` / `1001` input.
//  2. The Win32 `IDOK` confirm button (`id=1`) is annotated with `default` so
//     default-button matching succeeds without English label heuristics.
func (c *cuaSession) normalizeWindowsWindowState(pid, window any, result json.RawMessage) json.RawMessage {
	knownDialog := c.isKnownWindowsFileDialog(pid, window)
	out, matchedDialog := normalizeWindowsWindowStateResultWithHint(result, knownDialog)
	if matchedDialog {
		c.markWindowsFileDialog(pid, window)
	}
	return out
}

func normalizeWindowsWindowStateResult(result json.RawMessage) json.RawMessage {
	out, _ := normalizeWindowsWindowStateResultWithHint(result, false)
	return out
}

func normalizeWindowsWindowStateResultWithHint(result json.RawMessage, knownDialog bool) (json.RawMessage, bool) {
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil || len(reply["content"]) == 0 {
		return result, false
	}
	var parts []json.RawMessage
	if json.Unmarshal(reply["content"], &parts) != nil {
		return result, false
	}
	changed := false
	matchedDialog := knownDialog
	for i, raw := range parts {
		var part map[string]any
		if json.Unmarshal(raw, &part) != nil || part["type"] != "text" {
			continue
		}
		text, _ := part["text"].(string)
		if isWindowsCommonFileDialogTree(text) {
			matchedDialog = true
		}
		norm, updated := normalizeWindowsWindowStateTextWithHint(text, matchedDialog)
		if !updated {
			continue
		}
		part["text"] = norm
		if encoded, err := json.Marshal(part); err == nil {
			parts[i] = encoded
			changed = true
		}
	}
	if !changed {
		return result, matchedDialog
	}
	encodedParts, err := json.Marshal(parts)
	if err != nil {
		return result, matchedDialog
	}
	reply["content"] = encodedParts
	encodedReply, err := json.Marshal(reply)
	if err != nil {
		return result, matchedDialog
	}
	return encodedReply, matchedDialog
}

func annotateDefaultOnAttrBracket(line string) (string, bool) {
	meta := extractTrailingBracketAttrs(stripSnapshotRowIndex(line))
	if meta == "" {
		return line, false
	}
	if slices.ContainsFunc(splitAttrsOutsideQuotes(meta), func(tok string) bool {
		return tok == "default" || tok == "default=true"
	}) {
		return line, false
	}
	trimmedRight := strings.TrimRight(line, " \t\r")
	if len(trimmedRight) == 0 || trimmedRight[len(trimmedRight)-1] != ']' {
		return line, false
	}
	attrEnd := len(trimmedRight) - 1
	return line[:attrEnd] + " default" + line[attrEnd:], true
}

func normalizeWindowsWindowStateText(text string) (string, bool) {
	return normalizeWindowsWindowStateTextWithHint(text, false)
}

func normalizeWindowsWindowStateTextWithHint(text string, knownDialog bool) (string, bool) {
	if !knownDialog && !isWindowsCommonFileDialogTree(text) {
		return text, false
	}
	lines := strings.Split(text, "\n")
	changed := false
	for i, line := range lines {
		trimmed := strings.TrimLeft(line, " ")
		_, row, ok := snapshotRow(trimmed)
		if !ok {
			continue
		}
		body := stripSnapshotRowIndex(row)
		elemID, _, _, isDisabled := parseRowBracketMeta(body)
		if rowHasRole(body, "Edit") && strings.HasPrefix(elemID, "System.") {
			if replaced := strings.Replace(line, "] Edit ", "] Text ", 1); replaced != line {
				lines[i] = replaced
				changed = true
			}
			continue
		}
		if rowHasRole(body, "Button") && elemID == "1" && !isDisabled {
			if replaced, did := annotateDefaultOnAttrBracket(line); did {
				lines[i] = replaced
				changed = true
			}
		}
	}
	if !changed {
		return text, false
	}
	return strings.Join(lines, "\n"), true
}

func redirectWindowsFileNameComboToken(s *snapshotRows, token string) (string, bool) {
	if s == nil || token == "" {
		return "", false
	}
	snapshotID, idxStr, ok := strings.Cut(token, ":")
	if !ok {
		return "", false
	}
	idx, err := strconv.Atoi(idxStr)
	if err != nil {
		return "", false
	}
	row, found := s.rowByToken(token)
	if !found {
		return "", false
	}
	body := stripSnapshotRowIndex(row)
	if !rowHasRole(body, "ComboBox") {
		return "", false
	}
	elemID, _, _, _ := parseRowBracketMeta(body)
	if elemID != "FileNameControlHost" {
		return "", false
	}
	childToken := fmt.Sprintf("%s:%d", snapshotID, idx+1)
	if childRow, childFound := s.rowByToken(childToken); childFound {
		childBody := stripSnapshotRowIndex(childRow)
		if rowHasRole(childBody, "Edit") {
			if childID, _, _, _ := parseRowBracketMeta(childBody); childID == "1001" {
				return childToken, true
			}
		}
	}
	s.mu.Lock()
	read, hasRead := s.reads[snapshotID]
	var rowsCopy map[string]string
	if hasRead && len(read.rows) > 0 {
		rowsCopy = maps.Clone(read.rows)
	}
	s.mu.Unlock()
	for candIdx, candRow := range rowsCopy {
		candBody := stripSnapshotRowIndex(candRow)
		if !rowHasRole(candBody, "Edit") {
			continue
		}
		if candID, _, _, _ := parseRowBracketMeta(candBody); candID == "1001" {
			return snapshotID + ":" + candIdx, true
		}
	}
	return "", false
}

func (c *cuaSession) callWindowsSetValue(ctx context.Context, arguments map[string]any) (json.RawMessage, error) {
	if token, ok := arguments["element_token"].(string); ok {
		if redirected, changed := redirectWindowsFileNameComboToken(c.snapshots, token); changed {
			cloned := maps.Clone(arguments)
			cloned["element_token"] = redirected
			arguments = cloned
		}
	}
	return c.client.request(ctx, "tools/call", map[string]any{"name": "set_value", "arguments": arguments})
}

func (c *cuaSession) inspectWindowsCommonDialogOKToken(pid, windowID int64, rawToken any) (isDialogOK bool, edit1001Token string) {
	token, _ := rawToken.(string)
	if token == "" || c == nil || c.snapshots == nil {
		return false, ""
	}
	snapshotID, _, ok := strings.Cut(token, ":")
	if !ok {
		return false, ""
	}
	row, found := c.snapshots.rowByToken(token)
	if !found {
		return false, ""
	}
	body := stripSnapshotRowIndex(row)
	if !rowHasRole(body, "Button") {
		return false, ""
	}
	elemID, _, _, isDisabled := parseRowBracketMeta(body)
	if elemID != "1" || isDisabled {
		return false, ""
	}
	c.snapshots.mu.Lock()
	read, hasRead := c.snapshots.reads[snapshotID]
	var rowsCopy map[string]string
	if hasRead && len(read.rows) > 0 {
		rowsCopy = maps.Clone(read.rows)
	}
	c.snapshots.mu.Unlock()
	sawFileDialogHost := c.isKnownWindowsFileDialog(float64(pid), float64(windowID))
	for idx, r := range rowsCopy {
		rBody := stripSnapshotRowIndex(r)
		rID, _, _, _ := parseRowBracketMeta(rBody)
		switch rID {
		case "FileNameControlHost", "FileTypeControlHost", "SaveDialogLabel":
			sawFileDialogHost = true
		case "1001":
			if rowHasRole(rBody, "Edit") {
				edit1001Token = snapshotID + ":" + idx
			}
		}
	}
	return sawFileDialogHost, edit1001Token
}

func (c *cuaSession) hasNewVisibleWindowForPID(ctx context.Context, pid, excludeWid int64, session any) (bool, bool) {
	if pid <= 0 || ctx.Err() != nil {
		return false, false
	}
	wins, ok := c.listVisibleWindowsSnapshot(ctx, pid, session)
	if !ok {
		return false, false
	}
	c.mu.Lock()
	known := maps.Clone(c.winKnown[int(pid)])
	c.mu.Unlock()
	targetID := windowsInspectWindow(pid, excludeWid)
	for _, w := range wins {
		wid := int64(w.WindowID)
		if int64(w.PID) != pid || !w.IsOnScreen || wid <= 0 || wid == excludeWid {
			continue
		}
		candID := windowsInspectWindow(pid, wid)
		if isExcludedWindowsBackgroundWindow(w, candID) {
			continue
		}
		if excludeWid > 0 && candID.OwnerWindowID == excludeWid {
			return true, true
		}
		if !isWindowsCandidateOwnedByTarget(candID, targetID, excludeWid) {
			continue
		}
		if len(known) > 0 && !known[w.WindowID] {
			return true, true
		}
	}
	return false, true
}

func (c *cuaSession) callWindowsClick(ctx context.Context, arguments map[string]any) (json.RawMessage, error) {
	pid, windowID := c.targetWindow(arguments)
	isDialogOK, edit1001Token := c.inspectWindowsCommonDialogOKToken(pid, windowID, arguments["element_token"])
	result, err := c.client.request(ctx, "tools/call", map[string]any{"name": "click", "arguments": arguments})
	if err != nil || failed(result) || !isDialogOK {
		return result, err
	}
	if pid <= 0 || windowID <= 0 {
		return result, nil
	}
	id := windowsInspectWindow(pid, windowID)
	if !id.Exists || !id.Visible || id.PID != pid {
		return result, nil
	}
	waitDialogClose := func(maxWait time.Duration) (windowsWindowIdentity, bool) {
		if !c.uiFeatures().SaveV2 || maxWait <= 25*time.Millisecond {
			if sleepContext(ctx, maxWait) != nil || ctx.Err() != nil {
				return windowsWindowIdentity{}, false
			}
			cur := windowsInspectWindow(pid, windowID)
			return cur, cur.Exists && cur.Visible && cur.PID == pid
		}
		deadline := time.Now().Add(maxWait)
		for {
			cur := windowsInspectWindow(pid, windowID)
			if !cur.Exists || !cur.Visible || cur.PID != pid {
				return cur, false
			}
			rem := time.Until(deadline)
			if rem <= 0 {
				return cur, true
			}
			step := min(rem, 25*time.Millisecond)
			if sleepContext(ctx, step) != nil || ctx.Err() != nil {
				return cur, false
			}
		}
	}
	if _, stillVisible := waitDialogClose(windowsDialogSettleDelay); !stillVisible {
		c.snapshots.forgetWindow(float64(pid), float64(windowID))
		return result, nil
	}
	// If clicking Save/Open opened a child confirmation dialog (such as Confirm
	// Save As overwrite), or if window enumeration failed / ctx was canceled,
	// fail closed and skip both WM_COMMAND(IDOK) and fallback Enter.
	if hasNew, ok := c.hasNewVisibleWindowForPID(ctx, pid, windowID, arguments["session"]); !ok || hasNew || ctx.Err() != nil {
		return result, nil
	}
	if windowsPostDialogOK(pid, windowID) {
		if _, stillVisible := waitDialogClose(windowsDialogSettleDelay); !stillVisible {
			c.snapshots.forgetWindow(float64(pid), float64(windowID))
			return result, nil
		}
	}
	idAfter := windowsInspectWindow(pid, windowID)
	if idAfter.Exists && idAfter.Visible && idAfter.PID == pid && edit1001Token != "" && ctx.Err() == nil {
		if hasNew, ok := c.hasNewVisibleWindowForPID(ctx, pid, windowID, arguments["session"]); ok && !hasNew && ctx.Err() == nil {
			_, pressErr := c.client.request(ctx, "tools/call", map[string]any{
				"name": "press_key",
				"arguments": map[string]any{
					"pid":           float64(pid),
					"window_id":     float64(windowID),
					"key":           "Enter",
					"element_token": edit1001Token,
					"session":       arguments["session"],
				},
			})
			if pressErr != nil && errors.Is(pressErr, errOutcomeUnknown) {
				c.snapshots.forgetWindow(float64(pid), float64(windowID))
				return nil, pressErr
			}
			_, _ = waitDialogClose(windowsDialogSettleDelay)
		}
	}
	c.snapshots.forgetWindow(float64(pid), float64(windowID))
	return result, nil
}

func (c *cuaSession) isWindowsTargetClosed(ctx context.Context, pid, window any) bool {
	widFloat, okW := asFloat64(window)
	if !okW || widFloat <= 0 {
		return false
	}
	pidFloat, _ := asFloat64(pid)
	id := windowsInspectWindow(int64(pidFloat), int64(widFloat))
	if !id.Exists || (!id.Visible && !id.Minimized) {
		return true
	}
	return false
}
