package native

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const codexPatchBodyLimit = 64 << 10

type codexItem struct {
	ID               string          `json:"id"`
	Type             string          `json:"type"`
	Text             string          `json:"text"`
	Phase            *string         `json:"phase"`
	Command          json.RawMessage `json:"command"`
	AggregatedOutput *string         `json:"aggregatedOutput"`
	Status           string          `json:"status"`
	ExitCode         *float64        `json:"exitCode"`
	Changes          []struct {
		Path string `json:"path"`
		Kind struct {
			Type     string  `json:"type"`
			MovePath *string `json:"move_path"`
		} `json:"kind"`
		Diff json.RawMessage `json:"diff"`
	} `json:"changes"`
	Server            string          `json:"server"`
	Tool              string          `json:"tool"`
	ReceiverThreadIDs []string        `json:"receiverThreadIds"`
	Arguments         json.RawMessage `json:"arguments"`
	DurationMs        *float64        `json:"durationMs"`
	DurationMs2       *float64        `json:"duration_ms"`
	Error             *struct {
		Message *string `json:"message"`
	} `json:"error"`
	Summary        []string        `json:"summary"`
	CommandActions json.RawMessage `json:"commandActions"`
	Query          json.RawMessage `json:"query"`
	Action         json.RawMessage `json:"action"`
	// ClientID is the client id of a userMessage, echoing a steer's.
	ClientID *string `json:"clientId"`
}

type codexNotification struct {
	ThreadID    string   `json:"threadId"`
	TurnID      string   `json:"turnId"`
	EmittedAtMs *float64 `json:"emittedAtMs"`
	Turn        struct {
		ID     string `json:"id"`
		Status string `json:"status"`
		Error  *struct {
			Message        string          `json:"message"`
			CodexErrorInfo json.RawMessage `json:"codexErrorInfo"`
		} `json:"error"`
		Usage json.RawMessage `json:"usage"`
	} `json:"turn"`
	Item         codexItem `json:"item"`
	ItemID       string    `json:"itemId"`
	SummaryIndex int       `json:"summaryIndex"`
	Delta        string    `json:"delta"`
	WillRetry    bool      `json:"willRetry"`
	Message      string    `json:"message"`
	Error        *struct {
		Message        string          `json:"message"`
		CodexErrorInfo json.RawMessage `json:"codexErrorInfo"`
	} `json:"error"`
	Plan []struct {
		Step   string `json:"step"`
		Status string `json:"status"`
	} `json:"plan"`
	Explanation *string         `json:"explanation"`
	TokenUsage  json.RawMessage `json:"tokenUsage"`
}

func (p *codexProcess) currentOp() *codexOperation {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.op
}

func (p *codexProcess) boundThread() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.threadID
}

// dispatchNotice filters a notification through the thread filter and
// the Operation's gate, then feeds the cleanup tracker and projection.
func (p *codexProcess) dispatchNotice(method string, params json.RawMessage) {
	op := p.currentOp()
	if op == nil {
		// A stop retried after the Operation detached still waits on the
		// tracker, so its notifications must keep reaching it.
		if n, turnID, ok := parseCodexNotice(method, params); ok {
			p.trackNotification(method, n.ThreadID, turnID, n.Item)
		}
		return
	}
	op.observed.Add(1)
	n, turnID, ok := parseCodexNotice(method, params)
	if !ok {
		return
	}
	if bound := p.boundThread(); n.ThreadID != "" && bound != "" && n.ThreadID != bound {
		return
	}
	if !op.admit(method, turnID, n.TurnID) {
		// A usage report outside the turn still moves the thread's total, so a
		// repeat of it inside the turn is not taken for a new request.
		if method == "thread/tokenUsage/updated" {
			if sum, ok := codexUsageTotal(n.TokenUsage); ok {
				p.advanceTotal(n.ThreadID, sum)
			}
		}
		return
	}
	p.trackNotification(method, n.ThreadID, turnID, n.Item)
	op.project(method, n)
}

