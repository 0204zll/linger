package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"runtime"
	"strings"
	"sync/atomic"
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

	// 2. Background verified write succeeds with 0 focus stealing and forwards window_id.
	var capturedWindowID int64
	backgroundAXTypeFunc = func(_ context.Context, pid int, windowID int64, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		capturedWindowID = windowID
		return macBackgroundAXTypeResult{Status: "verified", Role: "AXTextField"}, nil
	}
	res, handled, bgErr := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "window_id": float64(4242), "text": "hello"})
	if bgErr != nil || !handled || capturedWindowID != 4242 || !strings.Contains(string(res), `"focus_stolen":false`) || !strings.Contains(string(res), `"readback_verified":true`) {
		t.Fatalf("verified background AX type failed: handled=%v err=%v wid=%d res=%s", handled, bgErr, capturedWindowID, res)
	}

	// 3. Lock 4: readback_mismatch MUST be handled without falling back to HID keyboard replay.
	backgroundAXTypeFunc = func(_ context.Context, pid int, windowID int64, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		return macBackgroundAXTypeResult{Status: "readback_mismatch", Role: "AXTextField", Written: true}, nil
	}
	resMismatch, handledMismatch, errMismatch := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "secret"})
	if errMismatch != nil || !handledMismatch || !strings.Contains(string(resMismatch), `"replayed_keyboard":false`) {
		t.Fatalf("readback_mismatch must NOT fall through to HID replay: handled=%v err=%v res=%s", handledMismatch, errMismatch, resMismatch)
	}

	// 3b. Unknown transport/timeout failure or ambiguous AX set error MUST return errOutcomeUnknown (never replay HID).
	backgroundAXTypeFunc = func(_ context.Context, pid int, windowID int64, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		return macBackgroundAXTypeResult{}, context.DeadlineExceeded
	}
	if _, handledUnknown, errUnknown := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "once"}); !handledUnknown || !errors.Is(errUnknown, errOutcomeUnknown) {
		t.Fatalf("post-send timeout must fail closed with errOutcomeUnknown: handled=%v err=%v", handledUnknown, errUnknown)
	}
	backgroundAXTypeFunc = func(_ context.Context, pid int, windowID int64, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		return macBackgroundAXTypeResult{Status: "write_unknown", AXError: -25204}, nil
	}
	if _, handledAXUnknown, errAXUnknown := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "once"}); !handledAXUnknown || !errors.Is(errAXUnknown, errOutcomeUnknown) {
		t.Fatalf("write_unknown must fail closed with errOutcomeUnknown: handled=%v err=%v", handledAXUnknown, errAXUnknown)
	}
	backgroundAXTypeFunc = func(_ context.Context, pid int, windowID int64, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		return macBackgroundAXTypeResult{Status: "write_not_applied", AXError: -25205}, nil
	}
	if _, handledNotApplied, errNotApplied := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "once"}); handledNotApplied || errNotApplied != nil {
		t.Fatalf("write_not_applied should fall through cleanly: handled=%v err=%v", handledNotApplied, errNotApplied)
	}

	// 3c. Pre-send failure (errNotSent) may safely fall through.
	backgroundAXTypeFunc = func(_ context.Context, pid int, windowID int64, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		return macBackgroundAXTypeResult{}, errNotSent
	}
	if _, handledUnsent, errUnsent := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "retry"}); handledUnsent || errUnsent != nil {
		t.Fatalf("errNotSent should fall through cleanly: handled=%v err=%v", handledUnsent, errUnsent)
	}

	// 4. Browser PID (202) and unresolved PID (303) MUST fail closed (never use background AXValue).
	typeCalled := false
	backgroundAXTypeFunc = func(_ context.Context, pid int, windowID int64, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		typeCalled = true
		return macBackgroundAXTypeResult{Status: "verified"}, nil
	}
	if _, handledBrowser, errBrowser := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(202), "text": "web"}); handledBrowser || errBrowser != nil || typeCalled {
		t.Fatalf("browser pid must never invoke background AXValue write (handled=%v err=%v called=%v)", handledBrowser, errBrowser, typeCalled)
	}
	electronAXAppIdentity = func(_ context.Context, pid int) (string, string, bool) {
		if pid == 101 {
			return "com.electron.lark", "Lark", true
		}
		return "", "", false
	}
	if _, handledUnresolved, errUnresolved := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(303), "text": "unknown"}); handledUnresolved || errUnresolved != nil || typeCalled {
		t.Fatalf("unresolved pid must fail closed without invoking background AXValue write (handled=%v err=%v called=%v)", handledUnresolved, errUnresolved, typeCalled)
	}

	// 5. Ineligible (e.g. AXSecureTextField, non-empty, or window_mismatch) cleanly falls through.
	backgroundAXTypeFunc = func(_ context.Context, pid int, windowID int64, text string, replaceAll bool) (macBackgroundAXTypeResult, error) {
		return macBackgroundAXTypeResult{Status: "ineligible", Reason: "secure_or_web_area"}, nil
	}
	if _, handledIneligible, errIneligible := c.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "pw"}); handledIneligible || errIneligible != nil {
		t.Fatalf("ineligible control should fall through cleanly: handled=%v err=%v", handledIneligible, errIneligible)
	}

	// 6. Rollback flag ax_boost=false disables only AXBoost while keeping unrelated flags active.
	fOff := computerconfig.DefaultUIFeatures()
	fOff.AXBoost = false
	mOff := &Manager{uiFeatures: fOff}
	if !mOff.features().SettleV2 || !mOff.features().GuideV2 || !mOff.features().SaveV2 {
		t.Fatalf("unrelated UI features unexpectedly disabled: %+v", mOff.features())
	}
	cOff := &cuaSession{op: &operation{manager: mOff}}
	activated = nil
	typeCalled = false
	cOff.maybeEnableElectronAX(t.Context(), float64(101))
	_, handledOff, errOff := cOff.tryMacBackgroundAXType(t.Context(), map[string]any{"pid": float64(101), "text": "off"})
	if len(activated) != 0 || handledOff || errOff != nil || typeCalled {
		t.Fatalf("ax_boost=false must disable both hooks: activated=%v handled=%v err=%v called=%v", activated, handledOff, errOff, typeCalled)
	}
	var unused json.RawMessage
	_ = unused
}

