package native

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"strings"

	"github.com/google/uuid"
)

// CompactResult is what one Runtime compaction of a parked session did.
type CompactResult struct {
	// Outcome is compacted, nothing_to_compact, no_process, canceled or failed.
	Outcome string
	// PreTokens is the context size the Runtime reported before it compacted.
	PreTokens *int64
	Model     string
	Usage     *TokenCount
	// UsageByModel preserves per-model token counts when compaction spans
	// multiple models instead of collapsing everything into the primary model.
	UsageByModel map[string]TokenCount
	Reason       string
}

func addTokenCount(dst *TokenCount, src TokenCount) {
	dst.Input += src.Input
	dst.CacheRead += src.CacheRead
	dst.CacheWrite += src.CacheWrite
	dst.Output += src.Output
	dst.Reasoning += src.Reasoning
}

func summarizeCompactUsage(usageMap map[string]TokenCount, primaryModel string) (string, *TokenCount, map[string]TokenCount) {
	byModel := make(map[string]TokenCount, len(usageMap))
	var sum TokenCount
	var unknownSum TokenCount
	for model, counts := range usageMap {
		if model == "" || model == claudeSyntheticModel {
			continue
		}
		out := max(counts.Output, 0)
		clean := TokenCount{
			Input:      max(counts.Input, 0),
			CacheRead:  max(counts.CacheRead, 0),
			CacheWrite: max(counts.CacheWrite, 0),
			Output:     out,
			Reasoning:  min(max(counts.Reasoning, 0), out),
		}
		if clean == (TokenCount{}) {
			continue
		}
		addTokenCount(&sum, clean)
		if model == "unknown" {
			addTokenCount(&unknownSum, clean)
			continue
		}
		existing := byModel[model]
		addTokenCount(&existing, clean)
		byModel[model] = existing
	}
	selectedModel := strings.TrimSpace(primaryModel)
	if selectedModel == "unknown" || selectedModel == claudeSyntheticModel {
		selectedModel = ""
	}
	if selectedModel == "" {
		selectedModel = sortedNamedUsageModel(byModel)
	}
	if sum == (TokenCount{}) {
		return selectedModel, nil, nil
	}
	if unknownSum != (TokenCount{}) && selectedModel != "" {
		merged := byModel[selectedModel]
		addTokenCount(&merged, unknownSum)
		byModel[selectedModel] = merged
	}
	if len(byModel) == 0 {
		byModel = nil
	}
	return selectedModel, &sum, byModel
}

func compactUsageByModel(model string, usage *TokenCount) map[string]TokenCount {
	model = strings.TrimSpace(model)
	if model == "" || usage == nil || *usage == (TokenCount{}) {
		return nil
	}
	return map[string]TokenCount{model: *usage}
}

func claudeShapeModel(shape *claudeShape) string {
	if shape == nil {
		return ""
	}
	for i := 0; i+1 < len(shape.args); i++ {
		if shape.args[i] == "--model" {
			return strings.TrimSpace(shape.args[i+1])
		}
	}
	return ""
}

// ParkedSession is a parked Codex, Claude, Pi, or Antigravity process taken
// out of its resident table for one compaction, so no Run can take it
// meanwhile.
type ParkedSession struct {
	codex       *codexProcess
	claude      *claudeProcess
	pi          *piProcess
	antigravity *acpProcess
	fence       releaseFence
	logger      *slog.Logger
}

// TakeParkedSession takes the process parked for an execution Context, or
// returns nil when none is. CompactWithPrepare must then be called exactly
// once.
func TakeParkedSession(runtimeType, contextKey string) *ParkedSession {
	session := &ParkedSession{logger: slog.Default().With("execution_context_key", contextKey)}
	var taken bool
	switch runtimeType {
	case "codex":
		session.codex, session.fence, taken = codexResidents.takeContext(contextKey, session.logger)
	case "claude":
		session.claude, session.fence, taken = claudeResidents.takeContext(contextKey, session.logger)
	case "pi":
		session.pi, session.fence, taken = piResidents.takeContext(contextKey, session.logger)
	case "antigravity":
		session.antigravity, session.fence, taken = antigravityResidents.takeContext(contextKey, session.logger)
	}
	if !taken {
		return nil
	}
	return session
}

// CompactWithPrepare runs the Runtime's own compaction of the session. A turn
// that ends cleanly parks the process back unchanged, so the next Run reuses
// it. The prepare hook applies to Pi compaction only: it runs after local
// pre-flight checks confirm the session can compact, receiving the active model
// observed from get_state (or launch), before the compact RPC is sent.
func (s *ParkedSession) CompactWithPrepare(ctx context.Context, instructions string, prepare func(ctx context.Context, modelID string) error) CompactResult {
	if s.pi != nil {
		if ctx.Err() != nil {
			s.retirePi()
			return compactContextResult(ctx)
		}
		return s.compactPi(ctx, instructions, prepare)
	}
	if s.antigravity != nil {
		return s.compactAntigravity(ctx, instructions)
	}
	var status, reason, model string
	var compactions int64
	var preTokens *int64
	var usage *TokenCount
	var usageByModel map[string]TokenCount
	if s.codex != nil {
		status, reason, compactions, model, usage, usageByModel = s.compactCodex(ctx)
	} else {
		status, reason, compactions, preTokens, model, usage, usageByModel = s.compactClaude(ctx, instructions)
	}
	attach := func(res CompactResult) CompactResult {
		if res.Outcome == "compacted" || usage != nil {
			res.Model = model
			res.Usage = usage
			res.UsageByModel = usageByModel
		}
		return res
	}
	switch {
	case status == statusCompleted && compactions > 0:
		return attach(CompactResult{Outcome: "compacted", PreTokens: preTokens})
	case status == statusCompleted && s.claude != nil:
		// Claude answers a session too short to compact without a boundary.
		return attach(CompactResult{Outcome: "nothing_to_compact"})
	case status == statusCompleted:
		return attach(CompactResult{Outcome: "failed", Reason: "Codex ended the compaction turn without compacting"})
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return attach(CompactResult{Outcome: "failed", Reason: "Session compaction deadline exceeded"})
	case ctx.Err() != nil:
		return attach(CompactResult{Outcome: "canceled", Reason: "Session compaction canceled"})
	}
	return attach(CompactResult{Outcome: "failed", Reason: reason})
}

