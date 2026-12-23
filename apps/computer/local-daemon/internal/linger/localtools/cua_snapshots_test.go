package localtools

import (
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
)

func readResult(t *testing.T, structured map[string]any) json.RawMessage {
	t.Helper()
	encoded, err := json.Marshal(map[string]any{"structuredContent": structured})
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func readCall(arguments map[string]any) map[string]any {
	return map[string]any{"name": "get_window_state", "arguments": arguments}
}

func TestSnapshotRowsCarriesTokensOverTheComputersOwnReads(t *testing.T) {
	s := newSnapshotRows(new(atomic.Uint64))
	agentTree := "- [0] AXWindow \"Shop\"\n  - [4] AXLink \"Kettle\" [actions=[press]]\n  - [5] AXButton \"Add to cart\" [actions=[press]]"
	s.observe(readCall(nil), readResult(t, map[string]any{"snapshot_id": "s00000001", "pid": 7, "window_id": 9, "tree_markdown": agentTree}))
	// The Computer's tab check reads the whole window: the link is unchanged,
	// the button now reads differently, and its rows sit deeper.
	ownTree := "- [0] AXWindow \"Shop\"\n      - [4] AXLink \"Kettle\" [actions=[press]]\n      - [5] AXButton \"Added\" [actions=[press]]"
	s.observe(readCall(nil), readResult(t, map[string]any{"snapshot_id": "s00000002", "pid": 7, "window_id": 9, "tree_markdown": ownTree}))

	link := map[string]any{"element_token": "s00000001:4"}
	s.remap(link)
	if link["element_token"] != "s00000002:4" {
		t.Fatalf("unchanged row = %v, want s00000002:4", link["element_token"])
	}
	button := map[string]any{"element_token": "s00000001:5"}
	s.remap(button)
	if button["element_token"] != "s00000001:5" {
		t.Fatalf("changed row = %v, want its own stale token", button["element_token"])
	}

	// A diff read keeps the rows it does not list.
	s.observe(readCall(nil), readResult(t, map[string]any{"snapshot_id": "s00000003", "pid": 7, "window_id": 9, "since": "s00000002", "since_status": "diff",
		"tree_diff": "since s00000002: 0 added, 1 changed, 0 removed.\n~ [5] AXButton \"Add to cart\" [actions=[press]]"}))
	s.observe(readCall(nil), readResult(t, map[string]any{"snapshot_id": "s00000004", "pid": 7, "window_id": 9, "tree_markdown": agentTree}))
	for _, token := range []string{"s00000003:4", "s00000003:5", "s00000001:5"} {
		arguments := map[string]any{"element_token": token}
		s.remap(arguments)
		if want := "s00000004:" + token[10:]; arguments["element_token"] != want {
			t.Fatalf("%s = %v, want %s", token, arguments["element_token"], want)
		}
	}

	script := map[string]any{"script": `await app.click("s00000001:4"); await app.click("s00000099:4")`}
	s.remap(script)
	if want := `await app.click("s00000004:4"); await app.click("s00000099:4")`; script["script"] != want {
		t.Fatalf("script = %v, want %s", script["script"], want)
	}

	// The Agent's own read is no input: its tokens still carry over the
	// tab check that follows it.
	s.sent("get_window_state")
	s.observe(readCall(nil), readResult(t, map[string]any{"snapshot_id": "s00000005", "pid": 7, "window_id": 9, "tree_markdown": ownTree}))
	read := map[string]any{"element_token": "s00000004:4"}
	s.remap(read)
	if read["element_token"] != "s00000005:4" {
		t.Fatalf("token of the Agent's read = %v, want s00000005:4", read["element_token"])
	}

	// After an input, an older read is never carried over: the page may
	// have changed under a row that reads the same.
	s.sent("click")
	s.observe(readCall(nil), readResult(t, map[string]any{"snapshot_id": "s00000006", "pid": 7, "window_id": 9, "tree_markdown": agentTree}))
	before := map[string]any{"element_token": "s00000005:4"}
	s.remap(before)
	if before["element_token"] != "s00000005:4" {
		t.Fatalf("read before an input = %v, want its own stale token", before["element_token"])
	}

	// A diff that says the indices shifted keeps only the rows it lists.
	s.observe(readCall(nil), readResult(t, map[string]any{"snapshot_id": "s00000007", "pid": 7, "window_id": 9, "since": "s00000006", "since_status": "diff",
		"tree_diff": "since s00000006: 1 added.\nreindexed: rows after 3 moved by 1\n+ [5] AXLink \"Kettle\" [actions=[press]]"}))
	s.observe(readCall(nil), readResult(t, map[string]any{"snapshot_id": "s00000008", "pid": 7, "window_id": 9, "tree_markdown": agentTree}))
	shifted := map[string]any{"element_token": "s00000007:4"}
	s.remap(shifted)
	if shifted["element_token"] != "s00000007:4" {
		t.Fatalf("row of a reindexed diff = %v, want its own stale token", shifted["element_token"])
	}

	// A script reads inside the driver, so no snapshot is known current.
	s.observe(map[string]any{"name": "run_script"}, json.RawMessage(`{}`))
	after := map[string]any{"element_token": "s00000001:4"}
	s.remap(after)
	if after["element_token"] != "s00000001:4" {
		t.Fatalf("after a script = %v, want the token unchanged", after["element_token"])
	}
}

// A script's reads after its last input come back in its result, so a token
// it returned carries over the Computer's own reads into the next script.
func TestSnapshotRowsCarriesAScriptsTokensIntoTheNextScript(t *testing.T) {
	tree := "- [0] AXWindow \"Shop\"\n  - [4] AXLink \"Kettle\" [actions=[press]]"
	value := map[string]any{scriptReadsKey: []any{map[string]any{"snapshot_id": "s00000011", "pid": 7, "window_id": 9, "tree_markdown": tree}}, "value": map[string]any{"z": 1, "a": "s00000011:4"}}
	encodedValue, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	text := "run_script: ok in 5 ms, 2 driver call(s)\nreturn value: " + string(encodedValue)[:40] + "…\nconsole (1 line(s)):\n  hi\ncalls:\n  1. line 1 get_window_state ok (3 ms): window_id=9"
	result, err := json.Marshal(map[string]any{"content": []any{map[string]any{"type": "text", "text": text}},
		"structuredContent": map[string]any{"ok": true, "value": json.RawMessage(`{"__computer_reads":` + string(mustJSON(t, value[scriptReadsKey])) + `,"value":{"z":1,"a":"s00000011:4"}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	unwrapped, reads := scriptResultReads(result)
	var reply struct {
		Content    []struct{ Text string } `json:"content"`
		Structured struct {
			Value json.RawMessage `json:"value"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(unwrapped, &reply); err != nil || len(reads) != 1 {
		t.Fatalf("reply = %s, reads = %v, error = %v", unwrapped, reads, err)
	}
	if want := "return value: {\"z\":1,\"a\":\"s00000011:4\"}\nconsole (1 line(s)):\n  hi\ncalls:\n"; !strings.Contains(reply.Content[0].Text, want) {
		t.Fatalf("text = %q, want it to hold %q", reply.Content[0].Text, want)
	}
	if string(reply.Structured.Value) != `{"z":1,"a":"s00000011:4"}` {
		t.Fatalf("structured value = %s", reply.Structured.Value)
	}

	s := newSnapshotRows(new(atomic.Uint64))
	s.observe(map[string]any{"name": "run_script"}, unwrapped)
	s.sent("run_script")
	for _, read := range reads {
		s.record(read)
	}
	// The Computer counts the tabs after the script and checks the tab
	// before the next one; each read replaces the script's snapshot.
	s.observe(readCall(nil), readResult(t, map[string]any{"snapshot_id": "s00000012", "pid": 7, "window_id": 9, "tree_markdown": tree}))
	next := map[string]any{"script": `await app.click("s00000011:4")`}
	s.remap(next)
	if want := `await app.click("s00000012:4")`; next["script"] != want {
		t.Fatalf("next script = %v, want %s", next["script"], want)
	}

	plain := json.RawMessage(`{"content":[{"type":"text","text":"run_script: ok\nreturn value: 1"}],"structuredContent":{"value":1}}`)
	if same, reads := scriptResultReads(plain); string(same) != string(plain) || reads != nil {
		t.Fatalf("a result without reads = %s, %v; want it unchanged", same, reads)
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

// A row that lists no press, such as a page's static text, is told apart
// from a link that lists one; a token the Computer does not remember is not.
func TestSnapshotRowsTellsTextFromAPressableRow(t *testing.T) {
	rows := newSnapshotRows(new(atomic.Uint64))
	rows.record(windowRead{Snapshot: "s00000001", PID: 42, Window: 9, Tree: "- [2] AXWebArea \"Shop\"\n  - [3] AXStaticText = \"Sort by time\"\n  - [4] AXLink \"Kettle\" [actions=[press]]\n  - [5] AXGroup [actions=[show_menu]]"})
	for token, want := range map[string]bool{"s00000001:3": true, "s00000001:5": true, "s00000001:4": false, "s00000001:9": false, "s00000002:3": false, "bad": false} {
		if got := rows.unpressable(token); got != want {
			t.Fatalf("unpressable(%s)=%v, want %v", token, got, want)
		}
	}
}

func TestSingleWindowInputRejectsKnownStaleTokens(t *testing.T) {
	s := newSnapshotRows(new(atomic.Uint64))
	s.record(windowRead{Snapshot: "s00000001", PID: 2, Window: 3})
	args := map[string]any{"element_token": "s00000001:1", "pid": 2, "window_id": 4}
	if !s.staleWindowToken(args) {
		t.Fatal("another window accepted the token")
	}
	args["window_id"] = 3
	if s.staleWindowToken(args) {
		t.Fatal("current window token refused")
	}
	s.sent("click")
	if !s.staleWindowToken(args) {
		t.Fatal("token survived intervening input")
	}
}

func TestWindowTokenOnSharedDesktopAfterRowEviction(t *testing.T) {
	var desktop atomic.Uint64
	first, second := newSnapshotRows(&desktop), newSnapshotRows(&desktop)
	first.record(windowRead{Snapshot: "s00000001", PID: 2, Window: 3})
	args := map[string]any{"element_token": "s00000001:1", "pid": 2, "window_id": 3}
	if !second.staleWindowToken(args) {
		t.Fatal("another connection accepted a snapshot it never observed")
	}
	for i := 0; i < snapshotRowsKept; i++ {
		first.record(windowRead{Snapshot: fmt.Sprintf("s%08x", i+2), PID: 2, Window: float64(i + 4)})
	}
	second.sent("get_window_state")
	if first.staleWindowToken(args) {
		t.Fatal("reads of other windows expired the current token")
	}
	args["window_id"] = 4
	if !first.staleWindowToken(args) {
		t.Fatal("evicted token was accepted for another window")
	}
	args["window_id"] = 3
	second.sent("press_key")
	if !first.staleWindowToken(args) {
		t.Fatal("evicted token survived input on the shared desktop")
	}
	args["element_token"] = "s00000002:1"
	args["window_id"] = 4
	if !first.staleWindowToken(args) {
		t.Fatal("retained token survived input on the shared desktop")
	}
	first.record(windowRead{Snapshot: "s11111111", PID: 2, Window: 4})
	args["element_token"] = "s11111111:1"
	if first.staleWindowToken(args) {
		t.Fatal("new read did not restore input to its window")
	}
}

func TestWindowBatchChecksEveryTokenBeforeSending(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS window tokens")
	}
	c := &cuaSession{snapshots: newSnapshotRows(new(atomic.Uint64))}
	c.snapshots.record(windowRead{Snapshot: "s00000001", PID: 2, Window: 3})
	_, err := c.runActions(t.Context(), json.RawMessage(`{"actions":[
		{"tool":"click","pid":2,"window_id":3,"element_token":"s00000001:1"},
		{"tool":"click","pid":2,"window_id":4,"element_token":"s00000001:1"}]}`))
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "step 2") {
		t.Fatalf("expected refusal before the first step, got %v", err)
	}
}

func TestCompactRemovedDiffLines(t *testing.T) {
	input := strings.Join([]string{
		"window_id=8 pid=42 snapshot_id=s02 since_status=diff",
		"since s01: 1 added, 1 changed, 7 removed.",
		"- [1] AXStaticText \"Keep short 1\"",
		"- [2] AXStaticText \"Keep short 2\"",
		"~ [5] AXButton \"Save\"",
		"- [12] AXStaticText \"Row 12\"",
		"- [13] AXStaticText \"Row 13\"",
		"- [14] AXStaticText \"Row 14\"",
		"- [15] AXStaticText \"Row 15\"",
		"- [20] AXStaticText \"Gap 20\"",
		"+ [25] AXButton \"Done\"",
	}, "\n")
	want := strings.Join([]string{
		"window_id=8 pid=42 snapshot_id=s02 since_status=diff",
		"since s01: 1 added, 1 changed, 7 removed.",
		"- [1] AXStaticText \"Keep short 1\"",
		"- [2] AXStaticText \"Keep short 2\"",
		"~ [5] AXButton \"Save\"",
		"- [12..15] (4 removed)",
		"- [20] AXStaticText \"Gap 20\"",
		"+ [25] AXButton \"Done\"",
	}, "\n")
	got := compactRemovedDiffLines(input)
	if got != want {
		t.Fatalf("compactRemovedDiffLines:\ngot:\n%s\nwant:\n%s", got, want)
	}
	// Idempotent when applied twice.
	if again := compactRemovedDiffLines(got); again != want {
		t.Fatalf("compactRemovedDiffLines not idempotent:\n%s", again)
	}

	// compactDiffResult compacts diff replies but leaves full window trees untouched.
	diffReply, _ := json.Marshal(map[string]any{
		"content":           []map[string]string{{"type": "text", "text": input}},
		"structuredContent": map[string]any{"since_status": "diff"},
	})
	if compacted := compactDiffResult(diffReply); !strings.Contains(string(compacted), "- [12..15] (4 removed)") {
		t.Fatalf("compactDiffResult did not compact diff reply: %s", compacted)
	}
	fullTree := "window_id=8 pid=42 snapshot_id=s01\n- [1] AXButton \"A\"\n- [2] AXButton \"B\"\n- [3] AXButton \"C\""
	fullReply, _ := json.Marshal(map[string]any{
		"content":           []map[string]string{{"type": "text", "text": fullTree}},
		"structuredContent": map[string]any{"snapshot_id": "s01"},
	})
	if untouched := compactDiffResult(fullReply); strings.Contains(string(untouched), "removed") {
		t.Fatalf("compactDiffResult erroneously compacted a full tree: %s", untouched)
	}
}

func TestSnapshotRowsPollingPreservesOtherWindowsCurrentSnapshot(t *testing.T) {
	s := newSnapshotRows(new(atomic.Uint64))
	treeA := "- [0] AXWindow \"Editor\"\n  - [1] AXButton \"Save\" [actions=[press]]"
	s.record(windowRead{Snapshot: "s000000a1", PID: 7, Window: 9, Tree: treeA})

	// Poll Window B 25 times (well beyond snapshotRowsKept = 16).
	for i := 1; i <= 25; i++ {
		s.record(windowRead{
			Snapshot: fmt.Sprintf("s0000b%03d", i),
			PID:      7,
			Window:   10,
			Tree:     fmt.Sprintf("- [0] AXWindow \"Progress\"\n  - [1] AXStaticText \"Step %d\"", i),
		})
	}

	s.mu.Lock()
	readsCount := len(s.reads)
	orderCount := len(s.order)
	_, hasA := s.reads["s000000a1"]
	_, hasLatestB := s.reads["s0000b025"]
	s.mu.Unlock()
	if readsCount != snapshotRowsKept || orderCount != snapshotRowsKept {
		t.Fatalf("expected bounded snapshot memory (%d), got reads=%d order=%d", snapshotRowsKept, readsCount, orderCount)
	}
	if !hasA {
		t.Fatal("polling Window B 25 times evicted Window A's current snapshot")
	}
	if !hasLatestB {
		t.Fatal("Window B's latest snapshot missing after polling")
	}
	if rowsA := s.currentRows(7, 9); rowsA["1"] == "" {
		t.Fatalf("expected Window A currentRows intact, got %+v", rowsA)
	}

	// Recording a fresh read for Window A can still remap an earlier Window A token.
	s.record(windowRead{Snapshot: "s000000a2", PID: 7, Window: 9, Tree: treeA})
	args := map[string]any{"element_token": "s000000a1:1"}
	s.remap(args)
	if args["element_token"] != "s000000a2:1" {
		t.Fatalf("expected Window A token remapped after polling Window B, got %v", args["element_token"])
	}

	// When more than snapshotRowsKept distinct windows each have a current snapshot,
	// fallback eviction still keeps len(s.reads) and len(s.order) bounded at snapshotRowsKept.
	for i := 0; i < snapshotRowsKept+5; i++ {
		s.record(windowRead{
			Snapshot: fmt.Sprintf("s0000c%03d", i),
			PID:      8,
			Window:   float64(100 + i),
			Tree:     fmt.Sprintf("- [0] AXWindow \"Win %d\"", i),
		})
	}
	s.mu.Lock()
	readsCount = len(s.reads)
	orderCount = len(s.order)
	_, hasAStill := s.reads["s000000a2"]
	_, hasNewestC := s.reads[fmt.Sprintf("s0000c%03d", snapshotRowsKept+4)]
	s.mu.Unlock()
	if readsCount != snapshotRowsKept || orderCount != snapshotRowsKept {
		t.Fatalf("fallback eviction failed to bound snapshots at %d: reads=%d order=%d", snapshotRowsKept, readsCount, orderCount)
	}
	if hasAStill {
		t.Fatal("expected oldest current snapshot evicted when distinct active windows exceed snapshotRowsKept")
	}
	if !hasNewestC {
		t.Fatal("expected newest distinct window snapshot retained")
	}
}

func TestEffectiveWindowBoundsAndToggleAnnotations(t *testing.T) {
	var elements []cuaElementRecord
	rawElements := `[
		{"element_index":0,"depth":0,"role":"AXWindow","frame":{"x":100,"y":50,"w":600,"h":400}},
		{"element_index":1,"depth":1,"parent_index":0,"role":"AXButton","frame":{"x":114,"y":60,"w":14,"h":14}},
		{"element_index":4,"depth":2,"parent_index":0,"role":"AXTextField","frame":{"x":200,"y":100,"w":240,"h":28}},
		{"element_index":6,"depth":2,"parent_index":0,"role":"AXSlider","value":1,"min":0,"max":2,"frame":{"x":180,"y":220,"w":180,"h":20}},
		{"element_index":8,"depth":2,"parent_index":0,"role":"AXRadioButton","selected":true},
		{"element_index":9,"depth":2,"parent_index":0,"role":"AXRadioButton","selected":false},
		{"element_index":10,"depth":2,"parent_index":0,"role":"AXCheckBox","value":"1"},
		{"element_index":11,"depth":2,"parent_index":0,"role":"AXCheckBox","value":"1"},
		{"element_index":12,"depth":2,"parent_index":0,"role":"AXRadioButton","selected":true}
	]`
	if err := json.Unmarshal([]byte(rawElements), &elements); err != nil {
		t.Fatal(err)
	}

	// Text-only reads omit structuredContent.window_bounds; effectiveWindowBounds
	// recovers window geometry from elements[0] (AXWindow) so elementCenter and
	// detectMacChromeButtons both succeed.
	s := newSnapshotRows(new(atomic.Uint64))
	tree := strings.Join([]string{
		"window_id=9 pid=42 snapshot_id=s00000077",
		"",
		`- [0] AXWindow "Dialog" [actions=[raise]]`,
		`  - [1] AXButton [actions=[press]]`,
		`  - [4] AXTextField (Search) [actions=[confirm]]`,
		`  - [6] AXSlider [id=_NS:224]`,
		`  - [8] AXRadioButton "Thesaurus" [actions=[press]]`,
		`  - [9] AXRadioButton "Dictionary" [actions=[press]]`,
		`  - [10] AXCheckBox "Match case" [actions=[press]]`,
		`  - [11] AXCheckBox "Show [checked] items" [help="Already checked or selected" actions=[press]]`,
		`  - [12] AXRadioButton "All" [selected] [actions=[press]]`,
	}, "\n")
	s.record(windowRead{
		Snapshot: "s00000077",
		PID:      42,
		Window:   9,
		Tree:     tree,
		Elements: elements,
	})
	relX, relY, winW, winH, _, _, ok := s.elementCenter("s00000077:4")
	if !ok || relX != 220 || relY != 64 || winW != 600 || winH != 400 {
		t.Fatalf("elementCenter from root AXWindow frame = (%v,%v,%v,%v,ok=%v), want (220,64,600,400,true)", relX, relY, winW, winH, ok)
	}

	payload, err := json.Marshal(map[string]any{
		"content": []map[string]string{{"type": "text", "text": tree}},
		"structuredContent": map[string]any{
			"snapshot_id": "s00000077",
			"elements":    elements,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	cleaned := string(cleanWindowStateResult(payload, true))
	for _, want := range []string{
		`[1] AXButton [window close button (AXCloseButton)] [actions=[press]]`,
		`[6] AXSlider = \"1\" [id=_NS:224 range=0..2]`,
		`[8] AXRadioButton \"Thesaurus\" [actions=[press]] [selected]`,
		`[10] AXCheckBox \"Match case\" [actions=[press]] [checked]`,
		`[11] AXCheckBox \"Show [checked] items\" [help=\"Already checked or selected\" actions=[press]] [checked]`,
		`[12] AXRadioButton \"All\" [selected] [actions=[press]]`,
	} {
		if !strings.Contains(cleaned, want) {
			t.Fatalf("cleanWindowStateResult missing %s in:\n%s", want, cleaned)
		}
	}
	if strings.Contains(cleaned, `[9] AXRadioButton \"Dictionary\" [actions=[press]] [selected]`) ||
		strings.Contains(cleaned, `actions=[press] selected`) ||
		strings.Contains(cleaned, `[12] AXRadioButton \"All\" [selected] [actions=[press]] [selected]`) {
		t.Fatalf("unselected, merged, or duplicated toggle token must not appear:\n%s", cleaned)
	}
}

func TestAgentChromePagePressNote(t *testing.T) {
	for role, want := range map[string]bool{
		"AXTextField": false, "AXTextArea": false, "Edit": false, "ComboBox": false,
		"AXStaticText": true, "AXGroup": true,
	} {
		c := &cuaSession{snapshots: newSnapshotRows(new(atomic.Uint64))}
		c.snapshots.record(windowRead{Snapshot: "s00000001", PID: 42, Window: 9, Tree: "- [1] " + role + " \"Search\""})
		if got := c.shouldNotePagePress("s00000001:1"); got != want {
			t.Errorf("page press note for %s = %t, want %t", role, got, want)
		}
		for _, rawSpec := range []string{"off", "-human_page_bg"} {
			m := &Manager{uiFeatures: computerconfig.ParseUIFeatures(rawSpec)}
			cOff := &cuaSession{op: &operation{manager: m}, snapshots: newSnapshotRows(new(atomic.Uint64))}
			cOff.snapshots.record(windowRead{Snapshot: "s00000001", PID: 42, Window: 9, Tree: "- [1] " + role + " \"Search\""})
			if !cOff.shouldNotePagePress("s00000001:1") {
				t.Errorf("rollback %q page press note for %s = false, want true", rawSpec, role)
			}
		}
	}
}

func TestCuaCallTimingStatus(t *testing.T) {
	for _, tt := range []struct {
		structured string
		code       string
	}{
		{`{"code":"background_unavailable"}`, "background_unavailable"},
		{`{"error":{"code":"driver:window.missing-1"}}`, "driver:window.missing-1"},
		{`{"code":"private field value"}`, ""},
		{`{"code":"` + strings.Repeat("a", 65) + `"}`, ""},
		{`{"code":"bad\nmessage"}`, ""},
	} {
		raw := json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"private"}],"structuredContent":` + tt.structured + `}`)
		callFailed, driverFailed, code, _ := cuaTimingStatus(raw, nil)
		if !callFailed || !driverFailed || code != tt.code {
			t.Errorf("timing status = (%t,%t,%q), want (true,true,%q)", callFailed, driverFailed, code, tt.code)
		}
	}
	raw := json.RawMessage(`{"isError":false,"structuredContent":{"code":"ignored"}}`)
	for _, err := range []error{nil, errors.New("transport")} {
		callFailed, driverFailed, code, _ := cuaTimingStatus(raw, err)
		if callFailed != (err != nil) || driverFailed || code != "" {
			t.Errorf("timing status with err=%v = (%t,%t,%q)", err, callFailed, driverFailed, code)
		}
	}
	// Go-level refusal before driver (output == nil) must report driver_failed=false
	// and preserve the structured Go error code in driver_code.
	if callFailed, driverFailed, code, subcode := cuaTimingStatus(nil, codedError("COMPUTER_INPUT_NOT_SENT", "blocked by front window")); !callFailed || driverFailed || code != "COMPUTER_INPUT_NOT_SENT" || subcode != "" {
		t.Fatalf("cuaTimingStatus on nil output Go error = (%t,%t,%q,%q), want (true,false,COMPUTER_INPUT_NOT_SENT,\"\")", callFailed, driverFailed, code, subcode)
	}
	// Rewritten Windows refusal preserves both COMPUTER_INPUT_NOT_SENT and driver_subcode.
	rewritten := windowsRefusedResult("scroll", json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"refused"}],"structuredContent":{"code":"background_unavailable"}}`))
	if callFailed, driverFailed, code, subcode := cuaTimingStatus(rewritten, nil); !callFailed || !driverFailed || code != "COMPUTER_INPUT_NOT_SENT" || subcode != "background_unavailable" {
		t.Fatalf("cuaTimingStatus on windowsRefusedResult = (%t,%t,%q,%q), want (true,true,COMPUTER_INPUT_NOT_SENT,background_unavailable)", callFailed, driverFailed, code, subcode)
	}

	// Failed textResultTools replies run through withoutStructured inside finishInput
	// before cuaSession.call's timing defer and before returning to uiExecution.dispatch.
	withBulkyTree := json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Window 77 gone"}],"structuredContent":{"code":"COMPUTER_WINDOW_NOT_FOUND","tree_markdown":"huge","elements":[{"element_index":1}]}}`)
	compactedTreeErr := withoutStructured(withBulkyTree)
	if strings.Contains(string(compactedTreeErr), "tree_markdown") || strings.Contains(string(compactedTreeErr), "element_index") {
		t.Fatalf("expected bulky tree fields stripped from failed structuredContent: %s", compactedTreeErr)
	}
	if !strings.Contains(string(compactedTreeErr), `"error":"Window 77 gone"`) {
		t.Fatalf("expected human-readable error retained in compact structuredContent: %s", compactedTreeErr)
	}
	if callFailed, driverFailed, code, _ := cuaTimingStatus(compactedTreeErr, nil); !callFailed || !driverFailed || code != "COMPUTER_WINDOW_NOT_FOUND" {
		t.Fatalf("cuaTimingStatus after withoutStructured = (%t,%t,%q), want (true,true,COMPUTER_WINDOW_NOT_FOUND)", callFailed, driverFailed, code)
	}

	withScriptCalls := json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Script failed at call 1"}],"structuredContent":{"error":{"code":"driver:window.missing-1","kind":"runtime"},"calls":[{"call":1,"op":"click"}]}}`)
	compactedScriptErr := withoutStructured(withScriptCalls)
	if strings.Contains(string(compactedScriptErr), `"calls"`) {
		t.Fatalf("expected bulky script call log stripped from failed structuredContent: %s", compactedScriptErr)
	}
	if callFailed, driverFailed, code, _ := cuaTimingStatus(compactedScriptErr, nil); !callFailed || !driverFailed || code != "driver:window.missing-1" {
		t.Fatalf("cuaTimingStatus on nested error.code after withoutStructured = (%t,%t,%q), want (true,true,driver:window.missing-1)", callFailed, driverFailed, code)
	}

	permDenied := withoutStructured(json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Accessibility denied"}],"structuredContent":{"degraded_reason":"accessibility_permission_denied","elements":[]}}`))
	if !isPermissionDeniedDriverReply(permDenied) {
		t.Fatalf("expected isPermissionDeniedDriverReply preserved across withoutStructured: %s", permDenied)
	}

	noErrorMeta := withoutStructured(json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"plain failure"}],"structuredContent":{"elements":[]}}`))
	if strings.Contains(string(noErrorMeta), "structuredContent") {
		t.Fatalf("expected empty failed structuredContent removed completely: %s", noErrorMeta)
	}
}
