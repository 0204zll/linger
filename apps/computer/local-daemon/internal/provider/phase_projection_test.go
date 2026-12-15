package provider

import (
	"encoding/json"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestReasoningPartDeadlinesAndCompletion(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var p eventProjection
		delta := func(id string, index int, body string) []any {
			return p.project(native.Event{Kind: native.EventReasoning, ID: id, SummaryIndex: &index, Body: body})
		}
		delta("second", 1, "Bearer fixture-token")
		delta("first", 2, "Checking")
		delta("first", 1, "Reading")
		time.Sleep(reasoningFlushDelay / 2)
		delta("second", 1, " now")
		delta("first", 2, " files")
		delta("first", 1, " input")
		if got := p.flushReasoningUntil(time.Now()); len(got) != 0 {
			t.Fatal(got)
		}
		time.Sleep(reasoningFlushDelay / 2)
		got := p.flushReasoningUntil(time.Now())
		if len(got) != 3 {
			t.Fatal(got)
		}
		for i, title := range []string{"Reading input", "Checking files", "Bearer [REDACTED] now"} {
			if got[i].(map[string]any)["title"] != title {
				t.Fatal(got)
			}
		}
		delta("first", 2, "private tail")
		if got := p.project(native.Event{Kind: native.EventReasoning, ID: "first", Complete: true, Summary: []string{"Final heading\nprivate body", "Reading input", "Checking files"}}); len(got) != 1 || got[0].(map[string]any)["title"] != "Final heading" {
			t.Fatal(got)
		}
		delta("third", 0, "Last fragment")
		if got := p.project(native.Event{Kind: native.EventReasoning, ID: "third", Complete: true}); len(got) != 1 || got[0].(map[string]any)["title"] != "Last fragment" {
			t.Fatal(got)
		}
		p.project(native.Event{Kind: native.EventReasoning, ID: "second", Complete: true})
		if len(p.parts) != 0 || !p.nextReasoningDeadline().IsZero() {
			t.Fatal("completed parts retained")
		}
		time.Sleep(reasoningFlushDelay)
		if got := p.flushReasoningUntil(time.Now()); len(got) != 0 {
			t.Fatal(got)
		}
	})
}

func TestCompletedReasoningReleasesTheUnindexedPart(t *testing.T) {
	var p eventProjection
	for _, e := range []native.Event{
		{Kind: native.EventReasoning, Body: "First title", Complete: true},
		{Kind: native.EventReasoning, Body: "Second title\nprivate body"},
	} {
		got := p.project(e)
		title, _, _ := strings.Cut(e.Body, "\n")
		if len(got) != 1 || got[0].(map[string]any)["title"] != title {
			t.Fatal(got)
		}
	}
}

func TestCompositionHandoffAndAbandonment(t *testing.T) {
	p := eventProjection{requireRunStarted: true}
	block := native.Event{Kind: native.EventToolCallStart, CompositionKey: "block0"}
	if got := p.project(block); len(got) != 0 {
		t.Fatal(got)
	}
	p.project(native.Event{Kind: native.EventStatus, TurnID: "turn"})
	phase := func(event native.Event, title string) string {
		t.Helper()
		got := p.project(event)
		m := got[len(got)-1].(map[string]any)
		id := m["activity_id"].(string)
		if m["type"] != "activity.started" || m["kind"] != "tool" || m["title"] != title || !strings.HasPrefix(id, "phase-") {
			t.Fatal(got)
		}
		return id
	}
	first := phase(block, "compose_tool")
	parallel := phase(native.Event{Kind: native.EventToolCallStart, CompositionKey: "block1", InvocationID: "parallel", ActivityKind: native.ActivitySearch}, "compose_search")
	block.InvocationID, block.ActivityKind = "command", native.ActivityCommand
	got := p.project(block)
	if len(got) != 2 || got[0].(map[string]any)["activity_id"] != first || got[0].(map[string]any)["outcome"] != "succeeded" || got[1].(map[string]any)["title"] != "compose_command" {
		t.Fatal(got)
	}
	command := got[1].(map[string]any)["activity_id"]
	if len(p.project(block)) != 0 {
		t.Fatal("duplicate phase")
	}
	got = p.project(native.Event{Kind: native.EventToolCall, InvocationID: "command", CompositionKey: "block1", ToolName: "bash", ActivityKind: native.ActivityCommand})
	if len(got) != 3 || got[0].(map[string]any)["activity_id"] != command || got[1].(map[string]any)["type"] != "tool.called" || got[2].(map[string]any)["activity_id"] == command {
		t.Fatal(got)
	}
	if got = p.project(native.Event{Kind: native.EventToolCallAbandoned, CompositionKey: "block1", Status: "failed"}); len(got) != 1 || got[0].(map[string]any)["activity_id"] != parallel || got[0].(map[string]any)["outcome"] != "failed" {
		t.Fatal(got)
	}
	if len(p.project(native.Event{Kind: native.EventToolCallStart, InvocationID: "quiet", ActivityKind: native.ActivityNone})) != 0 || len(p.compositions) != 0 {
		t.Fatal("quiet composition published")
	}
}