// parseCodexNotice decodes a notification's params and resolves the turn it
// belongs to; ok is false for notifications the Daemon does not consume.
func parseCodexNotice(method string, params json.RawMessage) (*codexNotification, string, bool) {
	trimmed := bytes.TrimSpace(params)
	if len(trimmed) == 0 || trimmed[0] != '{' || strings.HasPrefix(method, "codex/event") {
		return nil, "", false
	}
	var n codexNotification
	if json.Unmarshal(trimmed, &n) != nil {
		return nil, "", false
	}
	turnID := n.TurnID
	if method == "turn/started" || method == "turn/completed" {
		turnID = n.Turn.ID
	}
	return &n, turnID, true
}

// admit applies the notification gate.
func (op *codexOperation) admit(method, turnID, errorTurnID string) bool {
	op.mu.Lock()
	defer op.mu.Unlock()
	if !op.gateArmed || op.gateClosed {
		return false
	}
	switch method {
	case "turn/started":
		if op.gateTurn != "" || turnID == "" {
			return false
		}
		op.gateTurn = turnID
		return true
	case "error":
		return errorTurnID == "" || op.gateTurn == "" || errorTurnID == op.gateTurn
	}
	if op.gateTurn == "" {
		return false
	}
	if method == "turn/completed" {
		if turnID != op.gateTurn {
			return false
		}
		op.gateClosed = true
		return true
	}
	return turnID == "" || turnID == op.gateTurn
}

// codexModelOutput reports a notification that shows model output. A tool
// item starts when its execution starts, which can follow the response (for
// example after an approval), so only reasoning, messages and plans count.
func codexModelOutput(method, itemType string) bool {
	switch method {
	case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/agentMessage/delta":
		return true
	case "item/started", "item/completed":
		return itemType == "agentMessage" || itemType == "reasoning" || itemType == "plan"
	}
	return false
}

// codexToolItem reports an item whose completion is a tool result the next
// model request waits for.
func codexToolItem(itemType string) bool {
	switch itemType {
	case "agentMessage", "reasoning", "userMessage", "hookPrompt", "plan", "contextCompaction":
		return false
	}
	return true
}

func (op *codexOperation) project(method string, n *codexNotification) {
	if codexModelOutput(method, n.Item.Type) {
		op.requests.item("", time.Now())
	}
	switch method {
	case "turn/started":
		op.turnStarted(n)
	case "turn/completed":
		op.turnFinished(n)
	case "thread/tokenUsage/updated":
		op.observeTokenUsage(n.ThreadID, n.TokenUsage)
	case "error":
		op.errorNotification(n)
	case "turn/plan/updated":
		steps := make([]any, 0, len(n.Plan))
		for _, step := range n.Plan {
			steps = append(steps, map[string]any{"content": step.Step, "status": codexStatus(step.Status)})
		}
		input := map[string]any{"steps": steps}
		if n.Explanation != nil {
			input["explanation"] = *n.Explanation
		}
		op.emit(Event{Kind: EventPlan, Input: input})
	case "item/commandExecution/outputDelta", "item/fileChange/patchUpdated", "item/mcpToolCall/progress", "turn/diff/updated":
		last, open := op.toolProgress[n.ItemID]
		if method != "turn/diff/updated" && !open {
			return
		}
		now := time.Now()
		if op.noteProgress(now) {
			op.emit(Event{Kind: EventStatus, Status: "working"})
		}
		if method != "turn/diff/updated" && now.Sub(last) >= 5*time.Second {
			op.reportToolProgress(method, n.ItemID, now)
		}
	case "item/agentMessage/delta":
		now := time.Now()
		if op.noteProgress(now) {
			op.emit(Event{Kind: EventStatus, Status: "working"})
		}
		phase := op.messagePhases[n.ItemID]
		if n.ItemID != "" && !op.itemsDone[n.ItemID] && op.respondingItem != n.ItemID && (phase == "" || phase == "final_answer") && strings.TrimSpace(n.Delta) != "" {
			op.respondingItem = n.ItemID
			op.emit(Event{Kind: EventResponding, ObservedAt: now})
		}
	case "item/reasoning/summaryTextDelta":
		if n.ItemID == "" || op.itemsDone[n.ItemID] {
			return
		}
		op.noteProgress(time.Now())
		op.emit(Event{Kind: EventReasoning, ID: n.ItemID, SummaryIndex: &n.SummaryIndex, Body: n.Delta})
	case "item/reasoning/textDelta":
		op.noteProgress(time.Now())
		op.emit(Event{Kind: EventReasoning, ID: n.ItemID})
	case "item/started", "item/completed":
		op.item(method, &n.Item)
	}
}

