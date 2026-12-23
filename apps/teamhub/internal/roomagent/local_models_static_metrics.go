package roomagent

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

const localModelsStaticMetricsTimeout = 20 * time.Second

// LocalModelsStaticMetricsError reports a structured error from Node Services
// or the Computer while reading static local model metrics.
type LocalModelsStaticMetricsError struct {
	Code    string
	Message string
}

func (e *LocalModelsStaticMetricsError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return e.Code
}

// LocalModelRequestMetricsQuery selects one chat message to match causally
// against local inference request logs on the owner's Computer. TeamHub
// resolves any public agent_actor_id into AgentID and restricts Node Services
// strictly to AllowedAgentIDs deployed on that Computer.
type LocalModelRequestMetricsQuery struct {
	RoomID             string
	MessageCreatedAtMs int64
	AgentID            string
	AgentName          string
	ModelLabel         string
	AllowedAgentIDs    []string
}

// LocalModelsStaticMetricsManagement reads on-demand static local model
// performance averages and single-request metrics for one owned Computer.
type LocalModelsStaticMetricsManagement interface {
	LocalComputerModelsStaticMetrics(ctx context.Context, target ModelSourceTarget, allowedAgentIDs []string) (nodeservicesinternal.LocalModelsStaticMetricsResponse, error)
	LocalComputerModelRequestMetrics(ctx context.Context, target ModelSourceTarget, query LocalModelRequestMetricsQuery) (nodeservicesinternal.LocalModelRequestMetricsResponse, error)
}

// LocalComputerModelsStaticMetrics reads on-demand static recent-50 averages
// and sparkline points for one owned Computer via an internal POST JSON body.
func (g *HTTPGateway) LocalComputerModelsStaticMetrics(ctx context.Context, target ModelSourceTarget, allowedAgentIDs []string) (nodeservicesinternal.LocalModelsStaticMetricsResponse, error) {
	if !validModelSourceTarget(target) {
		return nodeservicesinternal.LocalModelsStaticMetricsResponse{}, ErrLocalComputerNotFound
	}
	body := nodeservicesinternal.LocalModelsStaticMetricsRequest{}
	if len(allowedAgentIDs) > 0 {
		copied := append([]string(nil), allowedAgentIDs...)
		body.AllowedAgentIds = &copied
	}
	probeCtx, cancel := context.WithTimeout(ctx, localModelsStaticMetricsTimeout)
	defer cancel()
	response, err := g.localModelsClient.QueryLocalComputerModelsStaticMetricsWithResponse(probeCtx, target.TenantID, target.OwnerActorID, target.ComputerID, body)
	if err != nil {
		return nodeservicesinternal.LocalModelsStaticMetricsResponse{}, fmt.Errorf("local models static metrics: %w", err)
	}
	if response.StatusCode() == http.StatusOK && response.JSON200 != nil {
		return *response.JSON200, nil
	}
	return nodeservicesinternal.LocalModelsStaticMetricsResponse{}, staticMetricsGatewayError(
		response.StatusCode(),
		firstError(response.JSON400, response.JSON404, response.JSON502, response.JSON503),
	)
}

// LocalComputerModelRequestMetrics looks up the single local inference request
// causally matched to one chat message via an internal POST JSON body.
func (g *HTTPGateway) LocalComputerModelRequestMetrics(ctx context.Context, target ModelSourceTarget, query LocalModelRequestMetricsQuery) (nodeservicesinternal.LocalModelRequestMetricsResponse, error) {
	if !validModelSourceTarget(target) {
		return nodeservicesinternal.LocalModelRequestMetricsResponse{}, ErrLocalComputerNotFound
	}
	body := nodeservicesinternal.LocalModelRequestMetricsRequest{
		RoomId:             query.RoomID,
		MessageCreatedAtMs: query.MessageCreatedAtMs,
	}
	if query.AgentID != "" {
		agentID := query.AgentID
		body.AgentId = &agentID
	}
	if query.AgentName != "" {
		agentName := query.AgentName
		body.AgentName = &agentName
	}
	if query.ModelLabel != "" {
		modelLabel := query.ModelLabel
		body.ModelLabel = &modelLabel
	}
	if len(query.AllowedAgentIDs) > 0 {
		copied := append([]string(nil), query.AllowedAgentIDs...)
		body.AllowedAgentIds = &copied
	}
	probeCtx, cancel := context.WithTimeout(ctx, localModelsStaticMetricsTimeout)
	defer cancel()
	response, err := g.localModelsClient.QueryLocalComputerModelRequestMetricsWithResponse(probeCtx, target.TenantID, target.OwnerActorID, target.ComputerID, body)
	if err != nil {
		return nodeservicesinternal.LocalModelRequestMetricsResponse{}, fmt.Errorf("local model request metrics: %w", err)
	}
	if response.StatusCode() == http.StatusOK && response.JSON200 != nil {
		return *response.JSON200, nil
	}
	return nodeservicesinternal.LocalModelRequestMetricsResponse{}, staticMetricsGatewayError(
		response.StatusCode(),
		firstError(response.JSON400, response.JSON404, response.JSON502, response.JSON503),
	)
}

func staticMetricsGatewayError(status int, body *nodeservicesinternal.ErrorResponse) error {
	switch {
	case status == http.StatusNotFound:
		return ErrLocalComputerNotFound
	case body != nil && (body.Error.Code == "LOCAL_COMPUTER_OFFLINE" || body.Error.Code == "local_computer_offline"):
		return ErrLocalComputerOffline
	case body != nil && body.Error.Code != "":
		return &LocalModelsStaticMetricsError{Code: body.Error.Code, Message: body.Error.Message}
	}
	return fmt.Errorf("AgentManagement returned status %d for local models static metrics", status)
}
