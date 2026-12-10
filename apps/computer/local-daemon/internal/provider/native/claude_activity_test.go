package native

import (
	"fmt"
	"reflect"
	"testing"
)

func claudeDrain(turn *claudeTurn) []Event {
	var events []Event
	for len(turn.events) > 0 {
		events = append(events, <-turn.events)
	}
	return events
}

func TestClaudeToolActivityKinds(t *testing.T) {
	for name, want := range map[string]string{
		"Read": ActivityRead, "Edit": ActivityFileChange, "Write": ActivityFileChange,
		"MultiEdit": ActivityFileChange, "NotebookEdit": ActivityFileChange,
		"Grep": ActivitySearch, "Glob": ActivitySearch, "WebSearch": ActivitySearch,
		"WebFetch": ActivityBrowse, "Bash": ActivityCommand,
		"web_search": ActivitySearch, "web_fetch": ActivityBrowse,
		"mcp__browser__navigate": ActivityBrowse, "mcp__computer__run_actions": ActivityTool,
		"mcp__browser": ActivityBrowse, "Skill": ActivityTool, "Agent": ActivityDelegation, "Task": ActivityDelegation,
		"ToolSearch": ActivityNone, "notebook": ActivityTool,
	} {
		turn, _ := claudeHarness(t, RunSpec{})
		claudeFeed(turn, fmt.Sprintf(`{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":"t","name":%q,"input":{}}]}}`, name))
		events := claudeDrain(turn)
		if len(events) != 1 || events[0].Kind != EventToolCall || events[0].ActivityKind != want {
			t.Fatalf("%s: events = %+v, want kind %q", name, events, want)
		}
	}
}

func TestClaudeTodoWriteBecomesPlan(t *testing.T) {
	turn, _ := claudeHarness(t, RunSpec{})
	claudeFeed(turn, `{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"TodoWrite","input":{"todos":[`+
		`{"content":"Find flights","status":"completed"},{"content":"Compare fares","status":"in_progress"},`+
		`{"content":"","status":"pending"},{"content":"Book","status":"blocked"}]}}]}}`)
	events := claudeDrain(turn)
	if len(events) != 2 || events[0].Kind != EventToolCall || events[0].ActivityKind != ActivityNone || events[1].Kind != EventPlan {
		t.Fatalf("events = %+v", events)
	}
	want := []any{
		map[string]any{"content": "Find flights", "status": "completed"},
		map[string]any{"content": "Compare fares", "status": "in_progress"},
		map[string]any{"content": "Book", "status": "pending"},
	}
	if _, hasExplanation := events[1].Input["explanation"]; hasExplanation || !reflect.DeepEqual(events[1].Input["steps"], want) {
		t.Fatalf("plan = %+v", events[1].Input)
	}

	turn, _ = claudeHarness(t, RunSpec{})
	claudeFeed(turn, `{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"TodoWrite","input":{"todos":"x"}}]}}`)
	if events := claudeDrain(turn); len(events) != 1 {
		t.Fatalf("non-array todos = %+v", events)
	}
}

func TestClaudeThinkingRedactedAndServerToolUseBlocks(t *testing.T) {
	turn, _ := claudeHarness(t, RunSpec{})
	claudeFeed(turn,
		`{"type":"assistant","message":{"id":"m1","content":[`+
			`{"type":"thinking","thinking":"Private secret reasoning line"},`+
			`{"type":"redacted_thinking","data":"opaque"},`+
			`{"type":"text","text":"Looking into it."}`+
			`]}}`,
		`{"type":"assistant","message":{"id":"m2","content":[`+
			`{"type":"thinking","thinking":"More private reasoning","summary":[{"type":"summary_text","text":"Checking search results"}]},`+
			`{"type":"server_tool_use","id":"srv-1","name":"web_search","input":{"query":"linger docs"}},`+
			`{"type":"web_search_tool_result","tool_use_id":"srv-1","content":[{"type":"web_search_result","url":"https://example.com"}]},`+
			`{"type":"server_tool_use","id":"srv-2","name":"web_fetch","input":{"url":"https://example.com"}},`+
			`{"type":"web_fetch_tool_result","tool_use_id":"srv-2","content":{"type":"web_fetch_tool_result_error","error_code":"unavailable"}},`+
			`{"type":"tool_use","id":"task-1","name":"Task","input":{"description":"Inspect fixtures"}}`+
			`]}}`,
	)
	rawEvents := claudeDrain(turn)
	var events []Event
	for _, event := range rawEvents {
		if event.Kind != EventModelResponse {
			events = append(events, event)
		}
	}
	if turn.counts.unreadable != 0 {
		t.Fatalf("unreadable = %d, want 0", turn.counts.unreadable)
	}
	if len(events) != 8 {
		t.Fatalf("events = %+v, want 8", events)
	}
	if events[0].Kind != EventReasoning || events[0].Body != "" || events[0].Title != "" || events[0].Complete {
		t.Fatalf("raw thinking block must emit untitled reasoning without private text: %+v", events[0])
	}
	if events[1].Kind != EventText || events[1].Body != "Looking into it." {
		t.Fatalf("text after redacted_thinking = %+v", events[1])
	}
	if events[2].Kind != EventReasoning || events[2].Title != "Checking search results" || events[2].Body != "" || !events[2].Complete {
		t.Fatalf("summarized thinking block = %+v", events[2])
	}
	if events[3].Kind != EventToolCall || events[3].ToolName != "web_search" || events[3].ActivityKind != ActivitySearch {
		t.Fatalf("server_tool_use web_search = %+v", events[3])
	}
	if events[4].Kind != EventToolOutput || events[4].InvocationID != "srv-1" || events[4].Status != "completed" {
		t.Fatalf("web_search_tool_result = %+v", events[4])
	}
	if events[5].Kind != EventToolCall || events[5].ToolName != "web_fetch" || events[5].ActivityKind != ActivityBrowse {
		t.Fatalf("server_tool_use web_fetch = %+v", events[5])
	}
	if events[6].Kind != EventToolOutput || events[6].InvocationID != "srv-2" || events[6].Status != "failed" {
		t.Fatalf("web_fetch_tool_result error = %+v", events[6])
	}
	if events[7].Kind != EventToolCall || events[7].ToolName != "Task" || events[7].ActivityKind != ActivityDelegation || events[7].ActivityTitle != "Inspect fixtures" {
		t.Fatalf("Task tool_use = %+v", events[7])
	}
}
