package daemon

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestTerminalRunUsageBuckets(t *testing.T) {
	count := int64(2)
	result := provider.Result{Status: "completed", Output: "done", Usage: map[string]native.TokenCount{"model-b": {Input: 10, CacheRead: 20, Output: 30, Reasoning: 8}, "model-a": {Input: 3, Output: 4}}, LastUsage: map[string]native.TokenCount{"model-b": {Input: 1, CacheRead: 2, Output: 3}}, CompactionCount: &count}
	{
		var payload map[string]any
		spec := provider.OperationSpec{Provider: "codex", OperationKind: "run.start"}
		if err := json.Unmarshal(terminalPayloadFor(spec, result, false, usageProviderFeatures{}), &payload); err != nil {
			t.Fatal(err)
		}
		usage := payload["usage"].([]any)
		if len(usage) != 2 {
			t.Fatalf("usage count=%d", len(usage))
		}
		first, second := usage[0].(map[string]any), usage[1].(map[string]any)
		if first["model"] != "model-a" || first["compaction_count"] != float64(2) || second["compaction_count"] != float64(0) {
			t.Fatalf("compactions duplicated: %v", usage)
		}
		if second["output"] != float64(30) || second["reasoning"] != float64(8) || second["cache_read"] != float64(20) {
			t.Fatalf("buckets=%v", second)
		}
		if second["last"].(map[string]any)["input"] != float64(1) {
			t.Fatal("missing last request")
		}
		result.Status = "failed"
		if err := json.Unmarshal(terminalPayloadFor(spec, result, false, usageProviderFeatures{}), &payload); err != nil || payload["usage"] == nil {
			t.Fatalf("failed usage lost: %s", terminalPayloadFor(spec, result, false, usageProviderFeatures{}))
		}
	}
}

func TestReportedRunUsageSkipsUnusableEntries(t *testing.T) {
	count := int64(2)
	spec := provider.OperationSpec{Provider: "claude", OperationKind: "run.start"}
	result := provider.Result{Status: "completed", Usage: map[string]native.TokenCount{
		"<synthetic>": {},
		"model-zero":  {},
		"model-a":     {Input: 3, Output: 4},
		"model-b":     {Output: 2, Reasoning: 3},
	}, LastUsage: map[string]native.TokenCount{"model-b": {Output: 1, Reasoning: 2}}, CompactionCount: &count}
	usage := reportedRunUsage(spec, result, usageProviderFeatures{})
	if len(usage) != 2 {
		t.Fatalf("usage=%v", usage)
	}
	first, second := usage[0], usage[1]
	if first["model"] != "model-a" || first["compaction_count"] != int64(2) || second["compaction_count"] != int64(0) {
		t.Fatalf("compactions not on first kept model: %v", usage)
	}
	if _, ok := second["reasoning"]; ok {
		t.Fatalf("reasoning above output reported: %v", second)
	}
	if _, ok := second["last"].(map[string]any)["reasoning"]; ok {
		t.Fatalf("last reasoning above output reported: %v", second["last"])
	}
	if reportedRunUsage(spec, provider.Result{Usage: map[string]native.TokenCount{"<synthetic>": {}}}, usageProviderFeatures{}) != nil {
		t.Fatal("unusable-only usage reported")
	}
}

func TestNativeResumeMeasurementOnTerminalOutcomes(t *testing.T) {
	{
		for _, outcome := range []string{"completed", "failed", "aborted"} {
			spec := provider.OperationSpec{Provider: "codex", OperationKind: "run.start"}
			result := provider.Result{Status: outcome, NativeResume: &native.NativeResumeMeasurement{DurationMs: 123, Result: "error"}}
			var payload map[string]any
			if err := json.Unmarshal(terminalWithUsage(map[string]any{"reason": "cancel"}, spec, result, usageProviderFeatures{}), &payload); err != nil {
				t.Fatal(err)
			}
			if payload["native_resume"] == nil {
				t.Fatalf("measurement lost: %v", payload)
			}
			if err := json.Unmarshal(terminalPayloadFor(spec, result, false, usageProviderFeatures{}), &payload); err != nil {
				t.Fatal(err)
			}
			if payload["native_resume"] == nil {
				t.Fatalf("terminal lost: %v", payload)
			}
		}
	}
}

