package localtools

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestCountTabsReadsChromeEdgeAndFirefoxStrips(t *testing.T) {
	for name, tree := range map[string]string{
		"chrome": "- [2] AXRadioButton \"Feed\"\n- [3] AXButton \"Close\" [actions=[press]]\n- [4] AXRadioButton \"Post\"\n- [5] AXButton \"Close\" [actions=[press]]",
		"edge": "  - AXTabGroup \"Tab bar\"\n    - [23] AXPopUpButton \"Search tabs\" [actions=[press]]\n      - [24] AXRadioButton \"(en-us)\" [actions=[press]]\n        - [25] AXButton \"Close tab\" [actions=[press]]\n" +
			"      - [26] AXRadioButton \"Trail checklist - Pinboard\" [actions=[press]]\n        - [27] AXButton \"Close tab\" [actions=[press]]\n    - [28] AXButton \"New Tab\" [actions=[press]]",
		"firefox": "    - [2] AXTabGroup [actions=[press]]\n      - [3] AXRadioButton \"Feed\" [actions=[press]]\n        - [4] AXStaticText = \"Feed\" [actions=[press]]\n        - [5] AXButton \"Close tab\" [actions=[press]]\n" +
			"      - [6] AXRadioButton \"Post\" [actions=[press]]\n        - [7] AXStaticText = \"Post\" [actions=[press]]\n        - [8] AXButton \"Close tab\" [actions=[press]]\n      - [9] AXButton (Open a new tab) [actions=[press]]",
		"safari": "    - [17] AXRadioButton \"Trail checklist - Pinboard\" [id=TabBarTab?isPinned=false&isNarrow=false&isActive=false actions=[press,name:close tab]]\n" +
			"    - [18] AXRadioButton \"Start Page\" [id=TabBarTab?isPinned=false&isNarrow=false&isActive=true actions=[press,name:close tab]]",
	} {
		want := map[string]string{"chrome": "Close", "edge": "Close tab", "firefox": "Close tab"}[name]
		if got, close := tabStrip(tree); got != 2 || close != want {
			t.Errorf("%s: %d tabs closed by %q, want 2 closed by %q", name, got, close, want)
		}
	}
	// A page's own radio buttons are not tabs.
	if got, _ := tabStrip("- [9] AXRadioButton \"Small\"\n- [10] AXRadioButton \"Large\"\n- [11] AXButton \"Close\" [actions=[press]]"); got != 1 {
		t.Errorf("page radios: %d tabs, want 1", got)
	}
}

func TestPickAgentBrowserTakesTheFirstInstalledOrTheNamedOne(t *testing.T) {
	installed := agentBrowserInstalled
	t.Cleanup(func() { agentBrowserInstalled = installed })
	agentBrowserInstalled = func(b agentBrowser) bool { return b.Name == "Firefox" }
	if b, err := pickAgentBrowser(""); err != nil || b.Name != "Firefox" {
		t.Fatalf("got %v %v, want Firefox when only it is installed", b.Name, err)
	}
	if b, err := pickAgentBrowser("com.microsoft.edgemac"); err != nil || b.Name != "Edge" {
		t.Fatalf("got %v %v, want the named Edge", b.Name, err)
	}
	if _, err := pickAgentBrowser("com.apple.TextEdit"); err == nil {
		t.Fatal("a non-browser was accepted")
	}
	agentBrowserInstalled = func(agentBrowser) bool { return false }
	if _, err := pickAgentBrowser(""); err == nil || !strings.Contains(err.Error(), "COMPUTER_BROWSER_UNAVAILABLE") {
		t.Fatalf("got %v, want unavailable", err)
	}
	if !agentBrowserApp("", "Firefox") || !agentBrowserApp("com.google.Chrome", "") || !agentBrowserApp("com.apple.Safari", "Safari") || agentBrowserApp("com.apple.TextEdit", "TextEdit") {
		t.Fatal("agentBrowserApp misread an app")
	}
}

func TestEverydayChromeProcessFindsChromeInAnyFolder(t *testing.T) {
	for _, tc := range []struct {
		path, args string
		want       bool
	}{
		{"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", true},
		{"/Users/a/Applications/Work - Apps/Google Chrome.app/Contents/MacOS/Google Chrome", "/Users/a/Applications/Work - Apps/Google Chrome.app/Contents/MacOS/Google Chrome --disable-backgrounding-occluded-windows", true},
		{"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/test", false},
		{"/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper", "Google Chrome Helper --type=renderer", false},
		{"/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary", "", false},
		{"/usr/bin/tail", "/usr/bin/tail -f /Applications/Google Chrome.app/Contents/MacOS/Google Chrome", false},
	} {
		if got := everydayChromeProcess(tc.path, tc.args); got != tc.want {
			t.Errorf("%q %q: %v, want %v", tc.path, tc.args, got, tc.want)
		}
	}
}