// Only the reader projects item notifications. Each open item owns its
// throttle, so a noisy command cannot hide a concurrent tool's activity.
func (op *codexOperation) reportToolProgress(method, itemID string, now time.Time) {
	var detail string
	switch method {
	case "item/commandExecution/outputDelta":
		detail = "Receiving output"
	case "item/fileChange/patchUpdated":
		detail = "Applying patch"
	case "item/mcpToolCall/progress":
		detail = "Running tool"
	}
	op.toolProgress[itemID] = now
	op.emit(Event{Kind: EventToolProgress, InvocationID: itemID, Body: detail, ObservedAt: now})
}

func (op *codexOperation) turnStarted(n *codexNotification) {
	now := time.Now()
	op.mu.Lock()
	op.turnID = n.Turn.ID
	op.itemsDone = map[string]bool{}
	op.messagePhases = map[string]string{}
	op.respondingItem = ""
	op.steerable = true
	if op.turnStartedAt.IsZero() {
		op.turnStartedAt = now
	}
	if now.After(op.lastProgressAt) {
		op.lastProgressAt = now
	}
	op.mu.Unlock()
	op.wakeState()
	thread := op.proc.boundThread()
	if n.EmittedAtMs != nil && *n.EmittedAtMs >= 0 {
		op.logger.Info("codex turn/started emitted", "thread_id", thread, "turn_id", n.Turn.ID, "emitted_at_unix_ms", int64(*n.EmittedAtMs))
	}
	recordTiming(op.logger, now, "codex turn/started received", "thread_id", thread, "turn_id", n.Turn.ID)
	op.requests.begin("", now)
	reused := op.reused
	op.emit(Event{Kind: EventStatus, Status: "running", SessionID: thread, TurnID: n.Turn.ID, ProcessReused: &reused, SentAt: now})
}

func (op *codexOperation) turnFinished(n *codexNotification) {
	op.mu.Lock()
	if op.terminalSeen {
		op.mu.Unlock()
		return
	}
	op.terminalSeen = true
	op.steerable = false
	status := n.Turn.Status
	if status == "failed" {
		message := "Codex turn failed"
		var diagnostics RuntimeFailureDiagnostics
		if n.Turn.Error != nil {
			if trimmed := strings.TrimSpace(n.Turn.Error.Message); trimmed != "" {
				message = trimmed
			}
			diagnostics = codexErrorDiagnostics(n.Turn.Error.CodexErrorInfo)
		}
		failureCode := ""
		if codexGenericDiagnostic(diagnostics) && !op.lastRetryDiag.empty() {
			if retryCode := op.lastRetryDiag.FailureCode(); retryCode != "" {
				diagnostics = op.lastRetryDiag
				failureCode = retryCode
			}
		}
		op.setTurnErrorLocked(message, failureCode, diagnostics)
	}
	if usage, ok := codexLiveUsage(n.Turn.Usage); ok {
		op.liveUsage, op.lastUsage = &usage, &usage
	}
	switch status {
	case "cancelled", "canceled", "aborted", "interrupted":
		op.terminalAborted = true
	}
	close(op.terminal)
	op.mu.Unlock()
	recordTiming(op.logger, time.Now(), timingCodexTurnCompleted, "thread_id", op.proc.boundThread(), "turn_id", n.Turn.ID, "status", status)
}

