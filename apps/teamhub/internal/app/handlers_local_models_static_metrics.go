package app

import (
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const maxAllowedStaticMetricsAgents = 500

// staticMetricsHandlerDeps holds optional narrow per-App test seams so handler
// tests can run in parallel under -race without mutating package globals.
type staticMetricsHandlerDeps struct {
	lookupComputer func(c *gin.Context) (agentruntimestate.LocalComputer, string, bool)
	authorizeRoom  func(c *gin.Context, tenantID, roomID string) bool
	listAgents     func(c *gin.Context, tenantID string) ([]agentregistry.TenantAgentAttribution, error)
}

// getLocalComputerModelsStaticMetrics reads on-demand (0 Hz) static local model
// performance summaries and sparkline points for the owner's connected
// Computer. TeamHub computes computer-scoped allowed_agent_ids, passes them in
// the internal POST JSON body, and enriches outbound points with authoritative
// actor_id and latest display name.
func (a *App) getLocalComputerModelsStaticMetrics(c *gin.Context) {
	computer, viewerID, ok := a.resolveStaticMetricsComputer(c)
	if !ok {
		return
	}
	now := time.Now().UTC()
	view := httpapi.LocalModelsStaticMetricsView{
		ComputerId:    computer.ComputerID,
		ViewerIsOwner: computer.Owner.OwnerActorID == viewerID,
		Online:        localComputerOnline(computer.Status, computer.LastSeenAt, now),
		Available:     false,
		CapturedAt:    now,
		Models:        []httpapi.LocalModelStaticMetrics{},
	}
	if !view.ViewerIsOwner || !view.Online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}
	management, ok := a.localModelsStaticMetricsManagement()
	if !ok {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}
	tenantAgents, err := a.resolveStaticMetricsAgents(c, computer.Owner.TenantID)
	if err != nil {
		a.internalError(c, "list tenant agent attributions for local model static metrics", err)
		return
	}
	computerAgents := filterAgentsForComputer(tenantAgents, computer.ComputerID)
	byAgentID, _, allowedAgentIDs := indexTenantAgentAttributions(computerAgents)

	response, err := management.LocalComputerModelsStaticMetrics(c.Request.Context(), modelSourceTarget(computer), allowedAgentIDs)
	switch {
	case err == nil:
		converted, convErr := reencodeJSON[httpapi.LocalModelsStaticMetricsView](response)
		if convErr != nil {
			a.internalError(c, "project local models static metrics", convErr)
			return
		}
		view.Available = converted.Available
		view.CapturedAt = converted.CapturedAt
		if converted.Models != nil {
			enrichStaticMetricsModels(converted.Models, byAgentID)
			view.Models = converted.Models
		}
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		view.Online = false
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	default:
		var metricsErr *roomagent.LocalModelsStaticMetricsError
		if errors.As(err, &metricsErr) {
			a.logger.Warn("local_models_static_metrics.unavailable", "computer_id", computer.ComputerID, "code", metricsErr.Code)
		} else {
			a.logger.Warn("local_models_static_metrics.failed", "computer_id", computer.ComputerID, "error", err)
		}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

// getLocalComputerModelRequestMetrics looks up single-request static metrics
// causally matched to one chat message for the Computer owner. Enforces
// Computer ownership, Room read access, and Computer-scoped Agent validation
// (failing closed whenever an agent filter does not match an Agent on this
// Computer), and narrows AllowedAgentIDs to the single resolved AgentID.
func (a *App) getLocalComputerModelRequestMetrics(c *gin.Context) {
	query, agentActorID, ok := parsePublicRequestMetricsQuery(c)
	if !ok {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "room_id and positive integer message_created_at_ms are required")
		return
	}
	computer, viewerID, ok := a.resolveStaticMetricsComputer(c)
	if !ok {
		return
	}
	now := time.Now().UTC()
	view := httpapi.LocalModelRequestMetricsView{
		ComputerId:    computer.ComputerID,
		ViewerIsOwner: computer.Owner.OwnerActorID == viewerID,
		Online:        localComputerOnline(computer.Status, computer.LastSeenAt, now),
		Available:     false,
		CapturedAt:    now,
	}
	if !view.ViewerIsOwner {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}
	if !a.authorizeStaticMetricsRoomAccess(c, computer.Owner.TenantID, query.RoomID) {
		return
	}
	management, ok := a.localModelsStaticMetricsManagement()
	if !ok {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}
	tenantAgents, err := a.resolveStaticMetricsAgents(c, computer.Owner.TenantID)
	if err != nil {
		a.internalError(c, "list tenant agent attributions for local model static metrics", err)
		return
	}
	computerAgents := filterAgentsForComputer(tenantAgents, computer.ComputerID)
	byAgentID, byActorID, allowedAgentIDs := indexTenantAgentAttributions(computerAgents)

	if len(allowedAgentIDs) == 0 {
		view.Available = true
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}
	if agentActorID != "" {
		attr, found := byActorID[agentActorID]
		if !found || (query.AgentID != "" && query.AgentID != attr.AgentID) {
			view.Available = true
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, view)
			return
		}
		query.AgentID = attr.AgentID
		if query.AgentName == "" && attr.DisplayName != "" {
			query.AgentName = attr.DisplayName
		}
	} else if query.AgentID != "" {
		attr, found := byAgentID[query.AgentID]
		if !found {
			view.Available = true
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, view)
			return
		}
		if query.AgentName == "" && attr.DisplayName != "" {
			query.AgentName = attr.DisplayName
		}
	}
	// When a specific Agent is identified, narrow AllowedAgentIDs to that single
	// Agent so Node Services does not read sibling Agents' logs on this Computer.
	if query.AgentID != "" {
		query.AllowedAgentIDs = []string{query.AgentID}
	} else {
		query.AllowedAgentIDs = allowedAgentIDs
	}

	response, err := management.LocalComputerModelRequestMetrics(c.Request.Context(), modelSourceTarget(computer), query)
	switch {
	case err == nil:
		converted, convErr := reencodeJSON[httpapi.LocalModelRequestMetricsView](response)
		if convErr != nil {
			a.internalError(c, "project local model request metrics", convErr)
			return
		}
		view.Available = converted.Available
		view.CapturedAt = converted.CapturedAt
		view.Matched = converted.Matched
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		view.Online = false
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	default:
		a.logger.Warn("local_model_request_metrics.failed", "computer_id", computer.ComputerID, "error", err)
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) resolveStaticMetricsComputer(c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	if a != nil && a.staticMetricsDeps != nil && a.staticMetricsDeps.lookupComputer != nil {
		return a.staticMetricsDeps.lookupComputer(c)
	}
	return a.staticMetricsComputer(c)
}

