//go:build darwin

package localtools

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func saveAndRestoreMacQueryHooks(t *testing.T) {
	t.Helper()
	origLookupTimeout := macQueryHelperLookupTimeout
	origHandshake := macQueryHelperHandshakeBudget
	origDiscover := macQueryDiscoverBundledHelper
	origCache := macQueryCacheRoot
	origSwiftc := macQuerySwiftcPath
	origXcode := macQueryXcodeSelectPath
	resetMacQueryHelperForTest()
	t.Cleanup(func() {
		resetMacQueryHelperForTest()
		macQueryHelperLookupTimeout = origLookupTimeout
		macQueryHelperHandshakeBudget = origHandshake
		macQueryDiscoverBundledHelper = origDiscover
		macQueryCacheRoot = origCache
		macQuerySwiftcPath = origSwiftc
		macQueryXcodeSelectPath = origXcode
	})
}

type livePanelFixture struct {
	pid         int
	floatingWID float64
	axOnlyWID   float64
	modalWID    float64
	tinyWID     float64
	alphaZeroID float64
}

// startLivePanelFixture launches a background accessory Swift process hosting
// real CoreGraphics windows (a visible titled layer-3 floating panel, an
// untitled layer-3 floating panel with an Accessibility label only, a visible
// layer-8 modal panel, a tiny 20x20 layer-8 window, and a transparent alpha=0
// layer-8 window) without activating or stealing user focus.
func startLivePanelFixture(t *testing.T, tc macDeveloperToolchain) livePanelFixture {
	t.Helper()
	dir := t.TempDir()
	srcPath := filepath.Join(dir, "panel-fixture.swift")
	binPath := filepath.Join(dir, "panel-fixture")
	fixtureSrc := `import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

signal(SIGPIPE, SIG_IGN)
_ = CGMainDisplayID()
var psn = ProcessSerialNumber(highLongOfPSN: 0, lowLongOfPSN: UInt32(kCurrentProcess))
TransformProcessType(&psn, ProcessApplicationTransformState(kProcessTransformToUIElementApplication))
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

func makePanel(title: String, level: NSWindow.Level, width: CGFloat, height: CGFloat, alpha: CGFloat) -> NSPanel {
    let style: NSWindow.StyleMask = title.isEmpty ? [.borderless, .nonactivatingPanel] : [.titled, .utilityWindow, .nonactivatingPanel]
    let panel = NSPanel(
        contentRect: NSRect(x: 120, y: 120, width: width, height: height),
        styleMask: style,
        backing: .buffered,
        defer: false
    )
    panel.title = title
    panel.level = level
    panel.alphaValue = alpha
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.orderFrontRegardless()
    return panel
}

let floating = makePanel(title: "LingerParityFloatingPanel", level: .floating, width: 220, height: 160, alpha: 1.0)
let axOnly = makePanel(title: "", level: .floating, width: 210, height: 140, alpha: 1.0)
axOnly.setAccessibilityLabel("LingerAXOnlyFloatingPanel")
axOnly.setAccessibilityTitle("LingerAXOnlyFloatingPanel")
let modal = makePanel(title: "LingerParityModalPanel", level: .modalPanel, width: 260, height: 180, alpha: 1.0)
let tiny = makePanel(title: "LingerParityTinyPanel", level: .modalPanel, width: 20, height: 20, alpha: 1.0)
let transparent = makePanel(title: "LingerParityTransparentPanel", level: .modalPanel, width: 240, height: 150, alpha: 0.0)

DispatchQueue.main.async {
    CFRunLoopRunInMode(.defaultMode, 0.05, false)
    let payload: [String: Any] = [
        "pid": ProcessInfo.processInfo.processIdentifier,
        "floating_wid": floating.windowNumber,
        "ax_only_wid": axOnly.windowNumber,
        "modal_wid": modal.windowNumber,
        "tiny_wid": tiny.windowNumber,
        "alpha_zero_wid": transparent.windowNumber,
    ]
    let data = try! JSONSerialization.data(withJSONObject: payload)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

DispatchQueue.global(qos: .utility).async {
    while readLine() != nil {}
    DispatchQueue.main.async { app.terminate(nil) }
}
app.run()
`
	if err := os.WriteFile(srcPath, []byte(fixtureSrc), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(tc.swiftcPath, "-sdk", tc.sdkPath, "-O", srcPath, "-o", binPath).CombinedOutput(); err != nil {
		t.Fatalf("compile panel fixture: %v (%s)", err, out)
	}
	cmd := exec.Command(binPath)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = stdin.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	})

	lineCh := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		if sc.Scan() {
			lineCh <- sc.Text()
		} else {
			lineCh <- ""
		}
	}()
	var raw string
	select {
	case raw = <-lineCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for live NSPanel fixture")
	}
	var parsed struct {
		PID          int     `json:"pid"`
		FloatingWID  float64 `json:"floating_wid"`
		AXOnlyWID    float64 `json:"ax_only_wid"`
		ModalWID     float64 `json:"modal_wid"`
		TinyWID      float64 `json:"tiny_wid"`
		AlphaZeroWID float64 `json:"alpha_zero_wid"`
	}
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil || parsed.PID <= 0 || parsed.FloatingWID <= 0 || parsed.AXOnlyWID <= 0 || parsed.ModalWID <= 0 {
		t.Fatalf("invalid panel fixture output %q: %v", raw, err)
	}
	return livePanelFixture{
		pid:         parsed.PID,
		floatingWID: parsed.FloatingWID,
		axOnlyWID:   parsed.AXOnlyWID,
		modalWID:    parsed.ModalWID,
		tinyWID:     parsed.TinyWID,
		alphaZeroID: parsed.AlphaZeroWID,
	}
}

func assertModalPanelSlicesMatch(t *testing.T, label string, got, want []modalPanel) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s length mismatch: swift=%+v vs osascript=%+v", label, got, want)
	}
	for i := range got {
		g, w := got[i], want[i]
		if g.WindowID != w.WindowID || g.PID != w.PID || g.AppName != w.AppName || g.Title != w.Title || g.Layer != w.Layer || g.Width != w.Width || g.Height != w.Height {
			t.Fatalf("%s[%d] mismatch: swift=%+v vs osascript=%+v", label, i, g, w)
		}
		switch {
		case (g.Alpha == nil) != (w.Alpha == nil):
			t.Fatalf("%s[%d] alpha nil mismatch: swift=%v vs osascript=%v", label, i, g.Alpha, w.Alpha)
		case g.Alpha != nil && math.Abs(*g.Alpha-*w.Alpha) > 1e-5:
			t.Fatalf("%s[%d] alpha mismatch: swift=%v vs osascript=%v", label, i, *g.Alpha, *w.Alpha)
		}
	}
}

