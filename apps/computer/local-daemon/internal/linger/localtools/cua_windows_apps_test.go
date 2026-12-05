package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newMockWindowsCuaSession(t *testing.T, handler func(name string, args map[string]any) map[string]any) *cuaSession {
	t.Helper()
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{
		stdin:     clientEnd,
		stdout:    clientEnd,
		done:      make(chan struct{}),
		pending:   map[uint64]chan rpcReply{},
		writeSlot: make(chan struct{}, 1),
	}
	go client.read()
	t.Cleanup(func() {
		_ = driverEnd.Close()
		_ = clientEnd.Close()
		<-client.done
	})

	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Method string `json:"method"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			reply := handler(req.Params.Name, req.Params.Arguments)
			var wire map[string]any
			if reply == nil {
				wire = map[string]any{"id": req.ID, "error": map[string]any{"code": -32000, "message": "transport dropped"}}
			} else {
				wire = map[string]any{"id": req.ID, "result": reply}
			}
			if enc.Encode(wire) != nil {
				return
			}
		}
	}()

	c := &cuaSession{
		client:    client,
		op:        &operation{},
		label:     "win-test-session",
		snapshots: newSnapshotRows(new(atomic.Uint64)),
		goos:      "windows",
	}
	client.setObserve(c.snapshots.observe)
	return c
}

func TestWindowsCanonicalAppResolutionAndApplicationFrameHost(t *testing.T) {
	origInspect := windowsInspectWindow
	origPollDelay := windowsLaunchPollDelay
	origPollMax := windowsLaunchPollMax
	windowsLaunchPollDelay = 5 * time.Millisecond
	windowsLaunchPollMax = 60 * time.Millisecond
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsLaunchPollDelay = origPollDelay
		windowsLaunchPollMax = origPollMax
	})

	identities := map[int64]windowsWindowIdentity{
		// Calculator hosted in ApplicationFrameHost.exe (pid 28604) alongside Settings!
		24185676: {
			Exists:        true,
			Visible:       true,
			PID:           28604,
			ClassName:     "ApplicationFrameWindow",
			ExeBase:       "ApplicationFrameHost.exe",
			HostedPID:     55072,
			HostedExeBase: "CalculatorApp.exe",
			HostedAUMID:   "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
		},
		14355550: {
			Exists:        true,
			Visible:       true,
			PID:           28604,
			ClassName:     "ApplicationFrameWindow",
			ExeBase:       "ApplicationFrameHost.exe",
			HostedPID:     33784,
			HostedExeBase: "SystemSettings.exe",
			HostedAUMID:   "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
		},
		// explorer.exe shell helpers vs real CabinetWClass File Explorer window.
		65884:    {Exists: true, Visible: true, PID: 13096, ClassName: "Shell_TrayWnd", ExeBase: "explorer.exe"},
		65972:    {Exists: true, Visible: true, PID: 13096, ClassName: "Progman", ExeBase: "explorer.exe"},
		7409986:  {Exists: true, Visible: true, PID: 13096, ClassName: "ApplicationFrameWindow", ExeBase: "explorer.exe"},
		34344644: {Exists: true, Visible: true, PID: 3656, ClassName: "CabinetWClass", ExeBase: "explorer.exe"},
		// Transient WinUI 3 menu flyout popup bridge.
		15667242: {Exists: true, Visible: true, PID: 15544, ClassName: "Microsoft.UI.Content.PopupWindowSiteBridge", ExeBase: "Notepad.exe"},
	}
	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		if id, ok := identities[wid]; ok {
			return id
		}
		return windowsWindowIdentity{Exists: wid > 0, Visible: wid > 0, PID: pid}
	}

	allWindows := []map[string]any{
		{"window_id": 24185676, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "\u8ba1\u7b97\u5668", "is_on_screen": true, "z_index": 2, "bounds": map[string]any{"width": 1604, "height": 1267}},
		{"window_id": 14355550, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "\u8bbe\u7f6e", "is_on_screen": true, "z_index": 3, "bounds": map[string]any{"width": 2560, "height": 1504}},
		{"window_id": 65884, "pid": 13096, "app_name": "explorer.exe", "title": "", "is_on_screen": true, "z_index": 10, "bounds": map[string]any{"width": 2560, "height": 48}},
		{"window_id": 65972, "pid": 13096, "app_name": "explorer.exe", "title": "Program Manager", "is_on_screen": true, "z_index": 0, "bounds": map[string]any{"width": 2560, "height": 1600}},
		{"window_id": 7409986, "pid": 13096, "app_name": "explorer.exe", "title": "\u8bbe\u7f6e", "is_on_screen": true, "z_index": 1, "bounds": map[string]any{"width": 2560, "height": 1504}},
		{"window_id": 34344644, "pid": 3656, "app_name": "explorer.exe", "title": "cua-eval-w5 - \u6587\u4ef6\u8d44\u6e90\u7ba1\u7406\u5668", "is_on_screen": true, "z_index": 4, "bounds": map[string]any{"width": 1200, "height": 800}},
		{"window_id": 15667242, "pid": 15544, "app_name": "Notepad.exe", "title": "\u5f39\u51fa\u7a97\u53e3", "is_on_screen": true, "z_index": 9, "bounds": map[string]any{"width": 500, "height": 900}},
	}

	var mu sync.Mutex
	var launchCalls []map[string]any
	c := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "list_windows":
			appArg, _ := args["app"].(string)
			if appArg == "" {
				return map[string]any{
					"content":           []any{map[string]any{"type": "text", "text": "listed"}},
					"structuredContent": map[string]any{"windows": allWindows},
				}
			}
			// Simulate cua-driver matching app substring only against raw app_name:
			// "Calculator", "File Explorer", "Settings" return 0; "explorer" returns all explorer.exe windows.
			var sub []map[string]any
			for _, w := range allWindows {
				if strings.Contains(strings.ToLower(w["app_name"].(string)), strings.ToLower(appArg)) {
					sub = append(sub, w)
				}
			}
			return map[string]any{
				"content":           []any{map[string]any{"type": "text", "text": "filtered"}},
				"structuredContent": map[string]any{"windows": sub},
			}
		case "launch_app":
			mu.Lock()
			launchCalls = append(launchCalls, args)
			mu.Unlock()
			if aumid, _ := args["aumid"].(string); strings.HasPrefix(strings.ToLower(aumid), "microsoft.windowscalculator") {
				// Simulate UWP activation returning stub pid or 0 initial windows before frame poll.
				return map[string]any{
					"content":           []any{map[string]any{"type": "text", "text": "launched"}},
					"structuredContent": map[string]any{"pid": 38932, "running": true, "windows": []any{}},
				}
			}
			if exePath, _ := args["path"].(string); strings.EqualFold(exePath, "notepad.exe") {
				return map[string]any{
					"content": []any{map[string]any{"type": "text", "text": "launched notepad"}},
					"structuredContent": map[string]any{
						"pid":     9901,
						"running": true,
						"windows": []any{map[string]any{"window_id": 77001, "pid": 9901, "app_name": "Notepad.exe", "title": "doc.txt - Notepad", "is_on_screen": true}},
					},
				}
			}
			return map[string]any{
				"isError": true,
				"content": []any{map[string]any{"type": "text", "text": "not found in shell:AppsFolder"}},
			}
		default:
			return map[string]any{}
		}
	})

	extractIDs := func(raw json.RawMessage) []int64 {
		var parsed struct {
			Structured struct {
				Windows []struct {
					WindowID int64 `json:"window_id"`
				} `json:"windows"`
			} `json:"structuredContent"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			t.Fatalf("unmarshal list_windows: %v (%s)", err, raw)
		}
		out := make([]int64, 0, len(parsed.Structured.Windows))
		for _, w := range parsed.Structured.Windows {
			out = append(out, w.WindowID)
		}
		return out
	}

	// 1. Unfiltered list_windows omits transient PopupWindowSiteBridge.
	unfiltered, err := c.callWindowsListWindows(t.Context(), map[string]any{"session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(extractIDs(unfiltered), 15667242) {
		t.Fatalf("transient PopupWindowSiteBridge leaked into list_windows: %s", unfiltered)
	}

	// 2. Calculator vs Settings under shared ApplicationFrameHost.exe (pid 28604).
	for _, calcAlias := range []string{"Calculator", "calc", "calc.exe"} {
		got, err := c.callWindowsListWindows(t.Context(), map[string]any{"app": calcAlias, "session": "s"})
		if err != nil {
			t.Fatal(err)
		}
		if ids := extractIDs(got); !slices.Equal(ids, []int64{24185676}) {
			t.Fatalf("list_windows(app=%q) = %v, want [24185676]", calcAlias, ids)
		}
	}
	for _, setAlias := range []string{"Settings", "SystemSettings.exe", "ms-settings:about"} {
		got, err := c.callWindowsListWindows(t.Context(), map[string]any{"app": setAlias, "session": "s"})
		if err != nil {
			t.Fatal(err)
		}
		if ids := extractIDs(got); !slices.Equal(ids, []int64{14355550}) {
			t.Fatalf("list_windows(app=%q) = %v, want [14355550]", setAlias, ids)
		}
	}

	// 3. File Explorer / explorer filters strictly to CabinetWClass (never Shell_TrayWnd, Progman, or ApplicationFrameWindow).
	for _, expAlias := range []string{"File Explorer", "Explorer", "explorer.exe"} {
		got, err := c.callWindowsListWindows(t.Context(), map[string]any{"app": expAlias, "session": "s"})
		if err != nil {
			t.Fatal(err)
		}
		if ids := extractIDs(got); !slices.Equal(ids, []int64{34344644}) {
			t.Fatalf("list_windows(app=%q) = %v, want [34344644]", expAlias, ids)
		}
	}

	// 4. launch_app("calc.exe") rewrites to canonical AUMID and resolves real ApplicationFrameHost (pid 28604, wid 24185676).
	launchCalc, err := c.callWindowsLaunchApp(t.Context(), map[string]any{"name": "calc.exe", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	var calcLaunched struct {
		Structured struct {
			PID     int64 `json:"pid"`
			Windows []struct {
				WindowID int64 `json:"window_id"`
			} `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(launchCalc, &calcLaunched); err != nil {
		t.Fatal(err)
	}
	if calcLaunched.Structured.PID != 28604 || len(calcLaunched.Structured.Windows) != 1 || calcLaunched.Structured.Windows[0].WindowID != 24185676 {
		t.Fatalf("launch_app(calc.exe) resolved = %+v, want pid=28604 wid=24185676 (%s)", calcLaunched.Structured, launchCalc)
	}

	// 5. launch_app("notepad", urls: [...]) uses win32 path and preserves urls.
	launchNP, err := c.callWindowsLaunchApp(t.Context(), map[string]any{"name": "notepad", "urls": []any{`C:\Temp\doc.txt`}, "session": "s"})
	if err != nil || failed(launchNP) {
		t.Fatalf("launch_app(notepad with urls) failed: err=%v res=%s", err, launchNP)
	}
	mu.Lock()
	lastLaunch := launchCalls[len(launchCalls)-1]
	mu.Unlock()
	if lastLaunch["path"] != "notepad.exe" || !hasNonEmptySliceField(lastLaunch, "urls") {
		t.Fatalf("expected notepad launch with urls to use path=notepad.exe and preserve urls, got %+v", lastLaunch)
	}
}

func TestWindowsWinUI3HotkeyLazyMenuExpansionAndXamlIslands(t *testing.T) {
	origInspect := windowsInspectWindow
	t.Cleanup(func() { windowsInspectWindow = origInspect })

	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		if wid == 86379368 {
			return windowsWindowIdentity{
				Exists:            true,
				Visible:           true,
				PID:               pid,
				ClassName:         "MSPaintApp",
				ExeBase:           "mspaint.exe",
				XamlChildWindowID: 86379999,
			}
		}
		return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "Notepad", ExeBase: "Notepad.exe"}
	}

	var mu sync.Mutex
	openMenuID := ""
	var callLog []string

	notepadTree := strings.Join([]string{
		"window_id=167903534 pid=57748 elements=12 snapshot_id=s00000005",
		`- Window "note.txt - Notepad"`,
		`  - [60] TitleBar [value="note.txt - Notepad" actions=[set_value]]`,
		`    - MenuBar "\u7cfb\u7edf"`,
		`      - [1] MenuItem "\u7cfb\u7edf" [actions=[invoke,expand]]`,
		`    - [2] Button "Minimize" [id=Minimize actions=[invoke]]`,
		`  - [6] MenuItem "\u6587\u4ef6" [id=File actions=[invoke,expand]]`,
		`  - [7] MenuItem "\u7f16\u8f91" [id=Edit actions=[invoke,expand]]`,
		`  - [8] MenuItem "\u67e5\u770b" [id=View actions=[invoke,expand]]`,
	}, "\n")

	c := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		mu.Lock()
		defer mu.Unlock()
		switch name {
		case "get_window_state":
			callLog = append(callLog, "get_window_state")
			return map[string]any{
				"content":           []any{map[string]any{"type": "text", "text": notepadTree}},
				"structuredContent": map[string]any{"snapshot_id": "s00000005"},
			}
		case "click":
			tok, _ := args["element_token"].(string)
			callLog = append(callLog, "click:"+tok)
			switch tok {
			case "s00000005:6":
				openMenuID = "File"
			case "s00000005:7":
				openMenuID = "Edit"
			default:
				openMenuID = "Other"
			}
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "press_key":
			k, _ := args["key"].(string)
			callLog = append(callLog, "press_key:"+k)
			openMenuID = ""
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "pressed"}}}
		case "hotkey":
			wid, _ := asFloat64(args["window_id"])
			rawKeys, _ := args["keys"].([]any)
			var ks []string
			for _, k := range rawKeys {
				ks = append(ks, strings.ToLower(fmt.Sprint(k)))
			}
			combo := strings.Join(ks, "+")
			callLog = append(callLog, fmt.Sprintf("hotkey:%d:%s", int64(wid), combo))

			if int64(wid) == 86379368 {
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Pressed " + combo + " on pid 25960 via PostMessage (Win32 target)."}}}
			}
			if int64(wid) == 86379999 && combo == "ctrl+s" {
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Invoked Ctrl+S via UIA AcceleratorKey on XAML Islands."}}}
			}
			if (combo == "ctrl+s" && openMenuID == "File") || (combo == "ctrl+h" && openMenuID == "Edit") {
				openMenuID = ""
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Invoked " + combo + " via UIA AcceleratorKey."}}}
			}
			return map[string]any{
				"isError": true,
				"content": []any{map[string]any{"type": "text", "text": "hotkey on a modern XAML / UWP target could not find a UIA AcceleratorKey matching `" + combo + "`"}},
			}
		default:
			return map[string]any{}
		}
	})

	// Seed baseline snapshot to verify forgetWindow clears it after menu expansion.
	c.snapshots.record(windowRead{Snapshot: "s00000001", PID: 57748, Window: 167903534, Tree: `- [0] Document "Editor"`})

	// 1. Ctrl+S expands id=File first (skipping MenuBar [1]) and succeeds on retry.
	resS, err := c.callWindowsHotkey(t.Context(), map[string]any{"pid": 57748.0, "window_id": 167903534.0, "keys": []any{"ctrl", "s"}, "session": "s"})
	if err != nil || failed(resS) {
		t.Fatalf("Ctrl+S hotkey failed: err=%v res=%s", err, resS)
	}
	if c.snapshots.hasBaseline(57748.0, 167903534.0) {
		t.Fatal("expected snapshot baseline to be cleared after menu-expanded hotkey")
	}
	mu.Lock()
	gotS := slices.Clone(callLog)
	callLog = nil
	mu.Unlock()
	wantS := []string{"hotkey:167903534:ctrl+s", "get_window_state", "click:s00000005:6", "hotkey:167903534:ctrl+s"}
	if !slices.Equal(gotS, wantS) {
		t.Fatalf("Ctrl+S call sequence = %v, want %v", gotS, wantS)
	}

	// 2. Ctrl+H expands id=Edit first and succeeds on retry.
	resH, err := c.callWindowsHotkey(t.Context(), map[string]any{"pid": 57748.0, "window_id": 167903534.0, "keys": []any{"ctrl", "h"}, "session": "s"})
	if err != nil || failed(resH) {
		t.Fatalf("Ctrl+H hotkey failed: err=%v res=%s", err, resH)
	}
	mu.Lock()
	gotH := slices.Clone(callLog)
	callLog = nil
	mu.Unlock()
	wantH := []string{"hotkey:167903534:ctrl+h", "get_window_state", "click:s00000005:7", "hotkey:167903534:ctrl+h"}
	if !slices.Equal(gotH, wantH) {
		t.Fatalf("Ctrl+H call sequence = %v, want %v", gotH, wantH)
	}

	// 3. Unmatched shortcut dismisses opened menu via Escape and returns original error.
	resQ, err := c.callWindowsHotkey(t.Context(), map[string]any{"pid": 57748.0, "window_id": 167903534.0, "keys": []any{"ctrl", "q"}, "session": "s"})
	if err != nil || !failed(resQ) {
		t.Fatalf("expected unmatched Ctrl+Q to fail cleanly, got err=%v res=%s", err, resQ)
	}
	mu.Lock()
	gotQ := slices.Clone(callLog)
	callLog = nil
	mu.Unlock()
	if gotQ[len(gotQ)-1] != "press_key:Escape" {
		t.Fatalf("expected unmatched menu expansion to dismiss popup via Escape, got %v", gotQ)
	}

	// 4. Hybrid Win32 + XAML Islands (Paint) routes PostMessage hotkey to DesktopWindowXamlSource.
	resPaint, err := c.callWindowsHotkey(t.Context(), map[string]any{"pid": 25960.0, "window_id": 86379368.0, "keys": []any{"ctrl", "s"}, "session": "s"})
	if err != nil || failed(resPaint) || !strings.Contains(string(resPaint), "XAML Islands") {
		t.Fatalf("expected Paint Ctrl+S to route through DesktopWindowXamlSource, got err=%v res=%s", err, resPaint)
	}
	if !isWindowsXamlIslandChildClass("Microsoft.UI.Content.DesktopChildSiteBridge", false) ||
		!isWindowsXamlIslandChildClass("DesktopWindowXamlSource", false) ||
		isWindowsXamlIslandChildClass("MSPaintView", false) {
		t.Fatal("unexpected XAML Islands child class classification")
	}
	paintTree := strings.Join([]string{
		"window_id=86379368 pid=25960 elements=63 snapshot_id=s00000014",
		`- Window "img - Paint"`,
		`  - [58] TitleBar [value="img - Paint" actions=[set_value]]`,
		`    - MenuBar "\u7cfb\u7edf"`,
		`      - [59] MenuItem "\u7cfb\u7edf" [actions=[invoke,expand]]`,
		`    - [60] Button "Minimize" [actions=[invoke]]`,
		`  - [0] MenuItem "\u6587\u4ef6" [actions=[invoke,expand]]`,
		`  - [1] MenuItem "\u7f16\u8f91" [actions=[invoke,expand]]`,
		`  - [2] MenuItem "\u67e5\u770b" [actions=[invoke,expand]]`,
	}, "\n")
	paintToks := extractTopMenuTokensForHotkey("s00000014", paintTree, []any{"ctrl", "s"})
	if slices.Contains(paintToks, "s00000014:59") || len(paintToks) == 0 || paintToks[0] != "s00000014:0" {
		t.Fatalf("Paint TitleBar system menu [59] must be skipped; got tokens=%v", paintToks)
	}
	winPlaybook := buildUIPlaybook("windows", true, true)
	if !strings.Contains(winPlaybook, "await ui.app(name)") || !strings.Contains(winPlaybook, "never launch GUI apps via PowerShell/cmd") {
		t.Fatalf("Windows playbook missing canonical ui.app guidance: %s", winPlaybook)
	}
}

func TestWindowsTransientPopupExclusionAndCommonFileDialogCommit(t *testing.T) {
	origInspect := windowsInspectWindow
	origPostOK := windowsPostDialogOK
	origSettle := windowsDialogSettleDelay
	windowsDialogSettleDelay = 5 * time.Millisecond
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsPostDialogOK = origPostOK
		windowsDialogSettleDelay = origSettle
	})

	var mu sync.Mutex
	dialogVisible := true
	postOKCalls := 0

	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		mu.Lock()
		defer mu.Unlock()
		switch wid {
		case 15667242:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "Microsoft.UI.Content.PopupWindowSiteBridge"}
		case 111477510:
			return windowsWindowIdentity{Exists: dialogVisible, Visible: dialogVisible, PID: pid, ClassName: "#32770"}
		default:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "Notepad"}
		}
	}
	windowsPostDialogOK = func(pid, wid int64) bool {
		if pid != 15544 {
			return false
		}
		mu.Lock()
		defer mu.Unlock()
		if wid == 111477510 {
			postOKCalls++
			dialogVisible = false
			return true
		}
		return false
	}

	saveAsRawTree := strings.Join([]string{
		"window_id=111477510 pid=15544 elements=80 snapshot_id=s0000000d",
		`- Window "\u53e6\u5b58\u4e3a"`,
		`  - [37] ListItem "Codex" [value="Codex" id=0 actions=[invoke,select,set_value]]`,
		`    - [38] Edit "\u540d\u79f0" [value="Codex" id=System.ItemNameDisplay actions=[set_value]]`,
		`  - [52] Text "\u6587\u4ef6\u540d:" [id=SaveDialogLabel actions=[set_value]]`,
		`  - [53] ComboBox "\u6587\u4ef6\u540d:" [value="Untitled.txt" id=FileNameControlHost actions=[expand,set_value]]`,
		`    - [54] Edit "\u6587\u4ef6\u540d:" [value="Untitled.txt" id=1001 actions=[set_value]]`,
		`  - [66] Button "\u4fdd\u5b58(S)" [id=1 actions=[invoke]]`,
		`  - [67] Button "\u53d6\u6d88" [id=2 actions=[invoke]]`,
	}, "\n")

	// 1. Normalization only touches #32770 file dialogs, not ordinary Explorer folder views.
	explorerTree := "- Window \"Folder\"\n  - [10] Edit \"draft\" [value=\"draft\" actions=[set_value]]\n  - [11] Edit \"Name\" [id=System.ItemNameDisplay actions=[set_value]]"
	if _, changed := normalizeWindowsWindowStateText(explorerTree); changed {
		t.Fatal("Explorer non-dialog tree must not be altered by #32770 dialog normalizer")
	}
	spoofID, spoofInv, spoofExp, spoofDis := parseRowBracketMeta(`- [9] Button "a [b]" [value="x id=1 disabled \\" id=2 actions=[invoke]]`)
	if spoofID != "2" || !spoofInv || spoofExp || spoofDis {
		t.Fatalf("parseRowBracketMeta mishandled quoted attributes: id=%q inv=%v exp=%v dis=%v", spoofID, spoofInv, spoofExp, spoofDis)
	}
	normDialog, changed := normalizeWindowsWindowStateText(saveAsRawTree)
	if !changed || !strings.Contains(normDialog, "[38] Text ") || !strings.Contains(normDialog, "id=1 actions=[invoke] default]") {
		t.Fatalf("unexpected normalized #32770 tree:\n%s", normDialog)
	}

	var lastSetValueToken string
	c := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "list_windows":
			mu.Lock()
			vis := dialogVisible
			mu.Unlock()
			wins := []map[string]any{
				{"window_id": 35587056, "pid": 15544, "app_name": "Notepad.exe", "title": "note.txt", "is_on_screen": true, "bounds": map[string]any{"width": 900, "height": 600}},
				{"window_id": 15667242, "pid": 15544, "app_name": "Notepad.exe", "title": "\u5f39\u51fa\u7a97\u53e3", "is_on_screen": true, "bounds": map[string]any{"width": 500, "height": 900}},
			}
			if vis {
				wins = append(wins, map[string]any{"window_id": 111477510, "pid": 15544, "app_name": "Notepad.exe", "title": "\u53e6\u5b58\u4e3a", "is_on_screen": true, "bounds": map[string]any{"width": 800, "height": 600}})
			}
			return map[string]any{"content": []any{}, "structuredContent": map[string]any{"windows": wins}}
		case "get_window_state":
			wid, _ := asFloat64(args["window_id"])
			mu.Lock()
			vis := dialogVisible
			mu.Unlock()
			if int64(wid) == 111477510 && !vis {
				return map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "window closed"}}}
			}
			return map[string]any{
				"content": []any{map[string]any{"type": "text", "text": saveAsRawTree}},
				"structuredContent": map[string]any{
					"snapshot_id":   "s0000000d",
					"pid":           15544,
					"window_id":     111477510,
					"tree_markdown": saveAsRawTree,
				},
			}
		case "set_value":
			lastSetValueToken, _ = args["element_token"].(string)
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "set"}}}
		case "click":
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		default:
			return map[string]any{}
		}
	})

	// 2. detectNewOwnedWindows ignores PopupWindowSiteBridge (15667242) and formats 111477510 without scientific notation.
	c.recordWindowsList(15544, []listedWindow{{WindowID: 35587056, PID: 15544, Title: "note.txt", IsOnScreen: true}})
	notes, dialogIDs, _ := c.detectNewOwnedWindows(t.Context(), "windows", 15544.0, 35587056.0, "s", panelProbeResult{})
	if len(notes) != 1 || !strings.Contains(string(notes[0]), "window_id=111477510") || strings.Contains(string(notes[0]), "e+08") {
		t.Fatalf("expected integer NEW_OWNED_WINDOW window_id=111477510 (no PopupWindowSiteBridge), got %s", notes)
	}
	if !slices.Equal(dialogIDs, []uint32{111477510}) {
		t.Fatalf("dialogIDs = %v, want [111477510]", dialogIDs)
	}

	// 3. Observe #32770 dialog, set_value on ComboBox [53] redirects to Edit [54] (id=1001), click [66] commits IDOK and marks window_closed without COMPUTER_VIEW_UNAVAILABLE.
	_, err := c.client.request(t.Context(), "tools/call", map[string]any{"name": "get_window_state", "arguments": map[string]any{"pid": 15544.0, "window_id": 111477510.0}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.callWindowsSetValue(t.Context(), map[string]any{"pid": 15544.0, "window_id": 111477510.0, "element_token": "s0000000d:53", "value": `C:\Temp\out.txt`, "session": "s"}); err != nil {
		t.Fatal(err)
	}
	if lastSetValueToken != "s0000000d:54" {
		t.Fatalf("FileNameControlHost set_value token = %q, want s0000000d:54 (Edit id=1001)", lastSetValueToken)
	}

	clickRes, err := c.callWindowsClick(t.Context(), map[string]any{"pid": 15544.0, "window_id": 111477510.0, "element_token": "s0000000d:66", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	postClick, _, _ := c.withWindowState(t.Context(), "click", map[string]any{"pid": 15544.0, "window_id": 111477510.0, "session": "s"}, clickRes, "")
	if strings.Contains(string(postClick), "COMPUTER_VIEW_UNAVAILABLE") || !strings.Contains(string(postClick), `"window_closed":true`) {
		t.Fatalf("expected closed #32770 dialog to set _meta.window_closed=true without COMPUTER_VIEW_UNAVAILABLE, got %s", postClick)
	}
	mu.Lock()
	gotPostOK := postOKCalls
	mu.Unlock()
	if gotPostOK != 1 {
		t.Fatalf("windowsPostDialogOK calls = %d, want 1", gotPostOK)
	}
}

func TestWindowsUIExecLocalizedCanonicalAppsAndSaveSheetEndToEnd(t *testing.T) {
	origInspect := windowsInspectWindow
	origPostOK := windowsPostDialogOK
	origSettle := windowsDialogSettleDelay
	windowsDialogSettleDelay = 5 * time.Millisecond
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsPostDialogOK = origPostOK
		windowsDialogSettleDelay = origSettle
	})

	var mu sync.Mutex
	saveDialogOpen := false
	savedFileValue := ""
	fileMenuOpen := false

	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		mu.Lock()
		defer mu.Unlock()
		switch wid {
		case 24185676:
			return windowsWindowIdentity{
				Exists: true, Visible: true, PID: 28604, ClassName: "ApplicationFrameWindow",
				ExeBase: "ApplicationFrameHost.exe", HostedPID: 55072, HostedExeBase: "CalculatorApp.exe",
				HostedAUMID: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
			}
		case 14355550:
			return windowsWindowIdentity{
				Exists: true, Visible: true, PID: 28604, ClassName: "ApplicationFrameWindow",
				ExeBase: "ApplicationFrameHost.exe", HostedPID: 33784, HostedExeBase: "SystemSettings.exe",
				HostedAUMID: "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
			}
		case 34344644:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 3656, ClassName: "CabinetWClass", ExeBase: "explorer.exe"}
		case 65884:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 3656, ClassName: "Shell_TrayWnd", ExeBase: "explorer.exe"}
		case 65972:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 3656, ClassName: "Progman", ExeBase: "explorer.exe"}
		case 65999:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 3656, ClassName: "WorkerW", ExeBase: "explorer.exe"}
		case 999001:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 77777, ClassName: "Cua.AgentCursorOverlayWindow", ExeBase: "cua-driver.exe"}
		case 111477510:
			return windowsWindowIdentity{Exists: saveDialogOpen, Visible: saveDialogOpen, PID: 15544, ClassName: "#32770", ExeBase: "Notepad.exe"}
		default:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "Notepad", ExeBase: "Notepad.exe"}
		}
	}
	windowsPostDialogOK = func(pid, wid int64) bool {
		if pid != 15544 {
			return false
		}
		mu.Lock()
		defer mu.Unlock()
		if wid == 111477510 {
			saveDialogOpen = false
			return true
		}
		return false
	}

	var snapSeq atomic.Uint64
	nextSnap := func() string {
		return fmt.Sprintf("s%08x", snapSeq.Add(1))
	}

	mockSession := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		mu.Lock()
		defer mu.Unlock()
		switch name {
		case "list_windows":
			appArg, _ := args["app"].(string)
			pidArg, hasPID := asFloat64(args["pid"])
			wins := []map[string]any{
				{"window_id": 24185676, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "\u8ba1\u7b97\u5668", "is_on_screen": true, "z_index": 2, "bounds": map[string]any{"width": 800, "height": 600}},
				{"window_id": 14355550, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "\u8bbe\u7f6e", "is_on_screen": true, "z_index": 3, "bounds": map[string]any{"width": 1200, "height": 900}},
				{"window_id": 34344644, "pid": 3656, "app_name": "explorer.exe", "title": "work - \u6587\u4ef6\u8d44\u6e90\u7ba1\u7406\u5668", "is_on_screen": true, "z_index": 4, "bounds": map[string]any{"width": 1000, "height": 700}},
				{"window_id": 65884, "pid": 3656, "app_name": "explorer.exe", "title": "Taskbar", "is_on_screen": true, "z_index": 8, "bounds": map[string]any{"width": 2560, "height": 48}},
				{"window_id": 65972, "pid": 3656, "app_name": "explorer.exe", "title": "Program Manager", "is_on_screen": true, "z_index": 0, "bounds": map[string]any{"width": 2560, "height": 1600}},
				{"window_id": 65999, "pid": 3656, "app_name": "explorer.exe", "title": "Desktop", "is_on_screen": true, "z_index": 0, "bounds": map[string]any{"width": 2560, "height": 1600}},
				{"window_id": 999001, "pid": 77777, "app_name": "cua-driver.exe", "title": "Cua.AgentCursorOverlay.default", "is_on_screen": true, "z_index": 99, "bounds": map[string]any{"width": 64, "height": 64}},
				{"window_id": 35587056, "pid": 15544, "app_name": "Notepad.exe", "title": "*Untitled - Notepad", "is_on_screen": true, "z_index": 5, "bounds": map[string]any{"width": 900, "height": 650}},
			}
			if saveDialogOpen {
				wins = append([]map[string]any{
					{"window_id": 111477510, "pid": 15544, "app_name": "Notepad.exe", "title": "\u53e6\u5b58\u4e3a", "is_on_screen": true, "z_index": 6, "bounds": map[string]any{"width": 780, "height": 560}},
				}, wins...)
			}
			var filtered []map[string]any
			for _, w := range wins {
				if hasPID && pidArg > 0 && int64(pidArg) != int64(w["pid"].(int)) {
					continue
				}
				if appArg != "" && !strings.Contains(strings.ToLower(w["app_name"].(string)), strings.ToLower(appArg)) {
					continue
				}
				filtered = append(filtered, w)
			}
			return map[string]any{
				"content":           []any{map[string]any{"type": "text", "text": "ok"}},
				"structuredContent": map[string]any{"windows": filtered},
			}
		case "get_window_state":
			wid, _ := asFloat64(args["window_id"])
			sid := nextSnap()
			switch int64(wid) {
			case 24185676:
				t := fmt.Sprintf("window_id=24185676 pid=28604 elements=2 snapshot_id=%s\n- Window \"\u8ba1\u7b97\u5668\"\n  - [0] Text \"\u663e\u793a\u4e3a 5,192\" [id=CalculatorResults actions=[invoke]]", sid)
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": t}}, "structuredContent": map[string]any{"snapshot_id": sid, "pid": args["pid"], "window_id": wid, "tree_markdown": t}}
			case 14355550:
				t := fmt.Sprintf("window_id=14355550 pid=28604 elements=2 snapshot_id=%s\n- Window \"\u8bbe\u7f6e\"\n  - [0] Text \"26300.8091\" [id=SystemSettings_PCSystem_OSBuildString_ValueTextBlock actions=[text]]", sid)
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": t}}, "structuredContent": map[string]any{"snapshot_id": sid, "pid": args["pid"], "window_id": wid, "tree_markdown": t}}
			case 34344644:
				t := fmt.Sprintf("window_id=34344644 pid=3656 elements=2 snapshot_id=%s\n- Window \"work - \u6587\u4ef6\u8d44\u6e90\u7ba1\u7406\u5668\"\n  - [0] ListItem \"Inbox\" [actions=[invoke,select]]", sid)
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": t}}, "structuredContent": map[string]any{"snapshot_id": sid, "pid": args["pid"], "window_id": wid, "tree_markdown": t}}
			case 35587056:
				t := fmt.Sprintf("window_id=35587056 pid=15544 elements=3 snapshot_id=%s\n- Window \"*Untitled - Notepad\"\n  - [0] Document \"Editor\" [value=\"Hello\" actions=[set_value,text]]\n  - [5] MenuItem \"\u6587\u4ef6\" [id=File actions=[invoke,expand]]", sid)
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": t}}, "structuredContent": map[string]any{"snapshot_id": sid, "pid": args["pid"], "window_id": wid, "tree_markdown": t}}
			case 111477510:
				if !saveDialogOpen {
					return map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "closed"}}}
				}
				val := savedFileValue
				if val == "" {
					val = "Untitled.txt"
				}
				escapedVal, _ := json.Marshal(val)
				t := strings.Join([]string{
					fmt.Sprintf("window_id=111477510 pid=15544 elements=6 snapshot_id=%s", sid),
					`- Window "\u53e6\u5b58\u4e3a"`,
					`  - [38] Edit "\u540d\u79f0" [value="Codex" id=System.ItemNameDisplay actions=[set_value]]`,
					`  - [52] Text "\u6587\u4ef6\u540d:" [id=SaveDialogLabel actions=[set_value]]`,
					fmt.Sprintf(`  - [53] ComboBox "\u6587\u4ef6\u540d:" [value=%s id=FileNameControlHost actions=[expand,set_value]]`, escapedVal),
					fmt.Sprintf(`    - [54] Edit "\u6587\u4ef6\u540d:" [value=%s id=1001 actions=[set_value]]`, escapedVal),
					`  - [66] Button "\u4fdd\u5b58(S)" [id=1 actions=[invoke]]`,
					`  - [67] Button "\u53d6\u6d88" [id=2 actions=[invoke]]`,
				}, "\n")
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": t}}, "structuredContent": map[string]any{"snapshot_id": sid, "pid": args["pid"], "window_id": wid, "tree_markdown": t}}
			}
		case "click":
			tok, _ := args["element_token"].(string)
			if strings.HasSuffix(tok, ":5") {
				fileMenuOpen = true
			}
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "hotkey":
			hkPID, _ := asFloat64(args["pid"])
			if int64(hkPID) != 15544 {
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Invoked hotkey"}}}
			}
			if !fileMenuOpen {
				return map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "hotkey on a modern XAML / UWP target could not find a UIA AcceleratorKey matching `ctrl+s`"}}}
			}
			fileMenuOpen = false
			saveDialogOpen = true
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Invoked ctrl+s"}}}
		case "set_value":
			tok, _ := args["element_token"].(string)
			if !strings.HasSuffix(tok, ":54") {
				return map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "wrote wrong field: " + tok}}}
			}
			savedFileValue, _ = args["value"].(string)
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "set"}}}
		}
		return map[string]any{"content": []any{map[string]any{"type": "text", "text": "ok"}}}
	})
	mockSession.permitted = true
	mockSession.permittedAt = time.Now()
	mockSession.started = true

	f := newUIRuntimeDriverFixture(t, false, "computer", []string{"list_windows", "get_window_state", "launch_app", "click", "hotkey", "set_value", "press_key"}, func(ctx context.Context, name string, raw json.RawMessage) (json.RawMessage, error) {
		var args map[string]any
		_ = json.Unmarshal(raw, &args)
		if args == nil {
			args = map[string]any{}
		}
		args["session"] = mockSession.label
		if mockSession.snapshots != nil {
			mockSession.snapshots.remap(args)
		}
		res, err := mockSession.dispatchWindowsDriverCall(ctx, name, args)
		if err != nil {
			return nil, err
		}
		if mockSession.snapshots != nil && inputTools[name] {
			mockSession.snapshots.sent(name)
		}
		if name == "list_windows" || name == "launch_app" {
			mockSession.recordWindowsKnown(name, args, res)
		}
		if name == "get_window_state" && !failed(res) {
			res = mockSession.normalizeWindowsWindowState(args["pid"], args["window_id"], res)
		}
		if inputTools[name] && !failed(res) {
			var dialogIDs []uint32
			res, dialogIDs, _ = mockSession.withWindowState(ctx, name, args, res, "")
			if len(dialogIDs) > 0 {
				res = withModalWindowIDs(res, dialogIDs)
			}
		}
		return res, nil
	})
	clearRev, revErr := f.set.RegisterToolReviewer(nil)
	if revErr != nil {
		t.Fatal(revErr)
	}
	defer clearRev()

	script := `
const allListed = await ui.computer.list_windows({});
const allWids = (allListed?.structuredContent?.windows ?? allListed?.windows ?? []).map(w => w.window_id);
const noShellOrOverlay = !allWids.includes(65884) && !allWids.includes(65972) && !allWids.includes(65999) && !allWids.includes(999001);
const calc = await ui.app('Calculator');
let cv = await calc.observe();
cv = await cv.hotkey(['ctrl', 'c']);
const calcNoSiblingModal = !(Array.isArray(cv._meta?.modal_window_ids) && cv._meta.modal_window_ids.length > 0) && !cv.text.includes('NEW_OWNED_WINDOW');
const exp = await ui.app('File Explorer');
let ev = await exp.observe();
ev = await ev.hotkey(['ctrl', 'n']);
const expNoShellModal = !(Array.isArray(ev._meta?.modal_window_ids) && ev._meta.modal_window_ids.length > 0) && !ev.text.includes('NEW_OWNED_WINDOW');
const set = await ui.app('Settings');
const sv = await set.observe();
const np = await ui.app('Notepad');
let nv = await np.observe();
nv = await nv.hotkey(['ctrl', 's']);
`
	if runtime.GOOS == "windows" {
		script += `
const saveRes = await np.saveSheet('C:\\Users\\lx\\AppData\\Local\\Temp\\w9-out.txt');
return {
  noShellOrOverlay,
  calcNoSiblingModal,
  expNoShellModal,
  calcOk: cv.text.includes('5,192'),
  expOk: ev.text.includes('Inbox'),
  setOk: sv.text.includes('26300.8091'),
  modalDetected: Array.isArray(nv._meta?.modal_window_ids) && nv._meta.modal_window_ids.includes(111477510),
  saved: saveRes.saved,
  pending: saveRes.pending_dialog,
};
`
	} else {
		script += `
return {
  noShellOrOverlay,
  calcNoSiblingModal,
  expNoShellModal,
  calcOk: cv.text.includes('5,192'),
  expOk: ev.text.includes('Inbox'),
  setOk: sv.text.includes('26300.8091'),
  modalDetected: Array.isArray(nv._meta?.modal_window_ids) && nv._meta.modal_window_ids.includes(111477510),
  saved: true,
  pending: false,
};
`
	}
	out := f.execute(t, script)
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Value map[string]any `json:"value"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil || parsed.IsError {
		t.Fatalf("unexpected Windows end-to-end ui_exec error: err=%v out=%s", err, out)
	}
	val := parsed.Structured.Value
	if val["noShellOrOverlay"] != true || val["calcNoSiblingModal"] != true || val["expNoShellModal"] != true || val["calcOk"] != true || val["expOk"] != true || val["setOk"] != true || val["modalDetected"] != true || val["saved"] != true || val["pending"] != false {
		t.Fatalf("unexpected Windows end-to-end ui_exec value: %#v (raw=%s)", val, out)
	}
	mu.Lock()
	gotSavedPath := savedFileValue
	mu.Unlock()
	if runtime.GOOS == "windows" && gotSavedPath != `C:\Users\lx\AppData\Local\Temp\w9-out.txt` {
		t.Fatalf("savedFileValue = %q, want C:\\Users\\lx\\AppData\\Local\\Temp\\w9-out.txt", gotSavedPath)
	}
}

func TestWindowsActionJournalFencingAndBoundedEscapeOnCancel(t *testing.T) {
	origInspect := windowsInspectWindow
	t.Cleanup(func() { windowsInspectWindow = origInspect })
	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		if wid == 86379368 {
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "MSPaintApp", ExeBase: "mspaint.exe", XamlChildWindowID: 86379999}
		}
		if wid == 111477510 {
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "#32770", ExeBase: "Notepad.exe"}
		}
		return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "Notepad", ExeBase: "Notepad.exe"}
	}

	tree := strings.Join([]string{
		"window_id=167903534 pid=57748 elements=4 snapshot_id=s00000001",
		`- Window "note.txt - Notepad"`,
		`  - [6] MenuItem "\u6587\u4ef6" [id=File actions=[invoke,expand]]`,
	}, "\n")

	// Case A: In-flight retry hotkey error wrapping errOutcomeUnknown propagates errOutcomeUnknown.
	cUnknown := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "get_window_state":
			return map[string]any{
				"content":           []any{map[string]any{"type": "text", "text": tree}},
				"structuredContent": map[string]any{"snapshot_id": "s00000001", "pid": 57748, "window_id": 167903534, "tree_markdown": tree},
			}
		case "click":
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "hotkey":
			// First hotkey returns missing AcceleratorKey; retry hotkey returns nil -> empty result -> errOutcomeUnknown in mcpClient!
			if args["target"] != nil {
				return map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "hotkey on a modern XAML / UWP target could not find a UIA AcceleratorKey"}}}
			}
			return nil
		default:
			return map[string]any{}
		}
	})
	_, errUnknown := cUnknown.callWindowsHotkey(t.Context(), map[string]any{
		"pid": 57748.0, "window_id": 167903534.0, "keys": []any{"ctrl", "s"},
		"target": map[string]any{"pid": 57748.0, "window_id": 167903534.0}, "session": "s",
	})
	if !errors.Is(errUnknown, errOutcomeUnknown) {
		t.Fatalf("expected errOutcomeUnknown on dropped retry hotkey, got %v", errUnknown)
	}

	// Case B: ctx expires synchronously via setObserve right after click completes -> sends Escape under bounded WithoutCancel context and returns context.Canceled.
	ctxCancel, cancel := context.WithCancel(t.Context())
	var escapeSent atomic.Bool
	cCancel := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "get_window_state":
			return map[string]any{
				"content":           []any{map[string]any{"type": "text", "text": tree}},
				"structuredContent": map[string]any{"snapshot_id": "s00000001", "pid": 57748, "window_id": 167903534, "tree_markdown": tree},
			}
		case "click":
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "press_key":
			if k, _ := args["key"].(string); k == "Escape" {
				escapeSent.Store(true)
			}
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "escaped"}}}
		case "hotkey":
			return map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "hotkey on a modern XAML / UWP target could not find a UIA AcceleratorKey"}}}
		default:
			return map[string]any{}
		}
	})
	cCancel.client.setObserve(func(params any, result json.RawMessage) {
		cCancel.snapshots.observe(params, result)
		if pMap, ok := params.(map[string]any); ok && pMap["name"] == "click" {
			cancel()
		}
	})
	_, errCanceled := cCancel.callWindowsHotkey(ctxCancel, map[string]any{
		"pid": 57748.0, "window_id": 167903534.0, "keys": []any{"ctrl", "s"}, "session": "s",
	})
	if !errors.Is(errCanceled, context.Canceled) || errors.Is(errCanceled, errOutcomeUnknown) {
		t.Fatalf("expected context.Canceled (without errOutcomeUnknown) when ctx expired between calls, got %v", errCanceled)
	}
	if !escapeSent.Load() {
		t.Fatal("expected bounded Escape dismissal after click when ctx expired before retry hotkey")
	}

	// Case C: XAML Islands child hotkey dropping in flight propagates errOutcomeUnknown.
	cXamlDrop := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		wid, _ := asFloat64(args["window_id"])
		if int64(wid) == 86379368 {
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Pressed ctrl+s via PostMessage (Win32 target)."}}}
		}
		return nil
	})
	_, errXaml := cXamlDrop.callWindowsHotkey(t.Context(), map[string]any{
		"pid": 25960.0, "window_id": 86379368.0, "keys": []any{"ctrl", "s"}, "session": "s",
	})
	if !errors.Is(errXaml, errOutcomeUnknown) {
		t.Fatalf("expected errOutcomeUnknown from XAML Islands hotkey drop, got %v", errXaml)
	}

	// Case D: callWindowsClick fallback Enter press_key dropping in flight propagates errOutcomeUnknown.
	origPostOK := windowsPostDialogOK
	origSettle := windowsDialogSettleDelay
	windowsDialogSettleDelay = time.Millisecond
	windowsPostDialogOK = func(pid, wid int64) bool { return false }
	t.Cleanup(func() {
		windowsPostDialogOK = origPostOK
		windowsDialogSettleDelay = origSettle
	})
	dlgTree := strings.Join([]string{
		"window_id=111477510 pid=15544 elements=4 snapshot_id=s00000009",
		`- Window "Save As"`,
		`  - [53] ComboBox "File name:" [value="a.txt" id=FileNameControlHost actions=[expand,set_value]]`,
		`    - [54] Edit "File name:" [value="a.txt" id=1001 actions=[set_value]]`,
		`  - [66] Button "Save" [id=1 actions=[invoke]]`,
	}, "\n")
	cClickDrop := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "list_windows":
			return map[string]any{"structuredContent": map[string]any{"windows": []any{}}}
		case "click":
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "press_key":
			return nil
		default:
			return map[string]any{}
		}
	})
	cClickDrop.snapshots.record(windowRead{Snapshot: "s00000009", PID: 15544, Window: 111477510, Tree: dlgTree})
	_, errClickDrop := cClickDrop.callWindowsClick(t.Context(), map[string]any{
		"pid": 15544.0, "window_id": 111477510.0, "element_token": "s00000009:66", "session": "s",
	})
	if !errors.Is(errClickDrop, errOutcomeUnknown) {
		t.Fatalf("expected errOutcomeUnknown from dialog fallback Enter drop, got %v", errClickDrop)
	}
}

