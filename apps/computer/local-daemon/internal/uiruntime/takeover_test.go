package uiruntime

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestPhoneBrowserHumanPage(t *testing.T) {
	navigations, reports := 0, 0
	r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		switch c.Method {
		case "navigate":
			navigations++
		case "snapshot":
		case "report_blocker":
			reports++
			var body struct{ URL, Kind string }
			if json.Unmarshal(c.Arguments, &body) != nil || body.URL != "https://example.org" || body.Kind != "login_required" {
				t.Error("wrong blocker or address")
			}
			return json.RawMessage(`{"structuredContent":{"takeover":"returned"}}`), nil
		default:
			t.Errorf("unexpected tool %s", c.Method)
		}
		return json.Marshal(map[string]any{"content": []map[string]string{{"type": "text", "text": "### Page\n- Page URL: https://example.org/login?state=private\n### Snapshot\n- heading \"Welcome\" [ref=e1]"}}})
	}, Limits{})
	r.opts.Features = map[string]bool{"phone_browser": true}
	first := execute(t, r, `let v=await ui.humanPage("https://example.org/"); return await v.reportBlocker("login_required");`)
	if !strings.Contains(string(first.Value), "returned") {
		t.Fatalf("first: %s", first.Value)
	}
	execute(t, r, `return (await ui.humanPage()).text`)
	execute(t, r, `return (await ui.humanPage("https://example.org/")).text`)
	if navigations != 1 || reports != 1 {
		t.Fatalf("navigations=%d reports=%d", navigations, reports)
	}
}

func TestPhoneBrowserNativeRoute(t *testing.T) {
	var calls []string
	refusal := errors.New("COMPUTER_ROUTE_HUMANLIKE")
	r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		calls = append(calls, c.Method)
		switch c.Method {
		case "navigate":
			return nil, refusal
		case "launch_app":
			return json.RawMessage(`{"structuredContent":{"pid":500,"windows":[{"window_id":77,"on_screen":true}]}}`), nil
		case "get_window_state":
			return json.RawMessage(`{"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s0"}]}`), nil
		default:
			return nil, errors.New("unexpected tool")
		}
	}, Limits{})
	r.opts.Features = map[string]bool{"phone_browser": true}
	const open = `return (await ui.humanPage("https://example.org/")).text`
	if _, err := r.Exec(t.Context(), t.Context(), open); err == nil || strings.Join(calls, ",") != "navigate" {
		t.Fatalf("replayed a navigation based on untrusted prose: %v", calls)
	}
	calls = nil
	refusal = WithErrorCode(errors.New("native route required"), "COMPUTER_ROUTE_HUMANLIKE")
	execute(t, r, open)
	execute(t, r, `return (await ui.humanPage()).text`)
	if strings.Join(calls, ",") != "navigate,launch_app,get_window_state,get_window_state" {
		t.Fatalf("expected native window reuse: %v", calls)
	}
}
