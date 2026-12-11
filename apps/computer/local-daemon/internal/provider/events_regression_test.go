package provider

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestFailedToolRemainsFailed(t *testing.T) {
	for _, status := range []string{"failed", "error"} {
		event := normalizeMessage(native.Event{Kind: native.EventToolOutput, InvocationID: "call-1", ToolName: "write_file", Status: status, Output: "permission denied"}, "operation-1").(map[string]any)
		if event["is_error"] != true {
			t.Fatal("failed provider tool was mapped to success")
		}
	}
}

func TestToolNameFitsTheGatewayLimit(t *testing.T) {
	name := strings.Repeat("\u00e9", 211)
	for _, kind := range []native.EventKind{native.EventToolCall, native.EventToolOutput} {
		event := normalizeMessage(native.Event{Kind: kind, InvocationID: "call-1", ToolName: name}, "operation-1").(map[string]any)
		if got := utf8.RuneCountInString(event["tool_name"].(string)); got > 200 {
			t.Fatalf("%s tool_name has %d characters", kind, got)
		}
	}
}

func TestThinkingTitleFitsTheGatewayLimit(t *testing.T) {
	unicodeTitle := strings.Repeat("\u00e9", native.MaxReasoningTitleRunes+25)
	expandedSecretTitle := strings.Repeat("x", native.MaxReasoningTitleRunes-5) + " password=a"
	for _, raw := range []string{unicodeTitle, expandedSecretTitle} {
		event := normalizeMessage(native.Event{Kind: native.EventReasoning, Title: raw}, "operation-1").(map[string]any)
		title, ok := event["title"].(string)
		if !ok || title == "" {
			t.Fatalf("thinking title missing: %v", event)
		}
		if got := utf8.RuneCountInString(title); got > native.MaxReasoningTitleRunes {
			t.Fatalf("thinking title has %d characters", got)
		}
	}

	projection := eventProjection{operationID: "operation-1"}
	first := projection.project(native.Event{Kind: native.EventReasoning, Body: strings.Repeat("p", native.MaxReasoningTitleRunes-10)})
	if len(first) != 1 || first[0].(map[string]any)["title"] != nil {
		t.Fatalf("thinking did not start untitled: %v", first)
	}
	resolved := projection.project(native.Event{Kind: native.EventReasoning, Body: strings.Repeat("q", 20) + " password=a"})
	if len(resolved) != 1 {
		t.Fatalf("over-limit streamed thinking events = %v", resolved)
	}
	title, ok := resolved[0].(map[string]any)["title"].(string)
	if !ok || title == "" {
		t.Fatalf("over-limit streamed thinking title missing: %v", resolved)
	}
	if got := utf8.RuneCountInString(title); got > native.MaxReasoningTitleRunes {
		t.Fatalf("streamed thinking title has %d characters", got)
	}
	if projection.parts[reasoningKey{}].text.Len() != 0 {
		t.Fatalf("projection retained resolved reasoning buffer: %d bytes", projection.parts[reasoningKey{}].text.Len())
	}

	tokenProjection := eventProjection{operationID: "operation-2"}
	tokenFirst := tokenProjection.project(native.Event{Kind: native.EventReasoning, Body: strings.Repeat("a", native.MaxReasoningTitleRunes-30)})
	if len(tokenFirst) != 1 || tokenFirst[0].(map[string]any)["title"] != nil {
		t.Fatalf("token thinking did not start untitled: %v", tokenFirst)
	}
	tokenResolved := tokenProjection.project(native.Event{Kind: native.EventReasoning, Body: " ghp_" + strings.Repeat("A", 36)})
	if len(tokenResolved) != 1 {
		t.Fatalf("over-limit token thinking events = %v", tokenResolved)
	}
	tokenTitle, ok := tokenResolved[0].(map[string]any)["title"].(string)
	if !ok || tokenTitle == "" {
		t.Fatalf("over-limit token thinking title missing: %v", tokenResolved)
	}
	if got := utf8.RuneCountInString(tokenTitle); got > native.MaxReasoningTitleRunes {
		t.Fatalf("token thinking title has %d characters", got)
	}
	if strings.Contains(tokenTitle, "ghp_") || strings.Contains(tokenTitle, "AAAA") || !strings.Contains(tokenTitle, "[REDACTED") {
		t.Fatalf("secret crossing clip boundary was not redacted before clipping")
	}
}

