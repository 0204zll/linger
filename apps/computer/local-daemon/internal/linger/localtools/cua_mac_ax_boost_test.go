package localtools

import (
	"context"
	"encoding/json"
	"runtime"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
)

func TestElectronAXBundleClassificationSkipsAllBrowsers(t *testing.T) {
	browsers := []string{
		"com.google.Chrome",
		"com.apple.Safari",
		"com.microsoft.edgemac",
		"org.mozilla.firefox",
		"com.brave.Browser",
		"company.thebrowser.Browser",
		IsolatedAntiBotBrowserBundleID,
	}
	for _, b := range browsers {
		if !isMacBrowserBundle(b) {
			t.Errorf("isMacBrowserBundle(%q) = false, want true", b)
		}
		if shouldEnableElectronAX(b) {
			t.Errorf("shouldEnableElectronAX(%q) = true, must NEVER activate on browsers", b)
		}
	}

	electronApps := []string{
		"com.electron.lark",
		"com.bytedance.lark",
		"com.microsoft.VSCode",
		"com.tinyspeck.slackmacgap",
		"md.obsidian",
	}
	for _, app := range electronApps {
		if isMacBrowserBundle(app) {
			t.Errorf("isMacBrowserBundle(%q) = true, want false", app)
		}
		if !shouldEnableElectronAX(app) {
			t.Errorf("shouldEnableElectronAX(%q) = false, want true", app)
		}
	}
}

func TestMacBackgroundAXTypeSafetyLocks(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS-only AX boost path")
	}
	origEnable := enableElectronAXFunc
	origType := backgroundAXTypeFunc
	origIdentity := electronAXAppIdentity
	origFront := frontmostPID
	origDelay := electronAXReadyDelay
	t.Cleanup(func() {
		enableElectronAXFunc = origEnable
		backgroundAXTypeFunc = origType
		electronAXAppIdentity = origIdentity
		frontmostPID = origFront
		electronAXReadyDelay = origDelay
	})
	electronAXReadyDelay = 0
	frontmostPID = func(context.Context) (int, error) { return 999, nil }

	// 1. Electron AX activates once per PID for Lark, never for Chrome.
	var activated []int
	enableElectronAXFunc = func(_ context.Context, pid int) (bool, error) {
		activated = append(activated, pid)
		return true, nil
	}
	electronAXAppIdentity = func(_ context.Context, pid int) (string, string, bool) {
		if pid == 101 {
			return "com.electron.lark", "Lark", true
		}
		return "com.google.Chrome", "Google Chrome", true
	}
	c := &cuaSession{}
	c.maybeEnableElectronAX(t.Context(), float64(101))
	c.maybeEnableElectronAX(t.Context(), float64(101)) // cached -> no second call
	c.maybeEnableElectronAX(t.Context(), float64(202)) // Chrome -> skipped
	if len(activated) != 1 || activated[0] != 101 {
		t.Fatalf("expected exactly one activation for Lark pid 101, got %v", activated)
	}

	// 2. Background verified write succeeds with 0 focus stealing.
	backgroundAXTypeFunc = func(_ context.Context, pid int, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		return macBackgroundAXTypeResult{Status: "verified", Role: "AXTextField"}, nil
	}
	res, handled := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "hello"})
	if !handled || !strings.Contains(string(res), `"focus_stolen":false`) || !strings.Contains(string(res), `"readback_verified":true`) {
		t.Fatalf("verified background AX type failed: handled=%v res=%s", handled, res)
	}

	// 3. Lock 4: readback_mismatch MUST be handled without falling back to HID keyboard replay.
	backgroundAXTypeFunc = func(_ context.Context, pid int, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		return macBackgroundAXTypeResult{Status: "readback_mismatch", Role: "AXTextField", Written: true}, nil
	}
	resMismatch, handledMismatch := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "secret"})
	if !handledMismatch || !strings.Contains(string(resMismatch), `"replayed_keyboard":false`) {
		t.Fatalf("readback_mismatch must NOT fall through to HID replay: handled=%v res=%s", handledMismatch, resMismatch)
	}

	// 4. Browser PID (202) MUST fall through (never use background AXValue on web areas).
	typeCalled := false
	backgroundAXTypeFunc = func(_ context.Context, pid int, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		typeCalled = true
		return macBackgroundAXTypeResult{Status: "verified"}, nil
	}
	if _, handledBrowser := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(202), "text": "web"}); handledBrowser || typeCalled {
		t.Fatalf("browser pid must never invoke background AXValue write (handled=%v called=%v)", handledBrowser, typeCalled)
	}

	// 5. Ineligible (e.g. AXSecureTextField or non-empty) cleanly falls through.
	backgroundAXTypeFunc = func(_ context.Context, pid int, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		return macBackgroundAXTypeResult{Status: "ineligible", Reason: "secure_or_web_area"}, nil
	}
	if _, handledIneligible := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "pw"}); handledIneligible {
		t.Fatalf("ineligible control should fall through cleanly")
	}

	// 6. Rollback flag ax_boost=false disables both activation and background typing.
	fOff := computerconfig.DefaultUIFeatures()
	fOff.AXBoost = false
	mOff := &Manager{options: Options{UIFeatures: &fOff}}
	cOff := &cuaSession{op: &operation{manager: mOff}}
	activated = nil
	typeCalled = false
	cOff.maybeEnableElectronAX(t.Context(), float64(101))
	_, handledOff := cOff.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "off"})
	if len(activated) != 0 || handledOff || typeCalled {
		t.Fatalf("ax_boost=false must disable both hooks: activated=%v handled=%v called=%v", activated, handledOff, typeCalled)
	}
	var unused json.RawMessage
	_ = unused
}
