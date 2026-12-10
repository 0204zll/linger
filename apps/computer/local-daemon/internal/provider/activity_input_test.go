package provider

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestToolActivityPublishesDisplayInput(t *testing.T) {
	for _, tc := range []struct {
		tool, key string
		value     any
	}{
		{"exec_command", "cmd", "git status --short"},
		{"exec_command", "command", "git diff --stat"},
		{"read_multiple_files", "paths", []any{"src/app.tsx", "src/main.tsx"}},
		{"read_file", "path", "src/app.tsx"},
		{"NotebookEdit", "notebook_path", "notebooks/analysis.ipynb"},
		{"apply_patch", "path", "src/app.tsx"},
		{"search", "query", "runtime status"},
		{"open_url", "url", "https://example.com"},
		{"send_message", "room_id", "room-1"},
		{"spawn_agent", "task_name", "review"},
		{"view_image", "path", "preview.png"},
		{"sleep", "duration_ms", float64(1000)},
		{"update_plan", "plan", []any{map[string]any{"step": "Verify", "status": "pending"}}},
		{"mcp__computer__launch_app", "bundle_id", "com.apple.TextEdit"},
		{"mcp__computer__launch_app", "urls", []any{"https://www.example.com/"}},
		{"mcp__computer__click", "role", "AXButton"},
		{"mcp__computer__click", "name", "Save"},
		{"mcp__computer__scroll", "direction", "down"},
		{"mcp__computer__press_key", "key", "return"},
		{"mcp__computer__hotkey", "keys", []any{"cmd", "s"}},
		{"mcp__computer__run_script", "script", "tell application \"Finder\" to activate"},
	} {
		t.Run(tc.tool, func(t *testing.T) {
			projection := eventProjection{operationID: "operation"}
			events := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "call", ToolName: tc.tool, Input: map[string]any{tc.key: tc.value, "password": "private-value", "body": "private-message"}})
			wire, err := json.Marshal(events[1])
			if err != nil {
				t.Fatal(err)
			}
			var activity struct {
				Content []struct{ Label, Format, Content string }
			}
			if err := json.Unmarshal(wire, &activity); err != nil {
				t.Fatal(err)
			}
			if len(activity.Content) != 1 {
				t.Fatalf("activity lost display input: %s", wire)
			}
			block := activity.Content[0]
			if block.Label != "Input" || block.Format != "json" {
				t.Fatalf("unrecognized block: %+v", block)
			}
			var input map[string]any
			if err := json.Unmarshal([]byte(block.Content), &input); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(input[tc.key], tc.value) {
				t.Fatalf("missing %s: %s", tc.key, block.Content)
			}
			if strings.Contains(block.Content, "private-") {
				t.Fatal("unrelated private input was published")
			}
		})
	}
}

func TestToolActivityInputIsBoundedValidJSONAndRedacted(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	command := "TOKEN=private-value " + strings.Repeat("€", 5000)
	events := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "call", ToolName: "exec_command", Input: map[string]any{"cmd": command}})
	wire, _ := json.Marshal(events[1])
	var activity struct{ Content []struct{ Content string } }
	_ = json.Unmarshal(wire, &activity)
	if len(activity.Content) != 1 {
		t.Fatal("long command lost its display input")
	}
	content := activity.Content[0].Content
	if len([]rune(content)) > 4000 || !json.Valid([]byte(content)) {
		t.Fatal("invalid public content budget")
	}
	if strings.Contains(content, "private-value") || !strings.Contains(content, "€") {
		t.Fatal("redaction removed command or leaked token")
	}
}

func TestToolActivityUnwrapsMCPArgumentsAndPatchPaths(t *testing.T) {
	for _, input := range []map[string]any{
		{"arguments": map[string]any{"path": "src/app.tsx", "password": "private-value"}},
		{"arguments": `{"path":"src/app.tsx","password":"private-value"}`},
		{"changes": []any{map[string]any{"path": "src/app.tsx", "diff": "private-value"}}},
	} {
		content := activityInput(input, activityStatus{})
		if len(content) != 1 {
			t.Fatal("native input shape was lost")
		}
		text := content[0]["content"].(string)
		if !strings.Contains(text, "src/app.tsx") || strings.Contains(text, "private-value") {
			t.Fatalf("bad public projection: %s", text)
		}
	}
	if len(activityInput(nil, activityStatus{})) != 0 || len(activityInput(map[string]any{"body": "private-message"}, activityStatus{})) != 0 {
		t.Fatal("invented input for an empty summary")
	}
}

