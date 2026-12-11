package provider

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

// The zero key is the current unindexed reasoning block. Keyed parts remain
// resolved until their item completes, even across a tool or timer handoff.
type reasoningKey struct {
	item  string
	index int
}

type reasoningPart struct {
	text     strings.Builder
	deadline time.Time
	resolved bool
}

func (projection *eventProjection) reasoningPart(key reasoningKey) *reasoningPart {
	if projection.parts == nil {
		projection.parts = make(map[reasoningKey]*reasoningPart)
	}
	if projection.parts[key] == nil {
		projection.parts[key] = new(reasoningPart)
	}
	return projection.parts[key]
}

func (projection *eventProjection) thinkingStatus(safe string) []any {
	if projection.thinking && (safe == "" || safe == projection.thinkingTitle) {
		return nil
	}
	projection.thinking, projection.thinkingTitle = true, safe
	status := map[string]any{"type": "status.changed", "status": "thinking"}
	if safe != "" {
		status["title"] = safe
	}
	return []any{status}
}

func (projection *eventProjection) resolvePart(part *reasoningPart, complete bool) []any {
	if part.resolved {
		return nil
	}
	title, ok := native.ReasoningTitle(part.text.String(), complete)
	if !ok {
		return nil
	}
	part.text.Reset()
	part.deadline = time.Time{}
	safe := thinkingTitle(title)
	if safe == "" {
		return nil
	}
	part.resolved = true
	return projection.thinkingStatus(safe)
}

func (projection *eventProjection) projectReasoning(message native.Event) []any {
	if message.ID != "" && message.Complete {
		for i, text := range message.Summary {
			part := projection.reasoningPart(reasoningKey{message.ID, i})
			if !part.resolved && strings.TrimSpace(text) != "" {
				part.text.Reset()
				part.text.WriteString(text)
			}
		}
		var events []any
		for _, key := range projection.orderedReasoningParts() {
			if key.item == message.ID {
				events = append(events, projection.resolvePart(projection.parts[key], true)...)
				delete(projection.parts, key)
			}
		}
		return events
	}
	key := reasoningKey{}
	if message.SummaryIndex != nil {
		key = reasoningKey{message.ID, *message.SummaryIndex}
	}
	if message.Title != "" {
		delete(projection.parts, key)
		return projection.thinkingStatus(thinkingTitle(message.Title))
	}
	if message.Body != "" || message.Complete {
		part := projection.reasoningPart(key)
		if message.Complete {
			defer delete(projection.parts, key)
		}
		if !part.resolved {
			if part.text.Len() > 0 || strings.TrimSpace(message.Body) != "" {
				part.text.WriteString(message.Body)
				if part.deadline.IsZero() {
					part.deadline = time.Now().Add(reasoningFlushDelay)
				}
			}
			if events := projection.resolvePart(part, message.Complete); len(events) > 0 {
				return events
			}
		}
	}
	if message.Complete {
		return nil
	}
	return projection.thinkingStatus("")
}

func (projection *eventProjection) orderedReasoningParts() []reasoningKey {
	keys := make([]reasoningKey, 0, len(projection.parts))
	for key := range projection.parts {
		keys = append(keys, key)
	}
	slices.SortFunc(keys, func(a, b reasoningKey) int {
		if n := projection.parts[a].deadline.Compare(projection.parts[b].deadline); n != 0 {
			return n
		}
		if n := cmp.Compare(a.item, b.item); n != 0 {
			return n
		}
		return cmp.Compare(a.index, b.index)
	})
	return keys
}

func (projection *eventProjection) nextReasoningDeadline() time.Time {
	var next time.Time
	for _, part := range projection.parts {
		if !part.deadline.IsZero() && (next.IsZero() || part.deadline.Before(next)) {
			next = part.deadline
		}
	}
	return next
}

// A zero cutoff drains all pending titles at a phase boundary.
func (projection *eventProjection) flushReasoningUntil(cutoff time.Time) []any {
	var events []any
	for _, key := range projection.orderedReasoningParts() {
		part := projection.parts[key]
		if !part.deadline.IsZero() && (cutoff.IsZero() || !part.deadline.After(cutoff)) {
			events = append(events, projection.resolvePart(part, true)...)
		}
	}
	return events
}

func (projection *eventProjection) endReasoning() []any {
	events := projection.flushReasoningUntil(time.Time{})
	delete(projection.parts, reasoningKey{})
	return events
}
