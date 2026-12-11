package provider

import (
	"fmt"
	"maps"
	"slices"
	"time"
)

const respondingDelay = 400 * time.Millisecond

func (projection *eventProjection) nextPhaseID() string {
	projection.phaseSerial++
	return stableEventID("phase", fmt.Sprintf("%s\x00%d", projection.operationID, projection.phaseSerial))
}

func (projection *eventProjection) startPhase(key, kind, title string) []any {
	if projection.phases[key] != "" {
		return nil
	}
	if projection.phases == nil {
		projection.phases = make(map[string]string)
	}
	events := projection.endReasoning()
	if projection.thinking {
		projection.thinking, projection.thinkingTitle = false, ""
		events = append(events, map[string]any{"type": "status.changed", "status": "working"})
	}
	id := projection.nextPhaseID()
	projection.phases[key] = id
	return append(events, map[string]any{"type": "activity.started", "activity_id": id, "kind": kind, "title": title})
}

func (projection *eventProjection) finishPhase(key, outcome string) []any {
	id := projection.phases[key]
	if id == "" {
		return nil
	}
	delete(projection.phases, key)
	return []any{map[string]any{"type": "activity.finished", "activity_id": id, "outcome": outcome}}
}

func (projection *eventProjection) endResponding(outcome string) []any {
	projection.respondingDeadline = time.Time{}
	return projection.finishPhase("responding", outcome)
}

func (projection *eventProjection) endResponse(outcome string) []any {
	return append(projection.endResponding(outcome), projection.finishPhase("awaiting_model", outcome)...)
}

func (projection *eventProjection) noteResponding() []any {
	events := projection.finishPhase("awaiting_model", "succeeded")
	if projection.phases["responding"] == "" && projection.respondingDeadline.IsZero() {
		delay := projection.respondingDelay
		if delay == 0 {
			delay = respondingDelay
		}
		projection.respondingDeadline = time.Now().Add(delay)
	}
	return events
}

func (projection *eventProjection) nextDeadline() time.Time {
	next := projection.nextReasoningDeadline()
	if !projection.respondingDeadline.IsZero() && (next.IsZero() || projection.respondingDeadline.Before(next)) {
		return projection.respondingDeadline
	}
	return next
}

func (projection *eventProjection) flushUntil(now time.Time) []any {
	events := projection.flushReasoningUntil(now)
	if !projection.respondingDeadline.IsZero() && !now.Before(projection.respondingDeadline) {
		projection.respondingDeadline = time.Time{}
		events = append(events, projection.startPhase("responding", "response", "responding")...)
	}
	return events
}

func (projection *eventProjection) finishPhases(runOutcome string) []any {
	events := projection.endResponse(runOutcome)
	events = append(events, projection.finishPhase("context_compaction", runOutcome)...)
	// A review without a verdict was interrupted even when the Run completed.
	for _, key := range slices.Sorted(maps.Keys(projection.phases)) {
		events = append(events, projection.finishPhase(key, "canceled")...)
	}
	return events
}