func (op *codexOperation) errorNotification(n *codexNotification) {
	message := strings.TrimSpace(n.Message)
	var info json.RawMessage
	if n.Error != nil {
		if trimmed := strings.TrimSpace(n.Error.Message); trimmed != "" {
			message = trimmed
		}
		info = n.Error.CodexErrorInfo
	}
	diagnostics := codexErrorDiagnostics(info)
	op.logger.Warn("codex error notification", "message", sanitizeDiagnostic(message), "error_code", diagnostics.Code, "will_retry", n.WillRetry)
	if n.WillRetry {
		now := time.Now()
		// Carry only structured, allowlisted diagnostics on public retry events;
		// raw upstream error details stay off shared Room activity payloads.
		event := Event{
			Kind:        EventRetry,
			Diagnostics: diagnostics.Sanitized(),
			ObservedAt:  now,
		}
		op.noteRetry(now, message, diagnostics)
		op.emit(event)
		return
	}
	if message == "" {
		message = "Codex reported a terminal protocol error"
	}
	op.recordTurnFailure(message, "", diagnostics)
	op.noteProgress(time.Now())
}

func (op *codexOperation) item(method string, item *codexItem) {
	started := method == "item/started"
	if !started {
		op.mu.Lock()
		if item.ID != "" && op.itemsDone[item.ID] {
			op.mu.Unlock()
			return
		}
		if item.ID != "" {
			op.itemsDone[item.ID] = true
		}
		op.mu.Unlock()
	}
	if item.ID != "" {
		switch item.Type {
		case "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall":
			if !started {
				delete(op.toolProgress, item.ID)
			} else if _, open := op.toolProgress[item.ID]; !open {
				op.toolProgress[item.ID] = time.Time{}
			}
		}
	}
	// Input echoes (userMessage, hookPrompt) arrive right after turn/started
	// before any model request succeeds; they are not model progress.
	wasRetry := false
	if item.Type != "userMessage" && item.Type != "hookPrompt" {
		wasRetry = op.noteProgress(time.Now())
	}
	if codexToolItem(item.Type) {
		if started {
			op.requests.call("")
		} else {
			op.requests.ready("", time.Now())
		}
	}
	switch item.Type {
	case "userMessage":
		if item.ClientID != nil {
			op.consumeSteer(*item.ClientID)
		}
	case "collabAgentToolCall":
		// The prompt and receiver identities belong to the delegated conversation.
		name := "collab_agent"
		switch item.Tool {
		case "spawnAgent", "sendInput", "resumeAgent", "wait", "closeAgent":
			name = item.Tool
		}
		event := Event{Kind: EventToolCall, ToolName: name, InvocationID: item.ID, ActivityKind: ActivityDelegation}
		if started {
			event.Input = map[string]any{"receiver_count": len(item.ReceiverThreadIDs)}
		} else {
			event.Kind, event.Status = EventToolOutput, codexStatus(item.Status)
		}
		op.emit(event)
	case "contextCompaction":
		event := Event{Kind: EventCompaction}
		if !started {
			op.mu.Lock()
			op.compactions++
			op.mu.Unlock()
			event.Status = "succeeded"
			switch status := codexStatus(item.Status); status {
			case "failed", "canceled", "declined":
				event.Status = status
			}
		}
		op.emit(event)
	case "reasoning":
		if !started {
			op.emit(Event{Kind: EventReasoning, ID: item.ID, Complete: true, Summary: item.Summary})
			return
		}
		if wasRetry {
			op.emit(Event{Kind: EventStatus, Status: "working"})
		}
	case "agentMessage":
		phase := op.messagePhases[item.ID]
		if item.Phase != nil {
			phase = *item.Phase
		}
		if started && phase != "" {
			if op.messagePhases == nil {
				op.messagePhases = make(map[string]string)
			}
			op.messagePhases[item.ID] = phase
		} else if !started {
			delete(op.messagePhases, item.ID)
		}
		if started || item.Text == "" {
			if wasRetry {
				op.emit(Event{Kind: EventStatus, Status: "working"})
			}
			return
		}
		op.emit(Event{Kind: EventText, ID: item.ID, Body: item.Text})
		if phase == "" || phase == "final_answer" {
			op.mu.Lock()
			op.answer = item.Text
			op.mu.Unlock()
		}
	case "commandExecution":
		if started {
			var command any
			_ = json.Unmarshal(item.Command, &command)
			input := map[string]any{"command": command}
			kind := codexCommandActivity(item.CommandActions, input)
			op.emit(Event{Kind: EventToolCall, ToolName: "exec_command", InvocationID: item.ID, Input: input, ActivityKind: kind})
			return
		}
		status := codexStatus(item.Status)
		if item.ExitCode != nil && *item.ExitCode != 0 {
			status = "failed"
		}
		output := ""
		if item.AggregatedOutput != nil {
			output = *item.AggregatedOutput
		}
		op.emit(Event{Kind: EventToolOutput, ToolName: "exec_command", InvocationID: item.ID, Output: output, Status: status})
	case "fileChange":
		if started {
			op.emit(Event{Kind: EventToolCall, ToolName: "patch_apply", InvocationID: item.ID, Input: codexFileChangeArgs(item), ActivityKind: ActivityFileChange})
			return
		}
		status := codexStatus(item.Status)
		op.emit(Event{Kind: EventToolOutput, ToolName: "patch_apply", InvocationID: item.ID, Status: status,
			Output: fmt.Sprintf("%s: %d file changes", status, len(item.Changes)), ActivityKind: ActivityFileChange})
	case "webSearch":
		input, kind := codexWebSearchInput(item)
		if started {
			op.emit(Event{Kind: EventToolCall, ToolName: "web_search", InvocationID: item.ID, Input: input, ActivityKind: kind})
			return
		}
		output := codexJSONString(item.Query)
		if output == "" {
			output, _ = input["query"].(string)
		}
		if output == "" {
			output, _ = input["url"].(string)
		}
		op.emit(Event{Kind: EventToolOutput, ToolName: "web_search", InvocationID: item.ID, Input: input, Output: output,
			Status: codexStatus(item.Status), ActivityKind: kind})
	case "mcpToolCall", "dynamicToolCall":
		name := item.Tool
		if name == "" {
			name = "mcp_tool"
		}
		kind := activityForMCPServer(item.Server)
		if started {
			var arguments any
			_ = json.Unmarshal(item.Arguments, &arguments)
			op.emit(Event{Kind: EventToolCall, ToolName: name, InvocationID: item.ID,
				Input: redact.InputMap(map[string]any{"server": item.Server, "arguments": arguments}), ActivityKind: kind})
			return
		}
		status := codexStatus(item.Status)
		if status == "" {
			status = "completed"
		}
		output := status
		duration := item.DurationMs
		if duration == nil {
			duration = item.DurationMs2
		}
		if duration != nil && *duration > 0 {
			output += fmt.Sprintf("\nduration: %d ms", int64(*duration))
		}
		if item.Error != nil && item.Error.Message != nil {
			output += "\nerror: " + sanitizeDiagnostic(*item.Error.Message)
		}
		op.emit(Event{Kind: EventToolOutput, ToolName: name, InvocationID: item.ID, Output: output, Status: status, ActivityKind: kind})
	default:
		// Any other non-input item (such as "plan") already cleared op.inRetry
		// via noteProgress; emit working so the Room closes the retry banner.
		if wasRetry {
			op.emit(Event{Kind: EventStatus, Status: "working"})
		}
	}
}

