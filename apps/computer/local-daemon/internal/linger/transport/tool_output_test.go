package transport

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestBoundToolOutput(t *testing.T) {
	for _, tc := range []struct {
		name      string
		output    string
		truncated bool
	}{
		{"incident output remains intact", strings.Repeat("x", 311_431), false},
		{"large escaped output remains intact", strings.Repeat("€✓🙂\"\\\n<", 100_000), false},
		{"envelope counts toward limit", strings.Repeat("x", MaxFrameBytes), true},
		{"UTF-8 and JSON escaping count toward limit", strings.Repeat("€✓🙂\"\\\n<", 500_000), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			original := toolOutputEvent(t, tc.output)
			originalPayload := bytes.Clone(original.Payload)
			bounded, err := BoundToolOutput(original)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(original.Payload, originalPayload) {
				t.Fatal("mutated caller-owned event")
			}
			var payload struct {
				Output string `json:"output"`
			}
			if err := json.Unmarshal(bounded.Payload, &payload); err != nil {
				t.Fatal(err)
			}
			if !tc.truncated {
				if !bytes.Equal(bounded.Payload, originalPayload) || payload.Output != tc.output {
					t.Fatal("changed output that fits the frame budget")
				}
			} else {
				prefix, marker, found := strings.Cut(payload.Output, "\n[Tool output truncated")
				if !found || !strings.HasPrefix(tc.output, prefix) || len(prefix) == 0 || !utf8.ValidString(payload.Output) || !strings.Contains(marker, "4 MiB") {
					t.Fatal("truncation did not preserve a valid prefix and explicit marker")
				}
			}
			// The ledger assigns seq after bounding. Even its widest representation
			// must leave the actual transport frame sendable.
			bounded.Sequence = ^uint64(0)
			wire, err := replyMap(bounded)
			if err != nil {
				t.Fatal(err)
			}
			encoded, err := json.Marshal(wire)
			if err != nil || len(encoded) > MaxFrameBytes {
				t.Fatalf("wire frame exceeds budget: bytes=%d err=%v", len(encoded), err)
			}
			if tc.truncated && len(encoded) < MaxFrameBytes-32 {
				t.Fatalf("discarded output unnecessarily: frame_bytes=%d", len(encoded))
			}
			again, err := BoundToolOutput(bounded)
			if err != nil || !bytes.Equal(again.Payload, bounded.Payload) {
				t.Fatal("bounding an already bounded event changed its payload")
			}
		})
	}
}

func TestBoundToolOutputLeavesOtherPayloadsUntouched(t *testing.T) {
	for _, payload := range []string{
		`{"type":"tool.called","call_id":"call-1","tool_name":"exec_command","input":"hello"}`,
		`{"type":"tool.returned","call_id":"call-1","tool_name":"exec_command","output":{"text":"hello"},"is_error":false}`,
		`{"type":"tool.returned","call_id":"call-1","tool_name":"exec_command","output":null,"is_error":false}`,
		`{"type":"text.delta","text":"hello"}`,
	} {
		event := protocol.Event{Type: protocol.EventOperationEvent, Payload: json.RawMessage(payload)}
		bounded, err := BoundToolOutput(event)
		if err != nil || !bytes.Equal(event.Payload, bounded.Payload) {
			t.Fatal("changed unrelated or structured output")
		}
	}
}

func TestBoundToolOutputRejectsUnsendableMetadata(t *testing.T) {
	event := toolOutputEvent(t, "hello")
	event.ExecutionContextKey = strings.Repeat("x", MaxFrameBytes)
	if _, err := BoundToolOutput(event); err == nil {
		t.Fatal("accepted metadata that leaves no space for bounded output")
	}
}