func TestAntigravityRunUsageProviderFeatureGateAndReasoning(t *testing.T) {
	compactions := int64(3)
	spec := provider.OperationSpec{Provider: "antigravity", OperationKind: "run.start"}
	result := provider.Result{
		Status: "completed",
		Output: "ok",
		Usage: map[string]native.TokenCount{
			"gemini-pro": {Input: 100, CacheRead: 40, Output: 25, Reasoning: 10},
		},
		LastUsage: map[string]native.TokenCount{
			"gemini-pro": {Input: 20, CacheRead: 5, Output: 12, Reasoning: 4},
		},
		CompactionCount: &compactions,
	}

	withFeature := reportedRunUsage(spec, result, usageProviderFeatures{antigravity: true})
	if len(withFeature) != 1 {
		t.Fatalf("withFeature=%v", withFeature)
	}
	entry := withFeature[0]
	if entry["provider"] != "antigravity" || entry["model"] != "gemini-pro" || entry["reasoning"] != int64(10) || entry["compaction_count"] != int64(3) {
		t.Fatalf("entry=%+v", entry)
	}
	last, ok := entry["last"].(map[string]any)
	if !ok || last["reasoning"] != int64(4) || last["output"] != int64(12) {
		t.Fatalf("last=%+v", entry["last"])
	}

	withoutFeature := reportedRunUsage(spec, result, usageProviderFeatures{})
	if len(withoutFeature) != 1 || withoutFeature[0]["provider"] != "unknown" || withoutFeature[0]["reasoning"] != int64(10) || withoutFeature[0]["compaction_count"] != int64(3) {
		t.Fatalf("withoutFeature=%+v", withoutFeature)
	}
}

func TestAntigravityUsageProviderDowngradesOnReplayWithoutFeature(t *testing.T) {
	compactions := int64(1)
	spec := provider.OperationSpec{Provider: "antigravity", OperationKind: "run.start"}
	completedResult := provider.Result{
		Status: "completed",
		Output: "done",
		Usage: map[string]native.TokenCount{
			"gemini-pro": {Input: 50, Output: 15, Reasoning: 5},
		},
		CompactionCount: &compactions,
	}
	failedResult := provider.Result{
		Status: "failed",
		Error:  "upstream failed",
		Usage: map[string]native.TokenCount{
			"gemini-pro": {Input: 10, Output: 4, Reasoning: 2},
		},
		CompactionCount: &compactions,
	}
	cancelledResult := provider.Result{
		Status: "aborted",
		Usage: map[string]native.TokenCount{
			"gemini-pro": {Input: 8, Output: 3, Reasoning: 1},
		},
		CompactionCount: &compactions,
	}

	for _, tc := range []struct {
		name      string
		eventType string
		payload   json.RawMessage
	}{
		{"completed", protocol.EventOperationCompleted, terminalPayloadFor(spec, completedResult, false, usageProviderFeatures{antigravity: true})},
		{"failed", protocol.EventOperationFailed, terminalPayloadFor(spec, failedResult, false, usageProviderFeatures{antigravity: true})},
		{"cancelled", protocol.EventOperationCancelled, terminalWithUsage(map[string]any{"reason": "cancelled"}, spec, cancelledResult, usageProviderFeatures{antigravity: true})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stream := &fakeStream{}
			d, err := newTestDaemon(t, Options{
				ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
				OperationResolver: fakeOperationResolver{},
			})
			if err != nil {
				t.Fatal(err)
			}
			opID := "op-" + tc.name
			identity := OperationIdentity{
				ProtocolVersion: protocol.Version, HostAccess: "trusted", TenantID: "tenant-1",
				RunnerID: "computer-1", RegistrationID: "reg-1", AssignmentRevision: 1,
				AgentID: "agent-1", OperationID: opID, ConnectionEpoch: 1, RunnerRevision: 1,
				Generation: 1, ExecutionLeaseID: "lease-1", WorkspaceGrantID: "grant-1",
				RuntimeType: "antigravity", OperationKind: "run.start",
				ExecutionContextKey: "room:1", RuntimeInstanceID: "inst-1",
			}
			if _, err := d.ledger.Begin(context.Background(), identity); err != nil {
				t.Fatal(err)
			}
			if _, err := d.ledger.Complete(context.Background(), identity, protocol.Event{
				Type: tc.eventType, OperationID: opID, RuntimeType: "antigravity",
				SentAt: time.Now().UTC(), Payload: tc.payload,
			}); err != nil {
				t.Fatal(err)
			}

			// Reconnect to an older Agent Service without antigravity_usage_provider.
			d.antigravityUsageProvider.Store(false)
			if err := d.replayRetainedEvents(context.Background(), stream, []string{opID}); err != nil {
				t.Fatal(err)
			}
			replayed := stream.snapshotEvents()
			if len(replayed) != 1 {
				t.Fatalf("replayed count=%d, want 1", len(replayed))
			}
			var decoded map[string]any
			if err := json.Unmarshal(replayed[0].Payload, &decoded); err != nil {
				t.Fatal(err)
			}
			usage := decoded["usage"].([]any)
			if got := usage[0].(map[string]any)["provider"]; got != "unknown" {
				t.Fatalf("downgraded replay provider=%v, want unknown", got)
			}

			// Subsequent reconnect to a newer Agent Service with the feature keeps "antigravity".
			newerStream := &fakeStream{}
			d.antigravityUsageProvider.Store(true)
			if err := d.replayRetainedEvents(context.Background(), newerStream, []string{opID}); err != nil {
				t.Fatal(err)
			}
			replayedNewer := newerStream.snapshotEvents()
			if len(replayedNewer) != 1 {
				t.Fatalf("newer replayed count=%d, want 1", len(replayedNewer))
			}
			var decodedNewer map[string]any
			if err := json.Unmarshal(replayedNewer[0].Payload, &decodedNewer); err != nil {
				t.Fatal(err)
			}
			usageNewer := decodedNewer["usage"].([]any)
			if got := usageNewer[0].(map[string]any)["provider"]; got != "antigravity" {
				t.Fatalf("newer replay provider=%v, want antigravity (ledger must not be mutated)", got)
			}
		})
	}
}

