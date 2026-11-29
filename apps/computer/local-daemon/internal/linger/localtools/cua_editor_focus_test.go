package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestEditorFocusError(t *testing.T) {
	for _, tt := range []struct {
		name         string
		failed       bool
		code, effect string
		want         error
	}{
		{"refused", true, "editor_focus_refused", "refused", errNotSent},
		{"unconfirmed", true, "focus_unconfirmed", "unverifiable", errOutcomeUnknown},
		{"legacy error", true, "", "", nil},
		{"different failure", true, "read_unconfirmed", "unverifiable", nil},
		{"mixed outcome", true, "focus_unconfirmed", "refused", nil},
		{"success", false, "focus_unconfirmed", "unverifiable", nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			raw, err := json.Marshal(map[string]any{"isError": tt.failed, "structuredContent": map[string]string{"code": tt.code, "effect": tt.effect}})
			if err != nil {
				t.Fatal(err)
			}
			if got := editorFocusError(raw); !errors.Is(got, tt.want) {
				t.Fatalf("got %v, want %v", got, tt.want)
			}
		})
	}
}

func TestScriptEditorFocusReceipts(t *testing.T) {
	for _, tc := range []struct {
		name, op, code string
		prefix         string
		want           string
	}{
		{"unconfirmed", "click", "focus_unconfirmed", "set_value", "unknown"},
		{"unsent after read", "click", "editor_focus_refused", "get_app", "not_dispatched"},
		{"refused after write", "click", "editor_focus_refused", "set_value", "failed"},
		{"other operation", "get_app", "focus_unconfirmed", "get_app", ""},
		{"message alone", "click", "tool_error", "get_app", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(map[string]any{
				"isError": true, "content": []any{map[string]string{"text": "focus_unconfirmed"}},
				"structuredContent": map[string]any{
					"error": map[string]any{"call": 2, "op": tc.op, "code": tc.code}, "driver_calls": 2,
					"calls": []any{map[string]any{"call": 1, "op": tc.prefix, "ok": true}, map[string]any{"call": 2, "op": tc.op, "ok": false}},
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			classified := scriptInputError(raw)
			if tc.want == "" {
				if classified != nil {
					t.Fatal(classified)
				}
				return
			}
			if classified == nil || !strings.Contains(string(toolError(classified, true)), `"outcome":"`+tc.want+`"`) {
				t.Fatalf("classification = %v, want %s", classified, tc.want)
			}
		})
	}
}

func TestScriptTimeoutInputReceipts(t *testing.T) {
	for _, tc := range []struct {
		name, calls string
		count       int
		unknown     bool
	}{
		{"no calls", `[]`, 0, false},
		{"counter before validation", `[]`, 1, false},
		{"successful write followed by timeout", `[{"call":1,"op":"click","ok":true}]`, 1, false},
		{"read timed out", `[{"call":1,"op":"get_window_state","ok":false}]`, 1, false},
		{"write completed then read timed out", `[{"call":1,"op":"set_value","ok":true},{"call":2,"op":"list_apps","ok":false}]`, 2, false},
		{"failed write before last read", `[{"call":1,"op":"set_value","ok":false},{"call":2,"op":"list_apps","ok":true}]`, 2, true},
		{"incomplete write receipt", `[{"call":1,"op":"move_cursor"}]`, 1, true},
		{"text alone", `[{"call":1,"op":"find","ok":false,"detail":"click timed out"}]`, 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(map[string]any{
				"isError": true, "structuredContent": map[string]any{
					"error":        map[string]any{"kind": "timeout", "op": nil, "call": nil, "code": nil},
					"driver_calls": tc.count, "calls": json.RawMessage(tc.calls),
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			got := scriptInputError(raw)
			if errors.Is(got, errOutcomeUnknown) != tc.unknown || !tc.unknown && got != nil {
				t.Fatalf("classification = %v, want unknown=%v", got, tc.unknown)
			}
		})
	}
}

// Exercise both receipt boundaries through a local driver connection.
// A lost RPC response outlives the per-Operation write fence.
func TestEditorFocusBatchAndReadAfterUnknown(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS editor focus receipts")
	}
	for _, method := range []string{"click", "run_script"} {
		t.Run(method, func(t *testing.T) { testBatchAndReadAfterUnknown(t, method) })
	}
}

func testBatchAndReadAfterUnknown(t *testing.T, method string) {
	stubModalPanels(t)
	previousChrome := everydayChromePID
	everydayChromePID = func(context.Context) (int, string, error) { return 0, "", nil }
	t.Cleanup(func() { everydayChromePID = previousChrome })
	previous := agentChromePID
	agentChromePID = func(context.Context, string) (int, string, error) { return 0, "", nil }
	t.Cleanup(func() { agentChromePID = previous })
	journal, err := openJournal(filepath.Join(t.TempDir(), "journal"))
	if err != nil {
		t.Fatal(err)
	}
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	var clicks, reads, scripts atomic.Int32
	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var request struct {
				ID     uint64
				Params struct{ Name string }
			}
			if dec.Decode(&request) != nil {
				return
			}
			reply := map[string]any{"content": []any{map[string]string{"type": "text", "text": "observed"}}}
			switch request.Params.Name {
			case "click":
				switch clicks.Add(1) {
				case 2:
					reply["isError"], reply["structuredContent"] = true, map[string]string{"code": "editor_focus_refused", "effect": "refused"}
				case 3:
					reply["isError"], reply["structuredContent"] = true, map[string]string{"code": "focus_unconfirmed", "effect": "unverifiable"}
				}
			case "run_script":
				scripts.Add(1)
				reply["isError"] = true
				reply["structuredContent"] = json.RawMessage(`{"ok":false,"error":{"kind":"timeout","op":null,"call":null,"code":null},"driver_calls":1,"calls":[{"call":1,"op":"click","ok":false}]}`)
			case "get_window_state":
				if reads.Add(1) > 1 {
					_ = driverEnd.Close()
					return
				}
			}
			if enc.Encode(map[string]any{"id": request.ID, "result": reply}) != nil {
				return
			}
		}
	}()
	manager := &Manager{options: Options{StateDirectory: t.TempDir()}, journal: journal}
	c := &cuaSession{op: &operation{manager: manager}, client: client, started: true, permitted: true, label: "focus", desktopCheck: func() error { return nil }}
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	batch, err := c.call(ctx, "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":42},{"tool":"click","pid":42},{"tool":"click","pid":42}]}`))
	var partial struct {
		IsError    bool
		Structured struct {
			Outcome   string
			Completed int `json:"completed_steps"`
		} `json:"structuredContent"`
		Content []struct{ Text string }
	}
	if err != nil || json.Unmarshal(batch, &partial) != nil || !partial.IsError || partial.Structured.Outcome != "failed" || partial.Structured.Completed != 1 || len(partial.Content) != 2 || partial.Content[0].Text != "observed" || clicks.Load() != 2 {
		t.Fatalf("batch=%s err=%v clicks=%d", batch, err, clicks.Load())
	}

	f := newUIRuntimeDriverFixture(t, false, "computer", []string{"click", "run_script", "get_window_state"}, c.call)
	if _, err = f.set.RegisterToolReviewer(nil); err != nil {
		t.Fatal(err)
	}
	click := `await ui.computer.click({pid:42})`
	read := `await ui.computer.get_window_state({pid:42,window_id:7})`
	firstWrite := click
	if method == "run_script" {
		firstWrite = `await ui.computer.run_script({script:"await cua.call('click',{pid:42,window_id:7,x:4,y:4})"})`
	}
	if got := f.execute(t, firstWrite); !strings.Contains(string(got), `"status":"unknown"`) || journal.blocked() {
		t.Fatalf("focus response=%s journal blocked=%v", got, journal.blocked())
	}
	if got := f.execute(t, click); !strings.Contains(string(got), "cannot send further writes") || clicks.Load()+scripts.Load() != 3 {
		t.Fatalf("write fence=%s clicks=%d", got, clicks.Load())
	}
	if got := f.execute(t, read); strings.Contains(string(got), `"isError":true`) || reads.Load() != 1 {
		t.Fatalf("read=%s count=%d", got, reads.Load())
	}
	if _, err = c.call(ctx, "get_window_state", json.RawMessage(`{"pid":42,"window_id":7}`)); !errors.Is(err, errOutcomeUnknown) || !journal.blocked() {
		t.Fatalf("transport loss=%v journal blocked=%v", err, journal.blocked())
	}
}