func TestMacCGQueryHelperLiveParityWithOSAScript(t *testing.T) {
	saveAndRestoreMacQueryHooks(t)
	macQueryHelperHandshakeBudget = 5 * time.Second
	tc, ok := defaultMacCGQueryClient.resolveDeveloperToolchain(t.Context())
	if !ok {
		t.Skip("Xcode / Command Line Tools swiftc + MacOSX.sdk unavailable on this Darwin host")
	}
	restoreRealMacWindowServer(t)

	fixture := startLivePanelFixture(t, tc)

	// Compile packaged linger-window-share.swift once to test the bundled
	// LingerWindowShare.app/Contents/MacOS/linger-window-share runtime path
	// (with swiftc disabled) alongside the cached
	// UserCacheDir()/linger/mac-cg-query-<sha256> runtime path.
	bundledDir := t.TempDir()
	bundledExe := filepath.Join(bundledDir, "LingerWindowShare.app", "Contents", "MacOS", "linger-window-share")
	if err := os.MkdirAll(filepath.Dir(bundledExe), 0o700); err != nil {
		t.Fatal(err)
	}
	windowShareSwiftPath := filepath.Join("..", "..", "..", "..", "..", "desktop", "packaging", "mac", "linger-window-share.swift")
	floatingPipSwiftPath := filepath.Join("..", "..", "..", "..", "..", "desktop", "packaging", "mac", "FloatingPIP.swift")
	if out, err := exec.Command(tc.swiftcPath, "-sdk", tc.sdkPath, "-O", windowShareSwiftPath, floatingPipSwiftPath, "-o", bundledExe).CombinedOutput(); err != nil {
		t.Fatalf("compile linger-window-share.swift + FloatingPIP.swift: %v (%s)", err, out)
	}

	modes := []struct {
		name  string
		setup func(t *testing.T) (verifyAfter func(t *testing.T))
	}{
		{
			name: "embedded_cached_swift",
			setup: func(t *testing.T) func(t *testing.T) {
				cacheDir := t.TempDir()
				macQueryDiscoverBundledHelper = func() string { return "" }
				macQueryCacheRoot = func() (string, error) { return cacheDir, nil }
				macQuerySwiftcPath = "/usr/bin/swiftc"
				return func(t *testing.T) {
					expectedBin := filepath.Join(cacheDir, "linger", "mac-cg-query-"+embeddedQueryBinaryDigest())
					info, err := os.Lstat(expectedBin)
					if err != nil {
						t.Fatalf("expected cached binary at %s: %v", expectedBin, err)
					}
					if info.Mode().Perm() != 0o700 {
						t.Fatalf("cached binary mode = %o, want 0700", info.Mode().Perm())
					}
					// Restart with swiftc disabled: second launch must reuse the cached binary without swiftc.
					resetMacQueryHelperForTest()
					macQuerySwiftcPath = ""
					if _, err := queryMacAllFloatingPanels(t.Context()); err != nil {
						t.Fatalf("expected cached binary reuse without swiftc, got err=%v", err)
					}
				}
			},
		},
		{
			name: "bundled_window_share_binary_zero_swiftc",
			setup: func(t *testing.T) func(t *testing.T) {
				emptyCache := t.TempDir()
				macQueryDiscoverBundledHelper = func() string { return bundledExe }
				macQueryCacheRoot = func() (string, error) { return emptyCache, nil }
				macQuerySwiftcPath = ""
				return func(t *testing.T) {
					entries, _ := os.ReadDir(emptyCache)
					if len(entries) != 0 {
						t.Fatalf("bundled helper mode must not touch cache dir, found %d entries", len(entries))
					}
				}
			},
		},
	}

	for _, mode := range modes {
		t.Run(mode.name, func(t *testing.T) {
			resetMacQueryHelperForTest()
			verifyAfter := mode.setup(t)
			ctx := t.Context()

			// 1. lookupWindowDisplayInfo parity (visible modal, visible floating, alpha=0, wrong pid, missing wid).
			for _, wid := range []float64{fixture.modalWID, fixture.floatingWID, fixture.tinyWID, fixture.alphaZeroID} {
				gotInfo, gotOK, err := queryMacWindowDisplayInfo(ctx, fixture.pid, wid)
				if err != nil {
					t.Fatalf("queryMacWindowDisplayInfo(%v) error: %v", wid, err)
				}
				wantInfo, wantOK := lookupWindowDisplayInfoOSAScript(ctx, fixture.pid, wid)
				if gotOK != wantOK || gotInfo.Found != wantInfo.Found || gotInfo.OnScreen != wantInfo.OnScreen ||
					gotInfo.Layer != wantInfo.Layer || gotInfo.Width != wantInfo.Width || gotInfo.Height != wantInfo.Height ||
					math.Abs(gotInfo.Alpha-wantInfo.Alpha) > 1e-5 {
					t.Fatalf("window_display_info(%v) mismatch: swift=(%+v,%v) vs osascript=(%+v,%v)", wid, gotInfo, gotOK, wantInfo, wantOK)
				}
			}
			if !macQueryHelperActive() {
				t.Fatal("expected persistent Swift query helper to be active")
			}
			if info, ok, err := queryMacWindowDisplayInfo(ctx, fixture.pid+999999, fixture.modalWID); err != nil || ok || info.Found {
				t.Fatalf("mismatched owner pid must return not-found without helper error: info=%+v ok=%v err=%v", info, ok, err)
			}
			if info, ok, err := queryMacWindowDisplayInfo(ctx, fixture.pid, 999999999); err != nil || ok || info.Found {
				t.Fatalf("missing window id must return not-found without helper error: info=%+v ok=%v err=%v", info, ok, err)
			}

			// 2. modalPanels parity: unauthorized queries must match pure CoreGraphics
			//    osascript 1:1 (zero Accessibility reads), while authorized per-PID
			//    queries recover redacted panel titles via bounded Accessibility fallback.
			wantModals, err := modalPanelsOSAScript(ctx, fixture.pid)
			if err != nil {
				t.Fatalf("modalPanelsOSAScript error: %v", err)
			}
			cgExposesTitles := false
			for _, w := range wantModals {
				if (w.WindowID == fixture.modalWID || w.WindowID == fixture.floatingWID) && w.Title != "" {
					cgExposesTitles = true
				}
			}
			axTrusted, err := queryMacHelperAXTrusted(ctx, fixture.pid)
			if err != nil {
				t.Fatalf("queryMacHelperAXTrusted error: %v", err)
			}

			gotModals, err := queryMacModalPanels(ctx, fixture.pid)
			if err != nil {
				t.Fatalf("queryMacModalPanels error: %v", err)
			}
			if len(gotModals) < 3 {
				t.Fatalf("expected at least 3 live panels from fixture pid %d, got %+v", fixture.pid, gotModals)
			}
			assertModalPanelSlicesMatch(t, "modalPanels(unapproved)", gotModals, wantModals)
			sawModal, sawFloating, sawAXOnlyBlank := false, false, false
			for _, p := range gotModals {
				if p.WindowID == fixture.tinyWID || p.WindowID == fixture.alphaZeroID {
					t.Fatalf("filtered-out panel appeared in modalPanels: %+v", p)
				}
				if p.WindowID == fixture.modalWID && p.Layer == modalPanelLayer && (!cgExposesTitles || p.Title == "LingerParityModalPanel") {
					sawModal = true
				}
				if p.WindowID == fixture.floatingWID && p.Layer == floatingPanelLayer && (!cgExposesTitles || p.Title == "LingerParityFloatingPanel") {
					sawFloating = true
				}
				if p.WindowID == fixture.axOnlyWID && p.Layer == floatingPanelLayer && p.Title == "" {
					sawAXOnlyBlank = true
				}
			}
			if !sawModal || !sawFloating || !sawAXOnlyBlank {
				t.Fatalf("expected modal, floating, and blank-CG axOnly panels in unapproved query, got %+v", gotModals)
			}

			authStart := time.Now()
			gotAuthModals, err := queryMacModalPanels(withAuthorizedMacAXPID(ctx, fixture.pid), fixture.pid)
			authElapsed := time.Since(authStart)
			if err != nil {
				t.Fatalf("queryMacModalPanels(authorized) error: %v", err)
			}
			if authElapsed > 600*time.Millisecond {
				t.Fatalf("authorized modalPanels exceeded monotonic budget: elapsed=%v", authElapsed)
			}
			if cgExposesTitles || axTrusted {
				sawAuthModal, sawAuthFloating := false, false
				for _, p := range gotAuthModals {
					if p.WindowID == fixture.modalWID && p.Layer == modalPanelLayer && p.Title == "LingerParityModalPanel" {
						sawAuthModal = true
					}
					if p.WindowID == fixture.floatingWID && p.Layer == floatingPanelLayer && p.Title == "LingerParityFloatingPanel" {
						sawAuthFloating = true
					}
				}
				if !sawAuthModal || !sawAuthFloating {
					t.Fatalf("expected authorized modalPanels to resolve exact fixture titles (cg=%v ax=%v), got %+v", cgExposesTitles, axTrusted, gotAuthModals)
				}
			}
			if axTrusted {
				sawForcedAXTitle := false
				for _, p := range gotAuthModals {
					if p.WindowID == fixture.axOnlyWID && p.Layer == floatingPanelLayer && p.Title == "LingerAXOnlyFloatingPanel" {
						sawForcedAXTitle = true
					}
				}
				if !sawForcedAXTitle {
					t.Fatalf("expected authorized modalPanels to recover AX-only label on untitled CG panel wid=%v when helper is AX-trusted, got %+v", fixture.axOnlyWID, gotAuthModals)
				}
			}

			// Empty modalPanels parity on our own Go test runner PID (no GUI panels).
			gotSelf, err := queryMacModalPanels(ctx, os.Getpid())
			if err != nil {
				t.Fatalf("queryMacModalPanels(self) error: %v", err)
			}
			wantSelf, err := modalPanelsOSAScript(ctx, os.Getpid())
			if err != nil {
				t.Fatalf("modalPanelsOSAScript(self) error: %v", err)
			}
			assertModalPanelSlicesMatch(t, "modalPanels(self)", gotSelf, wantSelf)

			// 3. allFloatingPanels parity: must strictly match pure CoreGraphics osascript
			//    (never reading Accessibility on unfiltered discovery) and include
			//    fixture.floatingWID whenever Screen Recording TCC exposes kCGWindowName.
			gotFloating, err := queryMacAllFloatingPanels(ctx)
			if err != nil {
				t.Fatalf("queryMacAllFloatingPanels error: %v", err)
			}
			wantFloating, err := allFloatingPanelsOSAScript(ctx)
			if err != nil {
				t.Fatalf("allFloatingPanelsOSAScript error: %v", err)
			}
			assertModalPanelSlicesMatch(t, "allFloatingPanels", gotFloating, wantFloating)
			foundFixtureFloating := false
			for _, p := range gotFloating {
				if p.WindowID == fixture.floatingWID && p.PID == fixture.pid && p.Title == "LingerParityFloatingPanel" {
					foundFixtureFloating = true
				}
				if p.WindowID == fixture.modalWID {
					t.Fatalf("layer-8 modal panel must not appear in allFloatingPanels: %+v", p)
				}
				if p.WindowID == fixture.axOnlyWID {
					t.Fatalf("untitled CG panel with AX-only label must never appear in unfiltered allFloatingPanels: %+v", p)
				}
			}
			if cgExposesTitles && !foundFixtureFloating {
				t.Fatalf("expected fixture floating panel wid=%v in allFloatingPanels when CG exposes titles, got %+v", fixture.floatingWID, gotFloating)
			}

			// 4. appPathByName parity (installed apps, localized display names via escaped code points, case-insensitive, missing).
			candidates := []string{
				"Linger",
				"lInGeR",
				"Preview",
				"\u9884\u89c8",
				"Calculator",
				"\u8ba1\u7b97\u5668",
				"Activity Monitor",
				"\u6d3b\u52a8\u76d1\u89c6\u5668",
				"Image Playground",
				"\u56fe\u4e50\u56ed",
				"DefinitelyMissingApp_Linger_987654",
			}
			sawNonEmptyAppPath := false
			for _, name := range candidates {
				gotPath, err := queryMacAppPathByName(ctx, name)
				if err != nil {
					t.Fatalf("queryMacAppPathByName(%q) error: %v", name, err)
				}
				wantPath := appPathByNameOSAScript(ctx, name)
				if gotPath != wantPath {
					t.Fatalf("appPathByName(%q) mismatch: swift=%q vs osascript=%q", name, gotPath, wantPath)
				}
				if gotPath != "" {
					sawNonEmptyAppPath = true
				}
			}
			if !sawNonEmptyAppPath {
				t.Fatal("expected at least one installed macOS app to resolve non-empty path")
			}

			// 5. activateAppPID parity: non-existent PID is a safe no-op, and re-activating
			//    the already-frontmost app succeeds without disturbing focus.
			if err := queryMacActivateAppPID(ctx, 99999999); err != nil {
				t.Fatalf("queryMacActivateAppPID(non-existent) error: %v", err)
			}
			if frontPID, frontErr := frontmostPID(ctx); frontErr == nil && frontPID > 0 {
				if err := queryMacActivateAppPID(ctx, frontPID); err != nil {
					t.Fatalf("queryMacActivateAppPID(frontPID=%d) error: %v", frontPID, err)
				}
			}

			verifyAfter(t)
		})
	}
}