func TestFirstTurnPublishesNativeSessionBeforeExecution(t *testing.T) {
	event := normalizeMessage(native.Event{Kind: native.EventStatus, TurnID: "turn-first", SessionID: "thread-created"}, "operation-first").(map[string]any)
	session, ok := event["session"].(map[string]any)
	if !ok || session["threadId"] != "thread-created" || event["type"] != "run.started" {
		t.Fatal("first Turn lost the native Session checkpoint")
	}
}

func TestEventProjectionPreservesToolIdentityAndActivityOutcome(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	started := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-1", ToolName: "write_file"})
	finished := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "tool-1", Status: "failed", Output: "permission denied"})
	if len(started) != 2 || len(finished) != 2 {
		t.Fatal("tool activity was not paired")
	}
	if finished[0].(map[string]any)["tool_name"] != "write_file" || finished[1].(map[string]any)["outcome"] != "failed" {
		t.Fatal("tool identity or failure was lost")
	}
}

// Codex ends a refused patch and a command whose approval was declined as
// "declined", with the patch summary or no output.
func TestDeclinedActivityEndsDeclined(t *testing.T) {
	for _, step := range []struct{ tool, kind, output string }{
		{"patch_apply", native.ActivityFileChange, "declined: 1 file changes"},
		{"exec_command", native.ActivityCommand, ""},
	} {
		projection := eventProjection{operationID: "operation"}
		projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "step", ToolName: step.tool, ActivityKind: step.kind})
		events := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "step", ToolName: step.tool, Status: "declined", Output: step.output})
		if finished := events[len(events)-1].(map[string]any); finished["type"] != "activity.finished" || finished["outcome"] != "declined" || finished["content"] != nil {
			t.Errorf("declined %s = %v", step.tool, finished)
		}
	}
}

func TestFailedActivityPublishesItsRedactedError(t *testing.T) {
	finish := func(status, output string) map[string]any {
		projection := eventProjection{operationID: "operation"}
		projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-1", ToolName: "mcp__computer__press_key"})
		events := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "tool-1", Status: status, Output: output})
		return events[len(events)-1].(map[string]any)
	}
	for _, output := range []string{
		"COMPUTER_KEYS_REFUSED: no window",
		`"COMPUTER_KEYS_REFUSED: no window"`,
		`[{"type":"text","text":"COMPUTER_KEYS_REFUSED: no window"},{"type":"image","data":"private-image"}]`,
	} {
		content, _ := finish("failed", output)["content"].([]map[string]any)
		if len(content) != 1 || content[0]["label"] != "Error" || content[0]["format"] != "text" || content[0]["content"] != "COMPUTER_KEYS_REFUSED: no window" {
			t.Fatalf("failed step lost its error for %s: %v", output, content)
		}
	}
	content, _ := finish("failed", "Authorization: Bearer private-value "+strings.Repeat("é", 1000))["content"].([]map[string]any)
	text, _ := content[0]["content"].(string)
	if strings.Contains(text, "private-value") || utf8.RuneCountInString(text) > 500 {
		t.Fatalf("error text was not redacted and clipped: %d runes", utf8.RuneCountInString(text))
	}
	for _, event := range []map[string]any{finish("completed", "whole accessibility tree"), finish("failed", " "), finish("failed", "[]")} {
		if _, ok := event["content"]; ok {
			t.Fatalf("published content without an error text: %v", event)
		}
	}
}

func TestTaskCreationPublishesItsReceipt(t *testing.T) {
	finish := func(command, output string) map[string]any {
		projection := eventProjection{operationID: "operation"}
		projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-1", ToolName: "Bash", ActivityKind: native.ActivityCommand, Input: map[string]any{"command": command}})
		events := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "tool-1", Status: "completed", Output: output})
		return events[len(events)-1].(map[string]any)
	}
	receipt := "Task created and running\nTask ID: workitem_0123456789abcdef0123456789abcdef"
	content, _ := finish(`teamhub task create --name "Rivals" --requirement "Compare"`, receipt)["content"].([]map[string]any)
	if len(content) != 1 || content[0]["label"] != "Output" || content[0]["content"] != "workitem_0123456789abcdef0123456789abcdef" {
		t.Fatalf("task creation lost its receipt: %v", content)
	}
	// Any other output, including a script that also creates a Task, stays private.
	for _, command := range []string{"teamhub task check", `teamhub task create --name x && cat notes.md`} {
		if event := finish(command, receipt); event["content"] != nil {
			t.Fatalf("published the output of %q: %v", command, event)
		}
	}
}

