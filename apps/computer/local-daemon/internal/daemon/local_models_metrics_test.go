package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakeStaticMetricsLibrary struct {
	localmodels.Library
	snapshot             wire.LocalModelsStaticMetricsSnapshot
	confirmedKeysByModel map[string][]string
}

func (f *fakeStaticMetricsLibrary) ReadStaticMetrics(_ context.Context, confirmedKeysByModel map[string][]string) (wire.LocalModelsStaticMetricsSnapshot, error) {
	if confirmedKeysByModel != nil {
		f.confirmedKeysByModel = make(map[string][]string, len(confirmedKeysByModel))
		for k, v := range confirmedKeysByModel {
			f.confirmedKeysByModel[k] = append([]string(nil), v...)
		}
	}
	return f.snapshot, nil
}

func staticMetricsCommandFor(
	t *testing.T,
	runnerID, tenantID, ownerActorID string,
	confirmedKeysByModel map[string][]string,
	expires time.Time,
) protocol.Command {
	t.Helper()
	var rawByModel json.RawMessage
	if confirmedKeysByModel != nil {
		encoded, err := json.Marshal(confirmedKeysByModel)
		if err != nil {
			t.Fatal(err)
		}
		rawByModel = encoded
	}
	payload, err := json.Marshal(wire.CapabilityLocalModelsStaticMetrics{
		ProtocolVersion:      protocol.Version,
		CommandID:            "cmd-static-metrics",
		RunnerID:             runnerID,
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		ConnectionEpoch:      1,
		ExpiresAt:            expires.UTC().Format(time.RFC3339Nano),
		Type:                 wire.TypeExecute,
		Kind:                 wire.KindLocalModelsStaticMetrics,
		ConfirmedKeysByModel: rawByModel,
	})
	if err != nil {
		t.Fatal(err)
	}
	return protocol.Command{
		Type:            protocol.CommandCapabilityLocalModelsStaticMetrics,
		CommandID:       "cmd-static-metrics",
		RunnerID:        runnerID,
		ConnectionEpoch: 1,
		Payload:         payload,
	}
}

func TestLocalModelsStaticMetricsCommandReturnsSnapshotForOwner(t *testing.T) {
	lib := &fakeStaticMetricsLibrary{
		snapshot: wire.LocalModelsStaticMetricsSnapshot{
			CapturedAt: "2026-12-22T09:00:00Z",
			VramBudget: wire.LocalModelStaticMetricsVramBudget{
				LimitBytes:    12669870080,
				PoolKind:      "metal",
				TotalRamBytes: 17179869184,
			},
			Models: []wire.LocalModelStaticMetricsRaw{
				{
					ID:          "qwen4-35b-a3b:IQ3_XXS",
					CatalogID:   "qwen4-35b-a3b",
					DisplayName: "Qwen4 35B-A3B",
					LogSource:   "engine.log",
					RecentRows: []wire.LocalModelStaticMetricsLogRow{
						{ReadTokens: 100, GenTokens: 25, GenTokPerSec: 26.4},
					},
				},
			},
		},
	}
	daemon := &Daemon{
		computerID:  "comp-1",
		owners:      []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		localModels: lib,
	}
	stream := &downloadSourceStream{}
	cmd := staticMetricsCommandFor(
		t,
		"comp-1",
		"tenant-1",
		"owner-1",
		map[string][]string{"qwen4-35b-a3b:iq3_xxs": {"100:50:25"}},
		time.Now().Add(time.Minute),
	)
	if err := daemon.handleLocalModelsStaticMetricsCommand(context.Background(), stream, cmd); err != nil {
		t.Fatal(err)
	}
	if stream.len() != 1 {
		t.Fatalf("expected 1 event, got %d", stream.len())
	}
	stream.mu.Lock()
	ev := stream.events[0]
	stream.mu.Unlock()
	if ev.Type != protocol.EventCapabilityLocalModelsStaticMetricsSucceeded {
		t.Fatalf("event.Type = %s, want succeeded", ev.Type)
	}
	if got := lib.confirmedKeysByModel["qwen4-35b-a3b:iq3_xxs"]; len(got) != 1 || got[0] != "100:50:25" {
		t.Fatalf("confirmedKeysByModel not forwarded: %+v", lib.confirmedKeysByModel)
	}
	var got wire.CapabilityLocalModelsStaticMetricsSucceeded
	if err := json.Unmarshal(ev.Payload, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Metrics.Models) != 1 || got.Metrics.VramBudget.PoolKind != "metal" {
		t.Fatalf("unexpected snapshot payload: %+v", got.Metrics)
	}
}

