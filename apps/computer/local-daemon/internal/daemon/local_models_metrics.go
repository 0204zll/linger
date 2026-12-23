package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type localModelsStaticMetricsProvider interface {
	ReadStaticMetrics(ctx context.Context, confirmedKeysByModel map[string][]string) (wire.LocalModelsStaticMetricsSnapshot, error)
}

func (d *Daemon) handleLocalModelsStaticMetricsCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalModelsStaticMetrics
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local models static metrics command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local models static metrics command expiry")
	}
	if !expiresAt.After(time.Now()) {
		slog.Info("local_models_static_metrics.command_expired")
		return nil
	}
	sendFailed := func(code, message string) error {
		frame := wire.CapabilityLocalModelsStaticMetricsFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLocalModelsStaticMetrics,
			Outcome:         wire.OutcomeFailed,
			Error:           wire.AgentRunnerError{Code: code, Message: message, Retryable: false},
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilityLocalModelsStaticMetricsFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		})
	}
	if request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID) {
		return sendFailed("LOCAL_MODELS_STATIC_METRICS_FORBIDDEN", "This Computer does not belong to the owner.")
	}
	provider, ok := d.localModels.(localModelsStaticMetricsProvider)
	if !ok || d.localModels == nil {
		return sendFailed("LOCAL_MODELS_STATIC_METRICS_UNAVAILABLE", "Local model static metrics are not available on this Computer.")
	}
	confirmedByModel := localmodels.ParseConfirmedKeysByModel(request.ConfirmedKeysByModel)
	readCtx, cancel := context.WithDeadline(ctx, expiresAt)
	defer cancel()
	snapshot, err := provider.ReadStaticMetrics(readCtx, confirmedByModel)
	if err != nil {
		slog.Warn("local_models_static_metrics.read_failed", "error", err)
		return sendFailed("LOCAL_MODELS_STATIC_METRICS_FAILED", "Could not read local model static metrics.")
	}
	frame := wire.CapabilityLocalModelsStaticMetricsSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalModelsStaticMetrics,
		Outcome:         wire.OutcomeSucceeded,
		Metrics:         snapshot,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityLocalModelsStaticMetricsSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}