func TestTaskReceiptKeepsOtherOutputPrivate(t *testing.T) {
	finish := func(command, output string) any {
		projection := eventProjection{operationID: "operation"}
		projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-1", ToolName: "Bash", ActivityKind: native.ActivityCommand, Input: map[string]any{"command": command}})
		events := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "tool-1", Status: "completed", Output: output})
		return events[len(events)-1].(map[string]any)["content"]
	}
	output := "Fares: 120 to Rivals\nTask created and running\nTask ID: workitem_0123456789abcdef0123456789abcdef\nNotes: Bob's plans"
	// simpleCommands reads each of these as one Task creation, while bash
	// also runs cat notes.md after it. The output has other lines on both
	// sides of the receipt. Nothing but the Task ID may be published,
	// whether or not the script counts as a receipt.
	for _, command := range []string{
		"teamhub task create --name Rivals # it's done\ncat notes.md # Bob's notes",
		"teamhub task create --name $'it\\'s'; cat notes.md # Bob's",
		`teamhub task create --name "$(echo "it's")"; cat notes.md # Bob's`,
		"teamhub task create --name Rivals # note \\\ncat notes.md",
		"teamhub task create --name Rivals --requirement-file - <<END-REQ\nCompare fares\nEND-REQ\ncat notes.md",
	} {
		content, _ := finish(command, output).([]map[string]any)
		if content != nil && (len(content) != 1 || content[0]["content"] != "workitem_0123456789abcdef0123456789abcdef") {
			t.Errorf("%q published %v", command, content)
		}
	}
	if content := finish("teamhub task create --name Rivals", "Fares: 120 to Rivals"); content != nil {
		t.Errorf("published output that names no Task: %v", content)
	}
}

func TestEventProjectionSplitsLongUnicodeRepliesWithoutLosingContent(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	content := strings.Repeat("\u4e2d", 100_000)
	events := projection.project(native.Event{Kind: native.EventText, Body: content})
	var restored strings.Builder
	for _, event := range events {
		delta := event.(map[string]any)["delta"].(string)
		if len(delta) > 64*1024 || !utf8.ValidString(delta) {
			t.Fatal("reply exceeds the wire budget or splits a character")
		}
		restored.WriteString(delta)
	}
	if restored.String() != content {
		t.Fatal("reply content was lost")
	}
}

func TestEventProjectionOnlyUpdatesActiveToolActivity(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	progress := native.Event{Kind: native.EventToolProgress, InvocationID: "tool-1", Body: "Still running"}
	if events := projection.project(progress); len(events) != 0 {
		t.Fatal("unknown tool progress created an activity")
	}
	started := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-1", ToolName: "Bash"})
	updated := projection.project(progress)
	if len(updated) != 1 {
		t.Fatal("active tool progress was lost")
	}
	update := updated[0].(map[string]any)
	if update["type"] != "activity.updated" || update["activity_id"] != started[1].(map[string]any)["activity_id"] || update["detail"] != "Still running" {
		t.Fatal("tool progress lost activity identity or detail")
	}
	projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "tool-1", Status: "succeeded"})
	if events := projection.project(progress); len(events) != 0 {
		t.Fatal("late tool progress revived a finished activity")
	}
}

func TestEventProjectionPublishesThinkingTitlesLikeCloud(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	// Codex titles its summaries itself; its raw reasoning carries no text.
	thinking := func(title string) []any {
		event := native.Event{Kind: native.EventReasoning, Title: title}
		if title != "" {
			event.Body = "raw reasoning"
		}
		return projection.project(event)
	}
	first := thinking("Checking the diff")
	if len(first) != 1 || first[0].(map[string]any)["title"] != "Checking the diff" {
		t.Fatalf("thinking title was not published: %v", first)
	}
	if len(thinking("")) != 0 || len(thinking("Checking the diff")) != 0 {
		t.Fatal("repeated thinking was published again")
	}
	for _, event := range first {
		for _, value := range event.(map[string]any) {
			if value == "raw reasoning" {
				t.Fatal("raw reasoning leaked into the wire event")
			}
		}
	}
	events := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-1", ToolName: "exec_command"})
	if len(events) != 3 || events[0].(map[string]any)["status"] != "working" || events[1].(map[string]any)["type"] != "tool.called" {
		t.Fatalf("working was not restored before the tool call: %v", events)
	}
	if again := thinking("Checking the diff"); len(again) != 1 {
		t.Fatal("thinking after work was dropped")
	}
	events = projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "tool-1", Output: "ok"})
	if len(events) != 3 || events[0].(map[string]any)["status"] != "working" || events[1].(map[string]any)["type"] != "tool.returned" {
		t.Fatalf("working was not restored before the tool result: %v", events)
	}
}