func (a *App) authorizeStaticMetricsRoomAccess(c *gin.Context, tenantID, roomID string) bool {
	if a != nil && a.staticMetricsDeps != nil && a.staticMetricsDeps.authorizeRoom != nil {
		return a.staticMetricsDeps.authorizeRoom(c, tenantID, roomID)
	}
	if a == nil || a.collaboration == nil {
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
		return false
	}
	raw, exists := c.Get(principalKey)
	if !exists {
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
		return false
	}
	p, ok := raw.(principal)
	if !ok || p.Session.AccountID == "" {
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
		return false
	}
	room, err := a.collaboration.GetRoom(c.Request.Context(), p.Session.AccountID, roomID)
	if errors.Is(err, pgx.ErrNoRows) {
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
		return false
	}
	if err != nil {
		a.internalError(c, "authorize Room for local model request metrics", err)
		return false
	}
	if room.TenantId != tenantID {
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
		return false
	}
	return true
}

func (a *App) resolveStaticMetricsAgents(c *gin.Context, tenantID string) ([]agentregistry.TenantAgentAttribution, error) {
	if a != nil && a.staticMetricsDeps != nil && a.staticMetricsDeps.listAgents != nil {
		return a.staticMetricsDeps.listAgents(c, tenantID)
	}
	if a == nil || a.agents == nil || tenantID == "" {
		return nil, nil
	}
	raw, exists := c.Get(principalKey)
	if !exists {
		return nil, nil
	}
	p, ok := raw.(principal)
	if !ok || p.Session.AccountID == "" {
		return nil, nil
	}
	items, err := a.agents.ListTenantAgentAttributions(c.Request.Context(), p.Session.AccountID, tenantID)
	if err != nil {
		return nil, err
	}
	return items, nil
}

func filterAgentsForComputer(items []agentregistry.TenantAgentAttribution, computerID string) []agentregistry.TenantAgentAttribution {
	if len(items) == 0 || computerID == "" {
		return nil
	}
	out := make([]agentregistry.TenantAgentAttribution, 0, len(items))
	for _, item := range items {
		if item.ComputerID == computerID {
			out = append(out, item)
		}
	}
	return out
}

