package native

import (
	"bytes"
	"encoding/json"
	"strings"
)

// ClaudeStreamUsage captures the token counts emitted on Claude CLI JSON /
// stream-json result frames.
type ClaudeStreamUsage struct {
	InputTokens              int64 `json:"input_tokens"`
	CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
	CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
	OutputTokens             int64 `json:"output_tokens"`
	ReasoningTokens          int64 `json:"reasoning_tokens"`
	ThinkingTokens           int64 `json:"thinking_tokens"`
	OutputTokensDetails      *struct {
		ThinkingTokens int64 `json:"thinking_tokens"`
	} `json:"output_tokens_details"`
}

// ClaudeStreamResult is the final result frame emitted by headless `claude -p`
// in `--output-format json` and `--output-format stream-json`.
type ClaudeStreamResult struct {
	IsError          bool                       `json:"is_error"`
	TerminalReason   string                     `json:"terminal_reason"`
	APIErrorStatus   float64                    `json:"api_error_status"`
	Result           string                     `json:"result"`
	StructuredOutput json.RawMessage            `json:"structured_output"`
	Usage            *ClaudeStreamUsage         `json:"usage"`
	ModelUsage       map[string]json.RawMessage `json:"modelUsage"`
}

// SingleModel returns the model name when ModelUsage names exactly one model.
func (r ClaudeStreamResult) SingleModel() string {
	if len(r.ModelUsage) != 1 {
		return ""
	}
	for model := range r.ModelUsage {
		return model
	}
	return ""
}

// UsageTotals normalizes Claude's split input token buckets into total input,
// cache read, cache write, output, and reasoning counts.
func (r ClaudeStreamResult) UsageTotals() (input, cachedInput, cacheWrite, output, reasoning int64, ok bool) {
	if r.Usage == nil {
		return 0, 0, 0, 0, 0, false
	}
	u := r.Usage
	baseInput := max(u.InputTokens, 0)
	cachedInput = max(u.CacheReadInputTokens, 0)
	cacheWrite = max(u.CacheCreationInputTokens, 0)
	output = max(u.OutputTokens, 0)
	var detailThinking int64
	if u.OutputTokensDetails != nil {
		detailThinking = max(u.OutputTokensDetails.ThinkingTokens, 0)
	}
	input = baseInput + cachedInput + cacheWrite
	reasoning = min(max(u.ReasoningTokens, u.ThinkingTokens, detailThinking, 0), output)
	return input, cachedInput, cacheWrite, output, reasoning, true
}

type claudeStreamBlockState struct {
	blockType   string
	toolName    string
	jsonStarted bool
	nonJSONText bool
}

// ClaudeStreamParser decodes headless `claude -p --output-format stream-json
// --verbose --include-partial-messages` NDJSON frames into incremental text
// deltas and the final ClaudeStreamResult.
type ClaudeStreamParser struct {
	structured             bool
	blocks                 map[int]*claudeStreamBlockState
	sawStructuredToolDelta bool
}

// NewClaudeStreamParser constructs a parser for one Claude stream-json turn.
func NewClaudeStreamParser(structured bool) *ClaudeStreamParser {
	return &ClaudeStreamParser{
		structured: structured,
		blocks:     map[int]*claudeStreamBlockState{},
	}
}

// ObserveLine parses one NDJSON line and returns either an incremental reply
// text delta or the final result frame.
func (p *ClaudeStreamParser) ObserveLine(line []byte) (string, *ClaudeStreamResult) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 {
		return "", nil
	}
	var envelope struct {
		Type            string          `json:"type"`
		ParentToolUseID string          `json:"parent_tool_use_id"`
		Event           json.RawMessage `json:"event"`
	}
	if json.Unmarshal(trimmed, &envelope) != nil {
		return "", nil
	}
	switch envelope.Type {
	case "result":
		var res ClaudeStreamResult
		if json.Unmarshal(trimmed, &res) == nil {
			return "", &res
		}
		return "", nil
	case "stream_event":
		if envelope.ParentToolUseID != "" || len(envelope.Event) == 0 {
			return "", nil
		}
		return p.observeStreamEvent(envelope.Event), nil
	default:
		return "", nil
	}
}

func (p *ClaudeStreamParser) observeStreamEvent(raw json.RawMessage) string {
	var event struct {
		Type         string `json:"type"`
		Index        int    `json:"index"`
		ContentBlock *struct {
			Type string `json:"type"`
			Name string `json:"name"`
		} `json:"content_block"`
		Delta *struct {
			Type        string `json:"type"`
			Text        string `json:"text"`
			PartialJSON string `json:"partial_json"`
		} `json:"delta"`
	}
	if json.Unmarshal(raw, &event) != nil {
		return ""
	}
	switch event.Type {
	case "content_block_start":
		if event.ContentBlock != nil {
			p.blocks[event.Index] = &claudeStreamBlockState{
				blockType: event.ContentBlock.Type,
				toolName:  event.ContentBlock.Name,
			}
		}
		return ""
	case "content_block_stop":
		delete(p.blocks, event.Index)
		return ""
	case "content_block_delta":
		if event.Delta == nil {
			return ""
		}
		block := p.blocks[event.Index]
		if p.structured {
			switch event.Delta.Type {
			case "input_json_delta":
				if event.Delta.PartialJSON == "" {
					return ""
				}
				if block != nil && block.blockType == "tool_use" && block.toolName != "" && block.toolName != "StructuredOutput" {
					return ""
				}
				p.sawStructuredToolDelta = true
				return event.Delta.PartialJSON
			case "text_delta":
				if event.Delta.Text == "" || p.sawStructuredToolDelta {
					return ""
				}
				if block == nil {
					block = &claudeStreamBlockState{blockType: "text"}
					p.blocks[event.Index] = block
				}
				if block.nonJSONText {
					return ""
				}
				if block.jsonStarted {
					return event.Delta.Text
				}
				trimmed := strings.TrimLeft(event.Delta.Text, " \t\r\n")
				if trimmed == "" {
					return ""
				}
				if trimmed[0] == '{' {
					block.jsonStarted = true
					return trimmed
				}
				block.nonJSONText = true
				return ""
			default:
				return ""
			}
		}
		if event.Delta.Type == "text_delta" {
			return event.Delta.Text
		}
		return ""
	default:
		return ""
	}
}