func TestRunStartedReportsProcessReuseOnlyWhenReported(t *testing.T) {
	for _, reused := range []bool{false, true} {
		event := normalizeMessage(native.Event{Kind: native.EventStatus, TurnID: "turn-1", ProcessReused: &reused}, "operation-1").(map[string]any)
		if got, ok := event["process_reused"].(bool); !ok || got != reused {
			t.Fatalf("run.started process_reused = %v, want %v", event["process_reused"], reused)
		}
	}
	event := normalizeMessage(native.Event{Kind: native.EventStatus, TurnID: "turn-1"}, "operation-1").(map[string]any)
	if _, present := event["process_reused"]; present {
		t.Fatal("unreported process reuse must leave process_reused absent")
	}
}

func TestProviderTimesAreReportedOnlyWhenKnown(t *testing.T) {
	at := time.UnixMilli(1_700_000_000_123)
	started := normalizeMessage(native.Event{Kind: native.EventStatus, TurnID: "turn-1", SentAt: at}, "operation-1").(map[string]any)
	if started["dispatched_at_unix_ms"] != at.UnixMilli() {
		t.Fatalf("run.started = %v", started)
	}
	for _, message := range []native.Event{
		{Kind: native.EventText, Body: "hi", ObservedAt: at},
		{Kind: native.EventToolCall, ToolName: "read", InvocationID: "call-1", ObservedAt: at},
	} {
		event := normalizeMessage(message, "operation-1").(map[string]any)
		if event["observed_at_unix_ms"] != at.UnixMilli() {
			t.Fatalf("%s = %v", message.Kind, event)
		}
		message.ObservedAt = time.Time{}
		if _, present := normalizeMessage(message, "operation-1").(map[string]any)["observed_at_unix_ms"]; present {
			t.Fatalf("unknown %s observation time must be absent", message.Kind)
		}
	}
	if _, present := normalizeMessage(native.Event{Kind: native.EventStatus, TurnID: "turn-1"}, "operation-1").(map[string]any)["dispatched_at_unix_ms"]; present {
		t.Fatal("unknown dispatch time must be absent")
	}
	projection := eventProjection{operationID: "operation-1"}
	chunks := projection.project(native.Event{Kind: native.EventText, Body: strings.Repeat("a", 64*1024+1), ObservedAt: at})
	if len(chunks) != 2 {
		t.Fatalf("chunks = %d, want 2", len(chunks))
	}
	for _, chunk := range chunks {
		if chunk.(map[string]any)["observed_at_unix_ms"] != at.UnixMilli() {
			t.Fatalf("split delta lost its observation time: %v", chunk.(map[string]any)["observed_at_unix_ms"])
		}
	}
}

func TestEventProjectionPublishesAdapterActivityKinds(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	started := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "read-1", ToolName: "Read", ActivityKind: native.ActivityRead, Input: map[string]any{"file_path": "/work/notes.md"}})
	if activity := started[1].(map[string]any); activity["kind"] != "read" || activity["title"] != "Read" {
		t.Fatalf("adapter kind was not published: %v", activity)
	}
	listing := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "list-1", ToolName: "exec_command", ActivityKind: native.ActivitySearch, Input: map[string]any{"command": "/bin/bash -lc 'ls -la'"}})
	if content := listing[1].(map[string]any)["content"]; !strings.Contains(fmt.Sprint(content), `"command":"ls -la"`) {
		t.Fatalf("a classified Codex command kept its shell wrapper: %v", content)
	}
	unknown := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-1", ToolName: "write_file"})
	if unknown[1].(map[string]any)["kind"] != "tool" {
		t.Fatal("a tool without a kind did not fall back to tool")
	}
}

func TestEventProjectionKeepsQuietToolCallsOutOfActivities(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	called := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "todo-1", ToolName: "TodoWrite", ActivityKind: native.ActivityNone})
	if len(called) != 1 || called[0].(map[string]any)["type"] != "tool.called" {
		t.Fatalf("quiet tool call started an activity: %v", called)
	}
	if progress := projection.project(native.Event{Kind: native.EventToolProgress, InvocationID: "todo-1", Body: "Saving"}); len(progress) != 0 {
		t.Fatal("quiet tool call reported progress")
	}
	returned := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "todo-1", Status: "completed"})
	if len(returned) != 1 || returned[0].(map[string]any)["tool_name"] != "TodoWrite" {
		t.Fatalf("quiet tool result lost its tool or finished an activity: %v", returned)
	}
}

