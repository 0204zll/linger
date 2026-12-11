package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

func TestUIFeaturesOffMatchesLegacyOriginMainParity(t *testing.T) {
	t.Parallel()
	off := computerconfig.ParseUIFeatures("off")
	if off.GuideV2 || off.SettleV2 || off.SaveV2 || off.AXBoost || off.BrowserFast ||
		off.Mask || off.ThinkGears || off.MicroPrefix || off.AppHints || off.PiP {
		t.Fatalf("ParseUIFeatures(off) left flag enabled: %+v", off)
	}

	flags := uiFeatureFlagMap(off)
	for k, v := range flags {
		if v {
			t.Fatalf("uiFeatureFlagMap(off)[%q] = true, want false", k)
		}
	}

	// Playbook matches legacy buildUIPlaybook byte-for-byte across all 3 OSes.
	for _, targetOS := range []string{"darwin", "windows", "linux"} {
		u := &uiExecution{
			endpoints: map[string]mcpproxy.ToolEndpoint{
				"browser":  {Name: "browser", URL: "http://127.0.0.1:0/browser"},
				"computer": {Name: "computer", URL: "http://127.0.0.1:0/computer"},
			},
			catalogs: map[string][]tool{
				"computer": {{
					Name:        "click",
					Description: "Click an element.",
					InputSchema: json.RawMessage(`{"type":"object","properties":{"pid":{"type":"integer"}}}`),
				}},
			},
			features: off,
			goos:     targetOS,
			appHintPIDLookup: func(_ context.Context, _ int) (string, string, bool) {
				return "com.apple.finder", "Finder", true
			},
		}
		if got, want := u.playbook(), buildUIPlaybook(targetOS, true, true); got != want {
			t.Fatalf("%s rollback playbook diverged from legacy buildUIPlaybook", targetOS)
		}
		// Legacy ui.help('computer') keeps full inputSchema array.
		rawHelp, err := u.helpWithArgs(context.Background(), "computer", nil)
		if err != nil {
			t.Fatalf("%s legacy help error: %v", targetOS, err)
		}
		if !strings.Contains(string(rawHelp), `"inputSchema"`) {
			t.Fatalf("%s rollback help omitted inputSchema: %s", targetOS, rawHelp)
		}
		// Lazy app hints stay silent when off.
		u.observeAppHint(context.Background(), json.RawMessage(`{"pid":1234,"bundle_id":"com.apple.finder"}`), nil)
		if len(u.pendingAppHints) != 0 {
			t.Fatalf("%s rollback emitted app hints: %v", targetOS, u.pendingAppHints)
		}
		// Memo writes no-op when mask is off.
		if _, err := u.handleMemoCall("set", json.RawMessage(`{"key":"k","value":"v"}`)); err != nil {
			t.Fatalf("rollback handleMemoCall error: %v", err)
		}
		if got := u.ledger.FormatBlock(nil); got != "" {
			t.Fatalf("rollback mask=false unexpectedly recorded ledger: %q", got)
		}
		// Save receipt stays disabled when save_v2 is off.
		rawCheck, err := u.handleSaveReceiptCall("check", json.RawMessage(`{"path":"/tmp/nonexistent"}`))
		if err != nil {
			t.Fatalf("rollback handleSaveReceiptCall error: %v", err)
		}
		if strings.Contains(string(rawCheck), `"verified":true`) {
			t.Fatalf("rollback save_v2=false unexpectedly verified file: %s", rawCheck)
		}
	}

	// Verify LingerWindowShare PiP panel names are filtered from macOS list_windows.
	for _, appName := range []string{"linger-window-share", "LingerWindowShare", "Linger Window Share"} {
		if !isHelperMacWindow(listedWindow{AppName: appName, Title: "Linger Live", Layer: 3}) {
			t.Fatalf("isHelperMacWindow(%q) = false, want true so PiP never leaks into list_windows", appName)
		}
	}
}

func TestFilterMacListWindowsHidesPackagedWindowShareHelperButKeepsLingerDesktop(t *testing.T) {
	origIdentity := helperMacWindowIdentity
	t.Cleanup(func() { helperMacWindowIdentity = origIdentity })
	helperMacWindowIdentity = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 7001:
			return "com.heylinger.window-share", "Linger", true
		case 7002:
			return "com.heylinger.desktop", "Linger", true
		default:
			return "", "", false
		}
	}

	raw := json.RawMessage(`{
		"content": [{"type": "text", "text": "Listed 3 windows."}],
		"structuredContent": {
			"windows": [
				{"window_id": 101, "pid": 7001, "app_name": "Linger", "title": "Linger Live", "layer": 3, "is_on_screen": true, "bounds": {"width": 320, "height": 210}},
				{"window_id": 102, "pid": 7003, "app_name": "Linger", "title": "Linger Live", "layer": 3, "is_on_screen": true, "bounds": {"width": 320, "height": 210}},
				{"window_id": 201, "pid": 7002, "app_name": "Linger", "title": "Team Room", "layer": 0, "is_on_screen": true, "bounds": {"width": 1280, "height": 800}}
			]
		}
	}`)

	filtered, _ := filterMacListWindowsWithHelperPID(context.Background(), raw, map[string]any{}, 7003)
	var parsed struct {
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(filtered, &parsed); err != nil {
		t.Fatalf("unmarshal filtered list_windows: %v", err)
	}
	if len(parsed.Structured.Windows) != 1 || parsed.Structured.Windows[0].WindowID != 201 {
		t.Fatalf("filtered windows = %+v, want only main Linger Desktop window 201", parsed.Structured.Windows)
	}
}