func toolOutputEvent(t *testing.T, output string) protocol.Event {
	t.Helper()
	payload, err := json.Marshal(map[string]any{
		"type": "tool.returned", "call_id": "call-1", "tool_name": "exec_command", "output": output, "is_error": false,
	})
	if err != nil {
		t.Fatal(err)
	}
	return protocol.Event{
		Type: protocol.EventOperationEvent, ProtocolVersion: "2",
		TenantID: "tenant-1", RunnerID: "computer-1", AgentID: "agent-1", OperationID: "operation-1",
		RegistrationID: "registration-1", AssignmentRevision: 1, ConnectionEpoch: 1, RunnerRevision: 1,
		Generation: 1, ExecutionLeaseID: "lease-1", WorkspaceGrantID: "grant-1", RuntimeType: "codex",
		ExecutionContextKey: "meta:agent-1", RuntimeInstanceID: "meta:agent-1", HostAccess: "trusted",
		ContextViewRef: json.RawMessage(`{"view_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`),
		Payload:        payload,
	}
}

func TestBoundToolCallAtWireBoundary(t *testing.T) {
	event := toolOutputEvent(t, "")
	event.Sequence = 173
	// Include control escapes, HTML escaping and an astral character; measuring
	// the display string or raw payload would put the boundary elsewhere.
	// Each string also fits the gateway's per-value schema limit.
	chunk := `"` + strings.Repeat("x", 250_000) + `",`
	prefix := `{ "type": "tool.called", "call_id":"c", "tool_name":"exec", "observed_at_unix_ms":42, "input":{"nested":[{"parts":[` +
		strings.Repeat(chunk, 16) + `"🙂\t\u0000<&`
	const suffix = `"]}]}}`
	event.Payload = json.RawMessage(prefix + suffix)
	base, err := toolFrameSize(event)
	if err != nil {
		t.Fatal(err)
	}
	for _, extra := range []int{-1, 0, 1} {
		event.Payload = json.RawMessage(prefix + strings.Repeat("x", MaxFrameBytes-base+extra) + suffix)
		original := bytes.Clone(event.Payload)
		wireSize, err := toolFrameSize(event)
		if err != nil || wireSize != MaxFrameBytes+extra {
			t.Fatalf("boundary frame size %d, error %v", wireSize, err)
		}
		got, err := BoundToolOutput(event)
		if err != nil || got.Sequence != event.Sequence || !bytes.Equal(original, event.Payload) {
			t.Fatalf("caller data or sequence changed: %v", err)
		}
		if extra <= 0 {
			if !bytes.Equal(got.Payload, original) {
				t.Fatal("changed a fitting call")
			}
			continue
		}
		var call struct {
			Input struct {
				Truncated     bool `json:"truncated"`
				OriginalBytes int  `json:"original_bytes"`
			} `json:"input"`
			Observed int    `json:"observed_at_unix_ms"`
			CallID   string `json:"call_id"`
			ToolName string `json:"tool_name"`
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(original, &raw); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(got.Payload, &call); err != nil || !call.Input.Truncated || call.Input.OriginalBytes != len(raw["input"]) ||
			call.Observed != 42 || call.CallID != "c" || call.ToolName != "exec" {
			t.Fatalf("unexpected bounded call: %+v, %v", call, err)
		}
		if size, err := toolFrameSize(got); err != nil || size > MaxFrameBytes || bytes.Contains(got.Payload, []byte("nested")) {
			t.Fatalf("invalid display copy: size %d, %v", size, err)
		}
	}
}

func TestBoundStructuredToolResult(t *testing.T) {
	event := toolOutputEvent(t, "")
	chunk := `{"private":"` + strings.Repeat("🙂", 220_000) + `"}`
	raw := `[` + strings.Repeat(chunk+",", 4) + chunk + `]`
	event.Payload = json.RawMessage(`{"type":"tool.returned","output":` + raw + `,"is_error":true}`)
	bounded, err := BoundToolOutput(event)
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		Output struct {
			Truncated     bool `json:"truncated"`
			OriginalBytes int  `json:"original_bytes"`
		} `json:"output"`
		IsError bool `json:"is_error"`
	}
	if err := json.Unmarshal(bounded.Payload, &result); err != nil || !result.IsError || !result.Output.Truncated || result.Output.OriginalBytes != len(raw) {
		t.Fatalf("invalid bounded result: %+v, %v", result, err)
	}
}
