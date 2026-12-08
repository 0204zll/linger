package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"time"
)

type macBackgroundAXTypeResult struct {
	Status  string `json:"status"`
	Reason  string `json:"reason,omitempty"`
	Role    string `json:"role,omitempty"`
	Written bool   `json:"written,omitempty"`
	AXError int    `json:"ax_error,omitempty"`
}

var (
	electronAXReadyDelay  = 60 * time.Millisecond
	enableElectronAXFunc  = queryMacEnableElectronAX
	backgroundAXTypeFunc  = queryMacBackgroundAXType
	electronAXAppIdentity = pidAppIdentity
)

var macBrowserBundlePrefixes = []string{
	"com.google.chrome",
	"com.apple.safari",
	"com.microsoft.edgemac",
	"org.mozilla.firefox",
	"com.brave.browser",
	"company.thebrowser.browser",
	"com.operasoftware.",
	"com.vivaldi.",
	"org.chromium.chromium",
	"com.helium.",
	"net.imput.helium",
	"com.kagi.kagimacos",
	"ai.perplexity.comet",
}

var macElectronBundlePrefixes = []string{
	"com.electron.",
	"com.bytedance.lark",
	"com.larksuite.",
	"com.feishu.",
	"com.microsoft.vscode",
	"com.todesktop.",
	"com.tinyspeck.slackmacgap",
	"com.hnc.discord",
	"com.figma.desktop",
	"notion.id",
	"md.obsidian",
	"com.linear",
	"com.spotify.client",
	"com.postmanlabs.mac",
	"com.cursor.",
	"com.exafunction.windsurf",
}

// isMacBrowserBundle reports whether bundleID belongs to a web browser that
// must NEVER receive AXManualAccessibility / AXEnhancedUserInterface or
// background AXValue writes.
func isMacBrowserBundle(bundleID string) bool {
	low := strings.ToLower(strings.TrimSpace(bundleID))
	if low == "" {
		return false
	}
	if strings.EqualFold(low, IsolatedAntiBotBrowserBundleID) || isIsolatedCapableBrowserBundle(bundleID) {
		return true
	}
	for _, prefix := range macBrowserBundlePrefixes {
		if strings.HasPrefix(low, prefix) {
			return true
		}
	}
	return false
}

// shouldEnableElectronAX reports whether bundleID is a non-browser Electron or
// CEF desktop application whose accessibility tree benefits from one-time
// AXManualAccessibility / AXEnhancedUserInterface activation.
func shouldEnableElectronAX(bundleID string) bool {
	low := strings.ToLower(strings.TrimSpace(bundleID))
	if low == "" || isMacBrowserBundle(low) {
		return false
	}
	for _, prefix := range macElectronBundlePrefixes {
		if strings.HasPrefix(low, prefix) {
			return true
		}
	}
	return false
}