func TestPiAndClaudeReasoningAndPiUsageProviderFeatureGate(t *testing.T) {
	for _, tc := range []struct {
		runtimeType  string
		wantWith     string
		wantWithout  string
		withFeatures usageProviderFeatures
	}{
		{"pi", "pi", "unknown", usageProviderFeatures{pi: true}},
		{"claude", "anthropic", "anthropic", usageProviderFeatures{}},
	} {
		t.Run(tc.runtimeType, func(t *testing.T) {
			spec := provider.OperationSpec{Provider: tc.runtimeType, OperationKind: "run.start"}
			result := provider.Result{
				Status: "completed",
				Usage: map[string]native.TokenCount{
					"model-x": {Input: 100, CacheRead: 40, CacheWrite: 10, Output: 50, Reasoning: 20},
				},
				LastUsage: map[string]native.TokenCount{
					"model-x": {Input: 25, Output: 12, Reasoning: 5},
				},
			}
			with := reportedRunUsage(spec, result, tc.withFeatures)
			if len(with) != 1 || with[0]["provider"] != tc.wantWith || with[0]["reasoning"] != int64(20) {
				t.Fatalf("with=%+v, want provider=%s reasoning=20", with, tc.wantWith)
			}
			if last, ok := with[0]["last"].(map[string]any); !ok || last["reasoning"] != int64(5) {
				t.Fatalf("last=%+v, want reasoning=5", with[0]["last"])
			}
			without := reportedRunUsage(spec, result, usageProviderFeatures{})
			if len(without) != 1 || without[0]["provider"] != tc.wantWithout || without[0]["reasoning"] != int64(20) {
				t.Fatalf("without=%+v, want provider=%s reasoning=20", without, tc.wantWithout)
			}
		})
	}

	// Retained Pi events downgrade "pi" -> "unknown" when replaying to an older Agent Service.
	spec := provider.OperationSpec{Provider: "pi", OperationKind: "run.start"}
	piResult := provider.Result{
		Status: "completed",
		Output: "done",
		Usage: map[string]native.TokenCount{
			"qwen3-4b": {Input: 50, Output: 10, Reasoning: 4},
		},
	}
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
		OperationResolver: fakeOperationResolver{},
	})
	if err != nil {
		t.Fatal(err)
	}
	identity := OperationIdentity{
		ProtocolVersion: protocol.Version, HostAccess: "trusted", TenantID: "tenant-1",
		RunnerID: "computer-1", RegistrationID: "reg-1", AssignmentRevision: 1,
		AgentID: "agent-1", OperationID: "op-pi-replay", ConnectionEpoch: 1, RunnerRevision: 1,
		Generation: 1, ExecutionLeaseID: "lease-1", WorkspaceGrantID: "grant-1",
		RuntimeType: "pi", OperationKind: "run.start",
		ExecutionContextKey: "room:pi", RuntimeInstanceID: "inst-pi",
	}
	if _, err := d.ledger.Begin(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ledger.Complete(context.Background(), identity, protocol.Event{
		Type: protocol.EventOperationCompleted, OperationID: "op-pi-replay", RuntimeType: "pi",
		SentAt: time.Now().UTC(), Payload: terminalPayloadFor(spec, piResult, false, usageProviderFeatures{pi: true}),
	}); err != nil {
		t.Fatal(err)
	}
	d.piUsageProvider.Store(false)
	if err := d.replayRetainedEvents(context.Background(), stream, []string{"op-pi-replay"}); err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(stream.snapshotEvents()[0].Payload, &decoded); err != nil {
		t.Fatal(err)
	}
	if got := decoded["usage"].([]any)[0].(map[string]any)["provider"]; got != "unknown" {
		t.Fatalf("downgraded Pi replay provider=%v, want unknown", got)
	}

	newerStream := &fakeStream{}
	d.piUsageProvider.Store(true)
	if err := d.replayRetainedEvents(context.Background(), newerStream, []string{"op-pi-replay"}); err != nil {
		t.Fatal(err)
	}
	var decodedNewer map[string]any
	if err := json.Unmarshal(newerStream.snapshotEvents()[0].Payload, &decodedNewer); err != nil {
		t.Fatal(err)
	}
	if got := decodedNewer["usage"].([]any)[0].(map[string]any)["provider"]; got != "pi" {
		t.Fatalf("newer Pi replay provider=%v, want pi", got)
	}
}

