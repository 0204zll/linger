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

		// Enabled feature gate: grace delay + full 3-stage lifecycle + throttling + monotonic clamping + immediate close.
		p := eventProjection{operationID: "run", supportsActivityProgress: true, respondingDelay: 20 * time.Millisecond}
		waitEvs := p.project(native.Event{Kind: native.EventAwaitingModel})
		if len(waitEvs) != 1 || waitEvs[0].(map[string]any)["title"] != "awaiting_model" {
			t.Fatalf("awaiting_model = %v", waitEvs)
		}
		waitID := waitEvs[0].(map[string]any)["activity_id"].(string)

		// First prefill frame enters pending grace window (1.8s) without closing awaiting_model.
		if early := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 2000, Cached: 100, Percent: pct(0)},
		}); len(early) != 0 {
			t.Fatalf("initial prefill frame should defer behind grace delay, got %v", early)
		}
		if p.nextDeadline().IsZero() {
			t.Fatal("expected pending prefill grace deadline")
		}
		time.Sleep(prefillGraceDelay / 2)
		if mid := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 500, Total: 2000, Cached: 100, Percent: pct(25)},
		}); len(mid) != 0 {
			t.Fatalf("mid-window prefill update should stay buffered, got %v", mid)
		}
		if got := p.flushUntil(time.Now()); len(got) != 0 {
			t.Fatalf("flush before grace delay must stay empty, got %v", got)
		}

		// Crossing grace delay with 25% done and ~5.4s remaining closes awaiting_model
		// and opens prefilling_context with the latest structured progress.
		time.Sleep(prefillGraceDelay - prefillGraceDelay/2)
		startEvs := p.flushUntil(time.Now())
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
		if !p.nextDeadline().IsZero() {
			t.Fatalf("expected prefill deadline cleared after surfacing, got %v", p.nextDeadline())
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

		// Total == 0 waits the grace delay and starts prefilling_context cleanly without percent so Web renders graceful fallback.
		if early := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 0},
		}); len(early) != 0 {
			t.Fatalf("unquantified prefill should wait grace delay, got %v", early)
		}
		time.Sleep(prefillGraceDelay)
		fallbackEvs := p.flushUntil(time.Now())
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

		// Oversized counters beyond JS safe integer ceiling fall back cleanly to unquantified prefill after grace delay.
		if early := p.project(native.Event{
			Kind:            native.EventPrefillProgress,
			PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 5, Total: 10_000_000_000_000_000},
		}); len(early) != 0 {
			t.Fatalf("oversized prefill should wait grace delay, got %v", early)
		}
		time.Sleep(prefillGraceDelay)
		oversizedEvs := p.flushUntil(time.Now())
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

