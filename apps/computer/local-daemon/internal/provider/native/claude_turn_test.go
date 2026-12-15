package native

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// claudeFakeGroup stands in for an owned process tree. It reports empty
// once killsBeforeEmpty SIGKILLs were sent; a negative value never empties.
type claudeFakeGroup struct {
	mu               sync.Mutex
	killsBeforeEmpty int
	kills            int
	released         bool
}

func (g *claudeFakeGroup) signal(sig syscall.Signal) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if sig == syscall.SIGKILL {
		g.kills++
	}
	return nil
}

func (g *claudeFakeGroup) waitEmpty(time.Duration) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.killsBeforeEmpty >= 0 && g.kills >= g.killsBeforeEmpty
}

func (g *claudeFakeGroup) release() {
	g.mu.Lock()
	g.released = true
	g.mu.Unlock()
}

func (g *claudeFakeGroup) setEmptyAfter(kills int) {
	g.mu.Lock()
	g.killsBeforeEmpty = kills
	g.mu.Unlock()
}

// claudeWire records the frames a harness turn writes to stdin.
type claudeWire struct {
	mu    sync.Mutex
	lines []string
	added chan struct{}
}

func (w *claudeWire) snapshot() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]string(nil), w.lines...)
}

func (w *claudeWire) await(t *testing.T, n int) []string {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		if lines := w.snapshot(); len(lines) >= n {
			return lines
		}
		select {
		case <-w.added:
		case <-deadline:
			t.Fatalf("expected %d frames, have %v", n, w.snapshot())
		}
	}
}

// claudeHarness is a bound turn on a process with no child: tests feed
// frames as the reader would and observe what the adapter writes.
func claudeHarness(t *testing.T, spec RunSpec) (*claudeTurn, *claudeWire) {
	t.Helper()
	reader, writer := io.Pipe()
	wire := &claudeWire{added: make(chan struct{}, 1024)}
	go func() {
		scanner := bufio.NewScanner(reader)
		scanner.Buffer(nil, 1<<20)
		for scanner.Scan() {
			wire.mu.Lock()
			wire.lines = append(wire.lines, scanner.Text())
			wire.mu.Unlock()
			wire.added <- struct{}{}
		}
	}()
	p := claudeNewProcess(&claudeFakeGroup{}, claudeQuietLogger())
	p.stdin = writer
	ctx, cancel := context.WithCancel(context.Background())
	turn := claudeNewTurn(ctx, ctx, p, cancel, "prompt", claudeSpec(spec), Profile{Logger: claudeQuietLogger()}, false)
	close(turn.submitDone)
	p.conv.reset(turn, "turn-1")
	p.bind(turn)
	t.Cleanup(func() {
		cancel()
		p.cancel()
		_ = writer.Close()
	})
	return turn, wire
}

func claudeFeed(t *claudeTurn, frames ...string) {
	for _, frame := range frames {
		t.dispatchFrame([]byte(frame), time.Now())
	}
}

func claudePolicyFixture() *ClaudeToolPolicy {
	return &ClaudeToolPolicy{SkillNames: []string{"bound-skill", "inherited-skill"}, MCPToolNames: []string{"mcp__linger__send_message", "mcp__browser__browser_snapshot", "mcp__browser__browser_click"}}
}

func TestClaudeToolPolicyOnBothControlPaths(t *testing.T) {
	policy := claudePolicyFixture()
	cases := []struct {
		tool    string
		input   string
		agentID string
		allowed bool
	}{
		{"Read", `{"file_path":"x"}`, "", true},
		{"mcp__linger__send_message", `{}`, "", true},
		{"Skill", `{"skill":"bound-skill"}`, "", true},
		{"Skill", `{"skill":"inherited-skill"}`, "", true},
		{"Agent", `{"prompt":"x"}`, "", true},
		{"Bash", `{"command":"ls"}`, "", true},
		{"mcp__other__tool", `{}`, "", false},
		{"AskUserQuestion", `{}`, "", false},
		{"Skill", `{"skill":"other"}`, "", false},
		{"Skill", `{}`, "", false},
		{"Agent", `{"prompt":"x"}`, "agent-1", false},
		{"Agent", `{"background":true}`, "", false},
		{"Bash", `{"command":"ls","run_in_background":true}`, "", false},
		{"Bash", `{"command":"teamhub message send --content \"Quote: $180/store\""}`, "", false},
	}
	for _, c := range cases {
		canUse := `{"subtype":"can_use_tool","tool_name":"` + c.tool + `","input":` + c.input + `,"agent_id":"` + c.agentID + `","tool_use_id":"tool-1"}`
		payload, err := claudeAuthorizeInline(policy, "req", json.RawMessage(canUse))
		if err != nil {
			t.Fatalf("%s: %v", c.tool, err)
		}
		encoded, _ := json.Marshal(payload)
		if c.allowed != strings.Contains(string(encoded), `"behavior":"allow"`) {
			t.Fatalf("can_use_tool %s %s = %s", c.tool, c.input, encoded)
		}
		if c.allowed && (!strings.Contains(string(encoded), `"toolUseID":"tool-1"`) || !strings.Contains(string(encoded), `"updatedInput":`+c.input)) {
			t.Fatalf("allow lost input or id: %s", encoded)
		}
		hook := `{"subtype":"hook_callback","callback_id":"hook_0","input":{"hook_event_name":"PreToolUse","tool_name":"` + c.tool + `","tool_input":` + c.input + `,"agent_id":"` + c.agentID + `"}}`
		payload, err = claudeAuthorizeInline(policy, "req", json.RawMessage(hook))
		if err != nil {
			t.Fatalf("hook %s: %v", c.tool, err)
		}
		encoded, _ = json.Marshal(payload)
		want := `"permissionDecision":"deny"`
		if c.allowed {
			want = `"permissionDecision":"allow"`
		}
		if !strings.Contains(string(encoded), want) {
			t.Fatalf("hook %s %s = %s", c.tool, c.input, encoded)
		}
	}
	envelope := claudeControlReply("req-7", map[string]any{})
	if !strings.Contains(string(envelope), `"type":"control_response"`) || !strings.Contains(string(envelope), `"subtype":"success"`) || !strings.Contains(string(envelope), `"request_id":"req-7"`) {
		t.Fatalf("envelope = %s", envelope)
	}
	for name, request := range map[string]string{
		"malformed":       `{`,
		"unknown subtype": `{"subtype":"mystery"}`,
		"null input":      `{"subtype":"can_use_tool","tool_name":"Read","input":null}`,
		"other callback":  `{"subtype":"hook_callback","callback_id":"hook_1","input":{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{}}}`,
		"post tool use":   `{"subtype":"hook_callback","callback_id":"hook_0","input":{"hook_event_name":"PostToolUse","tool_name":"Read","tool_input":{}}}`,
		"null tool input": `{"subtype":"hook_callback","callback_id":"hook_0","input":{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":null}}`,
		"no request id":   "",
	} {
		id := "req"
		if name == "no request id" {
			id, request = "", `{"subtype":"can_use_tool","tool_name":"Read","input":{}}`
		}
		if _, err := claudeAuthorizeInline(policy, id, json.RawMessage(request)); err == nil {
			t.Fatalf("%s did not fail", name)
		}
	}
}

