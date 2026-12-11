package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

func TestUIHelpSingleMethodAndCompactIndex(t *testing.T) {
	t.Parallel()
	catalog := []tool{
		{
			Name:        "click",
			Description: "Click an element by token or role and name. Extra trailing sentence.",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"pid":{"type":"integer"},"element_token":{"type":"string"}},"required":["pid"]}`),
		},
		{
			Name:        "type_text",
			Description: "Type text into focused control.",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"pid":{"type":"integer"},"text":{"type":"string"}},"required":["pid","text"]}`),
		},
	}

	makeExec := func(guideV2 bool) *uiExecution {
		f := computerconfig.DefaultUIFeatures()
		f.GuideV2 = guideV2
		return &uiExecution{
			endpoints: map[string]mcpproxy.ToolEndpoint{
				"computer": {Name: "computer", URL: "http://127.0.0.1:0/computer"},
			},
			catalogs: map[string][]tool{
				"computer": catalog,
			},
			features: f,
			goos:     "darwin",
		}
	}

	// guide_v2 enabled: namespace help returns compact method index without schemas.
	uV2 := makeExec(true)
	rawIdx, err := uV2.helpWithArgs(context.Background(), "computer", nil)
	if err != nil {
		t.Fatalf("help index error: %v", err)
	}
	if strings.Contains(string(rawIdx), `"inputSchema"`) {
		t.Fatalf("guide_v2 index should omit full inputSchema, got: %s", rawIdx)
	}
	if !strings.Contains(string(rawIdx), `"click"`) || !strings.Contains(string(rawIdx), `"type_text"`) {
		t.Fatalf("guide_v2 index missing method names: %s", rawIdx)
	}

	// Single-method lookup via args or dotted topic returns exact schema.
	for _, tc := range []struct {
		topic string
		args  json.RawMessage
	}{
		{topic: "computer", args: json.RawMessage(`{"method":"click"}`)},
		{topic: "computer.click", args: nil},
	} {
		rawOne, err := uV2.helpWithArgs(context.Background(), tc.topic, tc.args)
		if err != nil {
			t.Fatalf("single-method help(%q, %s) error: %v", tc.topic, tc.args, err)
		}
		if !strings.Contains(string(rawOne), `"inputSchema"`) || !strings.Contains(string(rawOne), `"click"`) {
			t.Fatalf("single-method help missing click schema: %s", rawOne)
		}
		if strings.Contains(string(rawOne), `"type_text"`) {
			t.Fatalf("single-method help leaked unrelated method: %s", rawOne)
		}
	}

	// guide_v2 disabled (rollback): returns legacy full schema array.
	uOff := makeExec(false)
	rawLegacy, err := uOff.helpWithArgs(context.Background(), "computer", nil)
	if err != nil {
		t.Fatalf("legacy help error: %v", err)
	}
	if !strings.Contains(string(rawLegacy), `"inputSchema"`) || !strings.Contains(string(rawLegacy), `"type_text"`) {
		t.Fatalf("rollback guide_v2=false should preserve full schema list: %s", rawLegacy)
	}

	// 2-arg ui.help stays recognized as pure help.
	if !isPureUIHelpScript(`return await ui.help("computer", "click");`) {
		t.Fatal("2-arg ui.help must be recognized as pure help")
	}
	if !isPureUIHelpScript(`return await ui.help("computer.click");`) {
		t.Fatal("dotted ui.help must be recognized as pure help")
	}
}

func TestUIPlaybookV2IsLeanerThanLegacyAndPreservesSafety(t *testing.T) {
	t.Parallel()
	for _, targetOS := range []string{"darwin", "windows", "linux"} {
		legacy := buildUIPlaybook(targetOS, true, true)
		v2 := buildUIPlaybookV2(targetOS, true, true)
		if len(v2) >= len(legacy) {
			t.Fatalf("%s buildUIPlaybookV2 (%d B) should be leaner than legacy (%d B)", targetOS, len(v2), len(legacy))
		}
		for _, mustHave := range []string{
			"reportBlocker",
			"COMPUTER_BOT_WALL",
			"v.expect",
			"ui.humanPage",
			"v.fill([{type, name, value}, ...])",
			"local variables (v, app) do not persist across calls",
		} {
			if !strings.Contains(v2, mustHave) {
				t.Fatalf("%s buildUIPlaybookV2 missing %q", targetOS, mustHave)
			}
		}
		if targetOS == "linux" {
			if !strings.Contains(v2, "{tool: 'click_element', element: n}") {
				t.Fatalf("linux buildUIPlaybookV2 missing run_actions tool/element schema, got: %s", v2)
			}
		}
	}

	for _, mustHave := range []string{
		"let v = await ui.page(url); return v;",
		"const app = await ui.app(name); let v = await app.observe(); return v;",
		"never `text(v)` inside `code`",
		"local variables do not persist across calls",
		"yield_time_ms: 30000",
	} {
		if !strings.Contains(CodexUIExecDirectGuide, mustHave) {
			t.Fatalf("CodexUIExecDirectGuide missing %q", mustHave)
		}
	}
}