func TestEventProjectionReportsModelRequestsAndToolResultTimes(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventReasoning, Title: "Planning"})
	started := time.UnixMilli(1_000)
	response := native.ModelResponse{Model: "m", MessageID: "msg_1", StartedAt: started, FirstItemAt: started.Add(time.Second),
		Granularity: native.GranularityBlock, Usage: native.TokenCount{Input: 3, Output: 2, Reasoning: 1}, Agent: "toolu_1", ParentCallID: "toolu_1"}
	events := projection.project(native.Event{Kind: native.EventModelResponse, ObservedAt: started.Add(2 * time.Second), Response: &response})
	if len(events) != 1 {
		t.Fatalf("events = %v", events)
	}
	event := events[0].(map[string]any)
	usage := event["usage"].(map[string]any)
	agent := event["agent"].(map[string]any)
	if event["type"] != "model.responded" || event["started_at_unix_ms"] != int64(1_000) || event["first_item_at_unix_ms"] != int64(2_000) ||
		event["responded_at_unix_ms"] != int64(3_000) || event["granularity"] != "block" || event["model"] != "m" || event["message_id"] != "msg_1" ||
		usage["input"] != int64(3) || usage["reasoning"] != int64(1) || agent["id"] != "toolu_1" || agent["parent_call_id"] != "toolu_1" {
		t.Fatalf("event = %v", event)
	}
	// A model record does not end the thinking state a Room shows.
	if !projection.thinking {
		t.Fatal("model record cleared thinking")
	}
	unknown := native.ModelResponse{StartedAt: started, Granularity: native.GranularityItem, MessageID: "bad id", Agent: "bad id"}
	event = projection.project(native.Event{Kind: native.EventModelResponse, ObservedAt: started, Response: &unknown})[0].(map[string]any)
	if _, ok := event["message_id"]; ok {
		t.Fatalf("invalid identifiers were kept: %v", event)
	}
	if _, ok := event["agent"]; ok {
		t.Fatalf("invalid identifiers were kept: %v", event)
	}
	returned := normalizeMessage(native.Event{Kind: native.EventToolOutput, InvocationID: "call-1", ObservedAt: started}, "operation").(map[string]any)
	if returned["observed_at_unix_ms"] != int64(1_000) {
		t.Fatalf("tool result = %v", returned)
	}
}

func TestEventProjectionBackgroundWaitEventsFollowFeatureGate(t *testing.T) {
	at := time.UnixMilli(5_000)
	waitEvent := native.Event{
		Kind:       native.EventBackgroundWaiting,
		ObservedAt: at,
		BackgroundTools: []native.BackgroundTool{
			{CallID: "call-1", ToolName: "schedule", StartedAt: time.UnixMilli(4_000)},
		},
	}
	resumedEvent := native.Event{
		Kind:              native.EventBackgroundResumed,
		ObservedAt:        at.Add(time.Second),
		BackgroundTrigger: "user_input",
	}

	disabled := eventProjection{operationID: "op-1"}
	if got := disabled.project(waitEvent); len(got) != 0 {
		t.Fatalf("gated-off background wait projected %v", got)
	}
	if got := disabled.project(resumedEvent); len(got) != 0 {
		t.Fatalf("gated-off background resume projected %v", got)
	}

	enabled := eventProjection{operationID: "op-1", supportsBackgroundWait: true}
	enabled.project(native.Event{Kind: native.EventReasoning, Title: "Thinking..."})
	waiting := enabled.project(waitEvent)
	if len(waiting) != 1 {
		t.Fatalf("waiting=%v, want 1 event", waiting)
	}
	waitWire := waiting[0].(map[string]any)
	tools := waitWire["tools"].([]map[string]any)
	if waitWire["type"] != "run.background_waiting" || waitWire["observed_at_unix_ms"] != int64(5_000) ||
		len(tools) != 1 || tools[0]["call_id"] != "call-1" || tools[0]["tool_name"] != "schedule" || tools[0]["started_at_unix_ms"] != int64(4_000) {
		t.Fatalf("waitWire=%v", waitWire)
	}
	if enabled.thinking {
		t.Fatal("background waiting should clear active thinking state")
	}

	resumed := enabled.project(resumedEvent)
	if len(resumed) != 1 {
		t.Fatalf("resumed=%v, want 1 event", resumed)
	}
	resumedWire := resumed[0].(map[string]any)
	if resumedWire["type"] != "run.background_resumed" || resumedWire["observed_at_unix_ms"] != int64(6_000) || resumedWire["trigger"] != "user_input" {
		t.Fatalf("resumedWire=%v", resumedWire)
	}
}