func TestSharedWindowsKeepEveryWindowOfTheBrowser(t *testing.T) {
	m := &Manager{}
	m.setSharedWindow("com.google.Chrome", 42, 11)
	m.setSharedWindow("com.google.Chrome", 42, 12)
	m.setSharedWindow("com.apple.Safari", 7, 3)
	shared, ok := m.sharedWindowOf(42)
	if !ok || len(shared.Windows) != 2 || shared.latest() != 12 {
		t.Fatalf("shared=%+v ok=%v, want windows 11 and 12 with 12 latest", shared, ok)
	}
	// A restarted Chrome has a new pid, and none of the old windows.
	m.setSharedWindow("com.google.Chrome", 43, 20)
	if shared, _ := m.sharedWindowOf(43); len(shared.Windows) != 1 || shared.latest() != 20 {
		t.Fatalf("shared=%+v, want only window 20 after the restart", shared)
	}
	if safari, ok := m.sharedWindowOf(7); !ok || safari.latest() != 3 {
		t.Fatalf("safari=%+v ok=%v, want Safari's window kept apart", safari, ok)
	}
}

// Each window a task opened stays held to its own tabs after it opens
// another, and an input that names no window goes to the latest one.
func TestAgentChromeHoldsEachWindowTheTaskOpened(t *testing.T) {
	c := &cuaSession{op: &operation{}}
	c.holdAgentChromeWindow(42, 9, 2, "Shop")
	c.holdAgentChromeWindow(42, 13, 1, "News")
	if _, id, held, ok := c.agentChromeTabWindow(float64(42), float64(9)); !ok || id != 9 || held != (heldTabs{count: 2, title: "Shop"}) {
		t.Fatalf("first window id=%v held=%+v ok=%v, want its own tabs", id, held, ok)
	}
	if _, id, held, ok := c.agentChromeTabWindow(float64(42), nil); !ok || id != 13 || held.count != 1 {
		t.Fatalf("no window id=%v held=%+v ok=%v, want the latest", id, held, ok)
	}
	if _, _, _, ok := c.agentChromeTabWindow(float64(42), float64(5)); ok {
		t.Fatal("a window the task did not open is held")
	}
	// A browser started again runs as another pid: no earlier window is held.
	c.holdAgentChromeWindow(77, 3, 1, "Home")
	if _, _, _, ok := c.agentChromeTabWindow(float64(42), float64(9)); ok {
		t.Fatal("a window of the earlier browser is still held")
	}
}

// A window that showed briefly lends no time to the one that takes its
// place: the settle wait counts from when the lone candidate showed.
func TestWindowSettleCountsFromTheCandidate(t *testing.T) {
	start := time.Unix(1000, 0)
	a, b := []listedWindow{{WindowID: 21}}, []listedWindow{{WindowID: 22}}
	var wait windowSettle
	if wait.settled(a, start) {
		t.Fatal("window A settled when it showed")
	}
	if wait.settled(b, start.Add(everydayChromeSettle)) {
		t.Fatal("window B took the time window A stood")
	}
	if !wait.settled(b, start.Add(2*everydayChromeSettle)) {
		t.Fatal("window B did not settle after standing the settle time")
	}
	if wait.settled(nil, start.Add(3*everydayChromeSettle)) || wait.settled(b, start.Add(3*everydayChromeSettle)) {
		t.Fatal("window B settled again at once after it left and came back")
	}
}

func TestAgentBrowserLaunchesIsolatedRouting(t *testing.T) {
	origPID := everydayChromePID
	t.Cleanup(func() { everydayChromePID = origPID })

	chrome := agentBrowsers[0]
	edge := agentBrowsers[1]
	firefox := agentBrowsers[2]
	safari := agentBrowsers[3]

	// Non-everyday browsers route deterministically from Shared.
	if iso, err := edge.launchesIsolated(t.Context()); err != nil || !iso {
		t.Fatalf("Edge launchesIsolated = (%v, %v), want (true, nil)", iso, err)
	}
	if iso, err := firefox.launchesIsolated(t.Context()); err != nil || !iso {
		t.Fatalf("Firefox launchesIsolated = (%v, %v), want (true, nil)", iso, err)
	}
	if iso, err := safari.launchesIsolated(t.Context()); err != nil || iso {
		t.Fatalf("Safari launchesIsolated = (%v, %v), want (false, nil)", iso, err)
	}

	// Everyday Chrome: not running -> everyday (false).
	everydayChromePID = func(context.Context) (int, string, error) { return 0, "", nil }
	if iso, err := chrome.launchesIsolated(t.Context()); err != nil || iso {
		t.Fatalf("Chrome stopped launchesIsolated = (%v, %v), want (false, nil)", iso, err)
	}
	// Everyday Chrome: running with occluded-window flag -> everyday (false).
	everydayChromePID = func(context.Context) (int, string, error) {
		return 42, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --disable-backgrounding-occluded-windows", nil
	}
	if iso, err := chrome.launchesIsolated(t.Context()); err != nil || iso {
		t.Fatalf("Chrome with flag launchesIsolated = (%v, %v), want (false, nil)", iso, err)
	}
	// Everyday Chrome: running without flag -> isolated (true).
	everydayChromePID = func(context.Context) (int, string, error) {
		return 42, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", nil
	}
	if iso, err := chrome.launchesIsolated(t.Context()); err != nil || !iso {
		t.Fatalf("Chrome without flag launchesIsolated = (%v, %v), want (true, nil)", iso, err)
	}
	// Inspection error propagates to caller.
	wantErr := errors.New("ps failed")
	everydayChromePID = func(context.Context) (int, string, error) { return 0, "", wantErr }
	if _, err := chrome.launchesIsolated(t.Context()); !errors.Is(err, wantErr) {
		t.Fatalf("Chrome inspect error = %v, want %v", err, wantErr)
	}
}
