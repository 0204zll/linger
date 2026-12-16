package collaboration

import (
	"encoding/json"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type backgroundTaskLiveStatus struct {
	Status        httpapi.RoomBackgroundTaskStatus
	EventOrdinal  *string
	QueueAhead    *int32
	ActivityPhase *httpapi.RoomBackgroundTaskActivityPhase
	ActivityKind  *httpapi.AgentRuntimeActivityKind
}

type taskStatusChangedPayload struct {
	Status     string `json:"status"`
	Stage      string `json:"stage"`
	QueueAhead *int32 `json:"queue_ahead"`
}

type taskActivityStartedPayload struct {
	ActivityID string `json:"activity_id"`
	Kind       string `json:"kind"`
	Title      string `json:"title"`
}

// deriveBackgroundTaskLiveStatus projects a background Task's real-time
// scheduling and execution state from its work-item execution status, active
// Local Run status, and latest presentation events (ordered by event_ordinal).
func deriveBackgroundTaskLiveStatus(
	taskExecutionStatus string,
	activeRunStatus string,
	events []store.ListBackgroundTaskRunLiveEventsRow,
) backgroundTaskLiveStatus {
	if taskExecutionStatus == "waiting_for_approval" {
		return backgroundTaskLiveStatus{Status: httpapi.RoomBackgroundTaskStatusWaitingForApproval}
	}
	if activeRunStatus == "" {
		return backgroundTaskLiveStatus{Status: httpapi.RoomBackgroundTaskStatusPending}
	}

	var (
		hasLatestStatus   bool
		latestStatusOrd   int64
		latestStatus      taskStatusChangedPayload
		latestProgressOrd int64
		maxEventOrd       int64
		openActivities    []struct {
			ordinal int64
			payload taskActivityStartedPayload
		}
	)
	for _, row := range events {
		if row.EventOrdinal > maxEventOrd {
			maxEventOrd = row.EventOrdinal
		}
		switch row.EventType {
		case "status.changed":
			var parsed taskStatusChangedPayload
			if json.Unmarshal(row.Payload, &parsed) != nil {
				continue
			}
			hasLatestStatus = true
			latestStatusOrd = row.EventOrdinal
			latestStatus = parsed
		case "ordinal.watermark", "activity.finished":
			// Advance maxEventOrd only; finishing a pre-wait tool during
			// waiting_background must not clear the waiting state.
		case "progress.watermark", "plan.updated", "presentation.output_created":
			if row.EventOrdinal > latestProgressOrd {
				latestProgressOrd = row.EventOrdinal
			}
		case "activity.started":
			if row.EventOrdinal > latestProgressOrd {
				latestProgressOrd = row.EventOrdinal
			}
			var parsed taskActivityStartedPayload
			if json.Unmarshal(row.Payload, &parsed) != nil {
				continue
			}
			openActivities = append(openActivities, struct {
				ordinal int64
				payload taskActivityStartedPayload
			}{ordinal: row.EventOrdinal, payload: parsed})
		}
	}

	var eventOrdinal *string
	if maxEventOrd > 0 {
		formatted := strconv.FormatInt(maxEventOrd, 10)
		eventOrdinal = &formatted
	}

	withOrdinal := func(result backgroundTaskLiveStatus) backgroundTaskLiveStatus {
		result.EventOrdinal = eventOrdinal
		return result
	}

	queuedResult := func(payload taskStatusChangedPayload) backgroundTaskLiveStatus {
		if payload.Stage == "loading_local_model" {
			return withOrdinal(backgroundTaskLiveStatus{Status: httpapi.RoomBackgroundTaskStatusLoadingLocalModel})
		}
		var queueAhead *int32
		if payload.QueueAhead != nil && *payload.QueueAhead > 0 {
			ahead := *payload.QueueAhead
			queueAhead = &ahead
		}
		if payload.Stage == "yielded" {
			return withOrdinal(backgroundTaskLiveStatus{
				Status:     httpapi.RoomBackgroundTaskStatusYielded,
				QueueAhead: queueAhead,
			})
		}
		if queueAhead != nil {
			return withOrdinal(backgroundTaskLiveStatus{
				Status:     httpapi.RoomBackgroundTaskStatusQueued,
				QueueAhead: queueAhead,
			})
		}
		return withOrdinal(backgroundTaskLiveStatus{Status: httpapi.RoomBackgroundTaskStatusPending})
	}

	if activeRunStatus == "queued" {
		if !hasLatestStatus || latestStatus.Status == "queued" {
			if live, ok := selectBackgroundTaskOpenActivity(openActivities); ok {
				return withOrdinal(live)
			}
			if hasLatestStatus {
				return queuedResult(latestStatus)
			}
		}
		return withOrdinal(backgroundTaskLiveStatus{Status: httpapi.RoomBackgroundTaskStatusPending})
	}

	if hasLatestStatus && latestStatus.Status == "stopped" {
		phase := httpapi.RoomBackgroundTaskActivityPhaseWorking
		return withOrdinal(backgroundTaskLiveStatus{
			Status:        httpapi.RoomBackgroundTaskStatusRunning,
			ActivityPhase: &phase,
		})
	}

	if hasLatestStatus && latestStatus.Status == "queued" && latestProgressOrd <= latestStatusOrd {
		return queuedResult(latestStatus)
	}
	if hasLatestStatus && latestStatus.Status == "waiting_background" && latestProgressOrd <= latestStatusOrd {
		return withOrdinal(backgroundTaskLiveStatus{Status: httpapi.RoomBackgroundTaskStatusWaitingBackground})
	}

	if live, ok := selectBackgroundTaskOpenActivity(openActivities); ok {
		return withOrdinal(live)
	}

	if hasLatestStatus && latestStatus.Status == "thinking" && latestProgressOrd <= latestStatusOrd {
		phase := httpapi.RoomBackgroundTaskActivityPhaseThinking
		return withOrdinal(backgroundTaskLiveStatus{
			Status:        httpapi.RoomBackgroundTaskStatusRunning,
			ActivityPhase: &phase,
		})
	}

	phase := httpapi.RoomBackgroundTaskActivityPhaseWorking
	return withOrdinal(backgroundTaskLiveStatus{
		Status:        httpapi.RoomBackgroundTaskStatusRunning,
		ActivityPhase: &phase,
	})
}

func selectBackgroundTaskOpenActivity(openActivities []struct {
	ordinal int64
	payload taskActivityStartedPayload
}) (backgroundTaskLiveStatus, bool) {
	if len(openActivities) == 0 {
		return backgroundTaskLiveStatus{}, false
	}
	for i := len(openActivities) - 1; i >= 0; i-- {
		if openActivities[i].payload.Kind == string(httpapi.AgentRuntimeActivityKindInteraction) {
			kind := httpapi.AgentRuntimeActivityKindInteraction
			return backgroundTaskLiveStatus{
				Status:       httpapi.RoomBackgroundTaskStatusRunning,
				ActivityKind: &kind,
			}, true
		}
	}
	for i := len(openActivities) - 1; i >= 0; i-- {
		act := openActivities[i].payload
		if act.Kind == string(httpapi.AgentRuntimeActivityKindReview) {
			if phase, ok := reviewActivityPhase(act.Title); ok {
				return backgroundTaskLiveStatus{
					Status:        httpapi.RoomBackgroundTaskStatusRunning,
					ActivityPhase: &phase,
				}, true
			}
		}
	}
	for i := len(openActivities) - 1; i >= 0; i-- {
		act := openActivities[i].payload
		if act.Kind == string(httpapi.AgentRuntimeActivityKindRecovery) {
			if phase, ok := recoveryActivityPhase(act.Title); ok {
				return backgroundTaskLiveStatus{
					Status:        httpapi.RoomBackgroundTaskStatusRunning,
					ActivityPhase: &phase,
				}, true
			}
		}
	}
	for i := len(openActivities) - 1; i >= 0; i-- {
		act := openActivities[i].payload
		if act.Kind == string(httpapi.AgentRuntimeActivityKindResponse) {
			continue
		}
		if act.Kind == string(httpapi.AgentRuntimeActivityKindTool) && strings.HasPrefix(act.ActivityID, "phase-") {
			if phase, ok := composeActivityPhase(act.Title); ok {
				return backgroundTaskLiveStatus{
					Status:        httpapi.RoomBackgroundTaskStatusRunning,
					ActivityPhase: &phase,
				}, true
			}
		}
		if kind := httpapi.AgentRuntimeActivityKind(act.Kind); kind.Valid() {
			return backgroundTaskLiveStatus{
				Status:       httpapi.RoomBackgroundTaskStatusRunning,
				ActivityKind: &kind,
			}, true
		}
	}
	for i := len(openActivities) - 1; i >= 0; i-- {
		act := openActivities[i].payload
		if act.Kind == string(httpapi.AgentRuntimeActivityKindResponse) {
			if phase, ok := responseActivityPhase(act.Title); ok {
				return backgroundTaskLiveStatus{
					Status:        httpapi.RoomBackgroundTaskStatusRunning,
					ActivityPhase: &phase,
				}, true
			}
		}
	}
	return backgroundTaskLiveStatus{}, false
}

func reviewActivityPhase(title string) (httpapi.RoomBackgroundTaskActivityPhase, bool) {
	switch title {
	case string(httpapi.RoomBackgroundTaskActivityPhasePermissionReview):
		return httpapi.RoomBackgroundTaskActivityPhasePermissionReview, true
	case string(httpapi.RoomBackgroundTaskActivityPhaseStopReview):
		return httpapi.RoomBackgroundTaskActivityPhaseStopReview, true
	default:
		return "", false
	}
}

func recoveryActivityPhase(title string) (httpapi.RoomBackgroundTaskActivityPhase, bool) {
	switch title {
	case string(httpapi.RoomBackgroundTaskActivityPhaseModelRetry):
		return httpapi.RoomBackgroundTaskActivityPhaseModelRetry, true
	case string(httpapi.RoomBackgroundTaskActivityPhaseContextCompaction):
		return httpapi.RoomBackgroundTaskActivityPhaseContextCompaction, true
	default:
		return "", false
	}
}

func composeActivityPhase(title string) (httpapi.RoomBackgroundTaskActivityPhase, bool) {
	switch title {
	case string(httpapi.RoomBackgroundTaskActivityPhaseComposeCommand):
		return httpapi.RoomBackgroundTaskActivityPhaseComposeCommand, true
	case string(httpapi.RoomBackgroundTaskActivityPhaseComposeFileChange):
		return httpapi.RoomBackgroundTaskActivityPhaseComposeFileChange, true
	case string(httpapi.RoomBackgroundTaskActivityPhaseComposeRead):
		return httpapi.RoomBackgroundTaskActivityPhaseComposeRead, true
	case string(httpapi.RoomBackgroundTaskActivityPhaseComposeSearch):
		return httpapi.RoomBackgroundTaskActivityPhaseComposeSearch, true
	case string(httpapi.RoomBackgroundTaskActivityPhaseComposeTool):
		return httpapi.RoomBackgroundTaskActivityPhaseComposeTool, true
	default:
		return "", false
	}
}

func responseActivityPhase(title string) (httpapi.RoomBackgroundTaskActivityPhase, bool) {
	switch title {
	case string(httpapi.RoomBackgroundTaskActivityPhaseAwaitingModel):
		return httpapi.RoomBackgroundTaskActivityPhaseAwaitingModel, true
	case string(httpapi.RoomBackgroundTaskActivityPhasePrefillingContext):
		return httpapi.RoomBackgroundTaskActivityPhasePrefillingContext, true
	case string(httpapi.RoomBackgroundTaskActivityPhaseResponding):
		return httpapi.RoomBackgroundTaskActivityPhaseResponding, true
	default:
		return "", false
	}
}