// maybeEnableElectronAX activates AXManualAccessibility once per non-browser
// Electron/CEF PID on macOS before reading its window tree, leaving a bounded
// 60ms window for the app to materialize its semantic accessibility tree.
func (c *cuaSession) maybeEnableElectronAX(ctx context.Context, rawPID any) {
	if runtime.GOOS != "darwin" || !c.uiFeatures().AXBoost {
		return
	}
	pidVal, ok := asFloat64(rawPID)
	if !ok || pidVal <= 0 {
		return
	}
	pid := int(pidVal)
	c.mu.Lock()
	if c.axActivated != nil && c.axActivated[pid] {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()

	bundleID, _, ok := electronAXAppIdentity(ctx, pid)
	if !ok || !shouldEnableElectronAX(bundleID) {
		c.mu.Lock()
		if c.axActivated == nil {
			c.axActivated = map[int]bool{}
		}
		c.axActivated[pid] = true
		c.mu.Unlock()
		return
	}

	applied, err := enableElectronAXFunc(ctx, pid)
	c.mu.Lock()
	if c.axActivated == nil {
		c.axActivated = map[int]bool{}
	}
	c.axActivated[pid] = true
	c.mu.Unlock()
	if err == nil && applied && electronAXReadyDelay > 0 {
		_ = sleepContext(ctx, electronAXReadyDelay)
	}
}

// tryMacBackgroundAXType attempts a pure background AXValue write on the target
// authorized PID's AXFocusedUIElement under the 4 safety locks:
//  1. Never targets browsers, AXSecureTextField/password fields, or AXWebArea.
//  2. Targets only the authorized PID's AXFocusedUIElement (never screen coords).
//  3. Whole-value semantics only (native editable controls that are empty).
//  4. If AXValue write succeeds but readback differs, never replays HID keys.
//
// Returns (result, true, nil) when handled cleanly, (nil, true, err) when the
// background write outcome is unknown (caller must NEVER replay HID keys), or
// (nil, false, nil) when the control was confirmed ineligible or unsent so
// falling through to the existing foreground sendKeys path is safe.
func (c *cuaSession) tryMacBackgroundAXType(ctx context.Context, arguments map[string]any) (json.RawMessage, bool, error) {
	if runtime.GOOS != "darwin" || !c.uiFeatures().AXBoost {
		return nil, false, nil
	}
	pidVal, ok := asFloat64(arguments["pid"])
	if !ok || pidVal <= 0 {
		return nil, false, nil
	}
	text, ok := arguments["text"].(string)
	if !ok || text == "" {
		return nil, false, nil
	}
	pid := int(pidVal)
	// Lock 1 (fail-closed): require confirmed non-browser app identity before
	// ever attempting background AXValue writes.
	bundleID, _, hasBundle := electronAXAppIdentity(ctx, pid)
	if !hasBundle || strings.TrimSpace(bundleID) == "" || isMacBrowserBundle(bundleID) {
		return nil, false, nil
	}
	// Only use background AXValue path when the target app is not already frontmost.
	if front, err := frontmostPID(ctx); err == nil && front == pid {
		return nil, false, nil
	}
	res, err := backgroundAXTypeFunc(ctx, pid, text, false)
	if err != nil {
		if errors.Is(err, errNotSent) {
			return nil, false, nil
		}
		return nil, true, fmt.Errorf("COMPUTER_ACTION_UNKNOWN: background AXValue write outcome is unknown; do not replay: %w: %w", err, errOutcomeUnknown)
	}
	switch res.Status {
	case "verified":
		encoded, marshalErr := json.Marshal(map[string]any{
			"content": []map[string]string{{
				"type": "text",
				"text": fmt.Sprintf("Typed text into focused %s of pid %d in background via AXValue (verified, 0 focus change).", nonEmptyRole(res.Role), pid),
			}},
			"structuredContent": map[string]any{
				"delivery":          "background_ax_value",
				"readback_verified": true,
				"focus_stolen":      false,
			},
		})
		if marshalErr != nil {
			return nil, true, fmt.Errorf("COMPUTER_ACTION_UNKNOWN: background AXValue write completed but reply encoding failed: %w: %w", marshalErr, errOutcomeUnknown)
		}
		return encoded, true, nil
	case "readback_mismatch":
		// Lock 4: AXValue write succeeded but readback differed; NEVER replay
		// HID keyboard (prevents double-typing on masked or controlled fields).
		encoded, marshalErr := json.Marshal(map[string]any{
			"content": []map[string]string{{
				"type": "text",
				"text": fmt.Sprintf("AXValue write succeeded on focused %s of pid %d in background, but readback differed; skipped keyboard replay to avoid duplicate input. Observe the window before retrying.", nonEmptyRole(res.Role), pid),
			}},
			"structuredContent": map[string]any{
				"delivery":          "background_ax_value",
				"readback_verified": false,
				"replayed_keyboard": false,
				"focus_stolen":      false,
			},
		})
		if marshalErr != nil {
			return nil, true, fmt.Errorf("COMPUTER_ACTION_UNKNOWN: background AXValue write outcome unconfirmed: %w: %w", marshalErr, errOutcomeUnknown)
		}
		return encoded, true, nil
	case "ineligible", "write_not_applied":
		return nil, false, nil
	default:
		return nil, true, fmt.Errorf("COMPUTER_ACTION_UNKNOWN: background AXValue write outcome %q is ambiguous; do not replay: %w", res.Status, errOutcomeUnknown)
	}
}

func nonEmptyRole(role string) string {
	if strings.TrimSpace(role) != "" {
		return role
	}
	return "control"
}