func codexStatus(status string) string {
	switch status {
	case "inProgress":
		return "in_progress"
	case "cancelled", "canceled":
		return "canceled"
	default:
		return status
	}
}

// codexFileChangeArgs builds the redacted, size-capped patch preview.
func codexFileChangeArgs(item *codexItem) map[string]any {
	var changes []any
	originalBytes := 0
	for _, change := range item.Changes {
		if change.Path == "" {
			continue
		}
		entry := map[string]any{"path": change.Path, "kind": change.Kind.Type}
		if change.Kind.MovePath != nil {
			entry["move_path"] = *change.Kind.MovePath
		}
		var diff string
		if json.Unmarshal(change.Diff, &diff) == nil {
			originalBytes += len(diff)
			switch change.Kind.Type {
			case "add", "delete":
				entry["content"] = diff
			default:
				if change.Kind.MovePath != nil {
					diff = strings.TrimSuffix(diff, "\n\nMoved to: "+*change.Kind.MovePath)
				}
				entry["diff"] = diff
			}
		}
		changes = append(changes, entry)
	}
	if len(changes) == 0 {
		return nil
	}
	input := redact.InputMap(map[string]any{"changes": changes})
	remaining := codexPatchBodyLimit
	truncated := false
	redacted, _ := input["changes"].([]any)
	for _, raw := range redacted {
		entry, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		for _, key := range []string{"content", "diff"} {
			body, ok := entry[key].(string)
			if !ok {
				continue
			}
			if len(body) <= remaining {
				remaining -= len(body)
				continue
			}
			cut := remaining
			for cut > 0 && !utf8.RuneStart(body[cut]) {
				cut--
			}
			entry[key] = body[:cut]
			entry["truncated"] = true
			remaining = 0
			truncated = true
		}
	}
	if truncated {
		input["truncated"] = true
		input["original_bytes"] = originalBytes
	}
	return input
}

