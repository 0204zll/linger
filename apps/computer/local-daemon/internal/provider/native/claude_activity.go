package native

import (
	"encoding/json"
	"strings"
)

// claudeTodoTool is the built-in tool whose calls carry the model's plan.
const claudeTodoTool = "TodoWrite"

// claudeActivityKinds classifies Claude's built-in tools by exact name. MCP
// tools and unknown names go through activityForNamedTool's own rules.
var claudeActivityKinds = map[string]string{
	"Read":         ActivityRead,
	"Write":        ActivityFileChange,
	"Edit":         ActivityFileChange,
	"MultiEdit":    ActivityFileChange,
	"NotebookEdit": ActivityFileChange,
	"Grep":         ActivitySearch,
	"Glob":         ActivitySearch,
	"WebSearch":    ActivitySearch,
	"web_search":   ActivitySearch,
	"WebFetch":     ActivityBrowse,
	"web_fetch":    ActivityBrowse,
	"Bash":         ActivityCommand,
	"Agent":        ActivityDelegation,
	"Task":         ActivityDelegation,
	"ToolSearch":   ActivityNone,
	claudeTodoTool: ActivityNone,
}

// claudeActivityTitle is the description the model wrote for a Bash command
// or a subagent, which already says what the call is for.
func claudeActivityTitle(name string, input map[string]any) string {
	if name != "Bash" && name != "Agent" && name != "Task" {
		return ""
	}
	description, _ := input["description"].(string)
	return strings.TrimSpace(description)
}

// claudeServerToolResultIsError reports whether a server-side tool result
// payload encodes an error object (such as web_search_tool_result_error).
func claudeServerToolResultIsError(raw json.RawMessage) bool {
	var body struct {
		Type string `json:"type"`
	}
	return json.Unmarshal(raw, &body) == nil && strings.HasSuffix(body.Type, "_error")
}

// claudeTodoSteps turns a TodoWrite input into plan steps. ok is false when
// input.todos is not an array; todos without content are skipped.
func claudeTodoSteps(input map[string]any) (steps []any, ok bool) {
	todos, ok := input["todos"].([]any)
	if !ok {
		return nil, false
	}
	steps = []any{}
	for _, raw := range todos {
		todo, _ := raw.(map[string]any)
		content, _ := todo["content"].(string)
		if content == "" {
			continue
		}
		status, _ := todo["status"].(string)
		if status != "in_progress" && status != "completed" {
			status = "pending"
		}
		steps = append(steps, map[string]any{"content": content, "status": status})
	}
	return steps, true
}
