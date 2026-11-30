package native

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func newTestPiTurn(t *testing.T) *piTurn {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	return newPiTurn(ctx, cancel, &piProcess{sessionID: "pi-test-session"}, false, releaseFence{}, nil)
}

func piDrainEmitted(turn *piTurn) []Event {
	var out []Event
	for {
		select {
		case event := <-turn.events:
			out = append(out, event)
		default:
			return out
		}
	}
}

func piAssistantUpdateFrame(t *testing.T, update map[string]any) piEventFrame {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"type":                  "message_update",
		"assistantMessageEvent": update,
	})
	if err != nil {
		t.Fatal(err)
	}
	var frame piEventFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		t.Fatal(err)
	}
	return frame
}

func piMessageEndFrame(t *testing.T, role string) piEventFrame {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"type": "message_end",
		"message": map[string]any{
			"role":       role,
			"model":      "fixture/model",
			"stopReason": "stop",
			"content":    []any{},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	var frame piEventFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		t.Fatal(err)
	}
	return frame
}

func TestPiEventsThinkingOrdersAndBoundaries(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)

	t.Run("anthropic_order", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_start"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_delta", "delta": "Checking"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_delta", "delta": " files"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_end", "content": "Checking files"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "toolcall_start", "id": "call-1", "toolName": "bash"}), now)

		events := piDrainEmitted(turn)
		if len(events) != 4 {
			t.Fatalf("events = %+v, want 4", events)
		}
		if events[0].Kind != EventReasoning || events[0].Body != "Checking" || events[0].Complete ||
			events[1].Kind != EventReasoning || events[1].Body != " files" || events[1].Complete ||
			events[2].Kind != EventReasoning || events[2].Body != "" || !events[2].Complete ||
			events[3].Kind != EventToolCallStart || events[3].ToolName != "bash" || events[3].ActivityKind != ActivityCommand || events[3].InvocationID != piInvocationID("call-1") {
			t.Fatalf("unexpected anthropic sequence: %+v", events)
		}
	})

	t.Run("openai_completions_late_thinking_end", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_start"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_delta", "delta": "Creating SVG"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "toolcall_start", "id": "call-2", "toolName": "write"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "toolcall_delta", "delta": "{}"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_end", "content": "Creating SVG"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "toolcall_end"}), now)

		events := piDrainEmitted(turn)
		if len(events) != 3 {
			t.Fatalf("events = %+v, want 3 (late thinking_end suppressed)", events)
		}
		if events[0].Kind != EventReasoning || events[0].Body != "Creating SVG" || events[0].Complete ||
			events[1].Kind != EventReasoning || events[1].Body != "" || !events[1].Complete ||
			events[2].Kind != EventToolCallStart || events[2].ToolName != "write" || events[2].ActivityKind != ActivityFileChange {
			t.Fatalf("unexpected openai completions sequence: %+v", events)
		}
	})

	t.Run("non_streaming_thinking_end_with_content", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_end", "content": "Full single line"}), now)

		events := piDrainEmitted(turn)
		if len(events) != 1 || events[0].Kind != EventReasoning || events[0].Body != "Full single line" || !events[0].Complete {
			t.Fatalf("events = %+v, want single complete reasoning event with body", events)
		}
	})

	t.Run("two_consecutive_thinking_blocks", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_start"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_delta", "delta": "Block one"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_end", "content": "Block one"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_start"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_delta", "delta": "Block two"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_end", "content": "Block two"}), now)

		events := piDrainEmitted(turn)
		if len(events) != 4 ||
			!events[1].Complete || events[1].Body != "" ||
			events[2].Body != "Block two" ||
			!events[3].Complete || events[3].Body != "" {
			t.Fatalf("events = %+v, want two complete thinking blocks", events)
		}
	})

	t.Run("text_start_and_message_end_flush_once", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_start"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_delta", "delta": "Before text"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "text_start"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_end", "content": "Before text"}), now)

		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_start"}), now)
		turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "thinking_delta", "delta": "Before message end"}), now)
		turn.apply(piMessageEndFrame(t, "assistant"), now)

		events := piDrainEmitted(turn)
		var completeCount int
		for _, event := range events {
			if event.Kind == EventReasoning && event.Complete {
				completeCount++
			}
		}
		if completeCount != 2 {
			t.Fatalf("complete reasoning count = %d, events = %+v", completeCount, events)
		}
	})
}

