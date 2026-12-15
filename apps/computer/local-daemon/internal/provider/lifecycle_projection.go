package provider

import (
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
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
	events := projection.endResponding(outcome)
	events = append(events, projection.finishPrefilling(outcome)...)
	return append(events, projection.finishPhase("awaiting_model", outcome)...)
}

func (projection *eventProjection) finishPrefilling(outcome string) []any {
	projection.prefillLastEmitAt = time.Time{}
	projection.prefillLastPercent = 0
	projection.prefillLastDone = 0
	projection.prefillHasLast = false
	return projection.finishPhase("prefilling_context", outcome)
}

// maxActivityProgressCounter matches the Runner Gateway schema safe-integer ceiling.
const maxActivityProgressCounter int64 = 9007199254740991

func prefillActivityProgress(p *native.PrefillProgress) (map[string]any, int, int64, bool) {
	if p == nil || p.Total <= 0 || p.Total > maxActivityProgressCounter || p.Done < 0 || p.Done > maxActivityProgressCounter {
		return nil, 0, 0, false
	}
	done := min(p.Done, p.Total)
	var pct int
	if p.Percent != nil {
		pct = min(99, max(0, *p.Percent))
	} else {
		pct = int(min(99, max(0, (done*100)/p.Total)))
	}
	payload := map[string]any{
		"done":    done,
		"total":   p.Total,
		"percent": pct,
	}
	if p.Cached > 0 && p.Cached <= maxActivityProgressCounter {
		payload["cached"] = p.Cached
	}
	return payload, pct, done, true
}

func (projection *eventProjection) projectPrefillProgress(message native.Event) []any {
	progress := message.PrefillProgress
	if progress == nil {
		return nil
	}
	switch progress.Stage {
	case "queued":
		events := projection.endResponding("succeeded")
		events = append(events, projection.finishPrefilling("succeeded")...)
		return append(events, projection.startPhase("awaiting_model", "response", "awaiting_model")...)
	case "prefilling":
		observedAt := message.ObservedAt
		if observedAt.IsZero() {
			observedAt = time.Now()
		}
		payload, pct, done, hasTotals := prefillActivityProgress(progress)
		if id := projection.phases["prefilling_context"]; id != "" {
			if !hasTotals {
				return nil
			}
			if projection.prefillHasLast && pct < projection.prefillLastPercent {
				pct = projection.prefillLastPercent
				payload["percent"] = pct
			}
			pctDelta := pct - projection.prefillLastPercent
			changed := !projection.prefillHasLast || pct != projection.prefillLastPercent || done != projection.prefillLastDone
			if projection.prefillHasLast && pctDelta < prefillUpdateMinPercentDelta &&
				(observedAt.Sub(projection.prefillLastEmitAt) < prefillUpdateMinInterval || !changed) {
				return nil
			}
			projection.prefillLastEmitAt = observedAt
			projection.prefillLastPercent = pct
			projection.prefillLastDone = done
			projection.prefillHasLast = true
			return []any{map[string]any{
				"type":        "activity.updated",
				"activity_id": id,
				"detail":      "Working",
				"progress":    payload,
			}}
		}
		events := projection.endResponding("succeeded")
		events = append(events, projection.finishPhase("awaiting_model", "succeeded")...)
		started := projection.startPhase("prefilling_context", "response", "prefilling_context")
		if hasTotals && len(started) > 0 {
			if last, ok := started[len(started)-1].(map[string]any); ok && last["type"] == "activity.started" {
				last["progress"] = payload
			}
			projection.prefillLastEmitAt = observedAt
			projection.prefillLastPercent = pct
			projection.prefillLastDone = done
			projection.prefillHasLast = true
		}
		return append(events, started...)
	default:
		return nil
	}
}

func (projection *eventProjection) noteResponding() []any {
	wasPrefilling := projection.phases["prefilling_context"] != ""
	events := projection.finishPrefilling("succeeded")
	events = append(events, projection.finishPhase("awaiting_model", "succeeded")...)
	if projection.phases["responding"] == "" {
		if wasPrefilling {
			projection.respondingDeadline = time.Time{}
			events = append(events, projection.startPhase("responding", "response", "responding")...)
		} else if projection.respondingDeadline.IsZero() {
			delay := projection.respondingDelay
			if delay == 0 {
				delay = respondingDelay
			}
			projection.respondingDeadline = time.Now().Add(delay)
		}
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