func TestPrefillDebounceSuppressesShortNearCompleteAndTinyIncrementalTurns(t *testing.T) {
	pct := func(v int) *int { return &v }

	t.Run("trick1_short_prefill_under_grace_delay_never_emits", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			closeEvt native.Event
		}{
			{name: "reasoning", closeEvt: native.Event{Kind: native.EventReasoning, Body: "Plan", Complete: true}},
			{name: "responding", closeEvt: native.Event{Kind: native.EventResponding}},
			{name: "queued", closeEvt: native.Event{Kind: native.EventPrefillProgress, PrefillProgress: &native.PrefillProgress{Stage: "queued"}}},
			{name: "tool_call_start", closeEvt: native.Event{Kind: native.EventToolCallStart, CompositionKey: "c1"}},
			{name: "model_response", closeEvt: native.Event{Kind: native.EventModelResponse, Response: &native.ModelResponse{Usage: native.TokenCount{Output: 1}}}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					p := eventProjection{operationID: "run", supportsActivityProgress: true, respondingDelay: 20 * time.Millisecond}
					waitEvs := p.project(native.Event{Kind: native.EventAwaitingModel})
					waitID := waitEvs[0].(map[string]any)["activity_id"].(string)

					if got := p.project(native.Event{
						Kind:            native.EventPrefillProgress,
						PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 2000, Cached: 10000, Percent: pct(0)},
					}); len(got) != 0 {
						t.Fatalf("expected grace delay to buffer initial prefill, got %v", got)
					}
					time.Sleep(prefillGraceDelay - 200*time.Millisecond)
					if got := p.project(native.Event{
						Kind:            native.EventPrefillProgress,
						PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 800, Total: 2000, Cached: 10000, Percent: pct(40)},
					}); len(got) != 0 {
						t.Fatalf("expected prefill within grace window to stay buffered, got %v", got)
					}

					closeEvs := p.project(tc.closeEvt)
					for _, raw := range closeEvs {
						ev := raw.(map[string]any)
						if ev["title"] == "prefilling_context" {
							t.Fatalf("unexpected prefilling_context event on %s: %v", tc.name, closeEvs)
						}
					}
					if tc.name == "queued" {
						// awaiting_model was never closed, so returning to queued is a calm no-op.
						if len(closeEvs) != 0 {
							t.Fatalf("queued during pending prefill should keep awaiting_model without churn, got %v", closeEvs)
						}
						if !p.nextDeadline().IsZero() {
							t.Fatalf("queued must clear pending prefill deadline, got %v", p.nextDeadline())
						}
					} else if tc.name == "responding" {
						// Since prefilling_context never surfaced, responding keeps the normal respondingDelay.
						if len(closeEvs) != 1 || closeEvs[0].(map[string]any)["type"] != "activity.finished" ||
							closeEvs[0].(map[string]any)["activity_id"] != waitID {
							t.Fatalf("responding after suppressed prefill = %v, want only awaiting_model finish", closeEvs)
						}
						if p.nextDeadline().IsZero() {
							t.Fatal("expected normal respondingDelay deadline when prefill never surfaced")
						}
					} else if !p.nextDeadline().IsZero() {
						t.Fatalf("expected pending prefill deadline cleared on %s, got %v", tc.name, p.nextDeadline())
					}

					// Advancing past the original grace deadline must not resurrect prefilling_context.
					time.Sleep(prefillGraceDelay)
					flushed := p.flushUntil(time.Now())
					for _, raw := range flushed {
						ev := raw.(map[string]any)
						if ev["title"] == "prefilling_context" {
							t.Fatalf("late flush resurrected prefilling_context: %v", flushed)
						}
					}
				})
			})
		}
	})

	t.Run("trick1_cancel_during_grace_delay_never_emits_prefill", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			waitEvs := p.project(native.Event{Kind: native.EventAwaitingModel})
			waitID := waitEvs[0].(map[string]any)["activity_id"].(string)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 5000, Percent: pct(0)},
			})
			time.Sleep(prefillGraceDelay / 2)
			cleanup := p.finishPendingActivities("canceled")
			if len(cleanup) != 1 || cleanup[0].(map[string]any)["activity_id"] != waitID || cleanup[0].(map[string]any)["outcome"] != "canceled" {
				t.Fatalf("cleanup = %v, want only awaiting_model canceled", cleanup)
			}
			if !p.nextDeadline().IsZero() {
				t.Fatalf("cleanup must clear pending prefill deadline, got %v", p.nextDeadline())
			}
		})
	})

	t.Run("trick2_near_completion_percent_suppresses_at_deadline", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true, respondingDelay: 20 * time.Millisecond}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 2000, Cached: 15000, Percent: pct(0)},
			})
			time.Sleep(prefillGraceDelay - 200*time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1700, Total: 2000, Cached: 15000, Percent: pct(85)},
			})
			time.Sleep(200 * time.Millisecond)
			if got := p.flushUntil(time.Now()); len(got) != 0 {
				t.Fatalf("expected >=85%% progress at grace expiry to be suppressed, got %v", got)
			}
			// Subsequent 92% / 99% frames in the same episode stay suppressed and never re-arm.
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1900, Total: 2000, Cached: 15000, Percent: pct(95)},
			}); len(got) != 0 || !p.nextDeadline().IsZero() {
				t.Fatalf("subsequent frames after near-completion suppression leaked: got=%v deadline=%v", got, p.nextDeadline())
			}
			// Next turn after reasoning starts fresh and can surface a genuinely long prefill.
			p.project(native.Event{Kind: native.EventReasoning, Body: "Done", Complete: true})
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 20000, Percent: pct(0)},
			})
			time.Sleep(prefillGraceDelay)
			nextEvs := p.flushUntil(time.Now())
			if len(nextEvs) != 2 || nextEvs[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("subsequent long turn after suppressed turn = %v, want prefilling_context", nextEvs)
			}
		})
	})

	t.Run("trick2_short_remaining_eta_under_1s_suppresses_even_below_85_percent", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 3000, Cached: 12000, Percent: pct(0)},
			})
			// 2100 / 3000 (70%) in 1.6s -> at 1.8s remaining 900 tokens takes ~0.77s < 1s -> suppress!
			time.Sleep(1600 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 2100, Total: 3000, Cached: 12000, Percent: pct(70)},
			})
			time.Sleep(prefillGraceDelay - 1600*time.Millisecond)
			if got := p.flushUntil(time.Now()); len(got) != 0 {
				t.Fatalf("expected <1s estimated remaining at grace expiry to be suppressed, got %v", got)
			}
			if !p.nextDeadline().IsZero() {
				t.Fatalf("expected no deadline after ETA suppression, got %v", p.nextDeadline())
			}
		})
	})

	t.Run("trick2_slow_first_chunk_with_zero_progress_still_surfaces", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 15000, Cached: 5000, Percent: pct(0)},
			})
			time.Sleep(prefillGraceDelay)
			got := p.flushUntil(time.Now())
			if len(got) != 2 || got[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("slow first chunk should surface at grace expiry, got %v", got)
			}
			prog := got[1].(map[string]any)["progress"].(map[string]any)
			if prog["percent"] != 0 || prog["total"] != int64(15000) || prog["cached"] != int64(5000) {
				t.Fatalf("progress = %#v", prog)
			}
		})
	})

	t.Run("trick3_tiny_incremental_uncached_tokens_suppressed_and_cold_retry_rearms", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})

			// 98% cache hit: 19,600 cached + 400 incremental tokens (< 800) must not arm timer or emit.
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 400, Cached: 19600, Percent: pct(0)},
			}); len(got) != 0 {
				t.Fatalf("tiny incremental prefill emitted %v", got)
			}
			if !p.nextDeadline().IsZero() {
				t.Fatalf("tiny incremental prefill should not schedule a deadline, got %v", p.nextDeadline())
			}
			time.Sleep(prefillGraceDelay + time.Second)
			if got := p.flushUntil(time.Now()); len(got) != 0 {
				t.Fatalf("tiny incremental prefill surfaced on flush: %v", got)
			}
			// Progress up to 90% on the tiny turn still stays silent.
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 360, Total: 400, Cached: 19600, Percent: pct(90)},
			}); len(got) != 0 || !p.nextDeadline().IsZero() {
				t.Fatalf("tiny incremental progress leaked: got=%v deadline=%v", got, p.nextDeadline())
			}

			// Cold retry expanding uncached workload to 20,000 tokens re-arms cleanly without inheriting stale 90%.
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 20000, Cached: 0, Percent: pct(0)},
			}); len(got) != 0 {
				t.Fatalf("cold retry should start new grace window, got %v", got)
			}
			if p.nextDeadline().IsZero() {
				t.Fatal("cold retry with 20,000 uncached tokens must arm grace deadline")
			}
			time.Sleep(prefillGraceDelay / 2)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 2000, Total: 20000, Cached: 0, Percent: pct(10)},
			})
			time.Sleep(prefillGraceDelay - prefillGraceDelay/2)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("cold retry after grace delay = %v, want prefilling_context", surfaced)
			}
			prog := surfaced[1].(map[string]any)["progress"].(map[string]any)
			if prog["percent"] != 10 || prog["done"] != int64(2000) || prog["total"] != int64(20000) {
				t.Fatalf("cold retry progress = %#v, want 2000/20000 (10%%)", prog)
			}
		})
	})

	t.Run("trick3_cold_retry_with_inherited_high_water_percent_from_tiny_turn", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})

			// PolyStrata preserves high_water_percent across cold retries:
			// 0/768 (0%) -> 672/768 (87%) -> 17400/20000 (87%).
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 768, Cached: 19232, Percent: pct(0)},
			})
			time.Sleep(800 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 672, Total: 768, Cached: 19232, Percent: pct(87)},
			})
			if !p.nextDeadline().IsZero() {
				t.Fatalf("tiny 768-token turn should stay deferred, got deadline %v", p.nextDeadline())
			}

			// Cold retry expands workload to 20,000 while inheriting 87% (17,400/20,000).
			time.Sleep(200 * time.Millisecond)
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 17400, Total: 20000, Cached: 0, Percent: pct(87)},
			}); len(got) != 0 {
				t.Fatalf("expanded retry should enter grace window, got %v", got)
			}
			if p.nextDeadline().IsZero() {
				t.Fatal("expanded cold retry must arm grace deadline")
			}

			// Still clamped at inherited 17,400/20,000 (87%) after 1.8s: must surface unquantified
			// instead of being falsely suppressed by >=85% or displaying a frozen 87%.
			time.Sleep(prefillGraceDelay)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("inherited high-water retry after grace = %v, want prefilling_context", surfaced)
			}
			if _, hasProgress := surfaced[1].(map[string]any)["progress"]; hasProgress {
				t.Fatalf("expected unquantified start while clamped at inherited 87%%, got %v", surfaced[1])
			}

			// Repeated clamped 17,400/20,000 (87%) stays unquantified.
			time.Sleep(prefillUpdateMinInterval)
			if dup := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 17400, Total: 20000, Cached: 0, Percent: pct(87)},
			}); len(dup) != 0 {
				t.Fatalf("clamped inherited retry frame should not emit frozen 87%%, got %v", dup)
			}

			// Once real retry progress crosses past 17,400/87%, live percentage resumes smoothly.
			upd := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 17600, Total: 20000, Cached: 0, Percent: pct(88)},
			})
			if len(upd) != 1 || upd[0].(map[string]any)["type"] != "activity.updated" ||
				upd[0].(map[string]any)["progress"].(map[string]any)["percent"] != 88 {
				t.Fatalf("real retry progress past inherited clamp = %v, want 88%% update", upd)
			}
		})
	})

	t.Run("trick3_cold_retry_after_near_completion_suppression_reopens_and_handles_fast_vs_slow", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 2000, Cached: 18000, Percent: pct(0)},
			})
			// 1500/2000 (75%) in 1.6s -> at 1.8s estimated remaining is 600ms < 1s -> suppressed.
			time.Sleep(1600 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1500, Total: 2000, Cached: 18000, Percent: pct(75)},
			})
			time.Sleep(prefillGraceDelay - 1600*time.Millisecond)
			if got := p.flushUntil(time.Now()); len(got) != 0 {
				t.Fatalf("expected ETA suppression at 1.8s, got %v", got)
			}

			// Cold retry after intervening suppressed progress (1500/2000 75% -> 1800/2000 90%
			// -> 18000/20000 90%) must still reopen and surface unquantified rather than
			// being suppressed again by the inherited 90% clamp.
			time.Sleep(100 * time.Millisecond)
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1800, Total: 2000, Cached: 18000, Percent: pct(90)},
			}); len(got) != 0 {
				t.Fatalf("suppressed same-total advance should remain silent, got %v", got)
			}
			time.Sleep(100 * time.Millisecond)
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18000, Total: 20000, Cached: 0, Percent: pct(90)},
			}); len(got) != 0 {
				t.Fatalf("reopened cold retry should defer behind grace window, got %v", got)
			}
			if p.nextDeadline().IsZero() {
				t.Fatal("cold retry after suppression must re-arm grace deadline")
			}

			// Slow retry still clamped at 18,000/20,000 (90%) after 1.8s surfaces unquantified.
			time.Sleep(prefillGraceDelay)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("reopened slow cold retry = %v, want prefilling_context", surfaced)
			}
			if _, hasProgress := surfaced[1].(map[string]any)["progress"]; hasProgress {
				t.Fatalf("expected unquantified start for inherited retry clamp, got %v", surfaced[1])
			}
		})

		// Even when producer throttling hides the intervening 90% frame before retry
		// (1500/2000 75% -> 18000/20000 90%), workload expansion still treats the
		// non-zero initial percent as an inherited producer clamp.
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 2000, Cached: 18000, Percent: pct(0)},
			})
			time.Sleep(1600 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1500, Total: 2000, Cached: 18000, Percent: pct(75)},
			})
			time.Sleep(prefillGraceDelay - 1600*time.Millisecond)
			if got := p.flushUntil(time.Now()); len(got) != 0 {
				t.Fatalf("expected ETA suppression at 1.8s, got %v", got)
			}
			time.Sleep(100 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18000, Total: 20000, Cached: 0, Percent: pct(90)},
			})
			time.Sleep(prefillGraceDelay)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("throttled-jump expanded retry = %v, want prefilling_context", surfaced)
			}
			if _, hasProgress := surfaced[1].(map[string]any)["progress"]; hasProgress {
				t.Fatalf("expected unquantified start for inherited 90%% clamp, got %v", surfaced[1])
			}
		})

		// A cold retry inheriting 1500/2000 (75%) that genuinely advances to 1600/2000 (80%)
		// inside its 1.8s grace window measures throughput from 0 tokens (~0.45s left) and suppresses.
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 768, Cached: 1232, Percent: pct(0)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 576, Total: 768, Cached: 1232, Percent: pct(75)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1500, Total: 2000, Cached: 0, Percent: pct(75)},
			})
			time.Sleep(1600 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1600, Total: 2000, Cached: 0, Percent: pct(80)},
			})
			time.Sleep(prefillGraceDelay - 1600*time.Millisecond)
			if got := p.flushUntil(time.Now()); len(got) != 0 {
				t.Fatalf("fast expanded retry at 1600/2000 (~0.45s left) should suppress, got %v", got)
			}
		})

		// If the expanded retry genuinely advances past the inherited clamp and hits >=85%
		// inside its grace window, suppression still applies.
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 768, Cached: 19232, Percent: pct(0)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 672, Total: 768, Cached: 19232, Percent: pct(87)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 17400, Total: 20000, Cached: 0, Percent: pct(87)},
			})
			time.Sleep(prefillGraceDelay - 200*time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18000, Total: 20000, Cached: 0, Percent: pct(90)},
			})
			time.Sleep(200 * time.Millisecond)
			if got := p.flushUntil(time.Now()); len(got) != 0 {
				t.Fatalf("fast expanded retry genuinely at 90%% should be suppressed, got %v", got)
			}
		})
	})

	t.Run("trick3_unknown_total_later_resolved_to_tiny_disarms_grace_timer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 0},
			})
			if p.nextDeadline().IsZero() {
				t.Fatal("unknown total should arm grace deadline")
			}
			time.Sleep(200 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 300, Cached: 19700, Percent: pct(0)},
			})
			if !p.nextDeadline().IsZero() {
				t.Fatalf("tiny total after unknown must disarm grace deadline, got %v", p.nextDeadline())
			}
			time.Sleep(prefillGraceDelay)
			if got := p.flushUntil(time.Now()); len(got) != 0 {
				t.Fatalf("disarmed tiny prefill surfaced: %v", got)
			}
		})
	})

	t.Run("pending_monotonic_and_late_frame_after_deadline_evaluates_with_fresh_progress", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 10000, Cached: 15000, Percent: pct(0)},
			})
			time.Sleep(800 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 3000, Total: 10000, Cached: 15000, Percent: pct(30)},
			})
			// Regressive frame within pending window cannot drop percent or done.
			time.Sleep(200 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 2000, Total: 10000, Cached: 15000, Percent: pct(20)},
			})
			// Frame arriving right at/after grace deadline updates pending state without
			// flashing inline; flushUntil surfaces with monotonic progress intact.
			time.Sleep(prefillGraceDelay - 1000*time.Millisecond)
			if inline := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 2500, Total: 10000, Cached: 15000, Percent: pct(25)},
			}); len(inline) != 0 {
				t.Fatalf("late frame should wait for flushUntil instead of flashing inline, got %v", inline)
			}
			got := p.flushUntil(time.Now())
			if len(got) != 2 || got[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("expected flushUntil at deadline to surface prefilling_context, got %v", got)
			}
			prog := got[1].(map[string]any)["progress"].(map[string]any)
			if prog["percent"] != 30 || prog["done"] != int64(3000) || prog["total"] != int64(10000) {
				t.Fatalf("pending monotonic progress = %#v, want 3000/10000 (30%%)", prog)
			}
			if !p.nextDeadline().IsZero() {
				t.Fatalf("expected deadline cleared after flushUntil, got %v", p.nextDeadline())
			}
		})
	})

	t.Run("trick3_cold_retry_across_queued_preserves_expansion_and_inherited_clamp", func(t *testing.T) {
		// 1800/2000 (90%) -> queued -> 18000/20000 (90%) must detect workload expansion
		// across the requeue and surface unquantified after 1.8s instead of suppressing.
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1800, Total: 2000, Cached: 18000, Percent: pct(90)},
			})
			time.Sleep(prefillGraceDelay)
			if got := p.flushUntil(time.Now()); len(got) != 0 {
				t.Fatalf("initial 90%% small turn should suppress, got %v", got)
			}
			// Requeue yields back to awaiting_model without losing requestTotal=2000.
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "queued"},
			}); len(got) != 0 {
				t.Fatalf("queued while awaiting_model already open should not churn, got %v", got)
			}
			// Cold retry resumes with expanded 20,000-token workload clamped at inherited 90%.
			time.Sleep(200 * time.Millisecond)
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18000, Total: 20000, Cached: 0, Percent: pct(90)},
			}); len(got) != 0 {
				t.Fatalf("requeued cold retry should arm fresh grace window, got %v", got)
			}
			if p.nextDeadline().IsZero() {
				t.Fatal("requeued cold retry must arm grace deadline")
			}
			time.Sleep(prefillGraceDelay)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("requeued expanded cold retry = %v, want prefilling_context", surfaced)
			}
			if _, hasProgress := surfaced[1].(map[string]any)["progress"]; hasProgress {
				t.Fatalf("expected unquantified start while clamped at inherited 90%%, got %v", surfaced[1])
			}
			upd := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18200, Total: 20000, Cached: 0, Percent: pct(91)},
			})
			if len(upd) != 1 || upd[0].(map[string]any)["progress"].(map[string]any)["percent"] != 91 {
				t.Fatalf("progress past inherited clamp = %v, want 91%% update", upd)
			}
		})

		// 1800/2000 (90%) -> queued -> 0/0 (unknown) -> 18000/20000 (90%) still detects expansion.
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1800, Total: 2000, Cached: 18000, Percent: pct(90)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "queued"},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 0},
			})
			time.Sleep(100 * time.Millisecond)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18000, Total: 20000, Cached: 0, Percent: pct(90)},
			})
			time.Sleep(prefillGraceDelay)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("requeued unknown-then-expanded retry = %v, want prefilling_context", surfaced)
			}
			if _, hasProgress := surfaced[1].(map[string]any)["progress"]; hasProgress {
				t.Fatalf("expected unquantified start for inherited clamp, got %v", surfaced[1])
			}
		})

		// 1800/2000 (90%) -> queued -> 0/0 (unknown only) surfaces unquantified cleanly.
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1800, Total: 2000, Percent: pct(90)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "queued"},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 0},
			})
			time.Sleep(prefillGraceDelay)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("unknown totals after requeue = %v, want prefilling_context", surfaced)
			}
			if _, hasProgress := surfaced[1].(map[string]any)["progress"]; hasProgress {
				t.Fatalf("unknown totals must omit progress payload, got %v", surfaced[1])
			}
		})

		// Already-clamped expanded retry survives a queued requeue on the same 20,000-token total:
		// 0/768 -> 672/768 (87%) -> 17400/20000 (87%) -> queued -> 17400/20000 (87%).
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 768, Cached: 19232, Percent: pct(0)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 672, Total: 768, Cached: 19232, Percent: pct(87)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 17400, Total: 20000, Cached: 0, Percent: pct(87)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "queued"},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 17400, Total: 20000, Cached: 0, Percent: pct(87)},
			})
			time.Sleep(prefillGraceDelay)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("requeued clamped retry = %v, want prefilling_context", surfaced)
			}
			if _, hasProgress := surfaced[1].(map[string]any)["progress"]; hasProgress {
				t.Fatalf("expected unquantified start for preserved inherited clamp, got %v", surfaced[1])
			}
		})

		// If total changes to a different (non-matching) baseline after queued -> unknown,
		// inheritedHighWater must clear rather than falsely sticking to the old total.
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 672, Total: 768, Percent: pct(87)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 17400, Total: 20000, Percent: pct(87)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "queued"},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 0},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 500, Total: 1000, Percent: pct(50)},
			})
			time.Sleep(prefillGraceDelay)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("different baseline total after requeue = %v, want prefilling_context", surfaced)
			}
			prog, ok := surfaced[1].(map[string]any)["progress"].(map[string]any)
			if !ok || prog["percent"] != 50 || prog["total"] != int64(1000) {
				t.Fatalf("expected quantified 50%% progress after clearing stale clamp, got %v", surfaced[1])
			}
		})

		// Workload expansion after an unquantified start (1800/2000 (90%) -> queued -> 0/0
		// -> grace expires -> 18000/20000 (90%)) must detect expansion while active, withhold
		// the inherited 90%, and preserve clamp protection across a subsequent requeue.
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1800, Total: 2000, Cached: 18000, Percent: pct(90)},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "queued"},
			})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 0},
			})
			time.Sleep(prefillGraceDelay)
			surfaced := p.flushUntil(time.Now())
			if len(surfaced) != 2 || surfaced[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("unknown totals after grace = %v, want unquantified prefilling_context", surfaced)
			}
			if _, hasProgress := surfaced[1].(map[string]any)["progress"]; hasProgress {
				t.Fatalf("expected unquantified start, got %v", surfaced[1])
			}
			prefillID := surfaced[1].(map[string]any)["activity_id"].(string)

			// Expanded retry arrives while unquantified activity is active: withhold stale 90%.
			if got := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18000, Total: 20000, Cached: 0, Percent: pct(90)},
			}); len(got) != 0 {
				t.Fatalf("expanded retry after unquantified start leaked stale 90%%: %v", got)
			}
			if p.phases["prefilling_context"] != prefillID {
				t.Fatalf("expected active prefilling_context activity ID preserved, got %q want %q", p.phases["prefilling_context"], prefillID)
			}

			// A subsequent requeue at the same expanded total must preserve clamp protection
			// so the retry surfaces unquantified instead of being suppressed at 90%.
			requeueEvs := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "queued"},
			})
			if len(requeueEvs) != 2 || requeueEvs[0].(map[string]any)["activity_id"] != prefillID {
				t.Fatalf("requeue after active prefill = %v", requeueEvs)
			}
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18000, Total: 20000, Cached: 0, Percent: pct(90)},
			})
			time.Sleep(prefillGraceDelay)
			restarted := p.flushUntil(time.Now())
			if len(restarted) != 2 || restarted[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("requeued clamped retry = %v, want prefilling_context", restarted)
			}
			if _, hasProgress := restarted[1].(map[string]any)["progress"]; hasProgress {
				t.Fatalf("expected unquantified restart while clamped at 90%%, got %v", restarted[1])
			}

			// Genuine advancement past 18000/90% resumes live percentage updates.
			upd := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18200, Total: 20000, Cached: 0, Percent: pct(91)},
			})
			if len(upd) != 1 || upd[0].(map[string]any)["progress"].(map[string]any)["percent"] != 91 {
				t.Fatalf("progress past clamp = %v, want 91%% update", upd)
			}
		})

		// An already-quantified active prefilling_context entering an expanded inherited
		// retry clears the stale displayed percentage via total-only progress while keeping
		// the activity mounted, then resumes percentages once real progress passes the clamp.
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 400, Total: 2000, Percent: pct(20)},
			})
			time.Sleep(prefillGraceDelay)
			started := p.flushUntil(time.Now())
			if len(started) != 2 || started[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("started = %v", started)
			}
			prefillID := started[1].(map[string]any)["activity_id"].(string)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1800, Total: 2000, Percent: pct(90)},
			})
			cleared := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18000, Total: 20000, Percent: pct(90)},
			})
			if len(cleared) != 1 || cleared[0].(map[string]any)["type"] != "activity.updated" ||
				cleared[0].(map[string]any)["activity_id"] != prefillID {
				t.Fatalf("expected unquantifying update on expanded retry, got %v", cleared)
			}
			clearedProg := cleared[0].(map[string]any)["progress"].(map[string]any)
			if clearedProg["total"] != int64(20000) || clearedProg["percent"] != nil || clearedProg["done"] != nil {
				t.Fatalf("expected total-only progress to clear stale 90%%, got %#v", clearedProg)
			}
			// Repeated clamped frames stay silent; real advance past 90% resumes percentage.
			if dup := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18000, Total: 20000, Percent: pct(90)},
			}); len(dup) != 0 {
				t.Fatalf("repeated clamped frame should stay silent, got %v", dup)
			}
			resumed := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 18200, Total: 20000, Percent: pct(91)},
			})
			if len(resumed) != 1 || resumed[0].(map[string]any)["progress"].(map[string]any)["percent"] != 91 {
				t.Fatalf("resumed progress = %v, want 91%%", resumed)
			}
		})

		// An already-quantified active prefilling_context whose cold retry expands total
		// cleanly from 0% resets lastPercent instead of clamping subsequent chunks back to
		// the previous episode's high-water mark (e.g. 90%).
		synctest.Test(t, func(t *testing.T) {
			p := eventProjection{operationID: "run", supportsActivityProgress: true}
			p.project(native.Event{Kind: native.EventAwaitingModel})
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 400, Total: 2000, Percent: pct(20)},
			})
			time.Sleep(prefillGraceDelay)
			started := p.flushUntil(time.Now())
			if len(started) != 2 || started[1].(map[string]any)["title"] != "prefilling_context" {
				t.Fatalf("started = %v", started)
			}
			prefillID := started[1].(map[string]any)["activity_id"].(string)
			p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 1800, Total: 2000, Percent: pct(90)},
			})

			reset := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 0, Total: 20000, Percent: pct(0)},
			})
			if len(reset) != 1 || reset[0].(map[string]any)["type"] != "activity.updated" ||
				reset[0].(map[string]any)["activity_id"] != prefillID {
				t.Fatalf("expected fresh 0%% update on expanded cold retry, got %v", reset)
			}
			resetProg := reset[0].(map[string]any)["progress"].(map[string]any)
			if resetProg["total"] != int64(20000) || resetProg["done"] != int64(0) || resetProg["percent"] != 0 {
				t.Fatalf("expected 0/20000 (0%%) progress, got %#v", resetProg)
			}

			step10 := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 2000, Total: 20000, Percent: pct(10)},
			})
			if len(step10) != 1 || step10[0].(map[string]any)["progress"].(map[string]any)["percent"] != 10 {
				t.Fatalf("expected 10%% update without clamping to stale 90%%, got %v", step10)
			}

			step50 := p.project(native.Event{
				Kind:            native.EventPrefillProgress,
				PrefillProgress: &native.PrefillProgress{Stage: "prefilling", Done: 10000, Total: 20000, Percent: pct(50)},
			})
			if len(step50) != 1 || step50[0].(map[string]any)["progress"].(map[string]any)["percent"] != 50 {
				t.Fatalf("expected 50%% update, got %v", step50)
			}
		})
	})
}