func TestFinishOperationStoresCanonicalProviderAndDowngradesOnlyOnDelivery(t *testing.T) {
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
		OperationResolver: fakeOperationResolver{},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.operationStream = stream
	d.piUsageProvider.Store(false)

	start := daemonOperationStart("op-canonical-pi", "agent-1")
	start.RuntimeType = "pi"
	if _, err := d.ledger.Begin(t.Context(), operationIdentity(start)); err != nil {
		t.Fatal(err)
	}
	_, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)
	d.activeOperations[start.OperationID] = &activeOperation{identity: operationIdentity(start), cancel: cancel}

	d.finishOperation(t.Context(), start, provider.OperationSpec{
		OperationKind: "run.start",
		Provider:      "pi",
	}, provider.Result{
		Status: "completed",
		Output: "done",
		Usage: map[string]native.TokenCount{
			"openai/gpt-5": {Input: 30, Output: 10},
		},
	})

	liveEvents := stream.snapshotEvents()
	if len(liveEvents) != 1 {
		t.Fatalf("live events=%d, want 1", len(liveEvents))
	}
	var liveDecoded map[string]any
	if err := json.Unmarshal(liveEvents[0].Payload, &liveDecoded); err != nil {
		t.Fatal(err)
	}
	if got := liveDecoded["usage"].([]any)[0].(map[string]any)["provider"]; got != "unknown" {
		t.Fatalf("live downgraded provider=%v, want unknown", got)
	}

	// Reconnect to a newer Agent Service welcoming pi_usage_provider and replay from the ledger.
	newerStream := &fakeStream{}
	d.piUsageProvider.Store(true)
	if err := d.replayRetainedEvents(context.Background(), newerStream, []string{start.OperationID}); err != nil {
		t.Fatal(err)
	}
	replayed := newerStream.snapshotEvents()
	if len(replayed) != 1 {
		t.Fatalf("replayed events=%d, want 1", len(replayed))
	}
	var replayDecoded map[string]any
	if err := json.Unmarshal(replayed[0].Payload, &replayDecoded); err != nil {
		t.Fatal(err)
	}
	if got := replayDecoded["usage"].([]any)[0].(map[string]any)["provider"]; got != "pi" {
		t.Fatalf("replayed ledger provider=%v, want canonical pi", got)
	}
}
