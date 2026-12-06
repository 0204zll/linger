package uiruntime

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestLinuxComputerRunActionsAndClickElementNormalization(t *testing.T) {
	var linuxCalls []Call
	rLinux := nodeRuntimeForPlatform(t, "linux", func(_ context.Context, c Call) (json.RawMessage, error) {
		linuxCalls = append(linuxCalls, c)
		return json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`), nil
	}, Limits{})

	execute(t, rLinux, `
await ui.computer.click({element: 5});
await ui.computer.run_actions({
  actions: [
    {type: "click_element", element: 9},
    {action: "type_text", text: "128"},
    {type: "click", element: 3},
    {tool: "click", x: 10, y: 20}
  ]
});
return true;
`)
	if len(linuxCalls) != 2 {
		t.Fatalf("expected 2 linux computer calls, got %d", len(linuxCalls))
	}
	if linuxCalls[0].Method != "click_element" || string(linuxCalls[0].Arguments) != `{"element":5}` {
		t.Fatalf("unexpected normalized click call: method=%s args=%s", linuxCalls[0].Method, linuxCalls[0].Arguments)
	}
	gotBatch := string(linuxCalls[1].Arguments)
	for _, want := range []string{
		`{"element":9,"tool":"click_element"}`,
		`{"text":"128","tool":"type_text"}`,
		`{"element":3,"tool":"click_element"}`,
		`{"tool":"click","x":10,"y":20}`,
	} {
		if !strings.Contains(gotBatch, want) {
			t.Fatalf("linux run_actions wire payload missing %s: %s", want, gotBatch)
		}
	}
	if strings.Contains(gotBatch, `"type":`) || strings.Contains(gotBatch, `"action":`) {
		t.Fatalf("linux run_actions wire payload retained alias keys: %s", gotBatch)
	}

	// Verify macOS keeps {tool: "click", action: "increment"} untouched.
	var macCalls []Call
	rMac := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		macCalls = append(macCalls, c)
		return json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`), nil
	}, Limits{})
	execute(t, rMac, `
await ui.computer.run_actions({
  actions: [{tool: "click", pid: 42, element_token: "s1:3", action: "increment"}]
});
return true;
`)
	if len(macCalls) != 1 || !strings.Contains(string(macCalls[0].Arguments), `"action":"increment"`) {
		t.Fatalf("darwin run_actions altered action parameter: %+v", macCalls)
	}

	// Verify raw ui.computer results expose non-enumerable .text and String(w)
	// while preserving wire JSON when returned directly.
	rText := nodeRuntimeForPlatform(t, "linux", func(_ context.Context, _ Call) (json.RawMessage, error) {
		return json.RawMessage(`{"content":[{"type":"text","text":"{\"window\":\"Calc\"}"},{"type":"text","text":"[1] text \"Display\" = \"0\""}]}`), nil
	}, Limits{})
	resText := execute(t, rText, `
const w = await ui.computer.get_window_state({});
return { textProp: w.text, strProp: String(w), keys: Object.keys(w), raw: w };
`)
	var parsed struct {
		TextProp string   `json:"textProp"`
		StrProp  string   `json:"strProp"`
		Keys     []string `json:"keys"`
		Raw      struct {
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"raw"`
	}
	if err := json.Unmarshal(resText.Value, &parsed); err != nil {
		t.Fatalf("unmarshal result: %v (%s)", err, resText.Value)
	}
	wantJoined := "{\"window\":\"Calc\"}\n[1] text \"Display\" = \"0\""
	if parsed.TextProp != wantJoined || parsed.StrProp != wantJoined {
		t.Fatalf("unexpected text/str projection: %+v", parsed)
	}
	if len(parsed.Keys) != 1 || parsed.Keys[0] != "content" || len(parsed.Raw.Content) != 2 {
		t.Fatalf("unexpected enumerable keys or raw content: %+v", parsed)
	}
}

func TestLinuxRightClickElementNotRewrittenAndOwnPropertiesPreserved(t *testing.T) {
	// Non-left button must not be rewritten to click_element, while button:"left" normalizes cleanly.
	var calls []Call
	rLinux := nodeRuntimeForPlatform(t, "linux", func(_ context.Context, c Call) (json.RawMessage, error) {
		calls = append(calls, c)
		return json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`), nil
	}, Limits{})
	execute(t, rLinux, `
await ui.computer.click({element: 5, button: "right"});
await ui.computer.click({element: 6, button: "left"});
await ui.computer.run_actions({
  actions: [
    {type: "click", element: 7, button: "right"},
    {type: "click", element: 8, button: "left"}
  ]
});
return true;
`)
	if len(calls) != 3 {
		t.Fatalf("expected 3 calls, got %d", len(calls))
	}
	if calls[0].Method != "click" || !strings.Contains(string(calls[0].Arguments), `"button":"right"`) {
		t.Fatalf("right-click element should stay method=click with button=right, got method=%s args=%s", calls[0].Method, calls[0].Arguments)
	}
	if calls[1].Method != "click_element" || string(calls[1].Arguments) != `{"element":6}` {
		t.Fatalf("left-click element should normalize to click_element without button, got method=%s args=%s", calls[1].Method, calls[1].Arguments)
	}
	batchJSON := string(calls[2].Arguments)
	if !strings.Contains(batchJSON, `{"element":7,"button":"right","tool":"click"}`) {
		t.Fatalf("batch right-click element should stay tool=click with button=right: %s", batchJSON)
	}
	if !strings.Contains(batchJSON, `{"element":8,"tool":"click_element"}`) {
		t.Fatalf("batch left-click element should normalize to click_element: %s", batchJSON)
	}

	// Own "toString" or "text" fields from driver JSON must survive JSON.stringify,
	// and assigning w.text = "summary" on ordinary results must succeed in strict mode.
	callIdx := 0
	rProps := nodeRuntimeForPlatform(t, "linux", func(_ context.Context, _ Call) (json.RawMessage, error) {
		callIdx++
		if callIdx == 1 {
			return json.RawMessage(`{"content":[],"toString":"driver-field"}`), nil
		}
		return json.RawMessage(`{"content":[{"type":"text","text":"initial"}]}`), nil
	}, Limits{})
	resProps := execute(t, rProps, `
const first = await ui.computer.get_window_state({});
const second = await ui.computer.get_window_state({});
second.text = "summary";
return {
  firstKeys: Object.keys(first),
  firstJSON: JSON.stringify(first),
  secondText: second.text
};
`)
	var gotProps struct {
		FirstKeys  []string `json:"firstKeys"`
		FirstJSON  string   `json:"firstJSON"`
		SecondText string   `json:"secondText"`
	}
	if err := json.Unmarshal(resProps.Value, &gotProps); err != nil {
		t.Fatalf("unmarshal props result: %v (%s)", err, resProps.Value)
	}
	if !strings.Contains(gotProps.FirstJSON, `"toString":"driver-field"`) {
		t.Fatalf("driver own toString field disappeared from JSON.stringify: %s", gotProps.FirstJSON)
	}
	if gotProps.SecondText != "summary" {
		t.Fatalf("expected w.text assignment to persist 'summary', got %q", gotProps.SecondText)
	}
}