func TestEventProjectionRetryLifecycleThrottlesRedactsAndCloses(t *testing.T) {
	baseTime := time.UnixMilli(10_000)
	projection := eventProjection{operationID: "op-retry", requireRunStarted: true}

	diag := &native.RuntimeFailureDiagnostics{Code: "responseStreamDisconnected"}
	// A retry arriving before run.started must be buffered until run.started so
	// steerable consumers never see activity.started ahead of run.started.
	preStart := projection.project(native.Event{
		Kind:        native.EventRetry,
		Body:        "https://gw.invalid/v1?key=DEMO_ONLY /Volumes/ClientA/plan",
		Diagnostics: diag,
		ObservedAt:  baseTime,
	})
	if len(preStart) != 0 {
		t.Fatalf("expected pre-start retry to buffer until run.started, got %v", preStart)
	}
	onStart := projection.project(native.Event{
		Kind:       native.EventStatus,
		Status:     "running",
		SessionID:  "thread-1",
		TurnID:     "turn-1",
		ObservedAt: baseTime,
	})
	if len(onStart) != 2 {
		t.Fatalf("onStart = %v, want [run.started, activity.started]", onStart)
	}
	if onStart[0].(map[string]any)["type"] != "run.started" {
		t.Fatalf("first event = %v, want run.started", onStart[0])
	}
	started := onStart[1].(map[string]any)
	if started["type"] != "activity.started" || started["kind"] != "recovery" || started["title"] != "model_retry" {
		t.Fatalf("started = %v", started)
	}
	activityID := started["activity_id"].(string)
	content := started["content"].([]map[string]any)
	if len(content) != 1 || content[0]["format"] != "json" || !strings.Contains(content[0]["content"].(string), `"retry_reason":"network_error"`) || !strings.Contains(content[0]["content"].(string), `"error_code":"responseStreamDisconnected"`) {
		t.Fatalf("expected structured-only retry metadata block, got %v", content)
	}
	encodedStarted, _ := json.Marshal(started)
	if strings.Contains(string(encodedStarted), "DEMO_ONLY") || strings.Contains(string(encodedStarted), "ClientA") || strings.Contains(string(encodedStarted), "gw.invalid") {
		t.Fatalf("raw upstream retry prose leaked into activity.started: %s", encodedStarted)
	}

	// Burst retries with changing raw prose within 5s must stay strictly throttled.
	for i := 1; i <= 5; i++ {
		burst := projection.project(native.Event{
			Kind:        native.EventRetry,
			Body:        fmt.Sprintf("attempt %d https://gw.invalid/v1?key=DEMO_ONLY", i+1),
			Diagnostics: diag,
			ObservedAt:  baseTime.Add(time.Duration(i*100) * time.Millisecond),
		})
		if len(burst) != 0 {
			t.Fatalf("expected burst retry %d to be throttled, got %v", i, burst)
		}
	}

	// After the throttle window, activity.updated emits only structured progress.
	updated := projection.project(native.Event{
		Kind:        native.EventRetry,
		Body:        "https://gw.invalid/v1?key=DEMO_ONLY /Volumes/ClientA/plan",
		Diagnostics: diag,
		ObservedAt:  baseTime.Add(retryUpdateMinInterval),
	})
	if len(updated) != 1 {
		t.Fatalf("updated = %v", updated)
	}
	upd := updated[0].(map[string]any)
	detail := upd["detail"].(string)
	if upd["type"] != "activity.updated" || upd["activity_id"] != activityID || utf8.RuneCountInString(detail) > 200 {
		t.Fatalf("upd = %v", upd)
	}
	if strings.Contains(detail, "DEMO_ONLY") || strings.Contains(detail, "ClientA") || !strings.Contains(detail, "Attempt 7") {
		t.Fatalf("unexpected activity.updated detail = %q", detail)
	}

	// Rapid alternating reason within retryReasonSwitchMinInterval stays throttled.
	status429 := 429
	rapidSwitch := projection.project(native.Event{
		Kind:        native.EventRetry,
		Diagnostics: &native.RuntimeFailureDiagnostics{Code: "rateLimitExceeded", StatusCode: &status429},
		ObservedAt:  baseTime.Add(retryUpdateMinInterval + 100*time.Millisecond),
	})
	if len(rapidSwitch) != 0 {
		t.Fatalf("expected rapid reason alternation to be throttled, got %v", rapidSwitch)
	}

	// Switching retry reason after cooldown closes the previous recovery activity
	// and opens a new one with the updated structured reason.
	switched := projection.project(native.Event{
		Kind:        native.EventRetry,
		Diagnostics: &native.RuntimeFailureDiagnostics{Code: "rateLimitExceeded", StatusCode: &status429},
		ObservedAt:  baseTime.Add(retryUpdateMinInterval + retryReasonSwitchMinInterval),
	})
	if len(switched) != 2 {
		t.Fatalf("switched = %v, want [activity.finished, activity.started]", switched)
	}
	if fin := switched[0].(map[string]any); fin["type"] != "activity.finished" || fin["activity_id"] != activityID || fin["outcome"] != "failed" {
		t.Fatalf("switched finish = %v", fin)
	}
	rateStarted := switched[1].(map[string]any)
	rateID := rateStarted["activity_id"].(string)
	if rateStarted["type"] != "activity.started" || rateID == activityID {
		t.Fatalf("switched start = %v", rateStarted)
	}
	rateContent := rateStarted["content"].([]map[string]any)
	if len(rateContent) != 1 || !strings.Contains(rateContent[0]["content"].(string), `"retry_reason":"rate_limited"`) || !strings.Contains(rateContent[0]["content"].(string), `"http_status":429`) {
		t.Fatalf("switched content = %v", rateContent)
	}

	// Resuming working status (e.g. from streamed agentMessage delta) closes the
	// active retry activity as succeeded before emitting status.changed.
	resumedWorking := projection.project(native.Event{Kind: native.EventStatus, Status: "working"})
	if len(resumedWorking) != 2 {
		t.Fatalf("resumedWorking = %v", resumedWorking)
	}
	if fin := resumedWorking[0].(map[string]any); fin["type"] != "activity.finished" || fin["activity_id"] != rateID || fin["outcome"] != "succeeded" {
		t.Fatalf("finished on working = %v", fin)
	}
	if st := resumedWorking[1].(map[string]any); st["type"] != "status.changed" || st["status"] != "working" {
		t.Fatalf("second event = %v", st)
	}

	// A later retry episode that ends in timeout/abort closes with failed/canceled.
	second := projection.project(native.Event{Kind: native.EventRetry, Diagnostics: diag, ObservedAt: baseTime.Add(20 * time.Second)})
	secondID := second[0].(map[string]any)["activity_id"].(string)
	if secondID == activityID || secondID == rateID {
		t.Fatalf("later retry episode reused activity_id %q", secondID)
	}
	closed := projection.finishPendingActivities("timeout")
	if len(closed) != 1 || closed[0].(map[string]any)["outcome"] != "failed" {
		t.Fatalf("closed on timeout = %v", closed)
	}
	if extra := projection.finishPendingActivities("aborted"); len(extra) != 0 {
		t.Fatalf("double close emitted %v", extra)
	}
}