func TestUnexecutedCompositionAtRunEnd(t *testing.T) {
	for status, outcome := range map[string]string{
		"completed": "canceled", "aborted": "canceled", "cancelled": "canceled", "timeout": "failed", "failed": "failed",
	} {
		var p eventProjection
		start := p.project(native.Event{Kind: native.EventToolCallStart, CompositionKey: "pending"})
		got := p.finishPendingActivities(status)
		if len(got) != 1 || got[0].(map[string]any)["outcome"] != outcome || got[0].(map[string]any)["activity_id"] != start[0].(map[string]any)["activity_id"] {
			t.Fatalf("%s: %v", status, got)
		}
	}
}

func TestPrestartRuntimeStages(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		p := eventProjection{requireRunStarted: true, supportsPrestartRuntimeStages: enabled}
		for _, tc := range []struct {
			kind  native.EventKind
			stage string
		}{{native.EventCompaction, "compacting_context"}, {native.EventRetry, "retrying_model"}} {
			e := native.Event{Kind: tc.kind, Diagnostics: &native.RuntimeFailureDiagnostics{Code: "rateLimitExceeded"}}
			got := p.project(e)
			if enabled && (len(got) != 1 || got[0].(map[string]any)["stage"] != tc.stage) || !enabled && len(got) != 0 {
				t.Fatal(got)
			}
			if got = p.project(e); len(got) != 0 {
				t.Fatal(got)
			}
		}
		if got := p.project(native.Event{Kind: native.EventToolCallStart, CompositionKey: "early"}); len(got) != 0 {
			t.Fatal(got)
		}
		got := p.project(native.Event{Kind: native.EventStatus, TurnID: "turn"})
		if len(got) != 2 || got[0].(map[string]any)["type"] != "run.started" {
			t.Fatal(got)
		}
		meta := got[1].(map[string]any)["content"].([]map[string]any)[0]["content"].(string)
		var details map[string]any
		if json.Unmarshal([]byte(meta), &details) != nil || details["attempt"] != float64(2) || details["retry_reason"] != "rate_limited" {
			t.Fatal(meta)
		}
		if got = p.project(native.Event{Kind: native.EventText, Body: "ok"}); len(got) != 2 || got[0].(map[string]any)["outcome"] != "succeeded" {
			t.Fatal(got)
		}
	}
}