func TestWindowsDialogOKFailsClosedOnZeroPIDAndUnseededModal(t *testing.T) {
	origInspect := windowsInspectWindow
	origPostOK := windowsPostDialogOK
	origSettle := windowsDialogSettleDelay
	windowsDialogSettleDelay = time.Millisecond
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsPostDialogOK = origPostOK
		windowsDialogSettleDelay = origSettle
	})

	var postOKCalls atomic.Int32
	var enterCalls atomic.Int32
	confirmOverwriteOpen := false

	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		switch wid {
		case 111477510:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 15544, ClassName: "#32770", ExeBase: "Notepad.exe"}
		case 222999888:
			return windowsWindowIdentity{Exists: confirmOverwriteOpen, Visible: confirmOverwriteOpen, PID: 15544, ClassName: "#32770", OwnerWindowID: 111477510, ExeBase: "Notepad.exe"}
		case 86379368:
			// Simulate mismatched PID on XAML Islands host!
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 99999, ClassName: "MSPaintApp", ExeBase: "mspaint.exe", XamlChildWindowID: 86379999}
		default:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid}
		}
	}
	windowsPostDialogOK = func(pid, wid int64) bool {
		postOKCalls.Add(1)
		return true
	}

	dlgTree := strings.Join([]string{
		"window_id=111477510 pid=15544 elements=4 snapshot_id=s0000000a",
		`- Window "Save As"`,
		`  - [53] ComboBox "File name:" [value="exists.txt" id=FileNameControlHost actions=[expand,set_value]]`,
		`    - [54] Edit "File name:" [value="exists.txt" id=1001 actions=[set_value]]`,
		`  - [66] Button "Save" [id=1 actions=[invoke]]`,
	}, "\n")

	c := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "list_windows":
			wins := []map[string]any{
				{"window_id": 111477510, "pid": 15544, "app_name": "Notepad.exe", "title": "Save As", "is_on_screen": true},
			}
			if confirmOverwriteOpen {
				wins = append(wins, map[string]any{"window_id": 222999888, "pid": 15544, "app_name": "Notepad.exe", "title": "Confirm Save As", "is_on_screen": true})
			}
			return map[string]any{"structuredContent": map[string]any{"windows": wins}}
		case "click":
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "press_key":
			enterCalls.Add(1)
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "pressed"}}}
		case "hotkey":
			wid, _ := asFloat64(args["window_id"])
			if int64(wid) == 86379999 {
				t.Error("must not route hotkey to XamlChildWindowID when window PID mismatches caller PID")
			}
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Pressed ctrl+s via PostMessage (Win32 target)."}}}
		default:
			return map[string]any{}
		}
	})
	c.snapshots.record(windowRead{Snapshot: "s0000000a", PID: 15544, Window: 111477510, Tree: dlgTree})

	// 1. pid == 0 must fail closed and never post IDOK or Enter.
	if windowsPostDialogOKOS(0, 111477510) {
		t.Fatal("windowsPostDialogOKOS must reject pid <= 0")
	}
	if _, err := c.callWindowsClick(t.Context(), map[string]any{"pid": 0.0, "window_id": 111477510.0, "element_token": "s0000000a:66", "session": "s"}); err != nil {
		t.Fatal(err)
	}
	if postOKCalls.Load() != 0 || enterCalls.Load() != 0 {
		t.Fatalf("expected 0 postOK/enter calls when pid=0, got postOK=%d enter=%d", postOKCalls.Load(), enterCalls.Load())
	}

	// 2. Unseeded winKnown (direct ui.window(pid, wid) without prior list_windows): child Confirm Save As (OwnerWindowID == 111477510) must suppress IDOK/Enter!
	confirmOverwriteOpen = true
	if _, err := c.callWindowsClick(t.Context(), map[string]any{"pid": 15544.0, "window_id": 111477510.0, "element_token": "s0000000a:66", "session": "s"}); err != nil {
		t.Fatal(err)
	}
	if postOKCalls.Load() != 0 || enterCalls.Load() != 0 {
		t.Fatalf("unseeded winKnown must still preserve child Confirm Save As modal: postOK=%d enter=%d", postOKCalls.Load(), enterCalls.Load())
	}

	// 3. Mismatched XAML host PID must not forward hotkey to XamlChildWindowID.
	if _, err := c.callWindowsHotkey(t.Context(), map[string]any{"pid": 25960.0, "window_id": 86379368.0, "keys": []any{"ctrl", "s"}, "session": "s"}); err != nil {
		t.Fatal(err)
	}
}