func TestLocalModelsStaticMetricsCommandEnforcesConfirmedKeyBounds(t *testing.T) {
	lib := &fakeStaticMetricsLibrary{
		snapshot: wire.LocalModelsStaticMetricsSnapshot{
			CapturedAt: "2026-12-22T09:00:00Z",
			VramBudget: wire.LocalModelStaticMetricsVramBudget{PoolKind: "uma"},
			Models:     []wire.LocalModelStaticMetricsRaw{},
		},
	}
	daemon := &Daemon{
		computerID:  "comp-1",
		owners:      []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		localModels: lib,
	}

	rawByModel := map[string][]string{}
	oversizedList := make([]string, 0, 240)
	oversizedList = append(oversizedList, "bad", strings.Repeat("9", 65)+":1", "200:30", "200:30")
	for i := 0; i < 235; i++ {
		oversizedList = append(oversizedList, fmt.Sprintf("%d:%d", 200+i, 30))
	}
	rawByModel["model-0"] = oversizedList
	for m := 1; m < 70; m++ {
		rawByModel[fmt.Sprintf("model-%d", m)] = []string{fmt.Sprintf("%d:10", 10+m)}
	}

	stream := &downloadSourceStream{}
	cmd := staticMetricsCommandFor(t, "comp-1", "tenant-1", "owner-1", rawByModel, time.Now().Add(time.Minute))
	if err := daemon.handleLocalModelsStaticMetricsCommand(context.Background(), stream, cmd); err != nil {
		t.Fatal(err)
	}
	if len(lib.confirmedKeysByModel) > 64 {
		t.Fatalf("len(confirmedKeysByModel) = %d, exceeds 64", len(lib.confirmedKeysByModel))
	}
	if len(lib.confirmedKeysByModel["model-0"]) > 200 {
		t.Fatalf("model-0 keys = %d, exceeds 200", len(lib.confirmedKeysByModel["model-0"]))
	}
	keyPattern := regexp.MustCompile(`^[0-9]+:[0-9]+(?::[0-9]+)?$`)
	totalByModel := 0
	for _, list := range lib.confirmedKeysByModel {
		totalByModel += len(list)
		for _, k := range list {
			if len(k) > 64 || !keyPattern.MatchString(k) {
				t.Fatalf("invalid model confirmed key leaked past Go bounds: %q", k)
			}
		}
	}
	if totalByModel > 500 {
		t.Fatalf("total confirmedKeysByModel entries = %d, exceeds 500", totalByModel)
	}
}

func TestLocalModelsStaticMetricsCommandRejectsUnauthorizedAndExpired(t *testing.T) {
	daemon := &Daemon{
		computerID: "comp-1",
		owners:     []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	stream := &downloadSourceStream{}
	if err := daemon.handleLocalModelsStaticMetricsCommand(context.Background(), stream, staticMetricsCommandFor(t, "comp-1", "tenant-1", "owner-1", nil, time.Now().Add(-time.Second))); err != nil {
		t.Fatal(err)
	}
	if stream.len() != 0 {
		t.Fatalf("expired command sent %d events", stream.len())
	}

	if err := daemon.handleLocalModelsStaticMetricsCommand(context.Background(), stream, staticMetricsCommandFor(t, "comp-1", "tenant-1", "other-owner", nil, time.Now().Add(time.Minute))); err != nil {
		t.Fatal(err)
	}
	if stream.len() != 1 {
		t.Fatalf("expected 1 failed event, got %d", stream.len())
	}
	stream.mu.Lock()
	ev := stream.events[0]
	stream.mu.Unlock()
	if ev.Type != protocol.EventCapabilityLocalModelsStaticMetricsFailed {
		t.Fatalf("event.Type = %s, want failed", ev.Type)
	}
	var failed wire.CapabilityLocalModelsStaticMetricsFailed
	if err := json.Unmarshal(ev.Payload, &failed); err != nil {
		t.Fatal(err)
	}
	if failed.Error.Code != "LOCAL_MODELS_STATIC_METRICS_FORBIDDEN" {
		t.Fatalf("Error.Code = %q, want LOCAL_MODELS_STATIC_METRICS_FORBIDDEN", failed.Error.Code)
	}
}
