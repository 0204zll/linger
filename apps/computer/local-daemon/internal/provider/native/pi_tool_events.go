package native

import (
	"fmt"
	"slices"
	"time"
)

type piComposition struct {
	key, name string
	index     *int
	ids       []string
}

func (t *piTurn) updateComposition(update *piAssistantUpdate, observed time.Time) {
	id, name := update.ID, update.ToolName
	index := update.ContentIndex
	block := update.ToolCall
	if index != nil && *index >= 0 && *index < len(update.Partial.Content) && block.ID == "" && block.Name == "" {
		block = update.Partial.Content[*index]
	}
	if block.ID != "" {
		id = block.ID
	}
	if block.Name != "" {
		name = block.Name
	}
	t.mu.Lock()
	i := slices.IndexFunc(t.compositions, func(slot piComposition) bool {
		return index != nil && slot.index != nil && *index == *slot.index || slices.Contains(slot.ids, id)
	})
	if i < 0 && update.Type != "toolcall_start" && (id != "" || name != "") {
		for j, slot := range t.compositions {
			if slot.index != nil || len(slot.ids) != 0 || (slot.name != "" && name != "" && slot.name != name) {
				continue
			}
			if i >= 0 {
				t.mu.Unlock()
				return
			}
			i = j
		}
	}
	if i < 0 {
		if update.Type != "toolcall_start" {
			t.mu.Unlock()
			return
		}
		key := fmt.Sprintf("%d:id:%s", t.messageGen, id)
		if index != nil {
			key = fmt.Sprintf("%d:index:%d", t.messageGen, *index)
		}
		if index == nil && id == "" {
			// Unindexed anonymous starts remain distinct from indexed block zero.
			t.anonymousComposition++
			key = fmt.Sprintf("%d:anonymous:%d", t.messageGen, t.anonymousComposition)
		}
		i = len(t.compositions)
		t.compositions = append(t.compositions, piComposition{key: key, index: index})
	} else {
		slot := &t.compositions[i]
		if slot.index == nil {
			slot.index = index
		}
		if (name == "" || name == slot.name) && (id == "" || slices.Contains(slot.ids, id)) {
			t.mu.Unlock()
			return
		}
	}
	slot := &t.compositions[i]
	if id != "" && !slices.Contains(slot.ids, id) {
		slot.ids = append(slot.ids, id)
	}
	if name != "" {
		slot.name = name
	}
	event := Event{Kind: EventToolCallStart, CompositionKey: slot.key, ToolName: slot.name, ActivityKind: activityForNamedTool(slot.name, piToolActivities), ObservedAt: observed}
	if len(slot.ids) > 0 {
		event.InvocationID = piInvocationID(slot.ids[len(slot.ids)-1])
	}
	t.mu.Unlock()
	t.emit(event)
}

func (t *piTurn) takeComposition(id string) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	for i, slot := range t.compositions {
		if slices.Contains(slot.ids, id) {
			t.compositions = slices.Delete(t.compositions, i, i+1)
			return slot.key
		}
	}
	return ""
}

// Final message content identifies exactly which streamed calls can still execute.
func (t *piTurn) reconcileCompositions(blocks []piToolBlock, observed time.Time) {
	for i, block := range blocks {
		if block.Type == "toolCall" {
			t.updateComposition(&piAssistantUpdate{ContentIndex: &i, ToolCall: block}, observed)
		}
	}
	t.mu.Lock()
	var abandoned []piComposition
	t.compositions = slices.DeleteFunc(t.compositions, func(slot piComposition) bool {
		for i, block := range blocks {
			if block.Type == "toolCall" && (slices.Contains(slot.ids, block.ID) || slot.index != nil && *slot.index == i) {
				return false
			}
		}
		abandoned = append(abandoned, slot)
		return true
	})
	t.mu.Unlock()
	for _, slot := range abandoned {
		t.emit(Event{Kind: EventToolCallAbandoned, CompositionKey: slot.key, Status: "canceled"})
	}
}

func (t *piTurn) abandonCompositions(outcome string) {
	t.mu.Lock()
	slots := t.compositions
	t.compositions = nil
	t.mu.Unlock()
	for _, slot := range slots {
		t.emit(Event{Kind: EventToolCallAbandoned, CompositionKey: slot.key, Status: outcome})
	}
}

func (t *piTurn) toolProgress(id string, observed time.Time) {
	t.mu.Lock()
	execution, open := t.openExecutions[id]
	if !open || (!execution.lastProgress.IsZero() && observed.Sub(execution.lastProgress) < 5*time.Second) {
		t.mu.Unlock()
		return
	}
	detail := "Running tool"
	switch activityForNamedTool(execution.name, piToolActivities) {
	case ActivityNone:
		t.mu.Unlock()
		return
	case ActivityCommand:
		detail = "Receiving output"
	case ActivityFileChange:
		detail = "Applying patch"
	}
	execution.lastProgress = observed
	t.openExecutions[id] = execution
	t.mu.Unlock()
	t.emit(Event{Kind: EventToolProgress, InvocationID: piInvocationID(id), Body: detail, ObservedAt: observed})
}
