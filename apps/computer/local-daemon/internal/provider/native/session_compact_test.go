//go:build !windows

package native

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func codexCompactionItem() map[string]any {
	item := map[string]any{"id": "compact-1", "type": "contextCompaction"}
	return map[string]any{"method": "item/completed", "params": map[string]any{"threadId": "$THREAD", "turnId": "$TURN", "item": item}}
}

func takeParkedForTest(t *testing.T, runtimeType, contextKey string) *ParkedSession {
	t.Helper()
	session := TakeParkedSession(runtimeType, contextKey)
	if session == nil {
		t.Fatalf("no parked %s session to compact", runtimeType)
	}
	if TakeParkedSession(runtimeType, contextKey) != nil {
		t.Fatal("a compacting process stayed in the resident table")
	}
	return session
}

func TestCodexCompactionParksTheProcessBack(t *testing.T) {
	fake := newCodexFake(t, []codexFakeTurn{
		{Status: "completed"},
		{
			Status: "completed",
			Items:  []map[string]any{codexCompactionItem()},
			Usage: map[string]any{
				"input_tokens":            120,
				"cached_input_tokens":     40,
				"output_tokens":           30,
				"reasoning_output_tokens": 10,
			},
		},
		{Status: "completed"},
	}, nil)
	rt := fake.scopedRuntime(nil, "ctx-compact", "agent-1")
	if TakeParkedSession("codex", "ctx-compact") != nil {
		t.Fatal("took a session before any process was parked")
	}
	spec := fake.spec()
	out, _ := codexDrain(t, rt, "one", spec)
	if out.Status != statusCompleted {
		t.Fatalf("first = %+v", out)
	}
	if TakeParkedSession("codex", "ctx-other") != nil || TakeParkedSession("claude", "ctx-compact") != nil {
		t.Fatal("took a process parked for another Context or Runtime")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	result := takeParkedForTest(t, "codex", "ctx-compact").CompactWithPrepare(ctx, "ignored by Codex", nil)
	wantUsage := TokenCount{Input: 80, CacheRead: 40, Output: 30, Reasoning: 10}
	if result.Outcome != "compacted" || result.PreTokens != nil || result.Reason != "" ||
		result.Usage == nil || *result.Usage != wantUsage {
		t.Fatalf("compaction = %+v (usage=%+v)", result, result.Usage)
	}
	requests := fake.requests("thread/compact/start")
	if len(requests) != 1 || requests[0]["params"].(map[string]any)["threadId"] != out.SessionID {
		t.Fatalf("thread/compact/start = %v", requests)
	}
	spec.ResumeID = out.SessionID
	out, events := codexDrain(t, rt, "two", spec)
	if out.Status != statusCompleted || codexReused(events) != "true" || fake.launchCount() != 1 || fake.count("turn/interrupt") != 0 {
		t.Fatalf("turn after compaction = %+v methods = %v", out, fake.methods())
	}
}

func TestCodexCompactionMarksOperationResumedForRolloutFallback(t *testing.T) {
	fake := newCodexFake(t, []codexFakeTurn{
		{Status: "completed"},
		{Status: "completed", Items: []map[string]any{codexCompactionItem()}},
	}, nil)
	rt := fake.scopedRuntime(nil, "ctx-compact-resumed", "agent-1")
	out, _ := codexDrain(t, rt, "one", fake.spec())
	if out.Status != statusCompleted || out.SessionID == "" {
		t.Fatalf("first = %+v", out)
	}
	// Seed the rollout with timestamp-less token records from earlier turns on
	// the thread. Because compactCodex marks the operation resumed, fallback
	// rollout scanning must ignore them instead of re-charging prior turns.
	codexWriteRollout(t, fake.home, "2026/10/29", "rollout.jsonl",
		`{"type":"session_meta","payload":{"id":"`+out.SessionID+`"}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1000,"cached_input_tokens":200,"output_tokens":100}}}}`,
	)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	result := takeParkedForTest(t, "codex", "ctx-compact-resumed").CompactWithPrepare(ctx, "", nil)
	if result.Outcome != "compacted" || result.Usage != nil {
		t.Fatalf("compaction = %+v (usage=%+v), want nil usage ignoring historical records", result, result.Usage)
	}
}

func TestCodexCompactionCancelInterruptsAndRetires(t *testing.T) {
	fake := newCodexFake(t, []codexFakeTurn{{Status: "completed"}, {Stall: true}, {Status: "completed"}}, nil)
	rt := fake.scopedRuntime(nil, "ctx-compact", "agent-1")
	spec := fake.spec()
	out, _ := codexDrain(t, rt, "one", spec)
	session := takeParkedForTest(t, "codex", "ctx-compact")
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan CompactResult, 1)
	go func() { done <- session.CompactWithPrepare(ctx, "", nil) }()
	deadline := time.Now().Add(10 * time.Second)
	for fake.count("thread/compact/start") == 0 {
		if time.Now().After(deadline) {
			t.Fatal("compaction did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case result := <-done:
		if result.Outcome != "canceled" {
			t.Fatalf("canceled compaction = %+v", result)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("canceled compaction did not return")
	}
	if fake.count("turn/interrupt") != 1 || TakeParkedSession("codex", "ctx-compact") != nil {
		t.Fatalf("canceled compaction was not interrupted and retired: %v", fake.methods())
	}
	spec.ResumeID = out.SessionID
	if out, events := codexDrain(t, rt, "two", spec); out.Status != statusCompleted || codexReused(events) != "false" || fake.launchCount() != 2 {
		t.Fatalf("turn after canceled compaction = %+v launches = %d", out, fake.launchCount())
	}
}

func claudeCompactionHome(t *testing.T) *claudeResidentHome {
	t.Helper()
	claudeEnableResidency(t, 8)
	home := claudeNewResidentHome(t, nil)
	home.profile.ContextKey, home.profile.AgentID = "ctx-compact", "agent-1"
	return home
}

func TestClaudeCompactionParksTheProcessBack(t *testing.T) {
	home := claudeCompactionHome(t)
	home.turn(t, "one", RunSpec{})
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	result := takeParkedForTest(t, "claude", "ctx-compact").CompactWithPrepare(ctx, "keep the open questions", nil)
	if result.Outcome != "compacted" || result.PreTokens == nil || *result.PreTokens != 44445 || result.Reason != "" {
		t.Fatalf("compaction = %+v", result)
	}
	compacts, _ := os.ReadFile(filepath.Join(home.dir, "compacts"))
	if strings.TrimSpace(string(compacts)) != "/compact keep the open questions" {
		t.Fatalf("compaction input = %q", compacts)
	}
	empty := takeParkedForTest(t, "claude", "ctx-compact").CompactWithPrepare(ctx, "empty", nil)
	if empty.Outcome != "nothing_to_compact" || empty.PreTokens != nil {
		t.Fatalf("short session compaction = %+v", empty)
	}
	events, outcome := home.turn(t, "two", RunSpec{ResumeID: claudeTestSession})
	started := claudeTurnStarted(events)
	if outcome.Status != statusCompleted || started == nil || !*started.ProcessReused || len(home.pids(t)) != 1 {
		t.Fatalf("turn after compaction = %+v started = %+v pids = %v", outcome, started, home.pids(t))
	}
}

func TestClaudeCompactionCancelRetiresTheProcess(t *testing.T) {
	home := claudeCompactionHome(t)
	home.turn(t, "one", RunSpec{})
	session := takeParkedForTest(t, "claude", "ctx-compact")
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan CompactResult, 1)
	go func() { done <- session.CompactWithPrepare(ctx, "hang", nil) }()
	deadline := time.Now().Add(10 * time.Second)
	for {
		events, _ := os.ReadFile(filepath.Join(home.dir, "events"))
		if strings.Count(string(events), "user ") == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("compaction did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case result := <-done:
		if result.Outcome != "canceled" {
			t.Fatalf("canceled compaction = %+v", result)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("canceled compaction did not return")
	}
	// The process is gone before Compact returns.
	claudeAssertGone(t, home.pids(t))
	events, outcome := home.turn(t, "two", RunSpec{ResumeID: claudeTestSession})
	if started := claudeTurnStarted(events); outcome.Status != statusCompleted || started == nil || *started.ProcessReused || len(home.pids(t)) != 2 {
		t.Fatalf("turn after canceled compaction = %+v pids = %v", outcome, home.pids(t))
	}
}

func TestSummarizeCompactUsageFoldsUnknownModels(t *testing.T) {
	t.Run("unknown-only usage sums without creating an unknown model entry", func(t *testing.T) {
		usageMap := map[string]TokenCount{
			"unknown": {Input: 100, CacheRead: 40, CacheWrite: 10, Output: 25, Reasoning: 8},
		}
		model, sum, byModel := summarizeCompactUsage(usageMap, "")
		if model != "" {
			t.Fatalf("model = %q, want empty", model)
		}
		wantSum := TokenCount{Input: 100, CacheRead: 40, CacheWrite: 10, Output: 25, Reasoning: 8}
		if sum == nil || *sum != wantSum {
			t.Fatalf("sum = %+v, want %+v", sum, wantSum)
		}
		if byModel != nil {
			t.Fatalf("byModel = %+v, want nil", byModel)
		}
	})

	t.Run("unknown primary model is cleared and unknown counts fold into named primary model", func(t *testing.T) {
		usageMap := map[string]TokenCount{
			"unknown":          {Input: 10, CacheRead: 5, Output: 4, Reasoning: 9},
			"claude-haiku-4-5": {Input: 30, CacheWrite: 6, Output: 12, Reasoning: 3},
		}
		model, sum, byModel := summarizeCompactUsage(usageMap, "unknown")
		if model != "claude-haiku-4-5" {
			t.Fatalf("model = %q, want claude-haiku-4-5", model)
		}
		wantSum := TokenCount{Input: 40, CacheRead: 5, CacheWrite: 6, Output: 16, Reasoning: 7}
		if sum == nil || *sum != wantSum {
			t.Fatalf("sum = %+v, want %+v", sum, wantSum)
		}
		if _, hasUnknown := byModel["unknown"]; hasUnknown {
			t.Fatalf("byModel unexpectedly contains unknown: %+v", byModel)
		}
		if got := byModel["claude-haiku-4-5"]; got != wantSum {
			t.Fatalf("byModel[claude-haiku-4-5] = %+v, want %+v", got, wantSum)
		}
	})

	t.Run("explicit named primary model absorbs unknown counts even without prior named entry", func(t *testing.T) {
		usageMap := map[string]TokenCount{
			"unknown": {Input: 25, Output: 5},
		}
		model, sum, byModel := summarizeCompactUsage(usageMap, "gpt-5")
		if model != "gpt-5" {
			t.Fatalf("model = %q, want gpt-5", model)
		}
		wantSum := TokenCount{Input: 25, Output: 5}
		if sum == nil || *sum != wantSum {
			t.Fatalf("sum = %+v, want %+v", sum, wantSum)
		}
		if _, hasUnknown := byModel["unknown"]; hasUnknown {
			t.Fatalf("byModel unexpectedly contains unknown: %+v", byModel)
		}
		if len(byModel) != 1 || byModel["gpt-5"] != wantSum {
			t.Fatalf("byModel = %+v, want map[gpt-5:%+v]", byModel, wantSum)
		}
	})
}