func TestRespondingDeadlineAndPhaseHandoffs(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := eventProjection{operationID: "run", respondingDelay: 20 * time.Millisecond}
		start := func(kind native.EventKind, title string) string {
			t.Helper()
			got := p.project(native.Event{Kind: kind})
			if len(got) != 1 {
				t.Fatal(got)
			}
			event := got[0].(map[string]any)
			if event["title"] != title || event["type"] != "activity.started" {
				t.Fatal(event)
			}
			id := event["activity_id"].(string)
			if !strings.HasPrefix(id, "phase-") {
				t.Fatal(id)
			}
			return id
		}
		wait := start(native.EventAwaitingModel, "awaiting_model")
		if got := p.project(native.Event{Kind: native.EventAwaitingModel}); len(got) != 0 {
			t.Fatal(got)
		}
		got := p.project(native.Event{Kind: native.EventResponding})
		if len(got) != 1 || got[0].(map[string]any)["activity_id"] != wait {
			t.Fatal(got)
		}
		time.Sleep(p.respondingDelay / 2)
		p.project(native.Event{Kind: native.EventToolCallStart, CompositionKey: "short"})
		time.Sleep(p.respondingDelay)
		if got := p.flushUntil(time.Now()); len(got) != 0 {
			t.Fatal("short reply flashed", got)
		}
		p.project(native.Event{Kind: native.EventToolCallAbandoned, CompositionKey: "short", Status: "canceled"})
		for i := range 4 {
			got := p.project(native.Event{Kind: native.EventText, StreamingText: true, Body: "chunk"})
			if len(got) != 1 || got[0].(map[string]any)["type"] != "message.delta" {
				t.Fatal(i, got)
			}
			time.Sleep(p.respondingDelay / 4)
		}
		got = p.flushUntil(time.Now())
		if len(got) != 1 || got[0].(map[string]any)["title"] != "responding" || !p.nextDeadline().IsZero() {
			t.Fatal(got)
		}
		responding := got[0].(map[string]any)["activity_id"]
		if got := p.project(native.Event{Kind: native.EventResponding}); len(got) != 0 || !p.nextDeadline().IsZero() {
			t.Fatal(got)
		}
		review := native.Event{Kind: native.EventReview, Title: "permission_review", ID: "permission-a"}
		got = p.project(review)
		if len(got) != 2 || got[0].(map[string]any)["activity_id"] != responding || got[0].(map[string]any)["outcome"] != "succeeded" || got[1].(map[string]any)["kind"] != "review" {
			t.Fatal(got)
		}
		id := got[1].(map[string]any)["activity_id"]
		if got := p.project(review); len(got) != 0 {
			t.Fatal(got)
		}
		p.project(native.Event{Kind: native.EventReview, Title: "stop_review", ID: "stop-b"})
		review.Status = "declined"
		got = p.project(review)
		if len(got) != 1 || got[0].(map[string]any)["outcome"] != "declined" || got[0].(map[string]any)["activity_id"] != id {
			t.Fatal(got)
		}
		start(native.EventCompaction, "context_compaction")
		got = p.finishPendingActivities("failed")
		if len(got) != 2 || got[0].(map[string]any)["outcome"] != "failed" || got[1].(map[string]any)["outcome"] != "canceled" {
			t.Fatal(got)
		}
		if got = p.finishPendingActivities("failed"); len(got) != 0 {
			t.Fatal(got)
		}
	})
}

func TestDeclinedPiToolRetainsNativeError(t *testing.T) {
	var p eventProjection
	p.project(native.Event{Kind: native.EventToolCall, InvocationID: "call", ToolName: "bash"})
	got := p.project(native.Event{Kind: native.EventToolOutput, InvocationID: "call", Status: "declined", IsError: true})
	if len(got) != 2 || got[0].(map[string]any)["is_error"] != true || got[1].(map[string]any)["outcome"] != "declined" {
		t.Fatal(got)
	}
}

func TestRecoveryCompletesBeforeNativeHandoff(t *testing.T) {
	for _, kind := range []native.EventKind{native.EventCompaction, native.EventRetry} {
		p := eventProjection{requireRunStarted: true, supportsPrestartRuntimeStages: true}
		p.project(native.Event{Kind: kind})
		got := p.project(native.Event{Kind: kind, Status: "succeeded"})
		if len(got) != 1 || got[0].(map[string]any)["status"] != "working" {
			t.Fatal(got)
		}
		if got = p.project(native.Event{Kind: native.EventStatus, TurnID: "turn"}); len(got) != 1 {
			t.Fatal(got)
		}
	}
}

func TestRecoveryCompletesWithTerminalFailureBeforeNativeHandoff(t *testing.T) {
	for _, kind := range []native.EventKind{native.EventCompaction, native.EventRetry} {
		p := eventProjection{requireRunStarted: true, supportsPrestartRuntimeStages: true}
		p.project(native.Event{Kind: kind})
		if got := p.project(native.Event{Kind: kind, Status: "failed"}); len(got) != 0 || p.pendingCompaction || p.pendingRetry != nil || p.prestartStage == "" {
			t.Fatal(got, p.prestartStage)
		}
	}
}