func indexTenantAgentAttributions(items []agentregistry.TenantAgentAttribution) (
	byAgentID map[string]agentregistry.TenantAgentAttribution,
	byActorID map[string]agentregistry.TenantAgentAttribution,
	allowedAgentIDs []string,
) {
	if len(items) == 0 {
		return nil, nil, nil
	}
	byAgentID = make(map[string]agentregistry.TenantAgentAttribution, len(items))
	byActorID = make(map[string]agentregistry.TenantAgentAttribution, len(items))
	for _, item := range items {
		if item.AgentID != "" {
			if _, exists := byAgentID[item.AgentID]; !exists {
				allowedAgentIDs = append(allowedAgentIDs, item.AgentID)
			}
			byAgentID[item.AgentID] = item
		}
		if item.ActorID != "" {
			byActorID[item.ActorID] = item
		}
	}
	sort.Strings(allowedAgentIDs)
	if len(allowedAgentIDs) > maxAllowedStaticMetricsAgents {
		allowedAgentIDs = allowedAgentIDs[:maxAllowedStaticMetricsAgents]
	}
	return byAgentID, byActorID, allowedAgentIDs
}

func enrichStaticMetricsModels(models []httpapi.LocalModelStaticMetrics, byAgentID map[string]agentregistry.TenantAgentAttribution) {
	for i := range models {
		enrichMetricPoints(models[i].DecodePoints, byAgentID)
		enrichMetricPoints(models[i].TtftPoints, byAgentID)
		enrichMetricPoints(models[i].PrefillPoints, byAgentID)
	}
}

func enrichMetricPoints(points []httpapi.LocalModelMetricPoint, byAgentID map[string]agentregistry.TenantAgentAttribution) {
	for i := range points {
		if points[i].AgentId == nil || *points[i].AgentId == "" {
			points[i].ActorId = nil
			continue
		}
		attr, ok := byAgentID[*points[i].AgentId]
		if !ok {
			points[i].AgentId = nil
			points[i].ActorId = nil
			points[i].AgentName = nil
			continue
		}
		if attr.ActorID != "" {
			actorID := attr.ActorID
			points[i].ActorId = &actorID
		}
		if attr.DisplayName != "" {
			displayName := attr.DisplayName
			points[i].AgentName = &displayName
		}
	}
}

func (a *App) staticMetricsComputer(c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return agentruntimestate.LocalComputer{}, "", false
	}
	reader := a.localModelsReader()
	if reader == nil {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_MODELS_SERVICE_UNAVAILABLE", "Local models are unavailable")
		return agentruntimestate.LocalComputer{}, "", false
	}
	computer, err := reader.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && (computer.Owner.TenantID != tenantID || computer.Status == "removed"):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return agentruntimestate.LocalComputer{}, "", false
	case err != nil:
		a.internalError(c, "read Local Computer for static model metrics", err)
		return agentruntimestate.LocalComputer{}, "", false
	}
	return computer, viewerID, true
}

func (a *App) localModelsStaticMetricsManagement() (roomagent.LocalModelsStaticMetricsManagement, bool) {
	management, ok := a.localComputers.(roomagent.LocalModelsStaticMetricsManagement)
	return management, ok
}

func parsePublicRequestMetricsQuery(c *gin.Context) (roomagent.LocalModelRequestMetricsQuery, string, bool) {
	roomID := strings.TrimSpace(c.Query("room_id"))
	if roomID == "" || len(roomID) > 128 {
		return roomagent.LocalModelRequestMetricsQuery{}, "", false
	}
	createdAtMs, err := strconv.ParseInt(strings.TrimSpace(c.Query("message_created_at_ms")), 10, 64)
	if err != nil || createdAtMs <= 0 {
		return roomagent.LocalModelRequestMetricsQuery{}, "", false
	}
	agentID := strings.TrimSpace(c.Query("agent_id"))
	agentActorID := strings.TrimSpace(c.Query("agent_actor_id"))
	agentName := strings.TrimSpace(c.Query("agent_name"))
	modelLabel := strings.TrimSpace(c.Query("model_label"))
	if len(agentID) > 128 || len(agentActorID) > 128 || len(agentName) > 200 || len(modelLabel) > 200 {
		return roomagent.LocalModelRequestMetricsQuery{}, "", false
	}
	return roomagent.LocalModelRequestMetricsQuery{
		RoomID:             roomID,
		MessageCreatedAtMs: createdAtMs,
		AgentID:            agentID,
		AgentName:          agentName,
		ModelLabel:         modelLabel,
	}, agentActorID, true
}