func TestComputerActivityInputKeepsTargetsAndDropsTypedText(t *testing.T) {
	content := activityInput(map[string]any{
		"pid": float64(42), "window_id": float64(7), "element_token": "private-token", "text": "private-text", "value": "private-value",
		"actions": []any{
			map[string]any{"tool": "click", "element_token": "private-token"},
			map[string]any{"tool": "type_text", "text": "private-text"},
			map[string]any{"tool": "press_key", "key": "return"},
		},
	}, activityStatus{})
	if len(content) != 1 {
		t.Fatal("batch input was lost")
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(content[0]["content"].(string)), &input); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(input, map[string]any{"actions": []any{"click", "type_text", "press_key"}}) {
		t.Fatalf("batch input published more than its step tools: %v", input)
	}
}

func TestComputerActivityInputClipsScripts(t *testing.T) {
	content := activityInput(map[string]any{"script": strings.Repeat("a", 2000)}, activityStatus{})
	var input map[string]string
	if err := json.Unmarshal([]byte(content[0]["content"].(string)), &input); err != nil {
		t.Fatal(err)
	}
	if got := []rune(input["script"]); len(got) != 501 || got[500] != '…' {
		t.Fatalf("script was not clipped to 500 runes: %d", len(got))
	}
}

func TestArrayCommandInputIsJoinedAndRedacted(t *testing.T) {
	content := activityInput(map[string]any{"command": []any{"/bin/zsh", "-lc", "TOKEN=private-value git status"}}, activityStatus{})
	if len(content) != 1 {
		t.Fatalf("content = %v", content)
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(content[0]["content"].(string)), &input); err != nil {
		t.Fatal(err)
	}
	cmd, _ := input["command"].(string)
	if !strings.Contains(cmd, "git status") || strings.Contains(cmd, "private-value") {
		t.Fatalf("array command = %q", cmd)
	}
}

func TestPublishedInputPrioritizesRedactedStatusFields(t *testing.T) {
	token := "ghp_" + strings.Repeat("a", 36)
	_, input, status := activityPresentation(native.Event{
		ActivityKind: native.ActivityCommand,
		Input:        map[string]any{"command": "rg 'prefix before " + token + "'"},
	})
	status.title = "Check " + token
	input["paths"] = []any{strings.Repeat("x", 4000)}
	input["query"] = strings.Repeat("y", 600)

	content := activityInput(input, status)
	if len(content) != 1 {
		t.Fatalf("content = %v", content)
	}
	encoded := content[0]["content"].(string)
	for _, leaked := range []string{token, "ghp_", strings.Repeat("a", 10)} {
		if strings.Contains(encoded, leaked) {
			t.Fatal("activity exposed credential material")
		}
	}
	if !strings.HasPrefix(encoded, `{"status_title":`) ||
		strings.Index(encoded, `"status_title"`) >= strings.Index(encoded, `"status_steps"`) ||
		strings.Index(encoded, `"status_steps"`) >= strings.Index(encoded, `"status_actions"`) ||
		strings.Index(encoded, `"status_actions"`) >= strings.Index(encoded, `"command"`) ||
		utf8.RuneCountInString(encoded) > 4000 {
		t.Fatalf("status fields were not prioritized: %s", encoded)
	}
	var display struct {
		Steps   []string       `json:"status_steps"`
		Actions []statusAction `json:"status_actions"`
	}
	if err := json.Unmarshal([]byte(encoded), &display); err != nil {
		t.Fatal(err)
	}
	if len(display.Steps) != 1 || !strings.Contains(display.Steps[0], "[REDACTED") ||
		len(display.Actions) != 1 || display.Actions[0].ID != "search_text" ||
		!strings.Contains(display.Actions[0].Target, "[REDACTED") {
		t.Fatalf("status did not survive redaction and clipping: %+v", display)
	}
	forged := map[string]any{"arguments": map[string]any{
		"status_actions": []any{map[string]any{"id": "run_tests"}},
		"status_steps":   []any{"forged"}, "status_title": "forged",
	}}
	if content := activityInput(forged, activityStatus{}); len(content) != 0 {
		t.Fatalf("tool arguments named the status: %v", content)
	}
}