func TestWindowsLaunchAppSharedFrameHostDeltaDialogAndSystemPaths(t *testing.T) {
	origInspect := windowsInspectWindow
	origSysDir := windowsSystemDirectory
	origPollDelay := windowsLaunchPollDelay
	origPollMax := windowsLaunchPollMax
	windowsLaunchPollDelay = 5 * time.Millisecond
	windowsLaunchPollMax = 50 * time.Millisecond
	windowsSystemDirectory = func() string { return `D:\WinSys` }
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsSystemDirectory = origSysDir
		windowsLaunchPollDelay = origPollDelay
		windowsLaunchPollMax = origPollMax
	})

	// 1. SystemWindowsDirectory resolution & custom calc.exe preservation.
	expSpec := resolveCanonicalWindowsAppSpec("File Explorer")
	if got := expSpec.resolveWin32Path(); got != `D:\WinSys\explorer.exe` {
		t.Fatalf("Explorer resolveWin32Path = %q, want D:\\WinSys\\explorer.exe", got)
	}
	calcSpec := resolveCanonicalWindowsAppSpec("calc.exe")
	sysCalcAttempts := buildWindowsLaunchAttempts(map[string]any{"path": `D:\WinSys\System32\calc.exe`}, calcSpec)
	if sysCalcAttempts[0]["aumid"] != "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App" {
		t.Fatalf("system calc.exe should rewrite to AUMID, got %+v", sysCalcAttempts)
	}
	customCalcAttempts := buildWindowsLaunchAttempts(map[string]any{"path": `E:\CustomTools\calc.exe`}, calcSpec)
	if customCalcAttempts[0]["path"] != `E:\CustomTools\calc.exe` || customCalcAttempts[0]["aumid"] != nil {
		t.Fatalf("custom third-party calc.exe path must not be rewritten, got %+v", customCalcAttempts)
	}

	// 2. Launching Calculator while Settings is already open in ApplicationFrameHost (pid 28604),
	//    plus _legacy_windows filtering.
	calcSpawned := false
	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		switch wid {
		case 14355550:
			return windowsWindowIdentity{
				Exists: true, Visible: true, PID: 28604, ClassName: "ApplicationFrameWindow",
				ExeBase: "ApplicationFrameHost.exe", HostedPID: 33784, HostedExeBase: "SystemSettings.exe",
				HostedAUMID: "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
			}
		case 24185676:
			return windowsWindowIdentity{
				Exists: true, Visible: true, PID: 28604, ClassName: "ApplicationFrameWindow",
				ExeBase: "ApplicationFrameHost.exe", HostedPID: 55072, HostedExeBase: "CalculatorApp.exe",
				HostedAUMID: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
			}
		default:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid}
		}
	}

	c := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "list_windows":
			wins := []map[string]any{
				{"window_id": 14355550, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "\u8bbe\u7f6e", "is_on_screen": true},
			}
			if calcSpawned {
				wins = append(wins, map[string]any{"window_id": 24185676, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "\u8ba1\u7b97\u5668", "is_on_screen": true})
			}
			return map[string]any{
				"content": []any{map[string]any{"type": "text", "text": "listed"}},
				"structuredContent": map[string]any{
					"windows":         wins,
					"_legacy_windows": wins,
				},
			}
		case "launch_app":
			calcSpawned = true
			// Simulate cua-driver returning pre-existing Settings (14355550) in ApplicationFrameHost's initial window slice!
			return map[string]any{
				"content": []any{map[string]any{"type": "text", "text": "launched"}},
				"structuredContent": map[string]any{
					"pid": 28604, "running": true,
					"windows": []any{
						map[string]any{"window_id": 14355550, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "\u8bbe\u7f6e", "is_on_screen": true},
					},
					"_legacy_windows": []any{
						map[string]any{"window_id": 14355550, "pid": 28604},
					},
				},
			}
		default:
			return map[string]any{}
		}
	})

	launchRes, err := c.callWindowsLaunchApp(t.Context(), map[string]any{"name": "Calculator", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	var parsedLaunch struct {
		Structured struct {
			PID           int64            `json:"pid"`
			Windows       []map[string]any `json:"windows"`
			LegacyWindows []map[string]any `json:"_legacy_windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(launchRes, &parsedLaunch); err != nil {
		t.Fatal(err)
	}
	if len(parsedLaunch.Structured.Windows) != 1 || int64(parsedLaunch.Structured.Windows[0]["window_id"].(float64)) != 24185676 {
		t.Fatalf("launch_app(Calculator) with pre-existing Settings resolved wrong window: %+v", parsedLaunch.Structured)
	}
	if len(parsedLaunch.Structured.LegacyWindows) != 0 {
		t.Fatalf("stale Settings _legacy_windows entry leaked: %+v", parsedLaunch.Structured.LegacyWindows)
	}

	// Also check list_windows(app="Calculator") syncs _legacy_windows to [24185676].
	listRes, err := c.callWindowsListWindows(t.Context(), map[string]any{"app": "Calculator", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(listRes, &parsedLaunch); err != nil {
		t.Fatal(err)
	}
	if len(parsedLaunch.Structured.LegacyWindows) != 1 || int64(parsedLaunch.Structured.LegacyWindows[0]["window_id"].(float64)) != 24185676 {
		t.Fatalf("_legacy_windows was not filtered in list_windows: %+v", parsedLaunch.Structured.LegacyWindows)
	}

	// 3. since_status=diff delta read on a known #32770 file dialog still normalizes System.* Edit -> Text and Button id=1 -> default.
	fullDialogJSON, _ := json.Marshal(map[string]any{
		"content": []any{map[string]any{
			"type": "text",
			"text": "window_id=111477510 pid=15544 elements=4 snapshot_id=s00000001\n- Window \"Save As\"\n  - [53] ComboBox \"File name:\" [id=FileNameControlHost actions=[expand,set_value]]\n  - [66] Button \"Save\" [id=1 actions=[invoke]]",
		}},
	})
	_ = c.normalizeWindowsWindowState(15544.0, 111477510.0, fullDialogJSON)

	deltaDialogJSON, _ := json.Marshal(map[string]any{
		"content": []any{map[string]any{
			"type": "text",
			"text": "window_id=111477510 pid=15544 since_status=diff snapshot_id=s00000002\n+ [39] Edit \"Name\" [value=\"Draft\" id=System.ItemNameDisplay actions=[set_value]]\n~ [66] Button \"Save\" [id=1 actions=[invoke]]",
		}},
	})
	normDelta := string(c.normalizeWindowsWindowState(15544.0, 111477510.0, deltaDialogJSON))
	if !strings.Contains(normDelta, "+ [39] Text ") || !strings.Contains(normDelta, "id=1 actions=[invoke] default]") {
		t.Fatalf("delta #32770 read failed to normalize: %s", normDelta)
	}
}

func TestWindowsNonCanonicalAppsListAndLaunch(t *testing.T) {
	origInspect := windowsInspectWindow
	origPollDelay := windowsLaunchPollDelay
	origPollMax := windowsLaunchPollMax
	windowsLaunchPollDelay = 5 * time.Millisecond
	windowsLaunchPollMax = 60 * time.Millisecond
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsLaunchPollDelay = origPollDelay
		windowsLaunchPollMax = origPollMax
	})

	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		switch wid {
		case 9001, 9005:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "Chrome_WidgetWin_1", ExeBase: "Code.exe"}
		case 9002:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "Microsoft.UI.Content.PopupWindowSiteBridge", ExeBase: "Code.exe"}
		case 9100:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 28604, ClassName: "ApplicationFrameWindow", ExeBase: "ApplicationFrameHost.exe", HostedExeBase: "SystemSettings.exe", HostedAUMID: "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel"}
		default:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ExeBase: "chrome.exe"}
		}
	}

	var asyncLaunchStarted atomic.Bool
	var postLaunchPolls atomic.Int32
	c := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "list_windows":
			appArg, _ := args["app"].(string)
			if strings.EqualFold(appArg, "Visual Studio Code") {
				return map[string]any{
					"structuredContent": map[string]any{
						"windows": []map[string]any{
							{"window_id": 9001, "pid": 4200, "app_name": "Code.exe", "title": "main.go - Visual Studio Code", "is_on_screen": true},
							{"window_id": 9002, "pid": 4200, "app_name": "Code.exe", "title": "Popup", "is_on_screen": true},
						},
					},
				}
			}
			if strings.EqualFold(appArg, "Microsoft.Todos") {
				return map[string]any{
					"structuredContent": map[string]any{
						"windows": []map[string]any{
							{"window_id": 9100, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "Settings", "is_on_screen": true},
						},
					},
				}
			}
			var wins []map[string]any
			if asyncLaunchStarted.Load() && postLaunchPolls.Add(1) >= 2 {
				wins = append(wins, map[string]any{"window_id": 9005, "pid": 4205, "app_name": "Code.exe", "title": "Welcome - Visual Studio Code", "is_on_screen": true})
			}
			return map[string]any{"structuredContent": map[string]any{"windows": wins}}
		case "launch_app":
			nameArg, _ := args["name"].(string)
			if nameArg == "Visual Studio Code" {
				// First launch test: immediate window present on launchedPID.
				return map[string]any{
					"structuredContent": map[string]any{
						"pid": 4200,
						"windows": []map[string]any{
							{"window_id": 9001, "pid": 4200, "app_name": "Code.exe", "title": "main.go - Visual Studio Code", "is_on_screen": true},
						},
					},
				}
			}
			// Second launch test: empty initial windows; window appears deterministically on the 2nd post-launch list_windows poll.
			asyncLaunchStarted.Store(true)
			return map[string]any{
				"structuredContent": map[string]any{
					"pid":     4205,
					"windows": []any{},
				},
			}
		default:
			return map[string]any{}
		}
	})

	// 1. list_windows({app: "Visual Studio Code"}) keeps Code.exe (9001) and still drops transient popup (9002).
	listVS, err := c.callWindowsListWindows(t.Context(), map[string]any{"app": "Visual Studio Code", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(listVS, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Structured.Windows) != 1 || int64(parsed.Structured.Windows[0].WindowID) != 9001 {
		t.Fatalf("expected Visual Studio Code window 9001 kept, got %+v", parsed.Structured.Windows)
	}

	// Non-canonical UWP query on ApplicationFrameHost.exe still filters unrelated Settings frame.
	listUWP, err := c.callWindowsListWindows(t.Context(), map[string]any{"app": "Microsoft.Todos", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(listUWP, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Structured.Windows) != 0 {
		t.Fatalf("expected unrelated ApplicationFrameHost frame filtered out, got %+v", parsed.Structured.Windows)
	}

	// 2. launch_app({name: "Visual Studio Code"}) immediate match via launchedPID.
	launchImmediate, err := c.callWindowsLaunchApp(t.Context(), map[string]any{"name": "Visual Studio Code", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(launchImmediate, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Structured.Windows) != 1 || int64(parsed.Structured.Windows[0].WindowID) != 9001 {
		t.Fatalf("expected immediate Visual Studio Code window 9001, got %+v", parsed.Structured.Windows)
	}

	// 3. launch_app({name: "Visual Studio Code Async"}) async poll match via launchedPID on 2nd poll.
	launchAsync, err := c.callWindowsLaunchApp(t.Context(), map[string]any{"name": "Visual Studio Code Async", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(launchAsync, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Structured.Windows) != 1 || int64(parsed.Structured.Windows[0].WindowID) != 9005 {
		t.Fatalf("expected async Visual Studio Code window 9005 via launchedPID poll, got %+v", parsed.Structured.Windows)
	}
}

func TestWindowsClickSettleAndFailClosedOnCancelOrListError(t *testing.T) {
	origInspect := windowsInspectWindow
	origPostOK := windowsPostDialogOK
	origSettle := windowsDialogSettleDelay
	windowsDialogSettleDelay = 10 * time.Millisecond
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsPostDialogOK = origPostOK
		windowsDialogSettleDelay = origSettle
	})

	dlgTree := strings.Join([]string{
		"window_id=111477510 pid=15544 elements=5 snapshot_id=s00000020",
		`- Window "Save As"`,
		`  - [53] ComboBox "File name:" [id=FileNameControlHost actions=[expand,set_value]]`,
		`    - [54] Edit "File name:" [id=1001 actions=[set_value]]`,
		`  - [66] Button "Save" [id=1 actions=[invoke]]`,
	}, "\n")

	// Case A: native click closes dialog on 2nd windowsInspectWindow check (after settle) -> 0 postOK and 0 Enter calls.
	var closeOnSecondInspect atomic.Bool
	closeOnSecondInspect.Store(true)
	var inspectCalls, postOKCalls, enterCalls atomic.Int32
	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		vis := true
		if closeOnSecondInspect.Load() && inspectCalls.Add(1) >= 2 {
			vis = false
		}
		return windowsWindowIdentity{Exists: vis, Visible: vis, PID: 15544, ClassName: "#32770"}
	}
	windowsPostDialogOK = func(pid, wid int64) bool {
		postOKCalls.Add(1)
		return true
	}

	cSettle := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "click":
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "press_key":
			enterCalls.Add(1)
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "pressed"}}}
		case "list_windows":
			return map[string]any{"structuredContent": map[string]any{"windows": []any{}}}
		default:
			return map[string]any{}
		}
	})
	cSettle.snapshots.record(windowRead{Snapshot: "s00000020", PID: 15544, Window: 111477510, Tree: dlgTree})
	if _, err := cSettle.callWindowsClick(t.Context(), map[string]any{"pid": 15544.0, "window_id": 111477510.0, "element_token": "s00000020:66", "session": "s"}); err != nil {
		t.Fatal(err)
	}
	if postOKCalls.Load() != 0 || enterCalls.Load() != 0 {
		t.Fatalf("expected settle window to observe native close without postOK/Enter; postOK=%d enter=%d", postOKCalls.Load(), enterCalls.Load())
	}

	// Case B: ctx cancelled right after click -> skips both windowsPostDialogOK and Enter.
	closeOnSecondInspect.Store(false)
	ctxCancel, cancel := context.WithCancel(t.Context())
	cCancel := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "click":
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "press_key":
			enterCalls.Add(1)
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "pressed"}}}
		case "list_windows":
			return map[string]any{"structuredContent": map[string]any{"windows": []any{}}}
		default:
			return map[string]any{}
		}
	})
	cCancel.client.setObserve(func(params any, result json.RawMessage) {
		cCancel.snapshots.observe(params, result)
		if pMap, ok := params.(map[string]any); ok && pMap["name"] == "click" {
			cancel()
		}
	})
	cCancel.snapshots.record(windowRead{Snapshot: "s00000020", PID: 15544, Window: 111477510, Tree: dlgTree})
	if _, err := cCancel.callWindowsClick(ctxCancel, map[string]any{"pid": 15544.0, "window_id": 111477510.0, "element_token": "s00000020:66", "session": "s"}); err != nil {
		t.Fatalf("expected click result returned when ctx cancels during settle, got %v", err)
	}
	if postOKCalls.Load() != 0 || enterCalls.Load() != 0 {
		t.Fatalf("expected ctx cancellation to skip postOK and Enter; postOK=%d enter=%d", postOKCalls.Load(), enterCalls.Load())
	}

	// Case C: list_windows fails after click -> fails closed (skips both windowsPostDialogOK and Enter).
	var sawPIDFilter atomic.Bool
	cListErr := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "click":
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "list_windows":
			if p, ok := asFloat64(args["pid"]); ok && int64(p) == 15544 {
				sawPIDFilter.Store(true)
			}
			return map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "enumeration failed"}}}
		case "press_key":
			enterCalls.Add(1)
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "pressed"}}}
		default:
			return map[string]any{}
		}
	})
	cListErr.snapshots.record(windowRead{Snapshot: "s00000020", PID: 15544, Window: 111477510, Tree: dlgTree})
	if _, err := cListErr.callWindowsClick(t.Context(), map[string]any{"pid": 15544.0, "window_id": 111477510.0, "element_token": "s00000020:66", "session": "s"}); err != nil {
		t.Fatal(err)
	}
	if !sawPIDFilter.Load() {
		t.Fatal("expected listVisibleWindowsSnapshot to query list_windows with pid=15544")
	}
	if postOKCalls.Load() != 0 || enterCalls.Load() != 0 {
		t.Fatalf("expected list_windows failure to skip postOK and Enter; postOK=%d enter=%d", postOKCalls.Load(), enterCalls.Load())
	}
}

func TestWindowsTopMenuTokensAppMenuBarVsSystemMenuBar(t *testing.T) {
	tree := strings.Join([]string{
		"window_id=5000 pid=900 elements=10 snapshot_id=s00000030",
		`- Window "Editor"`,
		`  - TitleBar [id=TitleBar]`,
		`    - [1] MenuItem "System" [actions=[invoke,expand]]`,
		`  - MenuBar "System" [id=SystemMenuBar]`,
		`    - [2] MenuItem "System" [actions=[invoke,expand]]`,
		`  - MenuBar "Application" [id=MenuBar]`,
		`    - [3] MenuItem "File" [actions=[invoke,expand]]`,
		`    - [4] MenuItem "Edit" [actions=[invoke,expand]]`,
		`    - [5] MenuItem "View" [actions=[invoke,expand]]`,
	}, "\n")
	toks := extractTopMenuTokensForHotkey("s00000030", tree, []any{"ctrl", "h"})
	want := []string{"s00000030:4", "s00000030:3", "s00000030:5"}
	if !slices.Equal(toks, want) {
		t.Fatalf("expected app MenuBar items kept and TitleBar/SystemMenuBar skipped: got %v, want %v", toks, want)
	}
}

func TestWindowsHybridXamlFirstHotkeyAndNoExtraListWindowsOnPidHotkey(t *testing.T) {
	origInspect := windowsInspectWindow
	t.Cleanup(func() { windowsInspectWindow = origInspect })

	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		if wid == 86379368 {
			return windowsWindowIdentity{
				Exists: true, Visible: true, PID: 25960,
				ClassName: "MSPaintApp", ExeBase: "mspaint.exe", XamlChildWindowID: 3934092,
			}
		}
		return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ClassName: "Chrome_WidgetWin_1", ExeBase: "Code.exe"}
	}

	var mu sync.Mutex
	var hotkeyTargets []int64
	var listWindowsCalls int
	var menuClickCalls int
	c := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "hotkey":
			wid, _ := asFloat64(args["window_id"])
			mu.Lock()
			hotkeyTargets = append(hotkeyTargets, int64(wid))
			mu.Unlock()
			keys, _ := args["keys"].([]any)
			lastKey := ""
			if len(keys) > 0 {
				lastKey, _ = keys[len(keys)-1].(string)
			}
			if int64(wid) == 3934092 {
				if lastKey == "s" {
					return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Invoked UIA AcceleratorKey 'Ctrl+S'"}}}
				}
				return map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": "hotkey on a modern XAML / UWP target could not find a UIA AcceleratorKey"}}}
			}
			if int64(wid) == 86379368 {
				return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Pressed key via PostMessage (Win32 target)."}}}
			}
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "Pressed hotkey."}}}
		case "click":
			mu.Lock()
			menuClickCalls++
			mu.Unlock()
			return map[string]any{"content": []any{map[string]any{"type": "text", "text": "clicked"}}}
		case "list_windows":
			mu.Lock()
			listWindowsCalls++
			mu.Unlock()
			return map[string]any{"structuredContent": map[string]any{"windows": []any{}}}
		default:
			return map[string]any{}
		}
	})

	// 1. Hybrid MSPaintApp modifier chord dispatches to XAML child 3934092 FIRST without hitting outer 86379368.
	res, err := c.callWindowsHotkey(t.Context(), map[string]any{"pid": 25960.0, "window_id": 86379368.0, "keys": []any{"ctrl", "s"}, "session": "s"})
	if err != nil || failed(res) {
		t.Fatalf("expected XAML-first hotkey success, got err=%v res=%s", err, res)
	}
	mu.Lock()
	gotTargets := slices.Clone(hotkeyTargets)
	hotkeyTargets = nil
	mu.Unlock()
	if !slices.Equal(gotTargets, []int64{3934092}) {
		t.Fatalf("expected only XAML child 3934092 called (never outer 86379368), got %v", gotTargets)
	}

	// 2. When XAML child cannot handle a modifier chord, falls back cleanly to outer Win32 HWND.
	resFallback, err := c.callWindowsHotkey(t.Context(), map[string]any{"pid": 25960.0, "window_id": 86379368.0, "keys": []any{"ctrl", "tab"}, "session": "s"})
	if err != nil || failed(resFallback) {
		t.Fatalf("expected outer HWND fallback to succeed, got err=%v res=%s", err, resFallback)
	}
	mu.Lock()
	gotFallback := slices.Clone(hotkeyTargets)
	hotkeyTargets = nil
	mu.Unlock()
	if !slices.Equal(gotFallback, []int64{3934092, 86379368}) {
		t.Fatalf("expected XAML child 3934092 then outer 86379368 fallback, got %v", gotFallback)
	}

	// 3. Non-modifier single-key hotkey (['Delete']) on hybrid Win32 + XAML Islands window is NOT double-dispatched to XamlChildWindowID or menu-expanded.
	resDelete, err := c.callWindowsHotkey(t.Context(), map[string]any{"pid": 25960.0, "window_id": 86379368.0, "keys": []any{"Delete"}, "session": "s"})
	if err != nil || failed(resDelete) {
		t.Fatalf("expected single-key Delete hotkey to succeed, got err=%v res=%s", err, resDelete)
	}
	mu.Lock()
	gotDeleteTargets := slices.Clone(hotkeyTargets)
	gotMenuClicks := menuClickCalls
	hotkeyTargets = nil
	mu.Unlock()
	if !slices.Equal(gotDeleteTargets, []int64{86379368}) || gotMenuClicks != 0 {
		t.Fatalf("expected single-key Delete sent once to outer Win32 HWND 86379368 only (0 XAML child calls, 0 menu clicks), got targets=%v clicks=%d", gotDeleteTargets, gotMenuClicks)
	}

	// 4. Non-hybrid pid-only hotkey succeeds with 0 list_windows calls.
	mu.Lock()
	listWindowsCalls = 0
	mu.Unlock()
	resPIDOnly, err := c.callWindowsHotkey(t.Context(), map[string]any{"pid": 4200.0, "keys": []any{"ctrl", "c"}, "session": "s"})
	if err != nil || failed(resPIDOnly) {
		t.Fatalf("expected pid-only hotkey to succeed, got err=%v res=%s", err, resPIDOnly)
	}
	mu.Lock()
	gotListCalls := listWindowsCalls
	mu.Unlock()
	if gotListCalls != 0 {
		t.Fatalf("expected 0 list_windows calls on successful non-hybrid pid-only hotkey, got %d", gotListCalls)
	}
}

func TestRecordWindowsKnownPartialMergeOnlyOnWindows(t *testing.T) {
	cMac := &cuaSession{
		goos:      "darwin",
		snapshots: newSnapshotRows(new(atomic.Uint64)),
	}
	cMac.snapshots.record(windowRead{Snapshot: "s00000001", PID: 42, Window: 8, Tree: "old"})
	cMac.recordWindowsKnown("list_windows", map[string]any{"pid": 42.0}, json.RawMessage(`{"structuredContent":{"windows":[{"window_id":7,"pid":42,"title":"Doc1","is_on_screen":true},{"window_id":8,"pid":42,"title":"Doc2","is_on_screen":true}]}}`))

	// On macOS, list_windows({app: "TextEdit"}) and launch_app MUST still prune closed window 8.
	cMac.recordWindowsKnown("list_windows", map[string]any{"app": "TextEdit"}, json.RawMessage(`{"structuredContent":{"windows":[{"window_id":7,"pid":42,"title":"Doc1","is_on_screen":true}]}}`))
	cMac.mu.Lock()
	macStillHas8 := cMac.winKnown[42][8]
	cMac.mu.Unlock()
	if macStillHas8 {
		t.Fatal("expected darwin list_windows({app}) to prune closed window 8")
	}
	if _, ok := cMac.snapshots.rowByToken("s00000001:1"); ok {
		t.Fatal("expected darwin closed window snapshot forgotten")
	}
}

func TestDetectNewOwnedWindowsNoInspectUnderLock(t *testing.T) {
	origInspect := windowsInspectWindow
	t.Cleanup(func() { windowsInspectWindow = origInspect })

	var c *cuaSession
	inspectCounts := map[int64]int{}
	var countMu sync.Mutex

	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		if c != nil {
			if !c.mu.TryLock() {
				t.Errorf("windowsInspectWindow(%d, %d) called while c.mu was held", pid, wid)
			} else {
				c.mu.Unlock()
			}
		}
		countMu.Lock()
		inspectCounts[wid]++
		countMu.Unlock()
		if wid == 111477510 {
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 15544, ClassName: "#32770", OwnerWindowID: 35587056, ExeBase: "Notepad.exe"}
		}
		return windowsWindowIdentity{Exists: true, Visible: true, PID: 15544, ClassName: "Notepad", ExeBase: "Notepad.exe"}
	}

	c = newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "list_windows":
			return map[string]any{
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 35587056, "pid": 15544, "app_name": "Notepad.exe", "title": "note.txt", "is_on_screen": true, "bounds": map[string]any{"width": 900, "height": 600}},
						{"window_id": 111477510, "pid": 15544, "app_name": "Notepad.exe", "title": "Save As", "is_on_screen": true, "bounds": map[string]any{"width": 800, "height": 600}},
					},
				},
			}
		case "get_window_state":
			return map[string]any{
				"content": []any{map[string]any{"type": "text", "text": "window_id=111477510 pid=15544 snapshot_id=s00000099\n- Window \"Save As\""}},
			}
		default:
			return map[string]any{}
		}
	})
	c.mu.Lock()
	c.winKnown = map[int]map[float64]bool{15544: {35587056: true}}
	c.mu.Unlock()

	notes, dialogs, _ := c.detectNewOwnedWindows(t.Context(), "windows", 15544.0, 35587056.0, "s", panelProbeResult{})
	if len(notes) != 1 || len(dialogs) != 1 || dialogs[0] != 111477510 {
		t.Fatalf("expected owned dialog 111477510 detected, got notes=%d dialogs=%v", len(notes), dialogs)
	}
	countMu.Lock()
	candCalls := inspectCounts[111477510]
	countMu.Unlock()
	if candCalls != 1 {
		t.Fatalf("expected windowsInspectWindow called once for candidate 111477510 (outside c.mu), got %d", candCalls)
	}
}

func TestAnnotateDefaultQuotedIDAndQuotedAttrValues(t *testing.T) {
	rawTree := strings.Join([]string{
		"window_id=111477510 pid=15544 elements=5 snapshot_id=s00000040",
		`- Window "Save As"`,
		`  - [53] ComboBox "File name:" [id="FileNameControlHost" actions=[expand,set_value]]`,
		`  - [66] Button "Save" [id="1" value="id=1 " help=" default " actions=[invoke]]`,
	}, "\n")
	norm, changed := normalizeWindowsWindowStateText(rawTree)
	if !changed {
		t.Fatalf("expected quoted id=\"1\" Button row normalized, got unchanged:\n%s", norm)
	}
	wantSub := `[id="1" value="id=1 " help=" default " actions=[invoke] default]`
	if !strings.Contains(norm, wantSub) {
		t.Fatalf("expected %s in normalized tree, got:\n%s", wantSub, norm)
	}
	// Second pass must be idempotent once unquoted default token is present.
	if _, changedAgain := normalizeWindowsWindowStateText(norm); changedAgain {
		t.Fatal("expected second normalization pass to be idempotent")
	}
}

func TestWindowsLaunchAppPollTimeoutAndCancelSanitizeEnvelope(t *testing.T) {
	origInspect := windowsInspectWindow
	origExeBase := windowsProcessExeBase
	origPollDelay := windowsLaunchPollDelay
	origPollMax := windowsLaunchPollMax
	windowsLaunchPollDelay = 2 * time.Millisecond
	windowsLaunchPollMax = 8 * time.Millisecond
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsProcessExeBase = origExeBase
		windowsLaunchPollDelay = origPollDelay
		windowsLaunchPollMax = origPollMax
	})

	windowsProcessExeBase = func(pid int64) string {
		switch pid {
		case 28604:
			return "ApplicationFrameHost.exe"
		case 3656:
			return "explorer.exe"
		default:
			return ""
		}
	}
	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		switch wid {
		case 14355550:
			return windowsWindowIdentity{
				Exists: true, Visible: true, PID: 28604,
				ClassName: "ApplicationFrameWindow", ExeBase: "ApplicationFrameHost.exe",
				HostedExeBase: "SystemSettings.exe",
				HostedAUMID:   "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
			}
		case 65884:
			return windowsWindowIdentity{
				Exists: true, Visible: true, PID: 3656,
				ClassName: "Shell_TrayWnd", ExeBase: "explorer.exe",
			}
		default:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: pid}
		}
	}

	type launchEnvelope struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
		Structured struct {
			PID           *int64           `json:"pid"`
			Windows       []map[string]any `json:"windows"`
			LegacyWindows []map[string]any `json:"_legacy_windows"`
		} `json:"structuredContent"`
	}

	// 1. Poll timeout when Calculator never maps on shared ApplicationFrameHost.exe (which already hosts Settings 14355550):
	// must NOT leak Settings window, _legacy_windows, or shared host PID 28604.
	cTimeout := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "list_windows":
			return map[string]any{
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 14355550, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "Settings", "is_on_screen": true},
					},
				},
			}
		case "launch_app":
			return map[string]any{
				"content": []any{map[string]any{"type": "text", "text": "Launched Calculator (pid 28604) in background.\n\nWindows:\n- \"Settings\" [window_id: 14355550]"}},
				"structuredContent": map[string]any{
					"pid":             28604,
					"running":         true,
					"windows":         []any{map[string]any{"window_id": 14355550, "pid": 28604, "app_name": "ApplicationFrameHost.exe", "title": "Settings", "is_on_screen": true}},
					"_legacy_windows": []any{map[string]any{"window_id": 14355550, "pid": 28604}},
				},
			}
		default:
			return map[string]any{}
		}
	})
	resTimeout, err := cTimeout.callWindowsLaunchApp(t.Context(), map[string]any{"name": "Calculator", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	var envTimeout launchEnvelope
	if err := json.Unmarshal(resTimeout, &envTimeout); err != nil {
		t.Fatal(err)
	}
	if envTimeout.Structured.PID != nil {
		t.Fatalf("expected shared ApplicationFrameHost pid cleared on poll timeout, got %d", *envTimeout.Structured.PID)
	}
	if envTimeout.Structured.Windows == nil || len(envTimeout.Structured.Windows) != 0 {
		t.Fatalf("expected empty windows slice on poll timeout, got %+v", envTimeout.Structured.Windows)
	}
	if envTimeout.Structured.LegacyWindows == nil || len(envTimeout.Structured.LegacyWindows) != 0 {
		t.Fatalf("expected empty _legacy_windows slice on poll timeout, got %+v", envTimeout.Structured.LegacyWindows)
	}
	if len(envTimeout.Content) > 0 && (strings.Contains(envTimeout.Content[0].Text, "Settings") || strings.Contains(envTimeout.Content[0].Text, "28604")) {
		t.Fatalf("expected sanitized text content without leaked sibling window or shared PID, got %q", envTimeout.Content[0].Text)
	}

	// 2. Context cancellation right after launch_app when Explorer returns Shell_TrayWnd (65884) on explorer.exe (pid 3656):
	// must NOT leak Shell_TrayWnd, _legacy_windows, or shell host PID 3656.
	ctxCancel, cancel := context.WithCancel(t.Context())
	cCancel := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
		switch name {
		case "list_windows":
			return map[string]any{
				"structuredContent": map[string]any{
					"windows": []map[string]any{
						{"window_id": 65884, "pid": 3656, "app_name": "explorer.exe", "title": "Taskbar", "is_on_screen": true},
					},
				},
			}
		case "launch_app":
			return map[string]any{
				"content": []any{map[string]any{"type": "text", "text": "Launched explorer.exe (pid 3656) in background.\n\nWindows:\n- \"Taskbar\" [window_id: 65884]"}},
				"structuredContent": map[string]any{
					"pid":             3656,
					"running":         true,
					"windows":         []any{map[string]any{"window_id": 65884, "pid": 3656, "app_name": "explorer.exe", "title": "Taskbar", "is_on_screen": true}},
					"_legacy_windows": []any{map[string]any{"window_id": 65884, "pid": 3656}},
				},
			}
		default:
			return map[string]any{}
		}
	})
	cCancel.client.setObserve(func(params any, result json.RawMessage) {
		cCancel.snapshots.observe(params, result)
		if pMap, ok := params.(map[string]any); ok && pMap["name"] == "launch_app" {
			cancel()
		}
	})
	resCancel, err := cCancel.callWindowsLaunchApp(ctxCancel, map[string]any{"name": "File Explorer", "session": "s"})
	if err != nil {
		t.Fatal(err)
	}
	var envCancel launchEnvelope
	if err := json.Unmarshal(resCancel, &envCancel); err != nil {
		t.Fatal(err)
	}
	if envCancel.Structured.PID != nil {
		t.Fatalf("expected shared explorer.exe pid cleared on cancel, got %d", *envCancel.Structured.PID)
	}
	if envCancel.Structured.Windows == nil || len(envCancel.Structured.Windows) != 0 {
		t.Fatalf("expected empty windows slice on cancel, got %+v", envCancel.Structured.Windows)
	}
	if envCancel.Structured.LegacyWindows == nil || len(envCancel.Structured.LegacyWindows) != 0 {
		t.Fatalf("expected empty _legacy_windows slice on cancel, got %+v", envCancel.Structured.LegacyWindows)
	}
	if len(envCancel.Content) > 0 && (strings.Contains(envCancel.Content[0].Text, "Taskbar") || strings.Contains(envCancel.Content[0].Text, "3656")) {
		t.Fatalf("expected sanitized text content without leaked shell window or shell PID, got %q", envCancel.Content[0].Text)
	}
}