func piAssistantEndFrame(t *testing.T, stopReason, errorMessage string, content []any, outputTokens int) piEventFrame {
	t.Helper()
	return piAssistantEndFrameWithUsage(t, stopReason, errorMessage, content, 100, outputTokens, 0, 0)
}

func piAssistantEndFrameWithUsage(t *testing.T, stopReason, errorMessage string, content []any, inputTokens, outputTokens, cacheRead, cacheWrite int) piEventFrame {
	t.Helper()
	if content == nil {
		content = []any{}
	}
	raw, err := json.Marshal(map[string]any{
		"type": "message_end",
		"message": map[string]any{
			"role":         "assistant",
			"model":        "fixture/model",
			"stopReason":   stopReason,
			"errorMessage": errorMessage,
			"content":      content,
			"usage": map[string]any{
				"input":      inputTokens,
				"output":     outputTokens,
				"cacheRead":  cacheRead,
				"cacheWrite": cacheWrite,
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	var frame piEventFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		t.Fatal(err)
	}
	return frame
}

func piCompactionEndFrame(t *testing.T, eventType string, result any, aborted, willRetry bool, reason, errorMessage string) piEventFrame {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"type":         eventType,
		"result":       result,
		"aborted":      aborted,
		"reason":       reason,
		"willRetry":    willRetry,
		"errorMessage": errorMessage,
	})
	if err != nil {
		t.Fatal(err)
	}
	var frame piEventFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		t.Fatal(err)
	}
	return frame
}