func TestCanceledActivityEndsCanceledWithoutErrorBlock(t *testing.T) {
	for _, tc := range []struct {
		status string
		kind   string
		tool   string
	}{
		{status: "cancelled", kind: native.ActivityCommand, tool: "run_command"},
		{status: "canceled", kind: native.ActivityMessage, tool: "exec_command"},
	} {
		projection := eventProjection{operationID: "operation"}
		projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "step", ToolName: tc.tool, ActivityKind: tc.kind})
		events := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "step", ToolName: tc.tool, Status: tc.status, Output: "interrupted"})
		if len(events) != 2 {
			t.Fatalf("status %q events = %v, want 2", tc.status, events)
		}
		returned := events[0].(map[string]any)
		finished := events[1].(map[string]any)
		if returned["type"] != "tool.returned" || returned["is_error"] != true {
			t.Fatalf("status %q returned = %v, want is_error=true", tc.status, returned)
		}
		if finished["type"] != "activity.finished" || finished["outcome"] != "canceled" || finished["content"] != nil {
			t.Fatalf("status %q finished = %v", tc.status, finished)
		}
	}
}

func TestWebSearchPublishesDeferredQueryAndURLOnFinish(t *testing.T) {
	// Codex starts a web search before reporting its query, then sends the query on completion.
	projection := eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "ws-1", ToolName: "web_search", ActivityKind: native.ActivitySearch, Input: map[string]any{}})
	events := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "ws-1", ToolName: "web_search", Status: "completed",
		Input: map[string]any{"query": "vitest docs Bearer secret-val"}, Output: "raw results"})
	finished := events[len(events)-1].(map[string]any)
	content, _ := finished["content"].([]map[string]any)
	if len(content) != 1 || content[0]["label"] != "Query" || content[0]["format"] != "text" {
		t.Fatalf("deferred web search content = %v", finished)
	}
	if text, _ := content[0]["content"].(string); !strings.Contains(text, "vitest docs") || strings.Contains(text, "secret-val") {
		t.Fatalf("deferred web search query was not preserved and redacted: %q", text)
	}

	// Deferred openPage URL is published with label URL.
	projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "ws-url", ToolName: "web_search", ActivityKind: native.ActivityBrowse, Input: map[string]any{}})
	events = projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "ws-url", ToolName: "web_search", Status: "completed",
		Input: map[string]any{"url": "https://example.com/guide"}, Output: "raw page content"})
	finished = events[len(events)-1].(map[string]any)
	content, _ = finished["content"].([]map[string]any)
	if len(content) != 1 || content[0]["label"] != "URL" || content[0]["content"] != "https://example.com/guide" {
		t.Fatalf("deferred openPage URL content = %v", finished)
	}

	// When the query was already present at start, completion does not duplicate it.
	projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "ws-2", ToolName: "web_search", ActivityKind: native.ActivitySearch, Input: map[string]any{"query": "linger"}})
	events = projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "ws-2", ToolName: "web_search", Status: "completed", Input: map[string]any{"query": "linger"}})
	if finished := events[len(events)-1].(map[string]any); finished["content"] != nil {
		t.Fatalf("web search with known query duplicated content: %v", finished)
	}
}

