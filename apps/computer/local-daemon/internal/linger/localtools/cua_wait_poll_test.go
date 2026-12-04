package localtools

import (
	"context"
	"encoding/json"
	"net"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
)

func TestWaitPollStripsFieldSkipsModalPanelsAndPropagatesDegradedAndClosed(t *testing.T) {
	journal, err := openJournal(filepath.Join(t.TempDir(), "journal"))
	if err != nil {
		t.Fatal(err)
	}
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{
		stdin:     clientEnd,
		stdout:    clientEnd,
		stop:      func() {},
		done:      make(chan struct{}),
		exited:    make(chan struct{}),
		pending:   map[uint64]chan rpcReply{},
		writeSlot: make(chan struct{}, 1),
	}
	close(client.exited)
	go client.read()
	t.Cleanup(func() {
		_ = driverEnd.Close()
		_ = clientEnd.Close()
		<-client.done
	})

	var (
		mu           sync.Mutex
		mode         = "normal"
		windowOpen   = true
		receivedArgs []map[string]any
		panelCalls   atomic.Int32
		opaque       = 1.0
	)
	origPanels := modalPanels
	modalPanels = func(context.Context, int) ([]modalPanel, error) {
		panelCalls.Add(1)
		return []modalPanel{
			{WindowID: 99, Title: "Save", Layer: modalPanelLayer, Width: 500, Height: 400, Alpha: &opaque},
		}, nil
	}
	t.Cleanup(func() { modalPanels = origPanels })

	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64 `json:"id"`
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			if dec.Decode(&req) != nil {
				return
			}
			var reply map[string]any
			switch req.Params.Name {
			case "get_window_state":
				mu.Lock()
				argsCopy := make(map[string]any, len(req.Params.Arguments))
				for k, v := range req.Params.Arguments {
					argsCopy[k] = v
				}
				receivedArgs = append(receivedArgs, argsCopy)
				curMode := mode
				mu.Unlock()
				switch curMode {
				case "degraded":
					reply = map[string]any{
						"content": []map[string]string{{
							"type": "text",
							"text": "window_id=7 pid=42 size=900x448 elements=0\n\n",
						}},
						"structuredContent": map[string]any{
							"degraded_reason": "ax_timeout",
							"element_count":   0,
						},
					}
				case "closed":
					reply = map[string]any{
						"content": []map[string]string{{
							"type": "text",
							"text": "window_id=7 pid=42 size=900x448 elements=0\n\n",
						}},
						"structuredContent": map[string]any{
							"element_count": 0,
						},
					}
				default:
					reply = map[string]any{
						"content": []map[string]string{{
							"type": "text",
							"text": "window_id=7 pid=42 snapshot_id=s01\n- [1] AXStaticText \"Working\"",
						}},
						"structuredContent": map[string]any{
							"snapshot_id":   "s01",
							"pid":           42,
							"window_id":     7,
							"tree_markdown": "- [1] AXStaticText \"Working\"",
						},
					}
				}
			case "list_windows":
				mu.Lock()
				open := windowOpen
				mu.Unlock()
				windows := []map[string]any{}
				if open {
					windows = append(windows, map[string]any{
						"window_id":    7,
						"pid":          42,
						"app_name":     "App",
						"title":        "Doc",
						"layer":        0,
						"is_on_screen": true,
						"bounds":       map[string]any{"width": 900, "height": 448},
					})
				}
				reply = map[string]any{
					"content":           []map[string]string{{"type": "text", "text": "Listed windows."}},
					"structuredContent": map[string]any{"windows": windows},
				}
			default:
				reply = map[string]any{"content": []map[string]string{{"type": "text", "text": "ok"}}}
			}
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()

	var gen atomic.Uint64
	manager := &Manager{options: Options{StateDirectory: t.TempDir()}, journal: journal}
	c := &cuaSession{
		op:           &operation{manager: manager},
		client:       client,
		snapshots:    newSnapshotRows(&gen),
		started:      true,
		permitted:    true,
		label:        "wait-poll",
		desktopCheck: func() error { return nil },
	}

	// 1. wait_poll: true strips wait_poll before forwarding to driver and skips modalPanels lookup.
	res1, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":42,"window_id":7,"include_screenshot":false,"wait_poll":true}`))
	if err != nil {
		t.Fatalf("wait_poll get_window_state failed: %v", err)
	}
	mu.Lock()
	if len(receivedArgs) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 driver call, got %d", len(receivedArgs))
	}
	if _, leaked := receivedArgs[0]["wait_poll"]; leaked {
		mu.Unlock()
		t.Fatalf("wait_poll leaked to cua-driver: %+v", receivedArgs[0])
	}
	mu.Unlock()
	if panelCalls.Load() != 0 {
		t.Fatalf("wait_poll=true must skip modalPanels lookup, got %d calls", panelCalls.Load())
	}
	var parsed1 map[string]any
	if err := json.Unmarshal(res1, &parsed1); err != nil {
		t.Fatal(err)
	}
	if _, hasStructured := parsed1["structuredContent"]; hasStructured {
		t.Fatalf("expected structuredContent stripped, got %s", res1)
	}

	// 2. Normal get_window_state (without wait_poll) still runs modalPanels on macOS.
	res2, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":42,"window_id":7,"include_screenshot":false}`))
	if err != nil {
		t.Fatalf("normal get_window_state failed: %v", err)
	}
	if runtime.GOOS == "darwin" {
		if panelCalls.Load() != 1 {
			t.Fatalf("expected normal get_window_state to query modalPanels once, got %d", panelCalls.Load())
		}
		var meta2 struct {
			Meta struct {
				ModalWindowIDs []uint32 `json:"modal_window_ids"`
			} `json:"_meta"`
		}
		if err := json.Unmarshal(res2, &meta2); err != nil {
			t.Fatal(err)
		}
		if len(meta2.Meta.ModalWindowIDs) != 1 || meta2.Meta.ModalWindowIDs[0] != 99 {
			t.Fatalf("expected _meta.modal_window_ids=[99] on normal get_window_state, got %+v (raw=%s)", meta2.Meta.ModalWindowIDs, res2)
		}
	}

	// 3. wait_poll: true with degraded_reason preserves _meta.degraded_reason after withoutStructured
	//    and skips modalPanels when the window is still open.
	panelCalls.Store(0)
	mu.Lock()
	mode = "degraded"
	windowOpen = true
	receivedArgs = nil
	mu.Unlock()
	res3, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":42,"window_id":7,"include_screenshot":false,"wait_poll":true}`))
	if err != nil {
		t.Fatalf("degraded wait_poll get_window_state failed: %v", err)
	}
	mu.Lock()
	if len(receivedArgs) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 degraded driver call, got %d", len(receivedArgs))
	}
	if _, leaked := receivedArgs[0]["wait_poll"]; leaked {
		mu.Unlock()
		t.Fatalf("wait_poll leaked to cua-driver on degraded call: %+v", receivedArgs[0])
	}
	mu.Unlock()
	if panelCalls.Load() != 0 {
		t.Fatalf("expected 0 modalPanels calls for live degraded wait_poll window, got %d", panelCalls.Load())
	}
	var parsed3 struct {
		Structured json.RawMessage `json:"structuredContent"`
		Meta       struct {
			DegradedReason string `json:"degraded_reason"`
			WindowClosed   bool   `json:"window_closed"`
		} `json:"_meta"`
	}
	if err := json.Unmarshal(res3, &parsed3); err != nil {
		t.Fatal(err)
	}
	if len(parsed3.Structured) != 0 {
		t.Fatalf("expected structuredContent stripped on degraded reply, got %s", res3)
	}
	if parsed3.Meta.DegradedReason != "ax_timeout" {
		t.Fatalf("expected _meta.degraded_reason=ax_timeout, got %+v (raw=%s)", parsed3.Meta, res3)
	}
	if parsed3.Meta.WindowClosed {
		t.Fatalf("live window must not be marked window_closed: %s", res3)
	}

	// 4. wait_poll: true still detects _meta.window_closed when an empty window disappears on macOS.
	if runtime.GOOS == "darwin" {
		mu.Lock()
		mode = "closed"
		windowOpen = false
		mu.Unlock()
		res4, err := c.call(t.Context(), "get_window_state", json.RawMessage(`{"pid":42,"window_id":7,"include_screenshot":false,"wait_poll":true}`))
		if err != nil {
			t.Fatalf("closed wait_poll get_window_state failed: %v", err)
		}
		var parsed4 struct {
			Meta struct {
				WindowClosed bool `json:"window_closed"`
			} `json:"_meta"`
		}
		if err := json.Unmarshal(res4, &parsed4); err != nil {
			t.Fatal(err)
		}
		if !parsed4.Meta.WindowClosed {
			t.Fatalf("expected _meta.window_closed=true on closed wait_poll window, got %s", res4)
		}
	}
}