func TestMacCGQueryCatalystMacOSKeyParity(t *testing.T) {
	saveAndRestoreMacQueryHooks(t)
	if _, ok := defaultMacCGQueryClient.resolveDeveloperToolchain(t.Context()); !ok {
		t.Skip("Xcode / Command Line Tools swiftc + MacOSX.sdk unavailable on this Darwin host")
	}

	appsDir := t.TempDir()
	// 1. Synthetic Catalyst bundle with <key>-macos in InfoPlist.strings across localizations.
	stringsApp := filepath.Join(appsDir, "StringsCatalyst.app")
	for _, loc := range []string{"en.lproj", "zh_CN.lproj", "zh-Hans.lproj"} {
		locDir := filepath.Join(stringsApp, "Contents", "Resources", loc)
		if err := os.MkdirAll(locDir, 0o755); err != nil {
			t.Fatal(err)
		}
		stringsContent := "\"CFBundleDisplayName-macos\" = \"Catalyst Studio Mac\";\n\"CFBundleDisplayName\" = \"Catalyst Mobile\";\n"
		if err := os.WriteFile(filepath.Join(locDir, "InfoPlist.strings"), []byte(stringsContent), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	stringsPlist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.example.stringscatalyst</string>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>Catalyst Fallback</string>
  <key>CFBundleName</key><string>StringsCatalyst</string>
</dict></plist>`
	if err := os.WriteFile(filepath.Join(stringsApp, "Contents", "Info.plist"), []byte(stringsPlist), 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. Synthetic bundle with <key>-macos directly in Contents/Info.plist.
	plistApp := filepath.Join(appsDir, "PlistCatalyst.app")
	if err := os.MkdirAll(filepath.Join(plistApp, "Contents"), 0o755); err != nil {
		t.Fatal(err)
	}
	rawPlist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.example.plistcatalyst</string>
  <key>CFBundleDisplayName-macos</key><string>Direct Plist Mac</string>
  <key>CFBundleDisplayName</key><string>Direct Plist Mobile</string>
  <key>CFBundleName</key><string>PlistCatalyst</string>
</dict></plist>`
	if err := os.WriteFile(filepath.Join(plistApp, "Contents", "Info.plist"), []byte(rawPlist), 0o644); err != nil {
		t.Fatal(err)
	}

	macQueryDiscoverBundledHelper = func() string { return "" }
	macQueryCacheRoot = func() (string, error) { return t.TempDir(), nil }
	macQuerySwiftcPath = "/usr/bin/swiftc"

	jxaInDir := `ObjC.import('Foundation');
function run(argv) {
	const dir = argv[0];
	const want = argv[1].toLowerCase();
	const fm = $.NSFileManager.defaultManager;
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
	return '';
}`

	cases := map[string]string{
		"Catalyst Studio Mac": stringsApp,
		"Catalyst Mobile":     "",
		"Direct Plist Mac":    plistApp,
		"Direct Plist Mobile": "",
	}
	for queryName, want := range cases {
		raw, err := defaultMacCGQueryClient.query(t.Context(), map[string]any{
			"op":   "app_path_by_name",
			"name": queryName,
			"dirs": []string{appsDir},
		})
		if err != nil {
			t.Fatalf("swift query(%q) failed: %v", queryName, err)
		}
		var gotSwift string
		if err := json.Unmarshal(raw, &gotSwift); err != nil {
			t.Fatal(err)
		}
		outJXA, err := exec.CommandContext(t.Context(), "/usr/bin/osascript", "-l", "JavaScript", "-e", jxaInDir, appsDir, queryName).Output()
		if err != nil {
			t.Fatalf("osascript(%q) failed: %v", queryName, err)
		}
		gotJXA := strings.TrimSpace(string(outJXA))
		if gotSwift != want || gotSwift != gotJXA {
			t.Fatalf("Catalyst lookup(%q): swift=%q osascript=%q want=%q", queryName, gotSwift, gotJXA, want)
		}
	}
}

func TestManagerCloseStopsAndReapsMacQueryHelper(t *testing.T) {
	saveAndRestoreMacQueryHooks(t)
	if _, ok := defaultMacCGQueryClient.resolveDeveloperToolchain(t.Context()); !ok {
		t.Skip("Xcode / Command Line Tools swiftc + MacOSX.sdk unavailable on this Darwin host")
	}
	restoreRealMacWindowServer(t)

	m, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	macQueryDiscoverBundledHelper = func() string { return "" }
	macQueryCacheRoot = func() (string, error) { return t.TempDir(), nil }
	macQuerySwiftcPath = "/usr/bin/swiftc"

	if _, err := modalPanels(t.Context(), os.Getpid()); err != nil {
		t.Fatalf("warm modalPanels failed: %v", err)
	}
	if !macQueryHelperActive() {
		t.Fatal("expected helper active before Manager.Close")
	}
	defaultMacCGQueryClient.mu.Lock()
	proc := defaultMacCGQueryClient.proc
	defaultMacCGQueryClient.mu.Unlock()
	if proc == nil || proc.cmd == nil || proc.cmd.Process == nil {
		t.Fatal("expected live helper child process")
	}
	helperPID := proc.cmd.Process.Pid
	if err := syscall.Kill(helperPID, 0); err != nil {
		t.Fatalf("expected helper pid %d alive before Close: %v", helperPID, err)
	}

	if err := m.Close(); err != nil {
		t.Fatalf("Manager.Close: %v", err)
	}
	if macQueryHelperActive() {
		t.Fatal("expected macQueryHelperActive()==false immediately after Manager.Close")
	}
	if err := syscall.Kill(helperPID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("expected helper pid %d reaped (ESRCH) after Manager.Close, got err=%v", helperPID, err)
	}
}

func TestMacCGQueryHelperFallbackAndAutoRestart(t *testing.T) {
	restoreRealMacWindowServer(t)
	saveAndRestoreMacQueryHooks(t)

	t.Run("symlinked_cache_dir_and_unsafe_executable_modes_are_rejected", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		root := t.TempDir()
		targetDir := filepath.Join(t.TempDir(), "target")
		if err := os.MkdirAll(targetDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(targetDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(targetDir, filepath.Join(root, "linger")); err != nil {
			t.Fatal(err)
		}
		macQueryDiscoverBundledHelper = func() string { return "" }
		macQueryCacheRoot = func() (string, error) { return root, nil }
		if _, err := defaultMacCGQueryClient.ensureCompiledHelper(t.Context()); err == nil {
			t.Fatal("expected symlinked cache directory to be rejected")
		}
		info, err := os.Stat(targetDir)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o755 {
			t.Fatalf("symlink target permissions mutated to %o, want 0755", info.Mode().Perm())
		}

		// Verify validOwnedExecutableFile requires exact 0700 mode and Nlink == 1.
		binDir := t.TempDir()
		exe := filepath.Join(binDir, "helper")
		if err := os.WriteFile(exe, []byte("#!/bin/sh\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(exe, 0o700); err != nil {
			t.Fatal(err)
		}
		if !validOwnedExecutableFile(exe) {
			t.Fatal("expected 0700 single-link regular file to pass validOwnedExecutableFile")
		}
		if err := os.Chmod(exe, 0o755); err != nil {
			t.Fatal(err)
		}
		if validOwnedExecutableFile(exe) {
			t.Fatal("0755 executable must be rejected by validOwnedExecutableFile")
		}
		if err := os.Chmod(exe, 0o700); err != nil {
			t.Fatal(err)
		}
		hardLink := filepath.Join(binDir, "helper-link")
		if err := os.Link(exe, hardLink); err != nil {
			t.Fatal(err)
		}
		if validOwnedExecutableFile(exe) {
			t.Fatal("hard-linked executable (Nlink > 1) must be rejected by validOwnedExecutableFile")
		}
	})

	t.Run("legacy_macho_without_query_daemon_is_skipped", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		dir := t.TempDir()
		legacyBin := filepath.Join(dir, "linger-window-share")
		machoBytes := append([]byte{0xcf, 0xfa, 0xed, 0xfe}, make([]byte, 64)...)
		if err := os.WriteFile(legacyBin, machoBytes, 0o755); err != nil {
			t.Fatal(err)
		}
		if binarySupportsQueryDaemon(legacyBin) {
			t.Fatal("legacy Mach-O binary without protocol marker must be rejected")
		}
		withMarker := append(append([]byte{}, machoBytes...), []byte(macCGQueryProtocol)...)
		modernBin := filepath.Join(dir, "linger-window-share-modern")
		if err := os.WriteFile(modernBin, withMarker, 0o755); err != nil {
			t.Fatal(err)
		}
		if !binarySupportsQueryDaemon(modernBin) {
			t.Fatal("Mach-O binary with protocol marker must be accepted")
		}
	})

	t.Run("toolchain_validation_bypasses_usr_bin_swiftc_shim_and_rejects_incomplete_devdir", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		incompleteDevDir := t.TempDir()
		// Create swiftc without MacOSX.sdk -> must fail closed.
		fakeBinDir := filepath.Join(incompleteDevDir, "usr", "bin")
		if err := os.MkdirAll(fakeBinDir, 0o755); err != nil {
			t.Fatal(err)
		}
		fakeToolchainSwiftc := filepath.Join(fakeBinDir, "swiftc")
		invokedArgsFile := filepath.Join(t.TempDir(), "swiftc-args.json")
		generatedHelperBody := "#!/usr/bin/env python3\nimport json, sys\nsys.stdout.write(json.dumps({'ready': " + fmt.Sprintf("%q", macCGQueryProtocol) + "}) + '\\n')\nsys.stdout.flush()\nfor line in sys.stdin:\n    r = json.loads(line)\n    sys.stdout.write(json.dumps({'id': r['id'], 'ok': True, 'result': []}) + '\\n')\n    sys.stdout.flush()\n"
		compilerScript := fmt.Sprintf("#!/usr/bin/env python3\nimport json, os, stat, sys\njson.dump(sys.argv, open(%q, 'w', encoding='utf-8'))\nout_path = sys.argv[sys.argv.index('-o') + 1]\nopen(out_path, 'w', encoding='utf-8').write(%q)\nos.chmod(out_path, stat.S_IRWXU)\n", invokedArgsFile, generatedHelperBody)
		if err := os.WriteFile(fakeToolchainSwiftc, []byte(compilerScript), 0o755); err != nil {
			t.Fatal(err)
		}
		if _, ok := resolveToolchainPathsInDevDir(incompleteDevDir); ok {
			t.Fatal("devDir missing MacOSX.sdk must be rejected")
		}

		// Now add SDKs/MacOSX.sdk and verify /usr/bin/swiftc resolves directly to fakeToolchainSwiftc with -sdk.
		fakeSDK := filepath.Join(incompleteDevDir, "SDKs", "MacOSX.sdk")
		if err := os.MkdirAll(fakeSDK, 0o755); err != nil {
			t.Fatal(err)
		}
		fakeXcodeSelect := filepath.Join(t.TempDir(), "fake-xcode-select.sh")
		if err := os.WriteFile(fakeXcodeSelect, []byte("#!/bin/sh\necho "+incompleteDevDir+"\n"), 0o700); err != nil {
			t.Fatal(err)
		}

		macQueryDiscoverBundledHelper = func() string { return "" }
		macQueryCacheRoot = func() (string, error) { return t.TempDir(), nil }
		macQuerySwiftcPath = "/usr/bin/swiftc"
		macQueryXcodeSelectPath = fakeXcodeSelect

		panels, err := queryMacModalPanels(t.Context(), 42)
		if err != nil || len(panels) != 0 {
			t.Fatalf("expected direct toolchain swiftc build to succeed, got (%+v, %v)", panels, err)
		}
		rawArgs, err := os.ReadFile(invokedArgsFile)
		if err != nil {
			t.Fatalf("expected direct toolchain swiftc to be invoked instead of /usr/bin/swiftc: %v", err)
		}
		var argv []string
		if err := json.Unmarshal(rawArgs, &argv); err != nil {
			t.Fatal(err)
		}
		if len(argv) < 3 || argv[0] != fakeToolchainSwiftc || argv[1] != "-sdk" || argv[2] != fakeSDK {
			t.Fatalf("unexpected direct toolchain swiftc argv = %v", argv)
		}
	})

	t.Run("missing_devtools_skips_swiftc_and_falls_back_to_osascript", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		cacheRoot := t.TempDir()
		xcodeProbed := filepath.Join(t.TempDir(), "xcode-select-probed")
		fakeXcodeSelect := filepath.Join(t.TempDir(), "fake-xcode-select.sh")
		script := "#!/bin/sh\ntouch " + xcodeProbed + "\nexit 2\n"
		if err := os.WriteFile(fakeXcodeSelect, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		macQueryDiscoverBundledHelper = func() string { return "" }
		macQueryCacheRoot = func() (string, error) { return cacheRoot, nil }
		macQuerySwiftcPath = "/usr/bin/swiftc"
		macQueryXcodeSelectPath = fakeXcodeSelect

		panels, err := modalPanels(t.Context(), os.Getpid())
		if err != nil {
			t.Fatalf("modalPanels osascript fallback failed: %v", err)
		}
		if len(panels) != 0 {
			t.Fatalf("unexpected panels for Go test process: %+v", panels)
		}
		if macQueryHelperActive() {
			t.Fatal("helper must remain inactive when developer tools are absent")
		}
		if _, err := os.Stat(xcodeProbed); err != nil {
			t.Fatalf("expected xcode-select check before /usr/bin/swiftc: %v", err)
		}
		entries, _ := os.ReadDir(filepath.Join(cacheRoot, "linger"))
		if len(entries) != 0 {
			t.Fatalf("expected zero compiled binaries when developer tools are absent, found %d", len(entries))
		}
	})

	t.Run("short_1ms_caller_deadline_does_not_poison_bundled_or_devtools", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		dir := t.TempDir()
		slowBundled := filepath.Join(dir, "slow-ready-helper.py")
		helperCode := fmt.Sprintf(`#!/usr/bin/env python3
import json, sys, time
time.sleep(0.06)
sys.stdout.write(json.dumps({"ready": %q}) + "\n")
sys.stdout.flush()
for line in sys.stdin:
    req = json.loads(line)
    sys.stdout.write(json.dumps({"id": req["id"], "ok": True, "result": [{"window_id": 515, "title": "NativeAfterShortCtx", "layer": 8, "width": 320, "height": 200, "alpha": 1.0}]}) + "\n")
    sys.stdout.flush()
`, macCGQueryProtocol)
		if err := os.WriteFile(slowBundled, []byte(helperCode), 0o700); err != nil {
			t.Fatal(err)
		}
		macQueryDiscoverBundledHelper = func() string { return slowBundled }
		macQuerySwiftcPath = ""

		// First caller has a 1ms timeout -> times out immediately without poisoning rejectedBundled.
		shortCtx, cancel := context.WithTimeout(t.Context(), time.Millisecond)
		defer cancel()
		if _, err := modalPanels(shortCtx, 42); err == nil {
			t.Fatal("expected 1ms caller context to fail with deadline exceeded")
		}

		// Second caller with normal context must adopt the native helper (not fall back to osascript).
		panels, err := modalPanels(t.Context(), 42)
		if err != nil || len(panels) != 1 || panels[0].WindowID != 515 || panels[0].Title != "NativeAfterShortCtx" {
			t.Fatalf("second caller after 1ms timeout = (%+v, %v), want window 515 from native helper", panels, err)
		}
		if !macQueryHelperActive() {
			t.Fatal("expected native helper to be active on second call")
		}

		// Also verify a 1ms / cancelled first caller does not poison devToolsChecked.
		resetMacQueryHelperForTest()
		devRoot := t.TempDir()
		binDir := filepath.Join(devRoot, "usr", "bin")
		sdkDir := filepath.Join(devRoot, "SDKs", "MacOSX.sdk")
		if err := os.MkdirAll(binDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(sdkDir, 0o755); err != nil {
			t.Fatal(err)
		}
		helperBody := "#!/usr/bin/env python3\nimport json, sys\nsys.stdout.write(json.dumps({'ready': " + fmt.Sprintf("%q", macCGQueryProtocol) + "}) + '\\n')\nsys.stdout.flush()\nfor line in sys.stdin:\n    r = json.loads(line)\n    sys.stdout.write(json.dumps({'id': r['id'], 'ok': True, 'result': [{'window_id': 616, 'title': 'DevToolsNotPoisoned', 'layer': 8, 'width': 300, 'height': 200, 'alpha': 1.0}]}) + '\\n')\n    sys.stdout.flush()\n"
		fakeSwiftc := filepath.Join(binDir, "swiftc")
		fakeCompiler := fmt.Sprintf("#!/usr/bin/env python3\nimport os, stat, sys\nout_path = sys.argv[sys.argv.index('-o') + 1]\nopen(out_path, 'w', encoding='utf-8').write(%q)\nos.chmod(out_path, stat.S_IRWXU)\n", helperBody)
		if err := os.WriteFile(fakeSwiftc, []byte(fakeCompiler), 0o755); err != nil {
			t.Fatal(err)
		}
		slowXcodeSelect := filepath.Join(t.TempDir(), "slow-xcode-select.sh")
		if err := os.WriteFile(slowXcodeSelect, []byte("#!/bin/sh\nsleep 0.06\necho "+devRoot+"\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		macQueryDiscoverBundledHelper = func() string { return "" }
		macQueryCacheRoot = func() (string, error) { return t.TempDir(), nil }
		macQuerySwiftcPath = "/usr/bin/swiftc"
		macQueryXcodeSelectPath = slowXcodeSelect

		shortCtx2, cancel2 := context.WithTimeout(t.Context(), time.Millisecond)
		defer cancel2()
		_, _ = modalPanels(shortCtx2, 42)

		panelsDT, err := modalPanels(t.Context(), 42)
		if err != nil || len(panelsDT) != 1 || panelsDT[0].WindowID != 616 {
			t.Fatalf("second caller after slow xcode-select 1ms timeout = (%+v, %v), want window 616", panelsDT, err)
		}
	})

	t.Run("oversized_line_with_caller_cancel_closes_reaps_and_restarts", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		dir := t.TempDir()
		oversizeFlag := filepath.Join(dir, "emit-oversize")
		if err := os.WriteFile(oversizeFlag, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		fakeHelper := filepath.Join(dir, "oversize-helper.py")
		helperCode := fmt.Sprintf(`#!/usr/bin/env python3
import json, os, sys, time
sys.stdout.write(json.dumps({"ready": %q}) + "\n")
sys.stdout.flush()
for line in sys.stdin:
    req = json.loads(line)
    if os.path.exists(%q):
        os.remove(%q)
        # Emit > 4 MiB without newline to trigger bufio.ErrTooLong while staying alive until killed.
        sys.stdout.write("x" * (4 * 1024 * 1024 + 65536))
        sys.stdout.flush()
        time.sleep(30)
    else:
        sys.stdout.write(json.dumps({"id": req["id"], "ok": True, "result": [{"window_id": 888, "title": "RecoveredAfterOversize", "layer": 8, "width": 300, "height": 200, "alpha": 1.0}]}) + "\n")
        sys.stdout.flush()
`, macCGQueryProtocol, oversizeFlag, oversizeFlag)
		if err := os.WriteFile(fakeHelper, []byte(helperCode), 0o700); err != nil {
			t.Fatal(err)
		}
		macQueryDiscoverBundledHelper = func() string { return fakeHelper }
		macQuerySwiftcPath = ""

		// Warm up helper so we hold proc reference and child PID.
		proc, _, err := defaultMacCGQueryClient.ensureProcess(t.Context())
		if err != nil {
			t.Fatalf("ensureProcess: %v", err)
		}
		firstPID := proc.cmd.Process.Pid

		callCtx, cancel := context.WithTimeout(t.Context(), 120*time.Millisecond)
		defer cancel()
		_, _ = queryMacModalPanels(callCtx, 42)

		select {
		case <-proc.done:
		case <-time.After(2 * time.Second):
			t.Fatal("deadlock: readLoop did not kill and reap helper after bufio.ErrTooLong")
		}
		if err := syscall.Kill(firstPID, 0); !errors.Is(err, syscall.ESRCH) {
			t.Fatalf("expected oversized helper pid %d reaped (ESRCH), got err=%v", firstPID, err)
		}

		// Subsequent call with fresh context must evict/restart cleanly and succeed.
		panels, err := modalPanels(t.Context(), 42)
		if err != nil || len(panels) != 1 || panels[0].WindowID != 888 {
			t.Fatalf("post-oversize recovery modalPanels = (%+v, %v), want window 888", panels, err)
		}
	})

	t.Run("helper_crash_auto_restarts_and_broken_helper_falls_back_to_osascript", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		dir := t.TempDir()
		pidLog := filepath.Join(dir, "pids.txt")
		failFlag := filepath.Join(dir, "fail-always")
		fakeHelper := filepath.Join(dir, "fake-query-helper.py")
		helperCode := fmt.Sprintf(`#!/usr/bin/env python3
import json, os, sys

if os.path.exists(%q):
    sys.exit(1)

with open(%q, "a", encoding="utf-8") as f:
    f.write(str(os.getpid()) + "\n")

sys.stdout.write(json.dumps({"ready": %q}) + "\n")
sys.stdout.flush()

for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    op = req.get("op")
    if op == "modal_panels":
        sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": [{"window_id": 777, "title": "FromHelper", "layer": 8, "width": 300, "height": 200, "alpha": 1.0}]}) + "\n")
    elif op == "app_path_by_name":
        sys.stdout.write(json.dumps({"id": rid, "ok": False, "error": "simulated_op_failure"}) + "\n")
    else:
        sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": []}) + "\n")
    sys.stdout.flush()
`, failFlag, pidLog, macCGQueryProtocol)
		if err := os.WriteFile(fakeHelper, []byte(helperCode), 0o700); err != nil {
			t.Fatal(err)
		}

		macQueryDiscoverBundledHelper = func() string { return fakeHelper }
		macQuerySwiftcPath = ""

		// 1. First call starts helper PID 1.
		panels, err := modalPanels(t.Context(), 42)
		if err != nil || len(panels) != 1 || panels[0].WindowID != 777 || panels[0].Title != "FromHelper" {
			t.Fatalf("first helper call = (%+v, %v), want window 777 FromHelper", panels, err)
		}
		defaultMacCGQueryClient.mu.Lock()
		firstProc := defaultMacCGQueryClient.proc
		defaultMacCGQueryClient.mu.Unlock()
		if firstProc == nil || firstProc.cmd == nil || firstProc.cmd.Process == nil {
			t.Fatal("expected running helper process")
		}
		firstPID := firstProc.cmd.Process.Pid

		// 2. Kill helper unexpectedly; next call must auto-restart and succeed.
		_ = firstProc.cmd.Process.Kill()
		<-firstProc.done

		panels2, err := modalPanels(t.Context(), 42)
		if err != nil || len(panels2) != 1 || panels2[0].WindowID != 777 {
			t.Fatalf("post-crash auto-restart call = (%+v, %v), want window 777", panels2, err)
		}
		defaultMacCGQueryClient.mu.Lock()
		secondProc := defaultMacCGQueryClient.proc
		defaultMacCGQueryClient.mu.Unlock()
		if secondProc == nil || secondProc.cmd.Process.Pid == firstPID {
			t.Fatalf("expected new restarted helper PID != %d", firstPID)
		}

		// 3. Operation returning ok:false falls back seamlessly to osascript.
		if got := appPathByName(t.Context(), "Linger"); got != appPathByNameOSAScript(t.Context(), "Linger") {
			t.Fatalf("ok:false fallback appPathByName = %q, want osascript result", got)
		}

		// 4. Concurrent queries share one helper process under -race.
		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				res, callErr := modalPanels(t.Context(), 42)
				if callErr != nil || len(res) != 1 || res[0].WindowID != 777 {
					t.Errorf("concurrent modalPanels = (%+v, %v)", res, callErr)
				}
			}()
		}
		wg.Wait()

		// 5. Make helper exit 1 on startup and kill current instance -> falls back to osascript.
		if err := os.WriteFile(failFlag, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = secondProc.cmd.Process.Kill()
		<-secondProc.done
		fallbackPanels, err := modalPanels(t.Context(), os.Getpid())
		if err != nil {
			t.Fatalf("expected seamless fallback to osascript when helper fails to restart, got err=%v", err)
		}
		if len(fallbackPanels) != 0 {
			t.Fatalf("expected real osascript empty panels for test runner pid, got %+v", fallbackPanels)
		}
	})

	t.Run("hung_helper_times_out_evicts_and_falls_back_to_osascript", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		macQueryHelperHandshakeBudget = 500 * time.Millisecond
		macQueryHelperLookupTimeout = 100 * time.Millisecond

		dir := t.TempDir()
		hungHelper := filepath.Join(dir, "hung-helper.py")
		hungCode := fmt.Sprintf(`#!/usr/bin/env python3
import json, sys, time
sys.stdout.write(json.dumps({"ready": %q}) + "\n")
sys.stdout.flush()
for _ in sys.stdin:
    time.sleep(10)
`, macCGQueryProtocol)
		if err := os.WriteFile(hungHelper, []byte(hungCode), 0o700); err != nil {
			t.Fatal(err)
		}
		macQueryDiscoverBundledHelper = func() string { return hungHelper }
		macQueryCacheRoot = func() (string, error) { return t.TempDir(), nil }
		macQuerySwiftcPath = ""

		started := time.Now()
		panels, err := modalPanels(t.Context(), os.Getpid())
		elapsed := time.Since(started)
		if err != nil {
			t.Fatalf("expected hung helper to fall back to osascript, got err=%v", err)
		}
		if len(panels) != 0 {
			t.Fatalf("unexpected panels: %+v", panels)
		}
		if macQueryHelperActive() {
			t.Fatal("wedged helper must be evicted after lookup timeout")
		}
		if elapsed > 2500*time.Millisecond {
			t.Fatalf("hung helper fallback took %v, expected bounded 100ms helper timeout + osascript", elapsed)
		}
	})

	t.Run("compile_and_startup_failures_are_cached_without_repeating_swiftc_or_stalled_handshake", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		dir := t.TempDir()

		// 1. Failing swiftc (e.g. exit 69 unaccepted Xcode license) is attempted once and cached.
		compileLog := filepath.Join(dir, "swiftc-attempts.txt")
		failingSwiftc := filepath.Join(dir, "swiftc-exit69.sh")
		swiftcScript := "#!/bin/sh\nif [ \"$1\" = \"--warmup\" ]; then exit 0; fi\nprintf '1\\n' >> " + compileLog + "\nexit 69\n"
		if err := os.WriteFile(failingSwiftc, []byte(swiftcScript), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := exec.Command(failingSwiftc, "--warmup").Run(); err != nil {
			t.Fatal(err)
		}
		macQueryDiscoverBundledHelper = func() string { return "" }
		macQueryCacheRoot = func() (string, error) { return t.TempDir(), nil }
		macQuerySwiftcPath = failingSwiftc

		for i := range 3 {
			panels, err := modalPanels(t.Context(), os.Getpid())
			if err != nil || len(panels) != 0 {
				t.Fatalf("call %d after swiftc exit 69 = (%+v, %v), want osascript empty panels", i, panels, err)
			}
		}
		rawCompileLog, err := os.ReadFile(compileLog)
		if err != nil {
			t.Fatalf("read compile log: %v", err)
		}
		if got := len(strings.Split(strings.TrimSpace(string(rawCompileLog)), "\n")); got != 1 {
			t.Fatalf("swiftc exit 69 invoked %d times across 3 queries, want 1", got)
		}

		// 2. Stalled bundled helper (handshake timeout with bgCtx.Err() == nil) is attempted once and cached.
		resetMacQueryHelperForTest()
		bundledLog := filepath.Join(dir, "bundled-starts.txt")
		stalledBundled := filepath.Join(dir, "stalled-bundled.sh")
		stalledCode := fmt.Sprintf("#!/bin/sh\n# %s\nif [ \"$1\" = \"--warmup\" ]; then exit 0; fi\nprintf '1\\n' >> %s\nexec /bin/sleep 10\n", macCGQueryProtocol, bundledLog)
		if err := os.WriteFile(stalledBundled, []byte(stalledCode), 0o700); err != nil {
			t.Fatal(err)
		}
		// Warm the kernel XProtect/syspolicyd vnode cache on this exact inode before setting a tight handshake budget.
		if err := exec.Command(stalledBundled, "--warmup").Run(); err != nil {
			t.Fatal(err)
		}
		macQueryHelperHandshakeBudget = 150 * time.Millisecond
		macQueryDiscoverBundledHelper = func() string { return stalledBundled }
		macQueryCacheRoot = func() (string, error) { return t.TempDir(), nil }
		macQuerySwiftcPath = ""

		for i := range 3 {
			panels, err := modalPanels(t.Context(), os.Getpid())
			if err != nil || len(panels) != 0 {
				t.Fatalf("call %d with stalled bundled = (%+v, %v), want empty osascript panels", i, panels, err)
			}
		}
		rawBundledLog, err := os.ReadFile(bundledLog)
		if err != nil {
			t.Fatalf("read bundled start log: %v", err)
		}
		if got := len(strings.Split(strings.TrimSpace(string(rawBundledLog)), "\n")); got != 1 {
			t.Fatalf("stalled bundled helper spawned %d times across 3 queries, want 1", got)
		}

		// 3. Compiled helper that fails startup (bgCtx.Err() == nil) is attempted once and cached.
		resetMacQueryHelperForTest()
		macQueryHelperHandshakeBudget = 2 * time.Second
		compiledCompileLog := filepath.Join(dir, "compiled-swiftc-runs.txt")
		compiledStartLog := filepath.Join(dir, "compiled-starts.txt")
		brokenTemplate := filepath.Join(dir, "broken-compiled-template.sh")
		brokenBody := fmt.Sprintf("#!/bin/sh\nprintf '1\\n' >> %s\nexit 1\n", compiledStartLog)
		if err := os.WriteFile(brokenTemplate, []byte(brokenBody), 0o700); err != nil {
			t.Fatal(err)
		}
		goodSwiftc := filepath.Join(dir, "swiftc-broken-bin.sh")
		compilerScript := "#!/bin/sh\nif [ \"$1\" = \"--warmup\" ]; then exit 0; fi\nprintf '1\\n' >> " + compiledCompileLog + "\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then\n    cp " + brokenTemplate + " \"$2\"\n    chmod 700 \"$2\"\n    exit 0\n  fi\n  shift\ndone\nexit 1\n"
		if err := os.WriteFile(goodSwiftc, []byte(compilerScript), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := exec.Command(goodSwiftc, "--warmup").Run(); err != nil {
			t.Fatal(err)
		}
		macQueryDiscoverBundledHelper = func() string { return "" }
		cacheRoot3 := t.TempDir()
		macQueryCacheRoot = func() (string, error) { return cacheRoot3, nil }
		macQuerySwiftcPath = goodSwiftc

		for i := range 3 {
			panels, err := modalPanels(t.Context(), os.Getpid())
			if err != nil || len(panels) != 0 {
				t.Fatalf("call %d with failing compiled helper = (%+v, %v), want empty osascript panels", i, panels, err)
			}
		}
		rawCompiledCompileLog, err := os.ReadFile(compiledCompileLog)
		if err != nil {
			t.Fatalf("read compiled swiftc log: %v", err)
		}
		if got := len(strings.Split(strings.TrimSpace(string(rawCompiledCompileLog)), "\n")); got != 1 {
			t.Fatalf("swiftc for failing compiled helper invoked %d times across 3 queries, want 1", got)
		}
		rawCompiledStartLog, err := os.ReadFile(compiledStartLog)
		if err != nil {
			t.Fatalf("read compiled start log: %v", err)
		}
		if got := len(strings.Split(strings.TrimSpace(string(rawCompiledStartLog)), "\n")); got != 1 {
			t.Fatalf("broken compiled helper spawned %d times across 3 queries, want 1", got)
		}
	})

	t.Run("close_process_drains_inflight_start_and_next_call_starts_fresh_flight", func(t *testing.T) {
		saveAndRestoreMacQueryHooks(t)
		dir := t.TempDir()
		blockOnceGate := filepath.Join(dir, "block-once-gate")
		startedMarker := filepath.Join(dir, "flight-started")
		gatedHelper := filepath.Join(dir, "gated-flight-helper.py")
		helperCode := fmt.Sprintf(`#!/usr/bin/env python3
import json, os, sys, time

if len(sys.argv) > 1 and sys.argv[1] == "--warmup":
    sys.exit(0)

blocked = False
try:
    os.remove(%q)
    blocked = True
except FileNotFoundError:
    pass

if blocked:
    with open(%q, "w", encoding="utf-8") as f:
        f.write("1")
    time.sleep(30)
    sys.exit(1)

sys.stdout.write(json.dumps({"ready": %q}) + "\n")
sys.stdout.flush()
for line in sys.stdin:
    req = json.loads(line)
    sys.stdout.write(json.dumps({"id": req["id"], "ok": True, "result": [{"window_id": 929, "title": "FreshFlight", "layer": 8, "width": 300, "height": 200, "alpha": 1.0}]}) + "\n")
    sys.stdout.flush()
`, blockOnceGate, startedMarker, macCGQueryProtocol)
		if err := os.WriteFile(gatedHelper, []byte(helperCode), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := exec.Command(gatedHelper, "--warmup").Run(); err != nil {
			t.Fatal(err)
		}
		macQueryHelperHandshakeBudget = 5 * time.Second
		macQueryDiscoverBundledHelper = func() string { return gatedHelper }
		macQueryCacheRoot = func() (string, error) { return t.TempDir(), nil }
		macQuerySwiftcPath = ""

		for round := range 6 {
			_ = os.Remove(startedMarker)
			if err := os.WriteFile(blockOnceGate, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}

			var wg sync.WaitGroup
			for range 3 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					_, _, err := defaultMacCGQueryClient.ensureProcess(t.Context())
					if err != nil && !errors.Is(err, context.Canceled) {
						t.Errorf("round %d: unexpected inflight ensureProcess err: %v", round, err)
					}
				}()
			}

			// Deterministically wait until the first helper launch has touched startedMarker
			// and c.flight is active under c.mu before invoking closeProcess.
			waitDeadline := time.Now().Add(3 * time.Second)
			for {
				_, statErr := os.Stat(startedMarker)
				defaultMacCGQueryClient.mu.Lock()
				hasFlight := defaultMacCGQueryClient.flight != nil
				defaultMacCGQueryClient.mu.Unlock()
				if statErr == nil && hasFlight {
					break
				}
				if time.Now().After(waitDeadline) {
					t.Fatalf("round %d: timed out waiting for inflight helper start (statErr=%v hasFlight=%v)", round, statErr, hasFlight)
				}
				time.Sleep(2 * time.Millisecond)
			}

			defaultMacCGQueryClient.closeProcess()
			wg.Wait()

			// Immediately after closeProcess + wg.Wait(), c.flight must already be drained
			// and ensureProcess must launch a fresh uncancelled flight cleanly.
			proc, _, err := defaultMacCGQueryClient.ensureProcess(t.Context())
			if err != nil || proc == nil || proc.isClosed() {
				t.Fatalf("round %d: ensureProcess immediately after closeProcess = (%v, %v), want live helper without context.Canceled", round, proc, err)
			}
			panels, err := modalPanels(t.Context(), 42)
			if err != nil || len(panels) != 1 || panels[0].WindowID != 929 {
				t.Fatalf("round %d: modalPanels after closeProcess = (%+v, %v), want window 929", round, panels, err)
			}
			defaultMacCGQueryClient.closeProcess()
		}
	})
}

func TestMacModalPanelsMonotonicAXDeadlineOnHungTarget(t *testing.T) {
	saveAndRestoreMacQueryHooks(t)
	macQueryHelperHandshakeBudget = 5 * time.Second
	tc, ok := defaultMacCGQueryClient.resolveDeveloperToolchain(t.Context())
	if !ok {
		t.Skip("Xcode / Command Line Tools swiftc + MacOSX.sdk unavailable on this Darwin host")
	}
	restoreRealMacWindowServer(t)

	cacheDir := t.TempDir()
	macQueryDiscoverBundledHelper = func() string { return "" }
	macQueryCacheRoot = func() (string, error) { return cacheDir, nil }
	macQuerySwiftcPath = "/usr/bin/swiftc"

	// Warm up the helper binary once so compile time is not part of the query measurement.
	if _, err := queryMacHelperAXTrusted(t.Context()); err != nil {
		t.Fatalf("warm up helper failed: %v", err)
	}

	dir := t.TempDir()
	srcPath := filepath.Join(dir, "hung-panel-fixture.swift")
	binPath := filepath.Join(dir, "hung-panel-fixture")
	hungSrc := `import AppKit
import CoreGraphics
import Foundation

signal(SIGPIPE, SIG_IGN)
_ = CGMainDisplayID()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

var panels: [NSPanel] = []
for i in 0..<25 {
    let panel = NSPanel(
        contentRect: NSRect(x: 80 + CGFloat(i * 4), y: 80 + CGFloat(i * 4), width: 200, height: 140),
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
    )
    panel.title = ""
    panel.setAccessibilityLabel("HungPanel-\(i)")
    panel.level = .floating
    panel.alphaValue = 1.0
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.orderFrontRegardless()
    panels.append(panel)
}

CFRunLoopRunInMode(.defaultMode, 0.05, false)

let payload: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier, "count": panels.count]
let data = try! JSONSerialization.data(withJSONObject: payload)
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write(Data("\n".utf8))

// Freeze the main AppKit thread so every cross-process AX IPC call (including
// _AXUIElementGetWindow and attribute lookups) blocks until messaging timeout.
Thread.sleep(forTimeInterval: 30.0)
`
	if err := os.WriteFile(srcPath, []byte(hungSrc), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(tc.swiftcPath, "-sdk", tc.sdkPath, "-O", srcPath, "-o", binPath).CombinedOutput(); err != nil {
		t.Fatalf("compile hung panel fixture: %v (%s)", err, out)
	}
	cmd := exec.Command(binPath)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	})

	lineCh := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		if sc.Scan() {
			lineCh <- sc.Text()
		} else {
			lineCh <- ""
		}
	}()
	var raw string
	select {
	case raw = <-lineCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for hung NSPanel fixture")
	}
	var parsed struct {
		PID   int `json:"pid"`
		Count int `json:"count"`
	}
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil || parsed.PID <= 0 || parsed.Count != 25 {
		t.Fatalf("invalid hung fixture output %q: %v", raw, err)
	}
	// Ensure the child's main thread has entered Thread.sleep.
	time.Sleep(30 * time.Millisecond)

	start := time.Now()
	got, err := queryMacModalPanels(withAuthorizedMacAXPID(t.Context(), parsed.PID), parsed.PID)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("queryMacModalPanels on hung 25-panel target failed: %v (elapsed=%v)", err, elapsed)
	}
	if len(got) != 25 {
		t.Fatalf("expected all 25 CoreGraphics panels returned despite hung AX main thread, got %d", len(got))
	}
	if elapsed > 550*time.Millisecond {
		t.Fatalf("expected 0.25s monotonic total AX deadline across 25 hung windows (<550ms wall clock), got %v", elapsed)
	}
	if !macQueryHelperActive() {
		t.Fatal("persistent Swift helper must remain alive after hung target AX timeout")
	}
}