// compactCodex runs thread/compact/start on the loaded thread. Codex reads
// its compact prompt from process config, so instructions do not apply.
func (s *ParkedSession) compactCodex(ctx context.Context) (status, reason string, compactions int64, model string, usage *TokenCount, usageByModel map[string]TokenCount) {
	proc := s.codex
	proc.mu.Lock()
	model = cmp.Or(strings.TrimSpace(proc.threadModel), strings.TrimSpace(proc.model))
	proc.mu.Unlock()
	op := newCodexOperation(proc, Profile{}, RunSpec{Model: model}, "", 0, false, true, s.logger)
	op.fence = s.fence
	// The parked thread already ran prior turns, so any timestamp-less rollout
	// records belong to earlier turns unless a newer boundary in this compaction appears.
	op.resumed = true
	proc.mu.Lock()
	proc.op = op
	proc.mu.Unlock()
	failure := op.compact(ctx)
	op.closeStream()
	op.mu.Lock()
	compactions = op.compactions
	op.mu.Unlock()
	parked := false
	if failure.status == statusCompleted {
		proc.mu.Lock()
		proc.op = nil
		proc.mu.Unlock()
		if parked = codexResidents.park(proc, s.fence, false, s.logger, nil); !parked {
			proc.mu.Lock()
			proc.op = op
			proc.mu.Unlock()
		}
	}
	if !parked {
		// Cleanup interrupts a compaction still running. The Operation stays
		// attached so that its turn/completed reaches the tracker.
		codexResidents.retire(proc)
		proc.mu.Lock()
		if proc.op == op {
			proc.op = nil
		}
		proc.mu.Unlock()
	}
	var out Outcome
	op.collectUsageContext(ctx, &out)
	model, usage, usageByModel = summarizeCompactUsage(out.Usage, model)
	return failure.status, failure.err, compactions, model, usage, usageByModel
}

// compact starts Codex's own compaction of the bound thread and waits for
// its turn. Initialize and binding are skipped: the parked process holds
// both.
func (op *codexOperation) compact(ctx context.Context) codexFailure {
	thread := op.proc.boundThread()
	op.mu.Lock()
	op.gateArmed = true
	op.mu.Unlock()
	op.proc.trackTurnStart(thread)
	_, _, err := op.proc.transport.call(ctx, "thread/compact/start", map[string]any{"threadId": thread},
		op.budget("thread/compact/start"), &codexCallHooks{observe: op.proc.trackTurnAck})
	if codexUnsent(err) {
		op.proc.untrackTurnStart()
	}
	if err != nil {
		select {
		case <-op.terminal:
			return op.terminalFailure()
		default:
		}
		if ctx.Err() != nil {
			return op.contextFailure(ctx)
		}
		return codexFailure{status: statusFailed, err: "codex thread/compact/start failed: " + err.Error()}
	}
	return op.waitTurn(ctx)
}

// compactClaude submits /compact as a turn of the parked conversation. A
// turn that does not park the process back ends with the process exit, so
// a later spawn on its session root never races it.
func (s *ParkedSession) compactClaude(ctx context.Context, instructions string) (status, reason string, compactions int64, preTokens *int64, model string, usage *TokenCount, usageByModel map[string]TokenCount) {
	p := s.claude
	p.mu.Lock()
	fallbackModel := cmp.Or(strings.TrimSpace(p.lastModel), claudeShapeModel(p.shape))
	p.mu.Unlock()
	runCtx, runCancel := context.WithCancel(ctx)
	turn := claudeNewTurn(ctx, runCtx, p, runCancel, strings.TrimSpace("/compact "+instructions), RunSpec{Model: fallbackModel}, Profile{Logger: s.logger}, true)
	turn.fence, turn.compaction = s.fence, true
	p.conv.reset(turn, uuid.NewString())
	p.stderrSnippet.Reset()
	if !p.bind(turn) {
		runCancel()
		claudeResidents.retire(p)
		return statusFailed, "Claude process ended before compaction", 0, nil, fallbackModel, nil, nil
	}
	go turn.watch()
	go turn.submitReused()
	for range turn.events {
	}
	out := <-turn.outcome
	if out.CompactionCount != nil {
		compactions = *out.CompactionCount
	}
	primaryModel := cmp.Or(fallbackModel, claudeTurnPrimaryModel("", turn.terminal, out.LastUsage, out.Usage, p.shape))
	model, usage, usageByModel = summarizeCompactUsage(out.Usage, primaryModel)
	return out.Status, out.Error, compactions, turn.preTokens, model, usage, usageByModel
}
