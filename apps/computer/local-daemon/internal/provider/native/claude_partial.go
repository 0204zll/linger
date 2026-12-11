package native

import (
	"bytes"
	"fmt"
	"strings"
	"time"
)

// The partial envelope deliberately decodes only public block metadata and visible text.
type claudePartialEvent struct {
	Type         string
	Index        int
	Message      struct{ ID string }
	ContentBlock struct{ Type, ID, Name string } `json:"content_block"`
	Delta        struct{ Type, Text string }
}

type claudePartialMessage struct {
	id         string
	generation int
	blocks     map[int]Event
	textBlocks map[int]bool
}

func (t *claudeTurn) mainFrame(frame claudeFrame) bool {
	return !frame.IsReplay && frame.ParentToolUseID == "" &&
		(frame.UserMessageUUID == "" || frame.UserMessageUUID == t.proc.conv.current())
}

func (t *claudeTurn) resetPartial(outcome string) {
	for _, event := range t.partial.blocks {
		event.Kind, event.Status = EventToolCallAbandoned, outcome
		t.emit(event)
	}
	t.partial = claudePartialMessage{generation: t.partial.generation + 1}
}

func (p *claudePartialMessage) takeTool(message claudeMessage, index int) string {
	block := message.Content[index]
	for i, event := range p.blocks {
		if event.InvocationID != "" && event.InvocationID == block.ID {
			delete(p.blocks, i)
			return event.CompositionKey
		}
	}
	// Claude can deliver a single authoritative block from a larger message.
	// Its index in that frame is zero, even when its streamed index was not.
	if len(message.Content) == 1 {
		index = -1
		for i, event := range p.blocks {
			if event.InvocationID == "" && event.ToolName == block.Name {
				if index != -1 {
					return ""
				}
				index = i
			}
		}
	}
	if event, ok := p.blocks[index]; ok && event.InvocationID == "" && event.ToolName == block.Name {
		delete(p.blocks, index)
		return event.CompositionKey
	}
	return ""
}

func (t *claudeTurn) onPartial(event *claudePartialEvent, observed time.Time) {
	if event == nil {
		return
	}
	p := &t.partial
	switch event.Type {
	case "message_start":
		if p.id == "" || p.id != event.Message.ID {
			t.resetPartial("canceled")
			p.id = event.Message.ID
		}
	case "message_stop":
		t.resetPartial("canceled")
	case "error":
		t.resetPartial("failed")
	case "content_block_start":
		block := event.ContentBlock
		switch block.Type {
		case "tool_use", "server_tool_use":
			if p.blocks == nil {
				p.blocks = make(map[int]Event)
			}
			e := Event{Kind: EventToolCallStart, CompositionKey: fmt.Sprintf("%d:%d", p.generation, event.Index),
				ToolName: block.Name, InvocationID: block.ID, ActivityKind: activityForNamedTool(block.Name, claudeActivityKinds), ObservedAt: observed}
			p.blocks[event.Index] = e
			t.emit(e)
		case "thinking":
			t.emit(Event{Kind: EventReasoning, ObservedAt: observed})
		case "text":
			if p.textBlocks == nil {
				p.textBlocks = make(map[int]bool)
			}
			p.textBlocks[event.Index] = true
		}
	case "content_block_delta":
		if event.Delta.Type == "text_delta" && p.textBlocks[event.Index] && strings.TrimSpace(event.Delta.Text) != "" {
			delete(p.textBlocks, event.Index)
			t.emit(Event{Kind: EventResponding, ObservedAt: observed})
		}
	case "content_block_stop":
		delete(p.textBlocks, event.Index)
	}
}

func (t *claudeTurn) onSystemFrame(frame claudeFrame, observed time.Time) {
	if frame.IsReplay || frame.UserMessageUUID != "" && frame.UserMessageUUID != t.proc.conv.current() {
		return
	}
	if frame.Subtype == "task_progress" {
		parent := frame.ParentToolUseID
		if parent == "" {
			parent = frame.ToolUseID
		}
		t.delegationProgress(parent, observed)
		return
	}
	if frame.ParentToolUseID != "" {
		return
	}
	if frame.SessionID != "" {
		t.observedSession = frame.SessionID
	}
	switch frame.Subtype {
	case "init":
		t.initSeen = true
		if start, ok := t.proc.conv.beginAtInit(); ok {
			t.reportTurnStarted(start, frame, observed)
		}
	case "api_retry":
		apiErr, _ := decodeAPIErrorData(frame.Error)
		if apiErr.Code == "" {
			apiErr.Code = structuredDiagnosticCode(frame.Error)
		}
		if apiErr.Code == "" {
			apiErr.Code = structuredDiagnosticCode(frame.ErrorCode)
		}
		switch {
		case frame.ErrorStatus != nil:
			apiErr.StatusCode = frame.ErrorStatus
		case frame.StatusCode != nil:
			apiErr.StatusCode = frame.StatusCode
		case frame.APIErrorStatus != 0:
			apiErr.StatusCode = intPointer(int(frame.APIErrorStatus))
		}
		t.resetPartial("canceled")
		t.emit(Event{Kind: EventRetry, Diagnostics: retryDiagnostics(apiErr), ObservedAt: observed})
	case "status":
		if bytes.Equal(frame.Status, []byte(`"compacting"`)) {
			if !t.compacting {
				t.compacting, t.countedOnClear = true, false
				t.emit(Event{Kind: EventCompaction, ObservedAt: observed})
			}
		} else if t.compacting && len(frame.Status) != 0 {
			t.compacting, t.countedOnClear = false, true
			t.compactions++
			t.emit(Event{Kind: EventCompaction, Status: "succeeded", ObservedAt: observed})
		}
	case "compact_boundary":
		if !t.countedOnClear {
			t.compactions++
		}
		t.countedOnClear = false
		if t.compacting {
			t.compacting = false
			t.emit(Event{Kind: EventCompaction, Status: "succeeded", ObservedAt: observed})
		}
		if frame.CompactMetadata != nil {
			t.preTokens = frame.CompactMetadata.PreTokens
		}
	}
}

func (t *claudeTurn) delegationProgress(id string, observed time.Time) {
	last, active := t.delegations[id]
	if !active || !last.IsZero() && observed.Sub(last) < 5*time.Second {
		return
	}
	t.delegations[id] = observed
	t.emit(Event{Kind: EventToolProgress, InvocationID: id, ObservedAt: observed, Body: "Running delegated task"})
}