func TestWebSearchWithMissingInputKeepsResultsOutOfActivity(t *testing.T) {
	for _, tc := range []struct{ name, tool, output string }{
		{"Claude", "WebSearch", `[{"type":"text","text":"Private search results"}]`},
		{"Antigravity", "search_web", "https://example.com/private-result"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			projection := eventProjection{operationID: "operation"}
			projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "search", ToolName: tc.tool, ActivityKind: native.ActivitySearch})
			events := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "search", ToolName: tc.tool, Status: "completed", Output: tc.output})
			if len(events) != 2 {
				t.Fatalf("events = %v, want tool result and activity completion", events)
			}
			finished := events[1].(map[string]any)
			if finished["type"] != "activity.finished" || finished["outcome"] != "succeeded" || finished["content"] != nil {
				t.Fatalf("activity completion = %v, want no public content", finished)
			}
		})
	}
}

func TestPiObjectShapedToolErrorExtractsCleanText(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "pi-1", ToolName: "bash", ActivityKind: native.ActivityCommand})
	events := projection.project(native.Event{
		Kind:         native.EventToolOutput,
		InvocationID: "pi-1",
		ToolName:     "bash",
		Status:       "failed",
		Output:       `{"content":[{"type":"text","text":"Command exited with code 1\npermission denied"}],"details":{"exitCode":1}}`,
	})
	finished := events[len(events)-1].(map[string]any)
	content, _ := finished["content"].([]map[string]any)
	if len(content) != 1 || content[0]["label"] != "Error" || content[0]["content"] != "Command exited with code 1\npermission denied" {
		t.Fatalf("Pi object error content = %v", finished)
	}
}

func TestUntitledReasoningPublishesThinkingStatusWithoutTitle(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	events := projection.project(native.Event{Kind: native.EventReasoning})
	if len(events) != 1 {
		t.Fatalf("events = %v, want 1", events)
	}
	wire := events[0].(map[string]any)
	if wire["type"] != "status.changed" || wire["status"] != "thinking" || wire["title"] != nil {
		t.Fatalf("untitled thinking wire = %v", wire)
	}
}

func TestArrayCommandTaskCreationPublishesReceipt(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	projection.project(native.Event{
		Kind:         native.EventToolCall,
		InvocationID: "tool-arr",
		ToolName:     "exec_command",
		ActivityKind: native.ActivityCommand,
		Input:        map[string]any{"command": []any{"/bin/zsh", "-lc", `teamhub task create --name "Rivals" --requirement "Compare"`}},
	})
	receipt := "Task created and running\nTask ID: workitem_0123456789abcdef0123456789abcdef"
	events := projection.project(native.Event{Kind: native.EventToolOutput, InvocationID: "tool-arr", Status: "completed", Output: receipt})
	finished := events[len(events)-1].(map[string]any)
	content, _ := finished["content"].([]map[string]any)
	if len(content) != 1 || content[0]["label"] != "Output" || content[0]["content"] != "workitem_0123456789abcdef0123456789abcdef" {
		t.Fatalf("array command task creation lost its receipt: %v", finished)
	}
}