func TestClaudeInitializeFrameForEmptyPolicy(t *testing.T) {
	frame := claudeInitializeFrame(RunSpec{ClaudePolicy: &ClaudeToolPolicy{}, SystemPrompt: "extra", Dir: "/work/context"})
	var decoded struct {
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
		Request   struct {
			Subtype              string          `json:"subtype"`
			Skills               json.RawMessage `json:"skills"`
			SystemPrompt         string          `json:"systemPrompt"`
			SystemPromptSnapshot *bool           `json:"systemPromptSnapshot"`
			Hooks                map[string][]struct {
				HookCallbackIDs []string `json:"hookCallbackIds"`
			} `json:"hooks"`
		} `json:"request"`
	}
	if err := json.Unmarshal(frame, &decoded); err != nil {
		t.Fatal(err)
	}
	request := decoded.Request
	if decoded.RequestID != claudeInitializeRequestID || request.Subtype != "initialize" || string(request.Skills) != "[]" || request.SystemPrompt != "extra\n\nCurrent working directory: /work/context" ||
		request.SystemPromptSnapshot == nil || *request.SystemPromptSnapshot || len(request.Hooks["PreToolUse"]) != 1 || request.Hooks["PreToolUse"][0].HookCallbackIDs[0] != "hook_0" ||
		len(request.Hooks["PostToolUse"]) != 1 || request.Hooks["PostToolUse"][0].HookCallbackIDs[0] != claudeSteerHookID ||
		len(request.Hooks["PostToolUseFailure"]) != 1 || request.Hooks["PostToolUseFailure"][0].HookCallbackIDs[0] != claudeSteerHookID {
		t.Fatalf("initialize = %s", frame)
	}
}

func TestClaudeReviewHookDecisions(t *testing.T) {
	policy := claudePolicyFixture()
	policy.ReviewPermissions = true
	for _, c := range []struct{ tool, input, decision string }{
		{"Bash", `{"command":"git push"}`, ""},
		{"Edit", `{"file_path":"x","old_string":"a","new_string":"b"}`, ""},
		{"mcp__browser__browser_snapshot", `{}`, ""},
		{"mcp__browser__browser_click", `{"ref":"e1"}`, "ask"},
		{"Bash", `{"command":"ls","run_in_background":true}`, "deny"},
		{"AskUserQuestion", `{}`, "deny"},
	} {
		hook := `{"subtype":"hook_callback","callback_id":"hook_0","input":{"hook_event_name":"PreToolUse","tool_name":"` + c.tool + `","tool_input":` + c.input + `}}`
		payload, err := claudeAuthorizeInline(policy, "req", json.RawMessage(hook))
		if err != nil {
			t.Fatal(err)
		}
		output := payload.(map[string]any)["hookSpecificOutput"].(map[string]any)
		decision, _ := output["permissionDecision"].(string)
		if decision != c.decision {
			t.Fatalf("%s %s decision = %q", c.tool, c.input, decision)
		}
	}
}

func TestClaudeToolPolicyGuardsWindowsGitBashRootFind(t *testing.T) {
	winPolicy := claudePolicyFixture()
	winPolicy.goos = "windows"
	winPolicy.ReviewPermissions = true

	for _, cmd := range []string{
		`find / -name "CHANGELOG*"`,
		`find /. -maxdepth 2`,
		`env -u FOO find ///proc/registry`,
		`echo "$(find /)"`,
	} {
		encodedCmd, _ := json.Marshal(cmd)
		input := `{"command":` + string(encodedCmd) + `}`

		canUse := `{"subtype":"can_use_tool","tool_name":"Bash","input":` + input + `,"tool_use_id":"tool-1"}`
		payload, err := claudeAuthorizeInline(winPolicy, "req", json.RawMessage(canUse))
		if err != nil {
			t.Fatalf("can_use_tool %s: %v", cmd, err)
		}
		m := payload.(map[string]any)
		if m["behavior"] != "deny" || m["message"] != permission.WindowsGitBashRootFindMessage {
			t.Fatalf("can_use_tool %s = %#v, want deny with WindowsGitBashRootFindMessage", cmd, payload)
		}

		hook := `{"subtype":"hook_callback","callback_id":"hook_0","input":{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":` + input + `}}`
		payload, err = claudeAuthorizeInline(winPolicy, "req", json.RawMessage(hook))
		if err != nil {
			t.Fatalf("hook %s: %v", cmd, err)
		}
		output := payload.(map[string]any)["hookSpecificOutput"].(map[string]any)
		if output["permissionDecision"] != "deny" || output["permissionDecisionReason"] != permission.WindowsGitBashRootFindMessage {
			t.Fatalf("hook %s = %#v, want deny with WindowsGitBashRootFindMessage", cmd, output)
		}
	}

	// Valid workspace-scoped finds pass on Windows, and root find passes on POSIX.
	for _, cmd := range []string{
		`find $(pwd)/ -maxdepth 2`,
		`find . -maxdepth 3 -name "*.ts"`,
	} {
		if reason := winPolicy.denyReason("Bash", map[string]any{"command": cmd}, ""); reason != "" {
			t.Fatalf("winPolicy.denyReason(%q) = %q, want empty", cmd, reason)
		}
	}

	linuxPolicy := claudePolicyFixture()
	linuxPolicy.goos = "linux"
	if reason := linuxPolicy.denyReason("Bash", map[string]any{"command": "find / -name foo"}, ""); reason != "" {
		t.Fatalf("linuxPolicy.denyReason(find /) = %q, want empty", reason)
	}
}