func TestPiEventsCompactionAndFailureClassification(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)

	t.Run("compaction_end_and_auto_compaction_end_increment_count", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.apply(piCompactionEndFrame(t, "compaction_end", map[string]any{"summary": "s1"}, false, false, "threshold", ""), now)
		turn.apply(piCompactionEndFrame(t, "auto_compaction_end", map[string]any{"summary": "s2"}, false, true, "overflow", ""), now)
		turn.apply(piCompactionEndFrame(t, "compaction_end", map[string]any{"summary": "ignored"}, true, false, "threshold", ""), now)
		turn.apply(piCompactionEndFrame(t, "compaction_end", nil, false, false, "threshold", ""), now)
		if turn.compactions != 2 || turn.failure != "" || turn.failureCode != "" {
			t.Fatalf("compactions=%d failure=%q failureCode=%q", turn.compactions, turn.failure, turn.failureCode)
		}
	})

	t.Run("compaction_end_overflow_upgrades_generic_error_and_preserves_detail", func(t *testing.T) {
		turn := newTestPiTurn(t)
		anthropicErr := `400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}`
		turn.apply(piAssistantEndFrame(t, "error", anthropicErr, nil, 0), now)
		if turn.failure != anthropicErr || turn.failureCode != "" {
			t.Fatalf("after message_end: failure=%q code=%q", turn.failure, turn.failureCode)
		}
		turn.apply(piCompactionEndFrame(t, "compaction_end", nil, false, false, "overflow", "compaction summary failed"), now)
		if turn.failure != anthropicErr || turn.failureCode != "context_too_long" || turn.diagnostics.Code != "contextWindowExceeded" {
			t.Fatalf("after compaction_end: failure=%q code=%q diag=%+v", turn.failure, turn.failureCode, turn.diagnostics)
		}
	})

	t.Run("compaction_end_overflow_without_prior_failure_uses_event_error_or_fallback", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.apply(piCompactionEndFrame(t, "auto_compaction_end", nil, false, false, "overflow", "  compaction model failed  "), now)
		if turn.failure != "compaction model failed" || turn.failureCode != "context_too_long" || turn.diagnostics.Code != "contextWindowExceeded" {
			t.Fatalf("with errorMessage: failure=%q code=%q diag=%+v", turn.failure, turn.failureCode, turn.diagnostics)
		}

		turnFallback := newTestPiTurn(t)
		turnFallback.apply(piCompactionEndFrame(t, "compaction_end", nil, false, false, "overflow", ""), now)
		if turnFallback.failure != "Pi context overflow compaction failed" || turnFallback.failureCode != "context_too_long" {
			t.Fatalf("fallback: failure=%q code=%q", turnFallback.failure, turnFallback.failureCode)
		}

		turnWillRetry := newTestPiTurn(t)
		turnWillRetry.apply(piCompactionEndFrame(t, "compaction_end", nil, false, true, "overflow", "ignored while retrying"), now)
		if turnWillRetry.failure != "" || turnWillRetry.failureCode != "" {
			t.Fatalf("willRetry=true unexpectedly failed: failure=%q code=%q", turnWillRetry.failure, turnWillRetry.failureCode)
		}
	})

	t.Run("compaction_end_overflow_preserves_clean_assistant_reply", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "completed answer"}}, 12), now)
		turn.apply(piCompactionEndFrame(t, "compaction_end", nil, false, false, "overflow", "compaction summary failed"), now)
		if turn.failure != "" || turn.failureCode != "" || !turn.diagnostics.empty() || turn.output != "completed answer" {
			t.Fatalf("clean reply overwritten by compaction_end: output=%q failure=%q code=%q diag=%+v", turn.output, turn.failure, turn.failureCode, turn.diagnostics)
		}

		// Even when post-turn compaction reports a structured overflow error, a
		// clean completed reply stays completed.
		turnStructured := newTestPiTurn(t)
		turnStructured.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "completed answer"}}, 12), now)
		turnStructured.apply(piCompactionEndFrame(t, "compaction_end", nil, false, false, "overflow", `{"error":{"code":"context_length_exceeded","message":"too long"}}`), now)
		if turnStructured.failure != "" || turnStructured.failureCode != "" || !turnStructured.diagnostics.empty() || turnStructured.output != "completed answer" {
			t.Fatalf("clean reply overwritten by structured compaction_end: output=%q failure=%q code=%q diag=%+v", turnStructured.output, turnStructured.failure, turnStructured.failureCode, turnStructured.diagnostics)
		}
	})

	t.Run("compaction_end_overflow_does_not_override_aborted_turn", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.apply(piAssistantEndFrame(t, "aborted", "Request was aborted", nil, 0), now)
		turn.apply(piCompactionEndFrame(t, "compaction_end", nil, false, false, "overflow", "compaction failed"), now)
		if !turn.aborted || turn.failure != "Request was aborted" || turn.failureCode != "" || !turn.diagnostics.empty() {
			t.Fatalf("aborted turn overwritten by compaction_end: aborted=%v failure=%q code=%q diag=%+v", turn.aborted, turn.failure, turn.failureCode, turn.diagnostics)
		}
	})

	t.Run("compaction_end_overflow_keeps_non_overflow_length_truncation_unless_structured", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.contextWindow = 200000
		turn.apply(piAssistantEndFrameWithUsage(t, "length", "", nil, 1000, 4096, 0, 0), now)
		if !turn.lengthTruncated || turn.failureCode != "" {
			t.Fatalf("before compaction_end: lengthTruncated=%v code=%q", turn.lengthTruncated, turn.failureCode)
		}
		// Unstructured compaction_end after output-cap length keeps statusFailed with empty failureCode.
		turn.apply(piCompactionEndFrame(t, "compaction_end", nil, false, false, "overflow", "request exceeds context prose only"), now)
		if turn.failureCode != "" || !turn.diagnostics.empty() ||
			turn.failure != "Pi assistant response truncated by token limit (stopReason=length)" {
			t.Fatalf("after unstructured compaction_end: failure=%q code=%q diag=%+v", turn.failure, turn.failureCode, turn.diagnostics)
		}

		// Structured context_too_long inside compaction_end.errorMessage still promotes.
		turnStructured := newTestPiTurn(t)
		turnStructured.contextWindow = 200000
		turnStructured.apply(piAssistantEndFrameWithUsage(t, "length", "", nil, 1000, 4096, 0, 0), now)
		turnStructured.apply(piCompactionEndFrame(t, "compaction_end", nil, false, false, "overflow", `400 {"type":"exceed_context_size_error"}`), now)
		if turnStructured.failureCode != "context_too_long" || turnStructured.diagnostics.Code != "contextWindowExceeded" ||
			turnStructured.failure != "Pi assistant response truncated by token limit (stopReason=length)" {
			t.Fatalf("after structured compaction_end: failure=%q code=%q diag=%+v", turnStructured.failure, turnStructured.failureCode, turnStructured.diagnostics)
		}
	})

	t.Run("message_end_stop_reason_error_classifies_structured_api_errors", func(t *testing.T) {
		cases := []struct {
			name     string
			errMsg   string
			wantCode string
			wantDiag string
		}{
			{
				name:     "llama string code",
				errMsg:   `400: {"type":"exceed_context_size_error","code":"400","message":"exceeds context"}`,
				wantCode: "context_too_long",
				wantDiag: "contextWindowExceeded",
			},
			{
				name:     "llama numeric code",
				errMsg:   `400: {"type":"exceed_context_size_error","code":400,"message":"exceeds context"}`,
				wantCode: "context_too_long",
				wantDiag: "contextWindowExceeded",
			},
			{
				name:     "llama type only",
				errMsg:   `{"type":"exceed_context_size_error"}`,
				wantCode: "context_too_long",
				wantDiag: "contextWindowExceeded",
			},
			{
				name:     "openai nested context_length_exceeded",
				errMsg:   `{"error":{"code":"context_length_exceeded","message":"too long"}}`,
				wantCode: "context_too_long",
				wantDiag: "contextWindowExceeded",
			},
			{
				name:     "authentication_required",
				errMsg:   `{"error":{"code":"invalid_api_key","message":"bad key"}}`,
				wantCode: "authentication_required",
			},
			{
				name:     "rate_limited",
				errMsg:   `{"error":{"code":"rate_limit_exceeded","message":"slow down"}}`,
				wantCode: "rate_limited",
			},
			{
				name:     "model_unavailable",
				errMsg:   `{"error":{"code":"model_not_found","message":"missing"}}`,
				wantCode: "model_unavailable",
			},
			{
				name:     "model_service_error",
				errMsg:   `{"error":{"type":"overloaded_error","message":"busy"}}`,
				wantCode: "model_service_error",
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				turn := newTestPiTurn(t)
				turn.apply(piAssistantEndFrame(t, "error", tc.errMsg, nil, 0), now)
				if turn.failure != tc.errMsg || turn.failureCode != tc.wantCode || turn.diagnostics.Code != tc.wantDiag {
					t.Fatalf("got failure=%q code=%q diag=%+v, want code=%q diag=%q", turn.failure, turn.failureCode, turn.diagnostics, tc.wantCode, tc.wantDiag)
				}
			})
		}
	})

	t.Run("stop_reason_length_distinguishes_output_cap_from_context_overflow", func(t *testing.T) {
		// Unknown context window without structured overflow evidence fails without context_too_long.
		turn := newTestPiTurn(t)
		turn.apply(piAssistantEndFrame(t, "length", "", []any{map[string]any{"type": "thinking", "thinking": "partial"}}, 16), now)
		if !turn.lengthTruncated || turn.failureCode != "" || !turn.diagnostics.empty() ||
			turn.failure != "Pi assistant response truncated by token limit (stopReason=length)" {
			t.Fatalf("unknown window length turn = truncated=%v failure=%q code=%q diag=%+v", turn.lengthTruncated, turn.failure, turn.failureCode, turn.diagnostics)
		}

		// Clearing on next clean assistant message_end also resets lengthTruncated.
		turn.apply(piMessageEndFrame(t, "assistant"), now)
		if turn.lengthTruncated || turn.failure != "" || turn.failureCode != "" || !turn.diagnostics.empty() {
			t.Fatalf("did not clear failure state on clean assistant message_end: truncated=%v failure=%q code=%q diag=%+v", turn.lengthTruncated, turn.failure, turn.failureCode, turn.diagnostics)
		}

		// Large context window with low usage (max_tokens output cap) keeps failureCode empty.
		turnOutputCap := newTestPiTurn(t)
		turnOutputCap.contextWindow = 200000
		turnOutputCap.apply(piAssistantEndFrameWithUsage(t, "length", "max_tokens", nil, 1000, 4096, 0, 0), now)
		if !turnOutputCap.lengthTruncated || turnOutputCap.failureCode != "" || !turnOutputCap.diagnostics.empty() ||
			turnOutputCap.failure != "Pi assistant response truncated by token limit (stopReason=length): max_tokens" {
			t.Fatalf("output cap length turn = truncated=%v failure=%q code=%q diag=%+v", turnOutputCap.lengthTruncated, turnOutputCap.failure, turnOutputCap.failureCode, turnOutputCap.diagnostics)
		}

		// Context ceiling vs output-cap checks (using contextWindow and maxTokens).
		for _, tc := range []struct {
			name                          string
			contextWindow, maxTokens      int
			input, output, cacheR, cacheW int
			errMsg                        string
			wantCode, wantDiag            string
		}{
			{
				name:          "usage_exceeds_window",
				contextWindow: 16384,
				input:         16000,
				output:        400,
				wantCode:      "context_too_long",
				wantDiag:      "contextWindowExceeded",
			},
			{
				name:          "near_window_with_output_cap_max_tokens_4096",
				contextWindow: 16384,
				maxTokens:     4096,
				input:         12200,
				output:        4096,
				wantCode:      "",
				wantDiag:      "",
			},
			{
				name:          "near_window_with_unknown_max_tokens",
				contextWindow: 16384,
				maxTokens:     0,
				input:         12200,
				output:        4096,
				wantCode:      "",
				wantDiag:      "",
			},
			{
				name:          "exact_window_hitting_max_tokens_output_cap",
				contextWindow: 16384,
				maxTokens:     4096,
				input:         12288,
				output:        4096,
				wantCode:      "",
				wantDiag:      "",
			},
			{
				name:          "exact_window_below_max_tokens_output_cap",
				contextWindow: 16384,
				maxTokens:     8192,
				input:         12000,
				output:        4384,
				wantCode:      "context_too_long",
				wantDiag:      "contextWindowExceeded",
			},
			{
				name:          "exact_window_with_cache_tokens",
				contextWindow: 16384,
				maxTokens:     8192,
				input:         10000,
				output:        384,
				cacheR:        5000,
				cacheW:        1000,
				wantCode:      "context_too_long",
				wantDiag:      "contextWindowExceeded",
			},
			{
				name:          "zero_output_near_full_window_is_overflow",
				contextWindow: 16384,
				input:         16300,
				output:        0,
				wantCode:      "context_too_long",
				wantDiag:      "contextWindowExceeded",
			},
			{
				name:          "zero_output_below_99_percent_window_is_not_overflow",
				contextWindow: 16384,
				input:         16000,
				output:        0,
				wantCode:      "",
				wantDiag:      "",
			},
			{
				name:          "structured_overflow_error_with_unknown_window",
				contextWindow: 0,
				input:         10,
				output:        10,
				errMsg:        `{"error":{"code":"context_length_exceeded","message":"too long"}}`,
				wantCode:      "context_too_long",
				wantDiag:      "contextWindowExceeded",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				caseTurn := newTestPiTurn(t)
				caseTurn.contextWindow = tc.contextWindow
				caseTurn.maxTokens = tc.maxTokens
				caseTurn.apply(piAssistantEndFrameWithUsage(t, "length", tc.errMsg, nil, tc.input, tc.output, tc.cacheR, tc.cacheW), now)
				if !caseTurn.lengthTruncated || caseTurn.failureCode != tc.wantCode || caseTurn.diagnostics.Code != tc.wantDiag {
					t.Fatalf("truncated=%v code=%q diag=%+v, want code=%q diag=%q", caseTurn.lengthTruncated, caseTurn.failureCode, caseTurn.diagnostics, tc.wantCode, tc.wantDiag)
				}
			})
		}

		// Provider request telemetry detects context-clamped caps below modelMaxTokens
		// and resets per assistant message without leaking.
		turnClamped := newTestPiTurn(t)
		turnClamped.observeProviderRequest(`{"requestMaxTokens":1,"modelMaxTokens":8192,"contextWindow":16384}`)
		turnClamped.apply(piAssistantEndFrameWithUsage(t, "length", "", nil, 13000, 1, 0, 0), now)
		if !turnClamped.lengthTruncated || turnClamped.failureCode != "context_too_long" || turnClamped.diagnostics.Code != "contextWindowExceeded" {
			t.Fatalf("clamped length turn = truncated=%v code=%q diag=%+v", turnClamped.lengthTruncated, turnClamped.failureCode, turnClamped.diagnostics)
		}

		// After message_end consumed requestMaxTokens=1, a subsequent assistant length
		// stop without a new telemetry update must not inherit the stale clamped cap.
		turnClamped.apply(piAssistantEndFrameWithUsage(t, "length", "", nil, 1000, 4096, 0, 0), now)
		if !turnClamped.lengthTruncated || turnClamped.failureCode != "" || !turnClamped.diagnostics.empty() {
			t.Fatalf("stale requestMaxTokens leaked to next assistant message: code=%q diag=%+v", turnClamped.failureCode, turnClamped.diagnostics)
		}

		turnUnclamped := newTestPiTurn(t)
		turnUnclamped.observeProviderRequest(`{"requestMaxTokens":4096,"modelMaxTokens":4096,"contextWindow":16384}`)
		turnUnclamped.apply(piAssistantEndFrameWithUsage(t, "length", "", nil, 1000, 4096, 0, 0), now)
		if !turnUnclamped.lengthTruncated || turnUnclamped.failureCode != "" || !turnUnclamped.diagnostics.empty() {
			t.Fatalf("unclamped length turn = truncated=%v code=%q diag=%+v", turnUnclamped.lengthTruncated, turnUnclamped.failureCode, turnUnclamped.diagnostics)
		}

		warmupTurn := newTestPiTurn(t)
		warmupTurn.oneShot = true
		warmupTurn.prefillOnly = true
		warmupTurn.apply(piAssistantEndFrame(t, "length", "", nil, 0), now)
		if warmupTurn.lengthTruncated || warmupTurn.failure != "" || warmupTurn.failureCode != "" {
			t.Fatalf("prefillOnly warmup failed on stopReason=length: truncated=%v failure=%q code=%q", warmupTurn.lengthTruncated, warmupTurn.failure, warmupTurn.failureCode)
		}
	})

	t.Run("reset_for_continuation_clears_failure_state", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.contextWindow = 16384
		turn.observeProviderRequest(`{"requestMaxTokens":1,"modelMaxTokens":8192,"contextWindow":16384}`)
		turn.apply(piAssistantEndFrameWithUsage(t, "length", "max tokens", nil, 16000, 400, 0, 0), now)
		turn.observeProviderRequest(`{"requestMaxTokens":2}`)
		turn.resetForContinuation()
		if turn.lengthTruncated || turn.requestMaxTokens != 0 || turn.failure != "" || turn.failureCode != "" || !turn.diagnostics.empty() || turn.sawAssistant {
			t.Fatalf("resetForContinuation left stale state: %+v", turn.piTurnState)
		}
	})

	t.Run("unstructured_note_failure_clears_stale_context_too_long_state", func(t *testing.T) {
		turn := newTestPiTurn(t)
		turn.contextWindow = 16384
		turn.apply(piAssistantEndFrameWithUsage(t, "length", "max tokens", nil, 16000, 400, 0, 0), now)
		if !turn.lengthTruncated || turn.failureCode != "context_too_long" || turn.diagnostics.Code != "contextWindowExceeded" {
			t.Fatalf("precondition before noteFailure: truncated=%v code=%q diag=%+v", turn.lengthTruncated, turn.failureCode, turn.diagnostics)
		}

		var retryEnd piEventFrame
		if err := json.Unmarshal([]byte(`{"type":"auto_retry_end","success":false,"finalError":"stream broken"}`), &retryEnd); err != nil {
			t.Fatal(err)
		}
		turn.apply(retryEnd, now)
		outcome := turn.outcomeFor(now, statusFailed, turn.failure)
		if turn.lengthTruncated || turn.failure != "stream broken" || turn.failureCode != "" || !turn.diagnostics.empty() ||
			outcome.FailureCode != "" || !outcome.Diagnostics.empty() {
			t.Fatalf("stale context_too_long leaked after auto_retry_end: state=%+v outcome=%+v", turn.piTurnState, outcome)
		}

		turnStream := newTestPiTurn(t)
		turnStream.contextWindow = 16384
		turnStream.apply(piAssistantEndFrameWithUsage(t, "length", "max tokens", nil, 16000, 400, 0, 0), now)
		turnStream.noteFailure("Pi event stream could not be read: EOF")
		streamOutcome := turnStream.outcomeFor(now, statusFailed, turnStream.failure)
		if turnStream.lengthTruncated || turnStream.failure != "Pi event stream could not be read: EOF" || turnStream.failureCode != "" ||
			!turnStream.diagnostics.empty() || streamOutcome.FailureCode != "" || !streamOutcome.Diagnostics.empty() {
			t.Fatalf("stale context_too_long leaked after noteFailure: state=%+v outcome=%+v", turnStream.piTurnState, streamOutcome)
		}
	})
}