// TestUnsuccessfulStartupCompactionAtNativeHandoff checks the verdict with both negotiated stage modes.
func TestUnsuccessfulStartupCompactionAtNativeHandoff(t *testing.T) {
	for _, outcome := range []string{"failed", "canceled"} {
		for _, stages := range []bool{false, true} {
			p := eventProjection{requireRunStarted: true, supportsPrestartRuntimeStages: stages}
			p.project(native.Event{Kind: native.EventCompaction})
			if got := p.project(native.Event{Kind: native.EventCompaction, Status: outcome}); len(got) != 0 {
				t.Fatalf("unexpected pre-start event: %v", got)
			}
			got := p.project(native.Event{Kind: native.EventStatus, TurnID: "turn"})
			if len(got) != 3 || got[0].(map[string]any)["type"] != "run.started" {
				t.Fatal(got)
			}
			start, finish := got[1].(map[string]any), got[2].(map[string]any)
			if start["type"] != "activity.started" || start["title"] != "context_compaction" || finish["type"] != "activity.finished" || finish["outcome"] != outcome || finish["activity_id"] != start["activity_id"] {
				t.Fatal(got)
			}
		}
	}
}

// TestFailedModelResponseKeepsRetryOpen checks that only the retry verdict settles a failed attempt.
func TestFailedModelResponseKeepsRetryOpen(t *testing.T) {
	var p eventProjection
	start := p.project(native.Event{Kind: native.EventRetry})
	id := start[0].(map[string]any)["activity_id"]
	got := p.project(native.Event{Kind: native.EventModelResponse, IsError: true, Response: &native.ModelResponse{Usage: native.TokenCount{Output: 2}}})
	if len(got) != 1 || got[0].(map[string]any)["type"] != "model.responded" || got[0].(map[string]any)["usage"].(map[string]any)["output"] != int64(2) {
		t.Fatal(got)
	}
	got = p.project(native.Event{Kind: native.EventRetry, Status: "failed"})
	if len(got) != 1 || got[0].(map[string]any)["activity_id"] != id || got[0].(map[string]any)["outcome"] != "failed" {
		t.Fatal(got)
	}
}

// TestModelResponseSettlesPhaseWithUsage checks the outcome of both visible response phases.
func TestModelResponseSettlesPhaseWithUsage(t *testing.T) {
	for _, kind := range []native.EventKind{native.EventAwaitingModel, native.EventResponding} {
		for _, tc := range []struct {
			status  string
			isError bool
			outcome string
		}{
			{"canceled", true, "canceled"},
			{"failed", false, "failed"},
			{"", true, "failed"},
			{"", false, "succeeded"},
		} {
			var p eventProjection
			start := p.project(native.Event{Kind: kind})
			if kind == native.EventResponding {
				start = p.flushUntil(p.nextDeadline())
			}
			got := p.project(native.Event{Kind: native.EventModelResponse, Status: tc.status, IsError: tc.isError,
				Response: &native.ModelResponse{Usage: native.TokenCount{Output: 2}}})
			if len(start) != 1 || len(got) != 2 {
				t.Fatal(start, got)
			}
			finish, usage := got[0].(map[string]any), got[1].(map[string]any)
			if finish["type"] != "activity.finished" || finish["activity_id"] != start[0].(map[string]any)["activity_id"] ||
				finish["outcome"] != tc.outcome || usage["type"] != "model.responded" || usage["usage"].(map[string]any)["output"] != int64(2) {
				t.Fatalf("%s with %+v: %v", kind, tc, got)
			}
		}
	}
}