// claudeReviewBridge is a permission requester that records requests.
func claudeReviewBridge() (*HumanInteractionBridge, chan Event) {
	requests := make(chan Event, 8)
	return NewHumanInteractionBridge(func(event Event) { requests <- event }), requests
}

func TestClaudeRoomPermissionReview(t *testing.T) {
	canUse := func(id, tool, input string) string {
		return `{"type":"control_request","request_id":"` + id + `","request":{"subtype":"can_use_tool","tool_name":"` + tool + `","input":` + input + `,"tool_use_id":"tool-1"}}`
	}
	bridge, requests := claudeReviewBridge()
	reviewer := &permission.Reviewer{Requester: bridge, Timeout: time.Minute}
	turn, wire := claudeHarness(t, RunSpec{PermissionReviewer: reviewer})

	claudeFeed(turn, canUse("r1", "Bash", `{"command":"git push"}`))
	request := <-requests
	if request.Input["kind"] != "permission_review" || len(wire.snapshot()) != 0 {
		t.Fatalf("request = %+v wire = %v", request, wire.snapshot())
	}
	if err := bridge.Respond(request.InvocationID, json.RawMessage(`{"decision":"allow"}`)); err != nil {
		t.Fatal(err)
	}
	line := wire.await(t, 1)[0]
	if !strings.Contains(line, `"request_id":"r1"`) || !strings.Contains(line, `"behavior":"allow"`) || !strings.Contains(line, `"toolUseID":"tool-1"`) {
		t.Fatalf("allow = %s", line)
	}

	claudeFeed(turn, canUse("r2", "Bash", `{"command":"git push"}`))
	request = <-requests
	_ = bridge.Respond(request.InvocationID, json.RawMessage(`{"decision":"needs_approval","message":"approval card sent"}`))
	if line := wire.await(t, 2)[1]; !strings.Contains(line, `"behavior":"deny"`) || !strings.Contains(line, "approval card sent") {
		t.Fatalf("needs approval = %s", line)
	}

	claudeFeed(turn, canUse("r3", "AskUserQuestion", `{}`))
	if line := wire.await(t, 3)[2]; !strings.Contains(line, `"behavior":"deny"`) || len(requests) != 0 {
		t.Fatalf("inline deny = %s", line)
	}

	claudeFeed(turn, canUse("r4", "Bash", `{"command":"git push"}`))
	request = <-requests
	claudeFeed(turn, `{"type":"control_cancel_request","request_id":"r4"}`)
	deadline := time.Now().Add(5 * time.Second)
	for bridge.Waiting() {
		if time.Now().After(deadline) {
			t.Fatal("withdrawal did not release the pending wait")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := bridge.Respond(request.InvocationID, json.RawMessage(`{"decision":"allow"}`)); err == nil {
		t.Fatal("a withdrawn review accepted an answer")
	}
	time.Sleep(50 * time.Millisecond)
	if len(wire.snapshot()) != 3 || turn.proc.conv.failureSummary() != "" || turn.proc.ctx.Err() != nil {
		t.Fatalf("withdrawal wrote or failed: %v %q", wire.snapshot(), turn.proc.conv.failureSummary())
	}

	claudeFeed(turn, canUse("r5", "Bash", `{"command":"git push"}`))
	request = <-requests
	_ = bridge.Respond(request.InvocationID, json.RawMessage(`{"decision":"deny","message":"no"}`))
	if line := wire.await(t, 4)[3]; !strings.Contains(line, `"behavior":"deny"`) {
		t.Fatalf("deny = %s", line)
	}

	claudeFeed(turn, `{"type":"control_request","request_id":"r6","request":{"subtype":"can_use_tool","tool_name":"Bash","input":null}}`)
	if turn.proc.conv.failureSummary() != claudePermissionInvalid {
		t.Fatalf("invalid request failure = %q", turn.proc.conv.failureSummary())
	}
}

func TestClaudeInlineAuthorizationFailureAborts(t *testing.T) {
	turn, _ := claudeHarness(t, RunSpec{})
	claudeFeed(turn, `{"type":"control_request","request_id":"x","request":{"subtype":"mystery"}}`)
	if turn.proc.conv.failureSummary() != claudeAuthorizeFailed || turn.proc.ctx.Err() == nil {
		t.Fatal("unknown control request did not abort the conversation")
	}
}

const claudeReplayOne = `{"type":"user","isReplay":true,"uuid":"turn-1","session_id":"s"}`

func claudeSteerAsync(turn *claudeTurn, ctx context.Context, expected, input string) chan error {
	done := make(chan error, 1)
	go func() {
		ack, err := turn.steer(ctx, SteerRequest{ExpectedTurnID: expected, Input: input})
		if err == nil && ack.TurnID != expected {
			err = errors.New("ack names " + ack.TurnID)
		}
		done <- err
	}()
	return done
}

func claudeToolHook(requestID, event, agentID string) string {
	return `{"type":"control_request","request_id":"` + requestID + `","request":{"subtype":"hook_callback","callback_id":"` + claudeSteerHookID +
		`","input":{"hook_event_name":"` + event + `","tool_name":"Bash","tool_input":{},"agent_id":"` + agentID + `"}}}`
}

// claudeAwaitQueued waits until n steers wait on the conversation.
func claudeAwaitQueued(t *testing.T, turn *claudeTurn, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		turn.proc.conv.mu.Lock()
		queued := len(turn.proc.conv.steers)
		turn.proc.conv.mu.Unlock()
		if queued == n {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("queued steers = %d, want %d", queued, n)
		}
		time.Sleep(time.Millisecond)
	}
}

func claudeHookReply(t *testing.T, line string) (string, map[string]any) {
	t.Helper()
	var frame struct {
		Type     string `json:"type"`
		Response struct {
			Subtype   string         `json:"subtype"`
			RequestID string         `json:"request_id"`
			Response  map[string]any `json:"response"`
		} `json:"response"`
	}
	if err := json.Unmarshal([]byte(line), &frame); err != nil || frame.Type != "control_response" || frame.Response.Subtype != "success" {
		t.Fatalf("hook reply = %s", line)
	}
	return frame.Response.RequestID, frame.Response.Response
}

func TestClaudeSteerRidesTheNextMainToolResult(t *testing.T) {
	for _, event := range []string{"PostToolUse", "PostToolUseFailure"} {
		turn, wire := claudeHarness(t, RunSpec{})
		claudeFeed(turn, claudeReplayOne)
		first := claudeSteerAsync(turn, t.Context(), "turn-1", "first")
		claudeAwaitQueued(t, turn, 1)
		second := claudeSteerAsync(turn, t.Context(), "turn-1", "second")
		claudeAwaitQueued(t, turn, 2)

		// A sub-agent's tool result keeps the steers waiting.
		claudeFeed(turn, claudeToolHook("h1", event, "agent-1"))
		if id, reply := claudeHookReply(t, wire.await(t, 1)[0]); id != "h1" || len(reply) != 0 {
			t.Fatalf("sub-agent hook reply = %s %v", id, reply)
		}
		claudeAwaitQueued(t, turn, 2)

		claudeFeed(turn, claudeToolHook("h2", event, ""))
		id, reply := claudeHookReply(t, wire.await(t, 2)[1])
		output, _ := reply["hookSpecificOutput"].(map[string]any)
		context, _ := output["additionalContext"].(string)
		if id != "h2" || output["hookEventName"] != event || !strings.HasPrefix(context, claudeSteerContext) ||
			!strings.HasSuffix(context, "\n\nfirst\n\nsecond") {
			t.Fatalf("main hook reply = %s %v", id, reply)
		}
		for _, done := range []chan error{first, second} {
			if err := <-done; err != nil {
				t.Fatal(err)
			}
		}
		// Nothing interrupts the turn, and a later tool result carries nothing.
		claudeFeed(turn, claudeToolHook("h3", event, ""))
		if _, reply := claudeHookReply(t, wire.await(t, 3)[2]); len(reply) != 0 {
			t.Fatalf("empty hook reply = %v", reply)
		}
		if turn.proc.conv.current() != "turn-1" || turn.proc.ctx.Err() != nil {
			t.Fatal("steer changed or stopped the turn")
		}
		claudeFeed(turn, `{"type":"result","result":"done","terminal_reason":"completed","user_message_uuid":"turn-1"}`)
		if turn.terminal == nil || turn.terminal.Result != "done" {
			t.Fatalf("result not accepted: %+v", turn.terminal)
		}
	}
}

func TestClaudeSteerNotAppliedWhenTheTurnEndsFirst(t *testing.T) {
	turn, wire := claudeHarness(t, RunSpec{})
	claudeFeed(turn, claudeReplayOne)
	done := claudeSteerAsync(turn, t.Context(), "turn-1", "late")
	claudeAwaitQueued(t, turn, 1)
	claudeFeed(turn, `{"type":"result","result":"done","terminal_reason":"completed","user_message_uuid":"turn-1"}`)
	var steerErr *SteerError
	if err := <-done; !errors.As(err, &steerErr) || steerErr.Effect != "definitely_not_applied" || steerErr.Reason != "no_active_turn" {
		t.Fatalf("steer = %v", err)
	}
	if lines := wire.snapshot(); len(lines) != 0 {
		t.Fatalf("lines = %v", lines)
	}
	if !turn.proc.conv.idle() {
		t.Fatal("a rejected steer kept the process from parking")
	}
}

func TestClaudeSteerWithdrawnWhenCallerStops(t *testing.T) {
	turn, wire := claudeHarness(t, RunSpec{})
	claudeFeed(turn, claudeReplayOne)
	ctx, cancel := context.WithCancel(t.Context())
	done := claudeSteerAsync(turn, ctx, "turn-1", "never")
	claudeAwaitQueued(t, turn, 1)
	cancel()
	var steerErr *SteerError
	if err := <-done; !errors.As(err, &steerErr) || steerErr.Effect != "definitely_not_applied" {
		t.Fatalf("steer = %v", err)
	}
	claudeFeed(turn, claudeToolHook("h1", "PostToolUse", ""))
	if _, reply := claudeHookReply(t, wire.await(t, 1)[0]); len(reply) != 0 {
		t.Fatalf("withdrawn steer was delivered: %v", reply)
	}
}

func TestClaudeSteerReleasedWhenTheStreamEnds(t *testing.T) {
	turn, _ := claudeHarness(t, RunSpec{})
	claudeFeed(turn, claudeReplayOne)
	done := claudeSteerAsync(turn, t.Context(), "turn-1", "lost")
	claudeAwaitQueued(t, turn, 1)
	if failure := turn.proc.conv.finish(); failure != "" {
		t.Fatalf("finish = %q", failure)
	}
	var steerErr *SteerError
	if err := <-done; !errors.As(err, &steerErr) || steerErr.Effect != "definitely_not_applied" {
		t.Fatalf("steer = %v", err)
	}
}

type claudeBrokenStdin struct{}

func (claudeBrokenStdin) Write([]byte) (int, error) { return 0, errors.New("broken pipe") }
func (claudeBrokenStdin) Close() error              { return nil }

func TestClaudeSteerOutcomeWhenTheHookAnswerFails(t *testing.T) {
	for _, c := range []struct {
		name   string
		breaks func(*claudeTurn)
		effect string
	}{
		// The Run was cancelled: nothing reached the CLI, so the input can
		// run again as the next Run.
		{"run cancelled", func(turn *claudeTurn) { turn.runCancel() }, "definitely_not_applied"},
		// The frame was handed to the pipe and the write failed: Claude may
		// have read it.
		{"write failed", func(turn *claudeTurn) { turn.proc.stdin = claudeBrokenStdin{} }, "uncertain"},
	} {
		t.Run(c.name, func(t *testing.T) {
			turn, _ := claudeHarness(t, RunSpec{})
			claudeFeed(turn, claudeReplayOne)
			done := claudeSteerAsync(turn, t.Context(), "turn-1", "lost")
			claudeAwaitQueued(t, turn, 1)
			c.breaks(turn)
			claudeFeed(turn, claudeToolHook("h1", "PostToolUse", ""))
			var steerErr *SteerError
			if err := <-done; !errors.As(err, &steerErr) || steerErr.Effect != c.effect {
				t.Fatalf("steer = %v", err)
			}
			if turn.proc.conv.failureSummary() != claudeAuthorizeFailed {
				t.Fatalf("failure = %q", turn.proc.conv.failureSummary())
			}
		})
	}
}

func TestClaudeSteerRefusals(t *testing.T) {
	turn, wire := claudeHarness(t, RunSpec{})
	var steerErr *SteerError
	if _, err := turn.steer(t.Context(), SteerRequest{ExpectedTurnID: "turn-1"}); !errors.As(err, &steerErr) || steerErr.Effect != "definitely_not_applied" {
		t.Fatalf("steer before the turn started = %v", err)
	}
	claudeFeed(turn, `{"type":"user","isReplay":true,"parent_tool_use_id":"p","uuid":"turn-1"}`)
	if _, err := turn.steer(t.Context(), SteerRequest{ExpectedTurnID: "turn-1"}); !errors.As(err, &steerErr) {
		t.Fatal("a child replay started the turn")
	}
	claudeFeed(turn, `{"type":"result","parent_tool_use_id":"p","result":"child","terminal_reason":"completed"}`)
	if turn.terminal != nil {
		t.Fatal("a child result completed the turn")
	}
	claudeFeed(turn, claudeReplayOne)
	_, err := turn.steer(t.Context(), SteerRequest{ExpectedTurnID: "wrong"})
	if !errors.As(err, &steerErr) || steerErr.Effect != "definitely_not_applied" || steerErr.Reason != "no_active_turn" || steerErr.ActualTurnID != "turn-1" || len(wire.snapshot()) != 0 {
		t.Fatalf("wrong expected = %+v", err)
	}
	claudeFeed(turn, `{"type":"control_request","request_id":"h","request":{"subtype":"hook_callback","callback_id":"`+claudeSteerHookID+`","input":{"hook_event_name":"Stop"}}}`)
	if turn.proc.conv.failureSummary() != claudePermissionInvalid {
		t.Fatalf("unexpected hook event failure = %q", turn.proc.conv.failureSummary())
	}
}

func TestClaudeEventDetails(t *testing.T) {
	turn, _ := claudeHarness(t, RunSpec{})
	before := time.Now()
	claudeFeed(turn,
		`{"type":"assistant","message":{"id":"progress","content":[{"type":"text","text":"Let me check."},{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a"}}]}}`,
		`{"type":"assistant","message":{"id":"answer","content":[{"type":"text","text":"The result "},{"type":"text","text":"is ready."}]}}`,
		`{"type":"assistant","message":{"id":"answer","content":[{"type":"text","text":" Done."}]}}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"permission denied"}]}}`,
		`{"type":"tool_progress","tool_use_id":"t1","elapsed_time_seconds":123}`,
		`{"type":"log","log":{"level":"warn","message":"careful"}}`,
		`{"type":"system","subtype":"compact_boundary","session_id":"s2"}`,
	)
	after := time.Now()
	var events []Event
	for len(turn.events) > 0 {
		events = append(events, <-turn.events)
	}
	messages := map[string]string{}
	var order []string
	for _, event := range events {
		switch event.Kind {
		case EventText:
			if event.ModelMessageID != event.ID || event.ObservedAt.Before(before) || event.ObservedAt.After(after) {
				t.Fatalf("text event = %+v", event)
			}
			if _, seen := messages[event.ID]; !seen {
				order = append(order, event.ID)
			}
			messages[event.ID] += event.Body
		case EventToolCall:
			if event.ID != "" || event.ModelMessageID != "progress" || event.ObservedAt.IsZero() || event.Input["file_path"] != "a" {
				t.Fatalf("tool event = %+v", event)
			}
		case EventToolOutput:
			if event.Status != "failed" || event.InvocationID != "t1" || event.Output != `"permission denied"` {
				t.Fatalf("tool output = %+v", event)
			}
		case EventToolProgress:
			if event.Body != "2m3s" {
				t.Fatalf("progress = %+v", event)
			}
		case EventLog:
			if event.Level != "warn" || event.Body != "careful" {
				t.Fatalf("log = %+v", event)
			}
		case EventStatus:
			if event.SessionID != "s2" || event.TurnID != "" {
				t.Fatalf("status = %+v", event)
			}
		}
	}
	if len(order) != 2 || messages[order[1]] != "The result is ready. Done." || messages["progress"] != "Let me check." || turn.compactions != 1 {
		t.Fatalf("messages = %v order = %v", messages, order)
	}
}

func TestClaudeEventBackpressure(t *testing.T) {
	turn, _ := claudeHarness(t, RunSpec{})
	turn.events = make(chan Event, 1)
	var blocks []string
	for i := range 150 {
		blocks = append(blocks, `{"type":"text","text":"t`+strings.Repeat("x", i%3)+`"}`, `{"type":"tool_use","id":"tool","name":"Read","input":{}}`)
	}
	received := make(chan []EventKind)
	go func() {
		var kinds []EventKind
		for len(kinds) < 300 {
			kinds = append(kinds, (<-turn.events).Kind)
		}
		received <- kinds
	}()
	claudeFeed(turn, `{"type":"assistant","message":{"id":"m","content":[`+strings.Join(blocks, ",")+`]}}`)
	kinds := <-received
	for i, kind := range kinds {
		want := EventText
		if i%2 == 1 {
			want = EventToolCall
		}
		if kind != want {
			t.Fatalf("event %d = %s", i, kind)
		}
	}

	full, _ := claudeHarness(t, RunSpec{})
	full.events = make(chan Event, 1)
	full.events <- Event{Kind: EventLog, Body: "kept"}
	full.runCancel()
	started := time.Now()
	full.emit(Event{Kind: EventLog, Body: "dropped"})
	if time.Since(started) > time.Second || (<-full.events).Body != "kept" {
		t.Fatal("emit blocked or overwrote the buffered event")
	}
}

// A result can be read while the submitting goroutine has written the input
// but not yet recorded that its write returned. Parking then must wait for
// the submission instead of treating it as failed.
func TestClaudeSubmittedOKWaitsForInFlightSubmission(t *testing.T) {
	p := &claudeProcess{}
	p.conv = claudeNewConversation(p)
	turn := &claudeTurn{proc: p, submitDone: make(chan struct{})}
	if turn.submittedOK() {
		t.Fatal("a turn without submitted input reported a clean submission")
	}
	p.conv.markSubmitted(time.Now())
	calling := make(chan struct{})
	answered := make(chan bool, 1)
	go func() {
		close(calling)
		answered <- turn.submittedOK()
	}()
	<-calling
	close(turn.submitDone)
	if !<-answered {
		t.Fatal("an in-flight submission that then succeeded was reported as failed")
	}
	failed := &claudeTurn{proc: p, submitDone: make(chan struct{}), submitErr: errors.New("write failed")}
	close(failed.submitDone)
	if failed.submittedOK() {
		t.Fatal("a failed submission was reported as clean")
	}
}

func TestClaudeCapturesAndClampsReasoningTokens(t *testing.T) {
	frames := []string{
		`{"type":"assistant","message":{"id":"m1","model":"claude-sonnet-4-6","content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":20,"output_tokens":40,"cache_read_input_tokens":5,"cache_creation_input_tokens":3,"reasoning_tokens":15}}}`,
		`{"type":"result","result":"hi","terminal_reason":"completed","modelUsage":{"claude-sonnet-4-6":{"inputTokens":20,"outputTokens":40,"cacheReadInputTokens":5,"cacheCreationInputTokens":3,"reasoningTokens":99}}}`,
	}
	run := claudeStart(t, claudeFramesProfile(t, "frames", frames, nil), "hello", RunSpec{})
	_, out := claudeFinish(t, run, 10*time.Second)
	want := TokenCount{Input: 20, Output: 40, CacheRead: 5, CacheWrite: 3, Reasoning: 40}
	if out.Usage["claude-sonnet-4-6"] != want {
		t.Fatalf("usage = %+v, want %+v", out.Usage["claude-sonnet-4-6"], want)
	}
	wantLast := TokenCount{Input: 20, Output: 40, CacheRead: 5, CacheWrite: 3, Reasoning: 15}
	if out.LastUsage["claude-sonnet-4-6"] != wantLast {
		t.Fatalf("last usage = %+v, want %+v", out.LastUsage["claude-sonnet-4-6"], wantLast)
	}

	thinkingVal := int64(12)
	thinking := claudeTokenTally{InputTokens: 10, OutputTokens: 30, ThinkingTokens: &thinkingVal}.count()
	if thinking != (TokenCount{Input: 10, Output: 30, Reasoning: 12}) {
		t.Fatalf("thinking count = %+v", thinking)
	}
}

func TestClaudeRetainsStreamedReasoningOnlyWhenTerminalOmitsIt(t *testing.T) {
	t.Run("omitted terminal reasoning preserves streamed reasoning clamped to output", func(t *testing.T) {
		frames := []string{
			`{"type":"assistant","message":{"id":"m1","model":"claude-sonnet-4-6","content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":20,"output_tokens":40,"cache_read_input_tokens":5,"cache_creation_input_tokens":3,"reasoning_tokens":18}}}`,
			`{"type":"result","result":"hi","terminal_reason":"completed","modelUsage":{"claude-sonnet-4-6":{"inputTokens":20,"outputTokens":12,"cacheReadInputTokens":5,"cacheCreationInputTokens":3}}}`,
		}
		run := claudeStart(t, claudeFramesProfile(t, "frames", frames, nil), "hello", RunSpec{})
		_, out := claudeFinish(t, run, 10*time.Second)
		want := TokenCount{Input: 20, Output: 12, CacheRead: 5, CacheWrite: 3, Reasoning: 12}
		if out.Usage["claude-sonnet-4-6"] != want {
			t.Fatalf("usage = %+v, want %+v", out.Usage["claude-sonnet-4-6"], want)
		}
	})

	t.Run("explicit terminal zero reasoning overrides streamed count", func(t *testing.T) {
		frames := []string{
			`{"type":"assistant","message":{"id":"m1","model":"claude-sonnet-4-6","content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":20,"output_tokens":40,"reasoning_tokens":18}}}`,
			`{"type":"result","result":"hi","terminal_reason":"completed","modelUsage":{"claude-sonnet-4-6":{"inputTokens":20,"outputTokens":40,"reasoningTokens":0}}}`,
		}
		run := claudeStart(t, claudeFramesProfile(t, "frames", frames, nil), "hello", RunSpec{})
		_, out := claudeFinish(t, run, 10*time.Second)
		if out.Usage["claude-sonnet-4-6"].Reasoning != 0 {
			t.Fatalf("reasoning = %d, want explicit 0", out.Usage["claude-sonnet-4-6"].Reasoning)
		}
	})
}

func TestClaudePrimaryModelAndMultiModelCompactSummaryPreserveSessionModel(t *testing.T) {
	mainModel := "claude-sonnet-4-6"
	auxModel := "claude-haiku-4-5"
	lastUsage := map[string]TokenCount{mainModel: {Input: 200, Output: 50}}
	totalUsage := map[string]TokenCount{
		auxModel:  {Input: 40, Output: 10, Reasoning: 2},
		mainModel: {Input: 200, Output: 50, CacheRead: 80},
	}
	if got := claudeTurnPrimaryModel("", nil, lastUsage, totalUsage, nil); got != mainModel {
		t.Fatalf("primary model = %q, want %q", got, mainModel)
	}
	model, sum, byModel := summarizeCompactUsage(totalUsage, mainModel)
	if model != mainModel {
		t.Fatalf("compact model = %q, want %q", model, mainModel)
	}
	if sum == nil || sum.Input != 240 || sum.Output != 60 || sum.CacheRead != 80 || sum.Reasoning != 2 {
		t.Fatalf("sum = %+v", sum)
	}
	if byModel[auxModel] != totalUsage[auxModel] || byModel[mainModel] != totalUsage[mainModel] {
		t.Fatalf("byModel = %+v", byModel)
	}

	haikuOnly := map[string]TokenCount{auxModel: {Input: 90, Output: 15}}
	modelOnlyAux, _, byModelAux := summarizeCompactUsage(haikuOnly, mainModel)
	if modelOnlyAux != mainModel || byModelAux[auxModel] != haikuOnly[auxModel] {
		t.Fatalf("aux-only summary = (%q, %+v), want model %q", modelOnlyAux, byModelAux, mainModel)
	}
}

func TestClaudePartialFramesUnderToolAndPermissionLoad(t *testing.T) {
	turn, wire := claudeHarness(t, RunSpec{})
	stream := func(event string) {
		claudeFeed(turn, `{"type":"stream_event","user_message_uuid":"turn-1","event":`+event+`}`)
	}
	stream(`{"type":"message_start","message":{"id":"m"}}`)
	for _, envelope := range []string{`"parent_tool_use_id":"child"`, `"isReplay":true`, `"user_message_uuid":"old-turn"`} {
		claudeFeed(turn, `{"type":"stream_event",`+envelope+`,"event":{"type":"content_block_start","index":1,"content_block":{"type":"text"}}}`,
			`{"type":"stream_event",`+envelope+`,"event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"child"}}}`,
			`{"type":"stream_event",`+envelope+`,"event":{"type":"content_block_start","index":1,"content_block":{"type":"thinking"}}}`)
	}
	stream(`{"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","name":"web_search"}}`)
	for range 2 * claudeEventBuffer {
		stream(`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"private arguments"}}`)
	}
	stream(`{"type":"content_block_stop","index":0}`)
	claudeFeed(turn, `{"type":"control_request","request_id":"permission","request":{"subtype":"can_use_tool","tool_name":"Read","tool_use_id":"r","input":{}}}`)
	if reply := wire.await(t, 1)[0]; !strings.Contains(reply, `"behavior":"allow"`) {
		t.Fatal(reply)
	}
	if len(turn.events) != 1 {
		t.Fatalf("partial backlog = %d", len(turn.events))
	}
	start := <-turn.events
	if start.Kind != EventToolCallStart || start.ActivityKind != ActivitySearch || start.CompositionKey == "" || start.Input != nil {
		t.Fatal(start)
	}
	stream(`{"type":"content_block_start","index":2,"content_block":{"type":"thinking","thinking":"private"}}`)
	stream(`{"type":"content_block_delta","index":2,"delta":{"type":"thinking_delta","thinking":"private"}}`)
	stream(`{"type":"content_block_start","index":3,"content_block":{"type":"text"}}`)
	for _, delta := range []string{"", "answer", " once"} {
		stream(`{"type":"content_block_delta","index":3,"delta":{"type":"text_delta","text":"` + delta + `"}}`)
	}
	claudeFeed(turn, `{"type":"assistant","message":{"id":"m","model":"model","usage":{"input_tokens":7,"output_tokens":4},"content":[{"type":"server_tool_use","name":"web_search","id":"s","input":{"query":"example"}},{"type":"web_search_tool_result","tool_use_id":"s","content":[]},{"type":"text","text":"answer once"}]}}`)
	stream(`{"type":"message_stop"}`)
	claudeFeed(turn, `{"type":"result","terminal_reason":"completed"}`)
	for _, kind := range []EventKind{EventReasoning, EventResponding, EventToolCall, EventToolOutput, EventText, EventModelResponse} {
		select {
		case event := <-turn.events:
			if event.Kind != kind {
				t.Fatalf("wanted %v, got %+v", kind, event)
			}
			switch kind {
			case EventReasoning, EventResponding:
				if event.Body != "" || event.Title != "" {
					t.Fatal(event)
				}
			case EventToolCall:
				if event.CompositionKey != start.CompositionKey || event.InvocationID != "s" {
					t.Fatal(event)
				}
			case EventText:
				if event.Body != "answer once" {
					t.Fatal(event)
				}
			case EventModelResponse:
				if event.Response.Usage != (TokenCount{Input: 7, Output: 4}) {
					t.Fatal(event.Response)
				}
			}
		default:
			t.Fatalf("missing %s", kind)
		}
	}
	if turn.counts.toolCalls != 1 || turn.counts.assistant != 1 || len(turn.events) != 0 || turn.usage["model"] != (TokenCount{Input: 7, Output: 4}) {
		t.Fatal(turn.counts, turn.usage)
	}
}

// TestClaudeSingleBlockFramesConsumeOnlyTheirOwnCompositions checks split assistant frames in reverse block order.
func TestClaudeSingleBlockFramesConsumeOnlyTheirOwnCompositions(t *testing.T) {
	turn, _ := claudeHarness(t, RunSpec{})
	claudeFeed(turn,
		`{"type":"stream_event","event":{"type":"message_start","message":{"id":"m"}}}`,
		`{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","name":"Read","id":"a"}}}`,
		`{"type":"stream_event","event":{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","name":"Read","id":"b"}}}`,
		`{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","name":"Read","id":"b"}]}}`,
		`{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","name":"Read","id":"a"}]}}`,
		`{"type":"stream_event","event":{"type":"message_stop"}}`)
	if len(turn.events) != 4 {
		t.Fatalf("expected two starts and two calls, got %d events", len(turn.events))
	}
	first, second := <-turn.events, <-turn.events
	for _, start := range []Event{second, first} {
		call := <-turn.events
		if start.Kind != EventToolCallStart || call.Kind != EventToolCall || call.InvocationID != start.InvocationID || call.CompositionKey == "" || call.CompositionKey != start.CompositionKey {
			t.Fatalf("start %+v, call %+v", start, call)
		}
	}
}

// TestClaudePartialAbandonmentAndResidentRebind covers terminal and replacement boundaries.
func TestClaudePartialAbandonmentAndResidentRebind(t *testing.T) {
	for _, tc := range []struct{ end, outcome string }{
		{`{"type":"stream_event","event":{"type":"message_stop"}}`, "canceled"},
		{`{"type":"stream_event","event":{"type":"error"}}`, "failed"},
		{`{"type":"error"}`, "failed"},
		{`{"type":"assistant","message":{"id":"replacement","content":[]}}`, "canceled"},
		{`{"type":"result","is_error":true}`, "failed"},
	} {
		turn, _ := claudeHarness(t, RunSpec{})
		claudeFeed(turn, `{"type":"stream_event","event":{"type":"message_start","message":{"id":"m"}}}`,
			`{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"Bash","id":"x"}}}`, tc.end)
		if len(turn.events) != 2 {
			t.Fatal(len(turn.events))
		}
		start, end := <-turn.events, <-turn.events
		if end.Kind != EventToolCallAbandoned || end.Status != tc.outcome || start.CompositionKey != end.CompositionKey {
			t.Fatal(start, end)
		}
		next := claudeNewTurn(turn.callerCtx, turn.runCtx, turn.proc, turn.runCancel, "next", turn.spec, Profile{Logger: turn.logger}, true)
		if !turn.proc.bind(next) {
			t.Fatal("resident rebind failed")
		}
		next.proc.conv.reset(next, "turn-2")
		claudeFeed(next, `{"type":"stream_event","user_message_uuid":"turn-1","event":{"type":"content_block_start","content_block":{"type":"tool_use","id":"late"}}}`,
			`{"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"fallback"}]}}`,
			`{"type":"result","terminal_reason":"completed"}`)
		if len(next.events) != 2 || next.fallback != "fallback" {
			t.Fatal(next.fallback, len(next.events))
		}
	}
}

func TestClaudeSystemRecoveryAndDelegation(t *testing.T) {
	turn, _ := claudeHarness(t, RunSpec{})
	claudeFeed(turn, `{"type":"system","subtype":"api_retry","error_status":429,"error":"private prose"}`,
		`{"type":"system","subtype":"status","status":"compacting"}`,
		`{"type":"system","subtype":"status","status":null}`,
		`{"type":"system","subtype":"compact_boundary","compact_metadata":{"pre_tokens":320}}`,
		`{"type":"system","subtype":"api_retry","isReplay":true}`,
		`{"type":"assistant","message":{"id":"parent","content":[{"type":"tool_use","id":"agent","name":"Agent"}]}}`,
		`{"type":"assistant","parent_tool_use_id":"agent","message":{"id":"child","content":[{"type":"text","text":"child reply"}]}}`)
	now := time.Now()
	for i, raw := range []string{
		`{"type":"system","subtype":"task_progress","tool_use_id":"unknown"}`,
		`{"type":"system","subtype":"task_progress","tool_use_id":"agent","description":"private"}`,
		`{"type":"tool_progress","parent_tool_use_id":"agent","tool_use_id":"child"}`,
		`{"type":"tool_progress","parent_tool_use_id":"agent","tool_use_id":"child"}`,
	} {
		turn.dispatchFrame([]byte(raw), now.Add(time.Duration(i)*3*time.Second))
	}
	if len(turn.events) != 6 || turn.compactions != 1 || turn.preTokens == nil || *turn.preTokens != 320 || turn.fallback != "" {
		t.Fatal(len(turn.events), turn.compactions, turn.fallback)
	}
	retry, start, end, call := <-turn.events, <-turn.events, <-turn.events, <-turn.events
	if retry.Kind != EventRetry || retry.Diagnostics.Code != "" || *retry.Diagnostics.StatusCode != 429 || start.Kind != EventCompaction || start.Status != "" || end.Status != "succeeded" || call.ActivityKind != ActivityDelegation {
		t.Fatal(retry, start, end, call)
	}
	for range 2 {
		e := <-turn.events
		if e.Kind != EventToolProgress || e.InvocationID != "agent" || e.Body != "Running delegated task" {
			t.Fatal(e)
		}
	}
}
