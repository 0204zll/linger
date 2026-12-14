package uiruntime

import (
	"context"
	"encoding/json"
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