// TestInterruptedResponsePhaseUsesRunOutcome checks response settlement and deadline cleanup at teardown.
func TestInterruptedResponsePhaseUsesRunOutcome(t *testing.T) {
	for _, tc := range []struct {
		kind    native.EventKind
		outcome string
	}{
		{native.EventAwaitingModel, "canceled"},
		{native.EventResponding, "failed"},
	} {
		var p eventProjection
		start := p.project(native.Event{Kind: tc.kind})
		if tc.kind == native.EventResponding {
			start = p.flushUntil(p.nextDeadline())
		}
		got := p.finishPendingActivities(tc.outcome)
		if len(start) != 1 || len(got) != 1 || got[0].(map[string]any)["activity_id"] != start[0].(map[string]any)["activity_id"] ||
			got[0].(map[string]any)["outcome"] != tc.outcome || !p.nextDeadline().IsZero() {
			t.Fatal(start, got)
		}
	}
	var p eventProjection
	p.project(native.Event{Kind: native.EventResponding})
	deadline := p.nextDeadline()
	p.finishPendingActivities("canceled")
	if got := p.flushUntil(deadline); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestPrefillProgressProjectionAndHandoffs(t *testing.T) {
	pct := func(v int) *int { return &v }
	synctest.Test(t, func(t *testing.T) {
		// Disabled feature gate: prefill progress is completely ignored and must NOT close an active retry.
		legacy := eventProjection{operationID: "run", supportsActivityProgress: false}
		retryStart := legacy.project(native.Event{Kind: native.EventRetry})
		if len(retryStart) != 1 || retryStart[0].(map[string]any)["type"] != "activity.started" {
			t.Fatalf("legacy retry start = %v", retryStart)
		}
		retryID := retryStart[0].(map[string]any)["activity_id"]
		if got := legacy.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 500, Total: 1000, Percent: pct(50)},
		}); len(got) != 0 {
			t.Fatalf("legacy projection emitted %v, want empty", got)
		}
		retryFail := legacy.project(native.Event{Kind: native.EventRetry, Status: "failed"})
		if len(retryFail) != 1 || retryFail[0].(map[string]any)["activity_id"] != retryID || retryFail[0].(map[string]any)["outcome"] != "failed" {
			t.Fatalf("legacy retry fail after disabled prefill = %v, want failed verdict on %v", retryFail, retryID)
		}

		// Enabled feature gate: full 3-stage lifecycle + throttling + monotonic clamping + immediate close.
		p := eventProjection{operationID: "run", supportsActivityProgress: true, respondingDelay: 20 * time.Millisecond}
		waitEvs := p.project(native.Event{Kind: native.EventAwaitingModel})
		if len(waitEvs) != 1 || waitEvs[0].(map[string]any)["title"] != "awaiting_model" {
			t.Fatalf("awaiting_model = %v", waitEvs)
		}
		waitID := waitEvs[0].(map[string]any)["activity_id"].(string)

		// Entering prefill closes awaiting_model and opens prefilling_context with structured progress.
		startEvs := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 500, Total: 2000, Cached: 100, Percent: pct(25)},
		})
		if len(startEvs) != 2 {
			t.Fatalf("prefill start = %v, want 2 events", startEvs)
		}
		if startEvs[0].(map[string]any)["type"] != "activity.finished" ||
			startEvs[0].(map[string]any)["activity_id"] != waitID ||
			startEvs[0].(map[string]any)["outcome"] != "succeeded" {
			t.Fatalf("awaiting_model finish = %v", startEvs[0])
		}
		prefillStart := startEvs[1].(map[string]any)
		prefillID := prefillStart["activity_id"].(string)
		if prefillStart["type"] != "activity.started" ||
			prefillStart["kind"] != "response" ||
			prefillStart["title"] != "prefilling_context" {
			t.Fatalf("prefillStart = %v", prefillStart)
		}
		prog, _ := prefillStart["progress"].(map[string]any)
		if prog["done"] != int64(500) || prog["total"] != int64(2000) || prog["cached"] != int64(100) || prog["percent"] != 25 {
			t.Fatalf("prefillStart.progress = %#v", prog)
		}

		// Sub-threshold delta within throttle window is suppressed.
		time.Sleep(100 * time.Millisecond)
		if got := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 540, Total: 2000, Cached: 100, Percent: pct(27)},
		}); len(got) != 0 {
			t.Fatalf("sub-threshold update should be throttled: %v", got)
		}

		// >=5% jump bypasses the time throttle and emits activity.updated with stable detail.
		updEvs := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 700, Total: 2000, Cached: 100, Percent: pct(35)},
		})
		if len(updEvs) != 1 || updEvs[0].(map[string]any)["type"] != "activity.updated" ||
			updEvs[0].(map[string]any)["activity_id"] != prefillID ||
			updEvs[0].(map[string]any)["detail"] != "Working" ||
			updEvs[0].(map[string]any)["progress"].(map[string]any)["percent"] != 35 {
			t.Fatalf("delta jump update = %v", updEvs)
		}

		// Non-monotonic lower percent cannot regress even after throttle interval.
		time.Sleep(prefillUpdateMinInterval)
		if got := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 700, Total: 2000, Cached: 100, Percent: pct(30)},
		}); len(got) != 0 {
			t.Fatalf("regressive percent should not emit: %v", got)
		}

		// 100% is clamped to 99% until first output token arrives.
		capEvs := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 2000, Total: 2000, Cached: 100, Percent: pct(100)},
		})
		if len(capEvs) != 1 || capEvs[0].(map[string]any)["progress"].(map[string]any)["percent"] != 99 {
			t.Fatalf("clamped 99%% update = %v", capEvs)
		}

		// Returning to queued closes prefilling_context and re-opens awaiting_model.
		requeueEvs := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "queued"},
		})
		if len(requeueEvs) != 2 ||
			requeueEvs[0].(map[string]any)["activity_id"] != prefillID ||
			requeueEvs[0].(map[string]any)["outcome"] != "succeeded" ||
			requeueEvs[1].(map[string]any)["title"] != "awaiting_model" {
			t.Fatalf("requeueEvs = %v", requeueEvs)
		}

		// Total == 0 starts prefilling_context cleanly without percent so Web renders graceful fallback.
		fallbackEvs := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 0},
		})
		if len(fallbackEvs) != 2 || fallbackEvs[1].(map[string]any)["title"] != "prefilling_context" {
			t.Fatalf("fallbackEvs = %v", fallbackEvs)
		}
		fallbackID := fallbackEvs[1].(map[string]any)["activity_id"].(string)
		if _, hasProgress := fallbackEvs[1].(map[string]any)["progress"]; hasProgress {
			t.Fatalf("expected progress omitted when total==0, got %v", fallbackEvs[1])
		}

		// First output token (reasoning) immediately closes prefilling_context.
		reasonEvs := p.project(native.Event{Kind: native.EventReasoning, Body: "Thinking now", Complete: true})
		if len(reasonEvs) != 2 ||
			reasonEvs[0].(map[string]any)["type"] != "activity.finished" ||
			reasonEvs[0].(map[string]any)["activity_id"] != fallbackID ||
			reasonEvs[0].(map[string]any)["outcome"] != "succeeded" ||
			reasonEvs[1].(map[string]any)["status"] != "thinking" {
			t.Fatalf("reasonEvs = %v", reasonEvs)
		}

		// Oversized counters beyond JS safe integer ceiling fall back cleanly to unquantified prefill.
		oversizedEvs := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 5, Total: 10_000_000_000_000_000},
		})
		oversizedStart := oversizedEvs[len(oversizedEvs)-1].(map[string]any)
		if oversizedStart["title"] != "prefilling_context" {
			t.Fatalf("oversizedStart = %v", oversizedEvs)
		}
		if _, hasProgress := oversizedStart["progress"]; hasProgress {
			t.Fatalf("expected oversized total to omit progress, got %v", oversizedStart)
		}
		oversizedID := oversizedStart["activity_id"].(string)

		// Prefill -> responding handoff is immediate (no 400ms Working flash), while
		// non-prefill awaiting_model -> responding keeps the established delay.
		respEvs := p.project(native.Event{Kind: native.EventResponding})
		if len(respEvs) != 2 ||
			respEvs[0].(map[string]any)["type"] != "activity.finished" ||
			respEvs[0].(map[string]any)["activity_id"] != oversizedID ||
			respEvs[1].(map[string]any)["type"] != "activity.started" ||
			respEvs[1].(map[string]any)["title"] != "responding" {
			t.Fatalf("immediate prefill->responding handoff = %v", respEvs)
		}
		if !p.nextDeadline().IsZero() {
			t.Fatalf("expected no pending responding deadline after immediate prefill handoff, got %v", p.nextDeadline())
		}
	})
}
