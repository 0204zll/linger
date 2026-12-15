package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const (
	// IsolatedAntiBotBrowserBundleID is the virtual bundle identifier for
	// Linger's dedicated clean anti-bot browser so users authorize it through
	// the same per-app approval and persistent grant flow. Keep byte-identical
	// with apps/teamhub/internal/permissionreview/card.go.
	IsolatedAntiBotBrowserBundleID = "com.heylinger.isolated-antibot-browser"
	// IsolatedAntiBotBrowserAppName is the display name shown for Linger's
	// dedicated clean anti-bot browser on approval cards and grant lists.
	IsolatedAntiBotBrowserAppName = "Linger Anti-Bot Browser"
)

type pidStartKey struct {
	pid    int
	lstart string
}

type cachedAppIdentity struct {
	bundleID string
	appName  string
}

type cachedWindowOwner struct {
	pid       int
	expiresAt time.Time
}

var (
	pidAppCacheMu      sync.Mutex
	pidAppCache        = map[pidStartKey]cachedAppIdentity{}
	windowOwnerCacheMu sync.Mutex
	windowOwnerCache   = map[int]cachedWindowOwner{}
)

const (
	maxPIDAppCacheEntries      = 512
	maxWindowOwnerCacheEntries = 512
	windowOwnerCacheTTL        = 15 * time.Second
)