// answerServerCall answers app-server requests. The reader goroutine
// never blocks here: replies go through the bounded queue.
func (p *codexProcess) answerServerCall(id json.RawMessage, method string, params json.RawMessage) {
	op := p.currentOp()
	reviewed := op != nil && op.reviewed
	switch method {
	case "item/commandExecution/requestApproval", "execCommandApproval", "item/fileChange/requestApproval", "applyPatchApproval":
		decision := "accept"
		if reviewed {
			decision = "decline"
		}
		p.transport.reply(id, map[string]any{"decision": decision}, nil)
		return
	case "item/permissions/requestApproval":
		granted := map[string]any{}
		if !reviewed {
			var request struct {
				Permissions map[string]json.RawMessage `json:"permissions"`
			}
			_ = json.Unmarshal(params, &request)
			for _, key := range []string{"network", "fileSystem"} {
				if value, ok := request.Permissions[key]; ok && !bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
					granted[key] = value
				}
			}
		}
		p.transport.reply(id, map[string]any{"permissions": granted, "scope": "turn"}, nil)
		return
	case "mcpServer/elicitation/request":
		action := "accept"
		if reviewed {
			action = "decline"
		}
		p.transport.reply(id, map[string]any{"action": action, "content": nil, "_meta": nil}, nil)
		return
	case "item/tool/requestUserInput":
		if op != nil && op.bridge != nil {
			op.question(id, params)
			return
		}
		// Without a bridge nobody can answer; the turn goes on and the
		// question travels in the final reply instead.
		p.transport.reply(id, nil, &codexRPCError{Code: -32601, Message: codexUnansweredQuestionMessage})
		return
	}
	text := "unsupported codex app-server request: " + method
	p.transport.reply(id, nil, &codexRPCError{Code: -32601, Message: text})
	if op != nil {
		op.recordTurnFailure(text, "protocol_incompatible", RuntimeFailureDiagnostics{})
	}
}

// question posts native questions through the human interaction bridge.
func (op *codexOperation) question(id json.RawMessage, params json.RawMessage) {
	var request struct {
		TurnID    string          `json:"turnId"`
		Questions []codexQuestion `json:"questions"`
	}
	_ = json.Unmarshal(params, &request)
	form, ok := codexQuestionRequest(request.Questions)
	if !ok {
		op.proc.transport.reply(id, nil, &codexRPCError{Code: codexSecretQuestionCode, Message: codexSecretQuestionMessage})
		return
	}
	respond := func(payload json.RawMessage) error {
		op.mu.Lock()
		live := op.steerable && (request.TurnID == "" || request.TurnID == op.turnID)
		op.mu.Unlock()
		if !live {
			return questionTurnEnded()
		}
		answers, err := codexQuestionAnswers(request.Questions, payload)
		if err != nil {
			return err
		}
		op.proc.transport.reply(id, answers, nil)
		return nil
	}
	if err := op.bridge.Request(codexQuestionRequestID(id), form, respond); err != nil {
		op.recordTurnFailure(err.Error(), "", RuntimeFailureDiagnostics{})
		op.proc.transport.reply(id, nil, &codexRPCError{Code: codexQuestionRefusedCode, Message: err.Error()})
	}
}
