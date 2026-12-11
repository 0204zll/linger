package transport

import (
	"encoding/json"
	"errors"
	"fmt"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

// BoundToolOutput bounds tool display data using the largest assignable sequence.
// It preserves the identity and sequence of both live and retained events.
func BoundToolOutput(event protocol.Event) (protocol.Event, error) {
	if event.Type != protocol.EventOperationEvent {
		return event, nil
	}
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(event.Payload, &payload); err != nil {
		return event, err
	}
	var kind string
	_ = json.Unmarshal(payload["type"], &kind)
	var field string
	switch kind {
	case "tool.called":
		field = "input"
	case "tool.returned":
		field = "output"
	default:
		return event, nil
	}
	size, err := toolFrameSize(event)
	if err != nil || size <= MaxFrameBytes {
		return event, err
	}

	raw := payload[field]
	if field == "output" && len(raw) > 0 && raw[0] == '"' {
		var output string
		if err := json.Unmarshal(raw, &output); err != nil {
			return event, err
		}
		payload[field] = json.RawMessage(`""`)
		event.Payload, err = json.Marshal(payload)
		if err != nil {
			return event, err
		}
		emptySize, err := toolFrameSize(event)
		if err != nil {
			return event, err
		}
		payload[field], err = clippedToolOutput(output, emptySize)
		if err != nil {
			return event, err
		}
	} else {
		// Both schema fields accept JSON objects. Even key names can disclose
		// provider arguments, so the replacement carries only their encoded size.
		payload[field] = json.RawMessage(fmt.Sprintf(`{"truncated":true,"original_bytes":%d}`, len(raw)))
	}
	event.Payload, err = json.Marshal(payload)
	if err != nil {
		return event, err
	}
	size, err = toolFrameSize(event)
	if err == nil && size > MaxFrameBytes {
		err = errors.New("tool event metadata exceeds Runner Gateway frame limit")
	}
	return event, err
}

func toolFrameSize(event protocol.Event) (int, error) {
	event.Sequence = ^uint64(0)
	wire, err := replyFrame(event)
	if err != nil {
		return 0, err
	}
	frame, err := json.Marshal(wire)
	return len(frame), err
}

func clippedToolOutput(output string, emptySize int) (json.RawMessage, error) {
	marker := fmt.Sprintf("\n[Tool output truncated for display: original UTF-8 size %d bytes; Runner Gateway frame limit 4 MiB.]", len(output))
	encodedMarker, _ := json.Marshal(marker)
	// Each encoded string has two quotes; the final output has only one pair.
	prefixBudget := MaxFrameBytes - emptySize - len(encodedMarker) + 4
	if prefixBudget < 2 {
		return nil, errors.New("tool result metadata exceeds Runner Gateway frame limit")
	}
	prefixEnd := func(index int) int {
		for index > 0 && index < len(output) && !utf8.RuneStart(output[index]) {
			index--
		}
		return index
	}
	low, high := 0, min(len(output), prefixBudget)
	for low < high {
		mid := low + (high-low+1)/2
		encoded, _ := json.Marshal(output[:prefixEnd(mid)])
		if len(encoded) <= prefixBudget {
			low = mid
		} else {
			high = mid - 1
		}
	}
	return json.Marshal(output[:prefixEnd(low)] + marker)
}