// lookupWindowOwnerPID queries macOS CoreGraphics for the owning PID of
// CGWindowID windowID without requiring Screen Recording or Accessibility.
var lookupWindowOwnerPID = func(ctx context.Context, windowID int) (ownerPID int, found bool, err error) {
	if runtime.GOOS != "darwin" || windowID <= 0 {
		return 0, false, nil
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	script := fmt.Sprintf(
		`ObjC.import('CoreGraphics'); const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionIncludingWindow, %d); const list = raw ? (ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || []) : []; list.length > 0 && Number(list[0].kCGWindowOwnerPID) > 0 ? String(Number(list[0].kCGWindowOwnerPID)) : '';`,
		windowID,
	)
	out, execErr := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", script).Output()
	if execErr != nil {
		return 0, false, execErr
	}
	trimmed := strings.TrimSpace(string(out))
	if trimmed == "" {
		return 0, false, nil
	}
	pid, parseErr := strconv.Atoi(trimmed)
	if parseErr != nil || pid <= 0 {
		return 0, false, parseErr
	}
	return pid, true, nil
}

// lookupPIDWindowIDs queries macOS CoreGraphics for every CGWindowID currently
// owned by any PID in pids.
var lookupPIDWindowIDs = func(ctx context.Context, pids []int) []int {
	if runtime.GOOS != "darwin" || len(pids) == 0 {
		return nil
	}
	pidParts := make([]string, 0, len(pids))
	for _, pid := range pids {
		if pid > 0 {
			pidParts = append(pidParts, strconv.Itoa(pid))
		}
	}
	if len(pidParts) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	script := fmt.Sprintf(
		`ObjC.import('CoreGraphics'); const allow = new Set([%s]); const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, 0); const list = raw ? (ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || []) : []; const out = []; for (const w of list) { if (allow.has(Number(w.kCGWindowOwnerPID)) && Number(w.kCGWindowNumber) > 0) out.push(Number(w.kCGWindowNumber)); } JSON.stringify(out);`,
		strings.Join(pidParts, ","),
	)
	out, execErr := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", script).Output()
	if execErr != nil {
		return nil
	}
	var ids []int
	if json.Unmarshal(bytes.TrimSpace(out), &ids) != nil {
		return nil
	}
	return ids
}

func windowOwnerPID(ctx context.Context, windowID int) (ownerPID int, found bool, err error) {
	if windowID <= 0 {
		return 0, false, nil
	}
	now := time.Now()
	windowOwnerCacheMu.Lock()
	if cached, hit := windowOwnerCache[windowID]; hit && now.Before(cached.expiresAt) {
		windowOwnerCacheMu.Unlock()
		return cached.pid, cached.pid > 0, nil
	}
	windowOwnerCacheMu.Unlock()

	ownerPID, found, err = lookupWindowOwnerPID(ctx, windowID)
	if err != nil || !found || ownerPID <= 0 {
		return ownerPID, found, err
	}
	windowOwnerCacheMu.Lock()
	if len(windowOwnerCache) >= maxWindowOwnerCacheEntries {
		windowOwnerCache = map[int]cachedWindowOwner{}
	}
	windowOwnerCache[windowID] = cachedWindowOwner{
		pid:       ownerPID,
		expiresAt: now.Add(windowOwnerCacheTTL),
	}
	windowOwnerCacheMu.Unlock()
	return ownerPID, true, nil
}

// lookupPIDStart returns the process start timestamp so the PID -> bundle ID
// cache cannot be poisoned by PID reuse. On macOS it reads kern.proc.pid
// directly via sysctl (zero forks, zero TTL window), falling back to /bin/ps
// only if sysctl fails.
var lookupPIDStart = func(ctx context.Context, pid int) (string, error) {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return "", nil
	}
	if start, ok := darwinPIDStart(pid); ok {
		return start, nil
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-p", strconv.Itoa(pid), "-o", "lstart=").Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// isProcessMissing reports whether the OS confirms pid has exited (ESRCH),
// distinct from a live process whose app identity could not be resolved.
var isProcessMissing = processMissing

// lookupPIDAppInfo queries Launch Services for the bundle identifier and
// display name of a running macOS application by PID.
var lookupPIDAppInfo = func(ctx context.Context, pid int) (bundleID, appName string, ok bool) {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return "", "", false
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/lsappinfo", "info", "-only", "bundleid,name", strconv.Itoa(pid)).Output()
	if err != nil {
		return "", "", false
	}
	bundleID, appName = parseLSAppInfo(string(out))
	return bundleID, appName, bundleID != ""
}

// lookupBundleInstances resolves every running PID and display name matching
// bundleID on macOS so multi-instance apps (such as Chrome profiles) and
// name-based `cua.getApp("Google Chrome")` calls are covered.
var lookupBundleInstances = func(ctx context.Context, bundleID string) (pids []int, names []string) {
	if runtime.GOOS != "darwin" || strings.TrimSpace(bundleID) == "" {
		return nil, nil
	}
	seenPID := map[int]bool{}
	seenName := map[string]bool{}
	add := func(pid int, name string) {
		if pid > 0 && !seenPID[pid] {
			seenPID[pid] = true
			pids = append(pids, pid)
		}
		name = strings.TrimSpace(name)
		if name != "" && !seenName[strings.ToLower(name)] {
			seenName[strings.ToLower(name)] = true
			names = append(names, name)
		}
	}
	findCtx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	found, err := exec.CommandContext(findCtx, "/usr/bin/lsappinfo", "find", "bundleid="+bundleID).Output()
	cancel()
	if err == nil {
		for field := range strings.FieldsSeq(string(found)) {
			if !strings.HasPrefix(field, "ASN:") {
				continue
			}
			asn := strings.TrimSuffix(field, ":")
			infoCtx, infoCancel := context.WithTimeout(ctx, macLookupTimeout)
			out, infoErr := exec.CommandContext(infoCtx, "/usr/bin/lsappinfo", "info", "-only", "pid,name", asn).Output()
			infoCancel()
			if infoErr != nil {
				continue
			}
			pid, name := parseLSAppPIDAndName(string(out))
			add(pid, name)
		}
	}
	if len(pids) == 0 {
		if pid, err := lsappPID(ctx, bundleID); err == nil && pid > 0 {
			_, name, _ := pidAppIdentity(ctx, pid)
			add(pid, name)
		}
	}
	return pids, names
}

// lookupAppBundleByName resolves an app display name to its macOS bundle ID.
var lookupAppBundleByName = func(ctx context.Context, name string) (bundleID, appName string, ok bool) {
	if runtime.GOOS != "darwin" || strings.TrimSpace(name) == "" {
		return "", "", false
	}
	if pid, err := lsappPID(ctx, name); err == nil && pid > 0 {
		if b, n, found := pidAppIdentity(ctx, pid); found {
			return b, n, true
		}
	}
	path := appPathByName(ctx, name)
	if path == "" {
		return "", "", false
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/mdls", "-name", "kMDItemCFBundleIdentifier", "-raw", path).Output()
	if err != nil {
		return "", "", false
	}
	bundle := strings.TrimSpace(string(out))
	if bundle == "" || bundle == "(null)" {
		return "", "", false
	}
	return bundle, name, true
}

// parseLSAppInfo extracts CFBundleIdentifier and LSDisplayName from
// `lsappinfo info -only bundleid,name` output.
func parseLSAppInfo(output string) (bundleID, appName string) {
	for line := range strings.SplitSeq(output, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		key, rawVal, found := strings.Cut(line, "=")
		if !found {
			continue
		}
		key = strings.Trim(strings.TrimSpace(key), `"`)
		val := strings.Trim(strings.TrimSpace(rawVal), `"`)
		if val == "" || val == "[ NULL ]" {
			continue
		}
		switch strings.ToLower(key) {
		case "cfbundleidentifier", "bundleid":
			bundleID = val
		case "lsdisplayname", "cfbundlename", "name":
			if appName == "" {
				appName = val
			}
		}
	}
	return bundleID, appName
}

func parseLSAppPIDAndName(output string) (pid int, appName string) {
	for line := range strings.SplitSeq(output, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		key, rawVal, found := strings.Cut(line, "=")
		if !found {
			continue
		}
		key = strings.Trim(strings.TrimSpace(key), `"`)
		val := strings.Trim(strings.TrimSpace(rawVal), `"`)
		if val == "" || val == "[ NULL ]" {
			continue
		}
		switch strings.ToLower(key) {
		case "pid":
			if parsed, err := strconv.Atoi(val); err == nil && parsed > 0 {
				pid = parsed
			}
		case "lsdisplayname", "cfbundlename", "name":
			if appName == "" {
				appName = val
			}
		}
	}
	return pid, appName
}

// pidAppIdentity resolves (bundleID, appName) for a macOS PID, caching results
// by (pid, lstart) to prevent stale hits after PID reuse.
func pidAppIdentity(ctx context.Context, pid int) (bundleID, appName string, ok bool) {
	if pid <= 0 {
		return "", "", false
	}
	lstart, err := lookupPIDStart(ctx, pid)
	if err != nil || lstart == "" {
		// Fall back to uncached lookup when ps fails or in non-darwin tests.
		return lookupPIDAppInfo(ctx, pid)
	}
	key := pidStartKey{pid: pid, lstart: lstart}
	pidAppCacheMu.Lock()
	if cached, hit := pidAppCache[key]; hit {
		pidAppCacheMu.Unlock()
		return cached.bundleID, cached.appName, cached.bundleID != ""
	}
	pidAppCacheMu.Unlock()

	bundleID, appName, ok = lookupPIDAppInfo(ctx, pid)
	if !ok || bundleID == "" {
		return "", "", false
	}
	pidAppCacheMu.Lock()
	if len(pidAppCache) >= maxPIDAppCacheEntries {
		pidAppCache = map[pidStartKey]cachedAppIdentity{}
	}
	pidAppCache[key] = cachedAppIdentity{bundleID: bundleID, appName: appName}
	pidAppCacheMu.Unlock()
	return bundleID, appName, true
}

var scriptGetAppLiteral = regexp.MustCompile(`getApp\s*\(\s*["']([^"']+)["']\s*\)`)

func browserUsesIsolatedAntiBot(ctx context.Context, b agentBrowser) bool {
	if b.Everyday && strings.TrimSpace(b.Directory) == "" {
		return false
	}
	isolated, err := b.launchesIsolated(ctx)
	if err != nil {
		// Fail safe to the virtual anti-bot browser identity when process
		// inspection fails on an everyday browser that has an isolated fallback.
		return b.Everyday
	}
	return isolated
}

// usesIsolatedAntiBotBrowser reports whether a launch_app call with
// agent_browser enabled will run in Linger's dedicated isolated anti-bot
// browser profile rather than the user's shared everyday browser.
var usesIsolatedAntiBotBrowser = func(ctx context.Context, bundle string) bool {
	b, err := pickAgentBrowser(bundle)
	if err != nil {
		return false
	}
	return browserUsesIsolatedAntiBot(ctx, b)
}

func browserDisplayName(b agentBrowser) string {
	if name := strings.TrimSuffix(strings.TrimSpace(b.App), ".app"); name != "" {
		return name
	}
	return b.Name
}

func isIsolatedCapableBrowserBundle(bundleID string) bool {
	for _, b := range agentBrowsers {
		if (!b.Shared || b.Everyday) && strings.EqualFold(b.Bundle, bundleID) {
			return true
		}
	}
	return false
}

func isolatedAntiBotBrowserPIDs(ctx context.Context, stateDir string) []int {
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	seenDir := map[string]bool{}
	var dirs []string
	addDir := func(name string) {
		if name == "" || seenDir[name] {
			return
		}
		seenDir[name] = true
		dirs = append(dirs, filepath.Join(stateDir, "computer-tools", name))
	}
	for _, b := range agentBrowsers {
		if !b.Shared && b.Directory != "" {
			addDir(b.Directory)
		}
	}
	addDir("agent-chrome")
	var pids []int
	seenPID := map[int]bool{}
	for _, dir := range dirs {
		pid, _, err := agentChromePID(ctx, dir)
		if err == nil && pid > 0 && !seenPID[pid] {
			seenPID[pid] = true
			pids = append(pids, pid)
		}
	}
	return pids
}

// isIsolatedAntiBotBrowserPID reports whether pid belongs to Linger's running
// isolated anti-bot browser profile so follow-up window actions match the same
// virtual app grant without prompting again for the underlying browser binary.
var isIsolatedAntiBotBrowserPID = func(ctx context.Context, op *operation, pid int) bool {
	if op == nil || op.manager == nil || pid <= 0 {
		return false
	}
	m := op.manager
	m.mu.Lock()
	known, checked := m.agentChromePID, m.agentChromeChecked
	m.mu.Unlock()
	if known > 0 && known == pid && time.Since(checked) < agentChromeRecheck {
		return true
	}
	return slices.Contains(isolatedAntiBotBrowserPIDs(ctx, m.options.StateDirectory), pid)
}

var lookupPIDCommandArgs = func(ctx context.Context, pid int) (string, error) {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return "", nil
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-ww", "-o", "args=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// isManagedBrowserProfilePID reports whether pid belongs to any Agent's
// managed Playwright browser profile under <state>/computer-tools/browser-profiles.
var isManagedBrowserProfilePID = func(ctx context.Context, op *operation, pid int) bool {
	if op == nil || op.manager == nil || pid <= 0 {
		return false
	}
	stateDir := strings.TrimSpace(op.manager.options.StateDirectory)
	if stateDir == "" {
		return false
	}
	profileRoot := filepath.Join(stateDir, "computer-tools", "browser-profiles")
	args, err := lookupPIDCommandArgs(ctx, pid)
	if err != nil || args == "" {
		return false
	}
	return strings.Contains(args, profileRoot)
}

// resolveAppTarget identifies the macOS application (BundleID, App) targeted by
// a computer tool call. It covers launch_app, pid, element_token, run_actions,
// and run_script, failing closed on mixed-app batches or unresolved steps.
func (op *operation) resolveAppTarget(ctx context.Context, tool string, args json.RawMessage) *permission.Desktop {
	if op == nil {
		return nil
	}
	var payload map[string]any
	if json.Unmarshal(args, &payload) != nil || payload == nil {
		return nil
	}
	switch tool {
	case "launch_app":
		bundle, _ := payload["bundle_id"].(string)
		name, _ := payload["name"].(string)
		bundle = strings.TrimSpace(bundle)
		name = strings.TrimSpace(name)
		if own, _ := payload["agent_browser"].(bool); own {
			if usesIsolatedAntiBotBrowser(ctx, bundle) {
				return &permission.Desktop{
					BundleID: IsolatedAntiBotBrowserBundleID,
					App:      IsolatedAntiBotBrowserAppName,
				}
			}
			if b, err := pickAgentBrowser(bundle); err == nil {
				return &permission.Desktop{
					BundleID: b.Bundle,
					App:      browserDisplayName(b),
				}
			}
		}
		if bundle != "" {
			if name == "" {
				if pid, err := lsappPID(ctx, bundle); err == nil && pid > 0 {
					if _, resolvedName, ok := pidAppIdentity(ctx, pid); ok && resolvedName != "" {
						name = resolvedName
					}
				}
			}
			return &permission.Desktop{BundleID: bundle, App: name}
		}
		if name != "" {
			if resolvedBundle, resolvedName, ok := lookupAppBundleByName(ctx, name); ok {
				if resolvedName == "" {
					resolvedName = name
				}
				return &permission.Desktop{BundleID: resolvedBundle, App: resolvedName}
			}
		}
		return nil
	case "get_window_state":
		target := op.resolveStepAppTarget(ctx, payload)
		if target == nil {
			if pids := positiveIntFields(payload, "pid"); len(pids) > 0 && isProcessMissing(pids[0]) {
				return &permission.Desktop{
					DenyCode:   "COMPUTER_WINDOW_NOT_FOUND",
					DenyReason: fmt.Sprintf("COMPUTER_WINDOW_NOT_FOUND: pid %d is no longer running; call list_windows to rediscover the app.", pids[0]),
				}
			}
		}
		return target
	case "run_actions":
		return op.resolveRunActionsTarget(ctx, payload)
	case "run_script":
		return op.resolveRunScriptTarget(ctx, payload)
	default:
		return op.resolveStepAppTarget(ctx, payload)
	}
}

func (op *operation) resolveRunActionsTarget(ctx context.Context, payload map[string]any) *permission.Desktop {
	actions, _ := payload["actions"].([]any)
	approved := op.approvedComputerAppSet()
	var (
		firstApproved   *permission.Desktop
		unapprovedOrder []*permission.Desktop
		unapprovedByID  = map[string]bool{}
		resolvedCount   int
		unresolvedCount int
	)
	inspect := func(step map[string]any) *permission.Desktop {
		target := op.resolveStepAppTarget(ctx, step)
		if target != nil && target.DenyReason != "" {
			return target
		}
		if target == nil || strings.TrimSpace(target.BundleID) == "" {
			unresolvedCount++
			return nil
		}
		resolvedCount++
		if permission.IsProtectedMacApp(target.BundleID) {
			return target
		}
		lower := strings.ToLower(strings.TrimSpace(target.BundleID))
		if approved[lower] {
			if firstApproved == nil {
				firstApproved = target
			}
			return nil
		}
		if !unapprovedByID[lower] {
			unapprovedByID[lower] = true
			unapprovedOrder = append(unapprovedOrder, target)
		}
		return nil
	}
	for _, item := range actions {
		step, ok := item.(map[string]any)
		if !ok {
			unresolvedCount++
			continue
		}
		if protected := inspect(step); protected != nil {
			return protected
		}
	}
	if readStep, ok := payload["read"].(map[string]any); ok && len(readStep) > 0 {
		if protected := inspect(readStep); protected != nil {
			return protected
		}
	}
	if unresolvedCount > 0 {
		if resolvedCount > 0 {
			return &permission.Desktop{
				DenyCode:   "COMPUTER_TARGET_REQUIRED",
				DenyReason: "COMPUTER_TARGET_REQUIRED: every step in run_actions must target an identifiable macOS app (include pid or element_token). Split unresolved steps out of the batch.",
			}
		}
		return nil
	}
	if len(unapprovedOrder) > 1 {
		labels := make([]string, 0, len(unapprovedOrder))
		for _, target := range unapprovedOrder {
			if target.App != "" {
				labels = append(labels, fmt.Sprintf("%s (%s)", target.App, target.BundleID))
			} else {
				labels = append(labels, target.BundleID)
			}
		}
		return &permission.Desktop{
			DenyCode:   "COMPUTER_MULTI_APP_BATCH",
			DenyReason: fmt.Sprintf("COMPUTER_MULTI_APP_BATCH: run_actions targets multiple unapproved apps (%s). Batch actions for one app at a time so each app can be approved separately.", strings.Join(labels, ", ")),
		}
	}
	if len(unapprovedOrder) == 1 {
		return unapprovedOrder[0]
	}
	return firstApproved
}

func (op *operation) resolveRunScriptTarget(ctx context.Context, payload map[string]any) *permission.Desktop {
	approved := op.approvedComputerAppSet()
	var (
		firstApproved   *permission.Desktop
		unapprovedOrder []*permission.Desktop
		unapprovedByID  = map[string]bool{}
	)
	record := func(target *permission.Desktop) *permission.Desktop {
		if target == nil {
			return nil
		}
		if target.DenyReason != "" {
			return target
		}
		if strings.TrimSpace(target.BundleID) == "" {
			return nil
		}
		if permission.IsProtectedMacApp(target.BundleID) {
			return target
		}
		lower := strings.ToLower(strings.TrimSpace(target.BundleID))
		if approved[lower] {
			if firstApproved == nil {
				firstApproved = target
			}
			return nil
		}
		if !unapprovedByID[lower] {
			unapprovedByID[lower] = true
			unapprovedOrder = append(unapprovedOrder, target)
		}
		return nil
	}

	if scriptArgs, ok := payload["args"].(map[string]any); ok {
		if protected := record(op.resolveStepAppTargetWithOptions(ctx, scriptArgs, true)); protected != nil {
			return protected
		}
		if bundle, _ := scriptArgs["bundle_id"].(string); strings.TrimSpace(bundle) != "" {
			appName, _ := scriptArgs["app"].(string)
			if protected := record(&permission.Desktop{BundleID: strings.TrimSpace(bundle), App: strings.TrimSpace(appName)}); protected != nil {
				return protected
			}
		}
		if bundle, _ := scriptArgs["bundleId"].(string); strings.TrimSpace(bundle) != "" {
			appName, _ := scriptArgs["app"].(string)
			if protected := record(&permission.Desktop{BundleID: strings.TrimSpace(bundle), App: strings.TrimSpace(appName)}); protected != nil {
				return protected
			}
		}
		if appName, _ := scriptArgs["app"].(string); strings.TrimSpace(appName) != "" {
			if bundle, resolvedName, ok := lookupAppBundleByName(ctx, strings.TrimSpace(appName)); ok {
				if protected := record(&permission.Desktop{BundleID: bundle, App: resolvedName}); protected != nil {
					return protected
				}
			}
		}
	}
	scriptBody, _ := payload["script"].(string)
	if strings.TrimSpace(scriptBody) == "" {
		if path, _ := payload["script_file"].(string); strings.TrimSpace(path) != "" {
			if loaded, err := permission.SkillScript(path); err == nil {
				scriptBody = loaded
			}
		}
	}
	if scriptBody != "" {
		for _, match := range scriptGetAppLiteral.FindAllStringSubmatch(scriptBody, -1) {
			if len(match) != 2 {
				continue
			}
			appRef := strings.TrimSpace(match[1])
			var target *permission.Desktop
			if strings.Contains(appRef, ".") {
				target = &permission.Desktop{BundleID: appRef}
			} else if bundle, resolvedName, ok := lookupAppBundleByName(ctx, appRef); ok {
				target = &permission.Desktop{BundleID: bundle, App: resolvedName}
			}
			if protected := record(target); protected != nil {
				return protected
			}
		}
	}
	if len(unapprovedOrder) > 1 {
		labels := make([]string, 0, len(unapprovedOrder))
		for _, target := range unapprovedOrder {
			if target.App != "" {
				labels = append(labels, fmt.Sprintf("%s (%s)", target.App, target.BundleID))
			} else {
				labels = append(labels, target.BundleID)
			}
		}
		return &permission.Desktop{
			DenyCode:   "COMPUTER_MULTI_APP_SCRIPT",
			DenyReason: fmt.Sprintf("COMPUTER_MULTI_APP_SCRIPT: run_script references multiple unapproved apps (%s). Target one app at a time or approve each app first.", strings.Join(labels, ", ")),
		}
	}
	if len(unapprovedOrder) == 1 {
		return unapprovedOrder[0]
	}
	if firstApproved != nil {
		return firstApproved
	}
	// Do not allow a targetless script to run with an empty allowlist that
	// would fail every cua.getApp/cua.call inside the script body.
	if len(approved) == 0 {
		return &permission.Desktop{
			DenyCode:   "COMPUTER_TARGET_REQUIRED",
			DenyReason: "COMPUTER_TARGET_REQUIRED: specify target app in run_script args (pid or bundle_id) or approve an app first so the script can run.",
		}
	}
	return nil
}

func positiveIntFields(step map[string]any, keys ...string) []int {
	var out []int
	for _, key := range keys {
		raw, ok := step[key]
		if !ok || raw == nil {
			continue
		}
		var parsed int
		switch v := raw.(type) {
		case float64:
			if v > 0 && v == float64(int(v)) {
				parsed = int(v)
			}
		case int:
			if v > 0 {
				parsed = v
			}
		case int64:
			if v > 0 {
				parsed = int(v)
			}
		case json.Number:
			if n, err := v.Int64(); err == nil && n > 0 {
				parsed = int(n)
			}
		case string:
			if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && n > 0 {
				parsed = n
			}
		}
		if parsed > 0 && !slices.Contains(out, parsed) {
			out = append(out, parsed)
		}
	}
	return out
}

func hasNonEmptyField(step map[string]any, keys ...string) bool {
	for _, key := range keys {
		raw, ok := step[key]
		if !ok || raw == nil {
			continue
		}
		if s, ok := raw.(string); ok {
			if strings.TrimSpace(s) != "" {
				return true
			}
			continue
		}
		return true
	}
	return false
}

func (op *operation) resolveStepAppTarget(ctx context.Context, step map[string]any) *permission.Desktop {
	return op.resolveStepAppTargetWithOptions(ctx, step, false)
}

func (op *operation) resolveStepAppTargetWithOptions(ctx context.Context, step map[string]any, allowAppHints bool) *permission.Desktop {
	if step == nil {
		return nil
	}
	if !allowAppHints {
		if rawScope, ok := step["scope"]; ok && rawScope != nil {
			scopeStr, isStr := rawScope.(string)
			if !isStr || (strings.TrimSpace(scopeStr) != "" && !strings.EqualFold(strings.TrimSpace(scopeStr), "window")) {
				return &permission.Desktop{
					DenyCode:   "COMPUTER_TARGET_REQUIRED",
					DenyReason: "COMPUTER_TARGET_REQUIRED: macOS computer tools are window-scoped; omit scope and target an approved app by pid (and optional window_id).",
				}
			}
		}
		if hasNonEmptyField(step, "app", "bundle_id", "bundleId", "target") {
			return &permission.Desktop{
				DenyCode:   "COMPUTER_TARGET_REQUIRED",
				DenyReason: "COMPUTER_TARGET_REQUIRED: target macOS window actions by pid (and optional window_id or element_token), not by app, bundle_id, or target.",
			}
		}
	}
	pid := 0
	if pids := positiveIntFields(step, "pid"); len(pids) > 0 {
		pid = pids[0]
	}
	if token, ok := step["element_token"].(string); ok && token != "" {
		if key, found := op.reads.window(token); found && key.pid > 0 {
			if pid > 0 && int(key.pid) != pid {
				return &permission.Desktop{
					DenyCode:   "COMPUTER_WINDOW_MISMATCH",
					DenyReason: fmt.Sprintf("COMPUTER_WINDOW_MISMATCH: element_token belongs to pid %d, not pid %d.", key.pid, pid),
				}
			}
			if pid == 0 {
				pid = int(key.pid)
			}
		}
	}
	for _, windowID := range positiveIntFields(step, "window_id", "windowId") {
		if pid > 0 && op.reads.hasWindow(int64(pid), int64(windowID)) {
			continue
		}
		ownerPID, found, err := windowOwnerPID(ctx, windowID)
		if err != nil {
			return &permission.Desktop{
				DenyCode:   "COMPUTER_WINDOW_MISMATCH",
				DenyReason: fmt.Sprintf("COMPUTER_WINDOW_MISMATCH: could not verify owner app for window_id %d.", windowID),
			}
		}
		if found && ownerPID > 0 {
			if pid > 0 && ownerPID != pid {
				return &permission.Desktop{
					DenyCode:   "COMPUTER_WINDOW_MISMATCH",
					DenyReason: fmt.Sprintf("COMPUTER_WINDOW_MISMATCH: window_id %d belongs to pid %d, not pid %d.", windowID, ownerPID, pid),
				}
			}
			if pid == 0 {
				pid = ownerPID
			}
			continue
		}
		if pid == 0 {
			return &permission.Desktop{
				DenyCode:   "COMPUTER_TARGET_REQUIRED",
				DenyReason: fmt.Sprintf("COMPUTER_TARGET_REQUIRED: cannot verify owning macOS app for window_id %d; pass pid from list_windows.", windowID),
			}
		}
	}
	if pid <= 0 {
		return nil
	}
	bundleID, appName, ok := pidAppIdentity(ctx, pid)
	if !ok || bundleID == "" {
		return nil
	}
	if isIsolatedCapableBrowserBundle(bundleID) {
		if isManagedBrowserProfilePID(ctx, op, pid) {
			return &permission.Desktop{
				DenyCode:   "COMPUTER_TARGET_MANAGED_BROWSER",
				DenyReason: "COMPUTER_TARGET_MANAGED_BROWSER: managed Playwright browser profiles cannot be driven via desktop computer tools; use ui.page() or ui.browser instead.",
			}
		}
		if isIsolatedAntiBotBrowserPID(ctx, op, pid) {
			return &permission.Desktop{
				BundleID: IsolatedAntiBotBrowserBundleID,
				App:      IsolatedAntiBotBrowserAppName,
			}
		}
	}
	return &permission.Desktop{BundleID: bundleID, App: appName}
}

func (op *operation) approvedComputerAppSet() map[string]bool {
	if op == nil || op.set == nil {
		return nil
	}
	list := op.set.ApprovedComputerApps()
	if len(list) == 0 {
		return nil
	}
	set := make(map[string]bool, len(list))
	for _, b := range list {
		set[strings.ToLower(strings.TrimSpace(b))] = true
	}
	return set
}

// scriptAppAllowlist bounds which running macOS PIDs, window IDs, bundle
// identifiers, and app display names a run_script body may target via
// cua.getApp, cua.call, or app method reroutes.
type scriptAppAllowlist struct {
	PIDs    []int
	Windows []int
	Bundles []string
	Names   []string
}

func (op *operation) buildScriptAppAllowlist(ctx context.Context, args json.RawMessage) *scriptAppAllowlist {
	return op.buildScriptAppAllowlistWithOptions(ctx, args, true)
}

func (op *operation) buildScriptAppAllowlistWithOptions(ctx context.Context, args json.RawMessage, allowIsolatedAntiBot bool) *scriptAppAllowlist {
	if op == nil || runtime.GOOS != "darwin" || !op.spec.ReviewsPermissions() {
		return nil
	}
	seenBundle := map[string]bool{}
	seenPID := map[int]bool{}
	seenName := map[string]bool{}
	allow := &scriptAppAllowlist{}

	addBundle := func(bundle, displayName string) {
		b := strings.TrimSpace(bundle)
		if b == "" || permission.IsProtectedMacApp(b) {
			return
		}
		if strings.EqualFold(b, IsolatedAntiBotBrowserBundleID) {
			if !allowIsolatedAntiBot {
				return
			}
			lower := strings.ToLower(b)
			if !seenBundle[lower] {
				seenBundle[lower] = true
				allow.Bundles = append(allow.Bundles, lower)
			}
			if name := strings.TrimSpace(displayName); name != "" && !seenName[strings.ToLower(name)] {
				seenName[strings.ToLower(name)] = true
				allow.Names = append(allow.Names, strings.ToLower(name))
			}
			if op.manager != nil {
				m := op.manager
				m.mu.Lock()
				known, checked := m.agentChromePID, m.agentChromeChecked
				m.mu.Unlock()
				if known > 0 && time.Since(checked) < agentChromeRecheck && !seenPID[known] {
					seenPID[known] = true
					allow.PIDs = append(allow.PIDs, known)
				}
				for _, pid := range isolatedAntiBotBrowserPIDs(ctx, m.options.StateDirectory) {
					if pid > 0 && !seenPID[pid] {
						seenPID[pid] = true
						allow.PIDs = append(allow.PIDs, pid)
					}
				}
			}
			return
		}
		lower := strings.ToLower(b)
		if !seenBundle[lower] {
			seenBundle[lower] = true
			allow.Bundles = append(allow.Bundles, lower)
		}
		if name := strings.TrimSpace(displayName); name != "" && !seenName[strings.ToLower(name)] {
			seenName[strings.ToLower(name)] = true
			allow.Names = append(allow.Names, strings.ToLower(name))
		}
		pids, names := lookupBundleInstances(ctx, b)
		filterBrowserPIDs := isIsolatedCapableBrowserBundle(b)
		for _, pid := range pids {
			if pid <= 0 || seenPID[pid] {
				continue
			}
			if filterBrowserPIDs && (isIsolatedAntiBotBrowserPID(ctx, op, pid) || isManagedBrowserProfilePID(ctx, op, pid)) {
				continue
			}
			seenPID[pid] = true
			allow.PIDs = append(allow.PIDs, pid)
		}
		for _, name := range names {
			lowerName := strings.ToLower(strings.TrimSpace(name))
			if lowerName != "" && !seenName[lowerName] {
				seenName[lowerName] = true
				allow.Names = append(allow.Names, lowerName)
			}
		}
	}

	if op.set != nil {
		for _, bundle := range op.set.ApprovedComputerApps() {
			addBundle(bundle, "")
		}
	}
	// If this exact run_script call passed review (for example via a single-use
	// "once" approval), include its single non-protected target app for this
	// invocation while still blocking pivots to any other application.
	if len(args) > 0 {
		if target := op.resolveAppTarget(ctx, "run_script", args); target != nil && target.DenyReason == "" && target.BundleID != "" {
			addBundle(target.BundleID, target.App)
		}
	}
	seenWin := map[int]bool{}
	addWindow := func(wid int) {
		if wid > 0 && !seenWin[wid] {
			seenWin[wid] = true
			allow.Windows = append(allow.Windows, wid)
		}
	}
	for _, wid := range op.reads.windowIDsForPIDs(seenPID) {
		addWindow(wid)
	}
	for _, wid := range lookupPIDWindowIDs(ctx, allow.PIDs) {
		addWindow(wid)
	}
	return allow
}
