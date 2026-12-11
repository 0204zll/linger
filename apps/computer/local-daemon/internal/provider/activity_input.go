package provider

import (
	"encoding/json"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// Publish only fields used by the product's tool summaries, not message bodies,
// environment maps, credentials, file contents, or full patches. Computer
// tools publish their target and keys but never the text or value arguments
// they type or set, element tokens, or window ids. A script is published as
// written, clipped, so text it types literally is shown, as a command line's
// is. The Room status line's title, steps, and actions come first, so the size limit
// never drops them.
func activityInput(input map[string]any, status activityStatus) []map[string]any {
	if arguments, ok := input["arguments"].(map[string]any); ok {
		input = arguments
	} else if arguments, ok := input["arguments"].(string); ok {
		var decoded map[string]any
		if json.Unmarshal([]byte(arguments), &decoded) == nil {
			input = decoded
		}
	}
	safe := redact.InputMap(input)
	if changes, ok := safe["changes"].([]any); ok && safe["paths"] == nil {
		paths := []string{}
		for _, change := range changes {
			if entry, ok := change.(map[string]any); ok {
				if path, ok := entry["path"].(string); ok {
					paths = append(paths, path)
				}
			}
		}
		if len(paths) > 0 {
			safe["paths"] = paths
		}
	}
	encoded := []byte{'{'}
	runes := 2 // The opening and closing braces.
	add := func(key string, value any) {
		field, err := json.Marshal(map[string]any{key: value})
		if err != nil {
			return
		}
		field = field[1 : len(field)-1]
		size := utf8.RuneCount(field)
		if len(encoded) > 1 {
			size++
		}
		// Keep valid JSON within the presentation contract's 4,000-character block.
		if runes+size > 4000 {
			return
		}
		if len(encoded) > 1 {
			encoded = append(encoded, ',')
		}
		encoded = append(encoded, field...)
		runes += size
	}
	if status.title != "" {
		add("status_title", clip(redact.Text(status.title), 200))
	}
	if len(status.steps) > 0 {
		steps := make([]string, 0, len(status.steps))
		for _, step := range status.steps[max(0, len(status.steps)-maxStatusSteps):] {
			steps = append(steps, clip(redact.Text(step), 80))
		}
		add("status_steps", steps)
	}
	if len(status.actions) > 0 {
		actions := make([]statusAction, 0, len(status.actions))
		for _, action := range status.actions[max(0, len(status.actions)-maxStatusSteps):] {
			action.Target = clip(redact.Text(action.Target), 48)
			actions = append(actions, action)
		}
		add("status_actions", actions)
	}
	for _, key := range []string{"cmd", "command", "file_path", "notebook_path", "path", "filename", "paths", "pattern", "query", "q", "url", "target", "recipient", "threadId", "thread_id", "room_id", "task_name", "agent_id", "duration_ms", "yield_time_ms", "plan", "steps", "bundle_id", "urls", "name", "role", "direction", "key", "keys", "actions", "script"} {
		value, ok := safe[key]
		if !ok {
			continue
		}
		switch typed := value.(type) {
		case string:
			if utf8.RuneCountInString(typed) > 500 {
				value = string([]rune(typed)[:500]) + "…"
			}
		case float64, int, int64, json.Number:
		case []any:
			if key == "cmd" || key == "command" {
				words := make([]string, 0, len(typed))
				for _, entry := range typed {
					if part, ok := entry.(string); ok {
						words = append(words, part)
					}
				}
				joined := commandWordsText(words)
				if joined == "" {
					continue
				}
				if utf8.RuneCountInString(joined) > 500 {
					joined = string([]rune(joined)[:500]) + "…"
				}
				value = joined
				break
			}
			// Keep public plan steps, file paths, and batch steps' tool names,
			// without arbitrary nested data such as typed text.
			values := make([]any, 0, len(typed))
			for _, entry := range typed {
				if key == "actions" {
					if fields, ok := entry.(map[string]any); ok {
						if tool, ok := fields["tool"].(string); ok {
							values = append(values, tool)
						}
					}
				} else if key == "plan" || key == "steps" {
					step := map[string]any{}
					if fields, ok := entry.(map[string]any); ok {
						for _, name := range []string{"step", "status"} {
							if text, ok := fields[name].(string); ok {
								step[name] = text
							}
						}
					}
					values = append(values, step)
				} else if path, ok := entry.(string); ok {
					values = append(values, path)
				}
			}
			value = values
		case []string:
			if key == "cmd" || key == "command" {
				joined := commandWordsText(typed)
				if joined == "" {
					continue
				}
				if utf8.RuneCountInString(joined) > 500 {
					joined = string([]rune(joined)[:500]) + "…"
				}
				value = joined
			}
		default:
			continue
		}
		add(key, value)
	}
	if len(encoded) == 1 {
		return nil
	}
	encoded = append(encoded, '}')
	return []map[string]any{{"label": "Input", "format": "json", "content": string(encoded)}}
}