func TestMacBackgroundAXPressFastPathAndSafetyLocks(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS-only AX press fast path")
	}
	origPress := backgroundAXPressFunc
	origIdentity := electronAXAppIdentity
	t.Cleanup(func() {
		backgroundAXPressFunc = origPress
		electronAXAppIdentity = origIdentity
	})
	electronAXAppIdentity = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 501:
			return "com.apple.calculator", "Calculator", true
		case 502:
			return "com.google.Chrome", "Google Chrome", true
		default:
			return "", "", false
		}
	}

	var gen atomic.Uint64
	snaps := newSnapshotRows(&gen)
	snaps.record(windowRead{
		Snapshot: "s00000001",
		PID:      501,
		Window:   1001,
		Tree: strings.Join([]string{
			`- [1] AXButton (1) [id=One actions=[press]]`,
			`- [2] AXButton "Save" [actions=[press]]`,
			`- [3] AXButton [window close button (AXCloseButton)] [actions=[press]]`,
			`- [4] AXStaticText "5,192" [actions=[]]`,
		}, "\n"),
	})
	snaps.record(windowRead{
		Snapshot: "s00000002",
		PID:      502,
		Window:   1002,
		Tree:     `- [1] AXButton "Submit" [actions=[press]]`,
	})

	c := &cuaSession{snapshots: snaps}

	// 1. Eligible button press executes cleanly with id=One and label="1".
	var captured macBackgroundAXPressRequest
	backgroundAXPressFunc = func(_ context.Context, req macBackgroundAXPressRequest) (macBackgroundAXPressResult, error) {
		captured = req
		return macBackgroundAXPressResult{Status: "pressed", Role: req.Role}, nil
	}
	res, handled, err := c.tryMacBackgroundAXPress(t.Context(), map[string]any{
		"pid":           float64(501),
		"window_id":     float64(1001),
		"element_token": "s00000001:1",
	})
	if err != nil || !handled || !strings.Contains(string(res), `"delivery":"background_ax_press"`) {
		t.Fatalf("expected background AXPress success, got handled=%v err=%v res=%s", handled, err, res)
	}
	if captured.Role != "AXButton" || captured.Identifier != "One" || captured.Label != "1" {
		t.Fatalf("unexpected press request: %+v", captured)
	}

	// 2. Quoted title button without id also parses cleanly.
	_, handled2, err2 := c.tryMacBackgroundAXPress(t.Context(), map[string]any{
		"pid":           float64(501),
		"window_id":     float64(1001),
		"element_token": "s00000001:2",
	})
	if err2 != nil || !handled2 || captured.Identifier != "" || captured.Label != "Save" {
		t.Fatalf("expected quoted title press success, got handled=%v err=%v req=%+v", handled2, err2, captured)
	}

	// 3. Window close button, non-button static text, browser PID, modifiers, and count>1 fall through safely.
	called := false
	backgroundAXPressFunc = func(_ context.Context, _ macBackgroundAXPressRequest) (macBackgroundAXPressResult, error) {
		called = true
		return macBackgroundAXPressResult{Status: "pressed"}, nil
	}
	for _, tc := range []map[string]any{
		{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:3"},
		{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:4"},
		{"pid": float64(502), "window_id": float64(1002), "element_token": "s00000002:1"},
		{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:1", "modifier": []any{"cmd"}},
		{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:1", "count": float64(2)},
		{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:1", "button": "right"},
	} {
		if _, h, e := c.tryMacBackgroundAXPress(t.Context(), tc); h || e != nil || called {
			t.Fatalf("ineligible args %v should not invoke background AXPress (handled=%v err=%v called=%v)", tc, h, e, called)
		}
	}

	// 4. Rolling-upgrade unsupported_op (wrapped errNotSent) and press_not_applied fall through safely.
	backgroundAXPressFunc = func(_ context.Context, _ macBackgroundAXPressRequest) (macBackgroundAXPressResult, error) {
		return macBackgroundAXPressResult{}, errors.Join(errors.New("unsupported_op"), errNotSent)
	}
	if _, h, e := c.tryMacBackgroundAXPress(t.Context(), map[string]any{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:1"}); h || e != nil {
		t.Fatalf("errNotSent must fall through cleanly: handled=%v err=%v", h, e)
	}
	backgroundAXPressFunc = func(_ context.Context, _ macBackgroundAXPressRequest) (macBackgroundAXPressResult, error) {
		return macBackgroundAXPressResult{Status: "press_not_applied", AXError: -25205}, nil
	}
	if _, h, e := c.tryMacBackgroundAXPress(t.Context(), map[string]any{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:1"}); h || e != nil {
		t.Fatalf("press_not_applied must fall through cleanly: handled=%v err=%v", h, e)
	}

	// 5. press_unknown and post-send timeout MUST fail closed with errOutcomeUnknown (never double-click).
	backgroundAXPressFunc = func(_ context.Context, _ macBackgroundAXPressRequest) (macBackgroundAXPressResult, error) {
		return macBackgroundAXPressResult{Status: "press_unknown", AXError: -25204}, nil
	}
	if _, h, e := c.tryMacBackgroundAXPress(t.Context(), map[string]any{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:1"}); !h || !errors.Is(e, errOutcomeUnknown) {
		t.Fatalf("press_unknown must fail closed with errOutcomeUnknown: handled=%v err=%v", h, e)
	}
	backgroundAXPressFunc = func(_ context.Context, _ macBackgroundAXPressRequest) (macBackgroundAXPressResult, error) {
		return macBackgroundAXPressResult{}, context.DeadlineExceeded
	}
	if _, h, e := c.tryMacBackgroundAXPress(t.Context(), map[string]any{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:1"}); !h || !errors.Is(e, errOutcomeUnknown) {
		t.Fatalf("post-send deadline must fail closed with errOutcomeUnknown: handled=%v err=%v", h, e)
	}

	// 6. Rollback (-settle_v2) disables only background AXPress while keeping unrelated flags enabled.
	fOff := computerconfig.DefaultUIFeatures()
	fOff.SettleV2 = false
	mPressOff := &Manager{uiFeatures: fOff}
	if !mPressOff.features().AXBoost || !mPressOff.features().GuideV2 || !mPressOff.features().SaveV2 {
		t.Fatalf("unrelated UI features unexpectedly disabled: %+v", mPressOff.features())
	}
	cOff := &cuaSession{op: &operation{manager: mPressOff}, snapshots: snaps}
	called = false
	backgroundAXPressFunc = func(_ context.Context, _ macBackgroundAXPressRequest) (macBackgroundAXPressResult, error) {
		called = true
		return macBackgroundAXPressResult{Status: "pressed"}, nil
	}
	if _, h, e := cOff.tryMacBackgroundAXPress(t.Context(), map[string]any{"pid": float64(501), "window_id": float64(1001), "element_token": "s00000001:1"}); h || e != nil || called {
		t.Fatalf("settle_v2=false must disable background AXPress: handled=%v err=%v called=%v", h, e, called)
	}
}
