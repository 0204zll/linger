package native

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
)

// modelSessionFake is an in-process app-server: it records every request
// and answers each turn with the scripted reply.
type modelSessionFake struct {
	mu       sync.Mutex
	writeMu  sync.Mutex
	out      io.Writer
	requests []map[string]any
	replies  map[string]any
	threads  int
	// next scripts the coming turns; an empty script answers "ok".
	next []modelSessionTurn
	// gate holds a gated turn open until it is closed.
	gate        chan struct{}
	started     chan struct{}
	turnStarted chan struct{}
	exited      chan struct{}
}

type modelSessionTurn struct {
	text   string
	input  int64
	status string
	gated  bool
	// ask sends an approval request before the answer.
	ask bool
	// retry sends an error Codex retries itself before the turn goes on.
	retry string
	// deltas stream the reply before the gate.
	deltas []string
	// tokenUsageBeforeGate overrides the camelCase last token usage and emits
	// thread/tokenUsage/updated before deltas so interrupted or killed turns
	// preserve observed usage deterministically.
	tokenUsageBeforeGate map[string]any
	// skipTokenUpdate omits thread/tokenUsage/updated so turn/completed usage
	// fallback can be tested directly.
	skipTokenUpdate bool
	// turnUsage attaches usage to turn/completed.
	turnUsage map[string]any
	// dropTransport closes the fake stdout pipe right after deltas and live
	// token usage are emitted, before turn/completed.
	dropTransport bool
	// closeAfterComplete closes the fake stdout pipe immediately after
	// turn/completed so turn.done and transport.dead race in runTurn.
	closeAfterComplete bool
	// turnStartGate delays the turn/start RPC result until closed.
	turnStartGate chan struct{}
}

func newModelSessionFake() *modelSessionFake {
	return &modelSessionFake{
		replies:     map[string]any{},
		gate:        make(chan struct{}),
		started:     make(chan struct{}, 8),
		turnStarted: make(chan struct{}, 8),
	}
}

// start is a CodexModelSessions start function that runs a fresh fake
// process on the shared recorder.
func (f *modelSessionFake) start(ctx context.Context, _ CodexModelRuntime) (*codexModelServer, error) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	f.mu.Lock()
	f.out = stdoutW
	exited := make(chan struct{})
	f.exited = exited
	f.mu.Unlock()
	go func() {
		defer close(exited)
		defer stdoutW.Close()
		scanner := bufio.NewScanner(stdinR)
		scanner.Buffer(make([]byte, 0, 64<<10), 4<<20)
		for scanner.Scan() {
			var message map[string]any
			if json.Unmarshal(scanner.Bytes(), &message) != nil {
				continue
			}
			f.handle(stdoutW, message)
		}
	}()
	server := newCodexModelServer(newCodexTransport(stdinW), func() { _ = stdinR.Close() }, newErrorTail(nil, defaultStderrTail))
	server.onTurnStarted = func() { f.turnStarted <- struct{}{} }
	go server.serve(func() error { <-exited; return nil }, stdoutR)
	if err := server.initialize(ctx); err != nil {
		server.stop()
		return nil, err
	}
	return server, nil
}

func (f *modelSessionFake) send(out io.Writer, message map[string]any) {
	message["jsonrpc"] = "2.0"
	line, _ := json.Marshal(message)
	f.writeMu.Lock()
	_, _ = out.Write(append(line, '\n'))
	f.writeMu.Unlock()
}

func (f *modelSessionFake) handle(out io.Writer, message map[string]any) {
	method, _ := message["method"].(string)
	id, hasID := message["id"]
	f.mu.Lock()
	if method != "" {
		f.requests = append(f.requests, message)
	} else if hasID {
		f.replies[string(mustMarshal(id))] = message["result"]
	}
	f.mu.Unlock()
	params, _ := message["params"].(map[string]any)
	switch method {
	case "initialize", "thread/unsubscribe":
		f.send(out, map[string]any{"id": id, "result": map[string]any{}})
	case "thread/start":
		f.mu.Lock()
		f.threads++
		thread := "thread-" + string(rune('0'+f.threads))
		f.mu.Unlock()
		f.send(out, map[string]any{"id": id, "result": map[string]any{"thread": map[string]any{"id": thread}, "model": "gpt-fake"}})
	case "turn/start":
		thread, _ := params["threadId"].(string)
		f.mu.Lock()
		turn := modelSessionTurn{text: `{"ok":true}`, input: 1000, status: "completed"}
		if len(f.next) > 0 {
			turn, f.next = f.next[0], f.next[1:]
		}
		exited := f.exited
		f.mu.Unlock()
		if turn.turnStartGate != nil {
			go f.finish(out, thread, turn)
			go func() {
				select {
				case <-turn.turnStartGate:
					f.send(out, map[string]any{"id": id, "result": map[string]any{"turn": map[string]any{"id": "turn-1"}}})
				case <-exited:
				}
			}()
			break
		}
		f.send(out, map[string]any{"id": id, "result": map[string]any{"turn": map[string]any{"id": "turn-1"}}})
		go f.finish(out, thread, turn)
	case "turn/interrupt":
		thread, _ := params["threadId"].(string)
		f.send(out, map[string]any{"id": id, "result": map[string]any{}})
		f.send(out, map[string]any{"method": "turn/completed", "params": map[string]any{"threadId": thread, "turn": map[string]any{"id": "turn-1", "status": "interrupted"}}})
	}
}

func (f *modelSessionFake) finish(out io.Writer, thread string, turn modelSessionTurn) {
	if turn.retry != "" {
		f.send(out, map[string]any{"method": "error", "params": map[string]any{"threadId": thread, "willRetry": true, "error": map[string]any{"message": turn.retry}}})
	}
	sendLastUsage := func() {
		last := turn.tokenUsageBeforeGate
		if last == nil {
			last = map[string]any{"inputTokens": turn.input, "cachedInputTokens": turn.input - 100, "outputTokens": 10}
		}
		f.send(out, map[string]any{"method": "thread/tokenUsage/updated", "params": map[string]any{"threadId": thread, "tokenUsage": map[string]any{
			"total": map[string]any{"inputTokens": turn.input, "cachedInputTokens": 0, "outputTokens": 10},
			"last":  last,
		}}})
	}
	if turn.tokenUsageBeforeGate != nil && !turn.skipTokenUpdate {
		sendLastUsage()
	}
	for _, delta := range turn.deltas {
		f.send(out, map[string]any{"method": "item/agentMessage/delta", "params": map[string]any{"threadId": thread, "itemId": "item-1", "delta": delta}})
	}
	if turn.dropTransport {
		f.started <- struct{}{}
		if closer, ok := out.(io.Closer); ok {
			_ = closer.Close()
		}
		return
	}
	f.started <- struct{}{}
	if turn.gated {
		<-f.gate
	}
	if turn.ask {
		f.send(out, map[string]any{"id": 99, "method": "item/commandExecution/requestApproval", "params": map[string]any{"threadId": thread}})
	}
	if turn.status == "" {
		turn.status = "completed"
	}
	f.send(out, map[string]any{"method": "item/completed", "params": map[string]any{"threadId": thread, "item": map[string]any{"type": "agentMessage", "text": turn.text, "phase": "final_answer"}}})
	if turn.tokenUsageBeforeGate == nil && !turn.skipTokenUpdate {
		sendLastUsage()
	}
	completedTurn := map[string]any{"id": "turn-1", "status": turn.status}
	if turn.turnUsage != nil {
		completedTurn["usage"] = turn.turnUsage
	}
	f.send(out, map[string]any{"method": "turn/completed", "params": map[string]any{"threadId": thread, "turn": completedTurn}})
	if turn.closeAfterComplete {
		if closer, ok := out.(io.Closer); ok {
			_ = closer.Close()
		}
	}
}

func (f *modelSessionFake) methods(method string) []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []map[string]any
	for _, request := range f.requests {
		if request["method"] == method {
			found = append(found, request)
		}
	}
	return found
}

func (f *modelSessionFake) script(turns ...modelSessionTurn) {
	f.mu.Lock()
	f.next = append(f.next, turns...)
	f.mu.Unlock()
}

func mustMarshal(value any) []byte {
	encoded, _ := json.Marshal(value)
	return encoded
}

func modelSessionCall(session string) CodexModelCall {
	return CodexModelCall{
		Session: session, Instructions: "You judge permissions.", Input: "<action/>",
		OutputSchema: json.RawMessage(`{"type":"object"}`), Effort: "low",
	}
}

func newTestModelSessions(fake *modelSessionFake) *CodexModelSessions {
	sessions := &CodexModelSessions{start: fake.start}
	return sessions
}

func TestCodexModelSessionsKeepOneThreadPerSession(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	runtime := CodexModelRuntime{Executable: "codex", Version: "0.165.0", Dir: "/work"}
	for range 2 {
		answer, err := sessions.Run(context.Background(), runtime, modelSessionCall("context-a"))
		if err != nil || answer.Text != `{"ok":true}` || answer.Model != "gpt-fake" || answer.Input != 1000 || answer.CachedInput != 900 || answer.Output != 10 {
			t.Fatalf("answer %+v err=%v", answer, err)
		}
	}
	starts := fake.methods("thread/start")
	if len(starts) != 1 || len(fake.methods("turn/start")) != 2 {
		t.Fatalf("thread/start %d, turn/start %d", len(starts), len(fake.methods("turn/start")))
	}
	params := starts[0]["params"].(map[string]any)
	if params["baseInstructions"] != "You judge permissions." || params["approvalPolicy"] != "never" || params["sandbox"] != "read-only" || params["ephemeral"] != true || params["cwd"] != "/work" {
		t.Fatalf("thread/start params %v", params)
	}
	turn := fake.methods("turn/start")[0]["params"].(map[string]any)
	if turn["effort"] != "low" || turn["outputSchema"].(map[string]any)["type"] != "object" {
		t.Fatalf("turn/start params %v", turn)
	}
	if input := turn["input"].([]any)[0].(map[string]any); input["text"] != "<action/>" {
		t.Fatalf("turn input %v", input)
	}
	// Another session, and changed instructions, each get their own thread.
	if _, err := sessions.Run(context.Background(), runtime, modelSessionCall("context-b")); err != nil {
		t.Fatal(err)
	}
	changed := modelSessionCall("context-a")
	changed.Instructions = "A newer policy."
	if _, err := sessions.Run(context.Background(), runtime, changed); err != nil {
		t.Fatal(err)
	}
	if got := len(fake.methods("thread/start")); got != 3 {
		t.Fatalf("thread/start %d, want 3", got)
	}
}

func TestCodexModelSessionsReportABusyThread(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	fake.script(modelSessionTurn{text: `{"ok":1}`, input: 100, gated: true})
	done := make(chan error, 1)
	go func() {
		_, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a"))
		done <- err
	}()
	<-fake.started
	if _, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a")); !errors.Is(err, ErrCodexModelSessionBusy) {
		t.Fatalf("second call of a busy session: %v", err)
	}
	if _, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-b")); err != nil {
		t.Fatalf("another session waited for the busy one: %v", err)
	}
	close(fake.gate)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestCodexModelSessionsRetireLargeAndFailedThreads(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	sessions.MaxInputTokens = 5000
	defer sessions.Close()
	fake.script(
		modelSessionTurn{text: `{"ok":1}`, input: 6000},
		modelSessionTurn{status: "failed"},
		modelSessionTurn{text: `{"ok":2}`, input: 100},
	)
	for _, wantErr := range []bool{false, true, false} {
		if _, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a")); (err != nil) != wantErr {
			t.Fatalf("err=%v, want error %v", err, wantErr)
		}
	}
	if got := len(fake.methods("thread/start")); got != 3 {
		t.Fatalf("thread/start %d, want a new thread after the large and the failed turn", got)
	}
	deadline := time.Now().Add(2 * time.Second)
	for len(fake.methods("thread/unsubscribe")) < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := len(fake.methods("thread/unsubscribe")); got != 2 {
		t.Fatalf("thread/unsubscribe %d, want 2", got)
	}
}

func TestCodexModelSessionsRestartAfterIdleAndExit(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	sessions.Idle = 20 * time.Millisecond
	defer sessions.Close()
	if _, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a")); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	exited := fake.exited
	fake.mu.Unlock()
	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		t.Fatal("the idle process did not stop")
	}
	sessions.mu.Lock()
	sessions.Idle = time.Hour
	sessions.mu.Unlock()
	if _, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a")); err != nil {
		t.Fatal(err)
	}
	if got := len(fake.methods("initialize")); got != 2 {
		t.Fatalf("initialize %d, want a second process", got)
	}
	// A process that exits on its own is replaced as well.
	sessions.mu.Lock()
	server := sessions.server
	sessions.mu.Unlock()
	server.transport.closeInput()
	<-server.exited
	if _, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a")); err != nil {
		t.Fatal(err)
	}
	if got := len(fake.methods("initialize")); got != 3 {
		t.Fatalf("initialize %d, want a third process", got)
	}
	// Another Codex version also starts a new process.
	if _, err := sessions.Run(context.Background(), CodexModelRuntime{Version: "0.166.0"}, modelSessionCall("context-a")); err != nil {
		t.Fatal(err)
	}
	if got := len(fake.methods("initialize")); got != 4 {
		t.Fatalf("initialize %d, want a fourth process", got)
	}
}

func TestCodexModelSessionsDeclineServerRequestsAndInterruptOnCancel(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	fake.script(modelSessionTurn{text: `{"ok":1}`, input: 100, ask: true})
	if _, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a")); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		fake.mu.Lock()
		reply, ok := fake.replies["99"]
		fake.mu.Unlock()
		if ok {
			if decision := reply.(map[string]any)["decision"]; decision != "decline" {
				t.Fatalf("approval answered %v", reply)
			}
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	fake.mu.Lock()
	_, answered := fake.replies["99"]
	fake.mu.Unlock()
	if !answered {
		t.Fatal("the approval request was not answered")
	}
	// Drain the signals emitted by the first turn before starting the gated one.
	<-fake.started
	<-fake.turnStarted

	fake.script(modelSessionTurn{text: `{"ok":2}`, input: 100, gated: true})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := sessions.Run(ctx, CodexModelRuntime{}, modelSessionCall("context-a"))
		done <- err
	}()
	select {
	case <-fake.started:
	case <-time.After(5 * time.Second):
		t.Fatal("gated turn did not start in time")
	}
	select {
	case <-fake.turnStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("turn/start reply did not arrive in time")
	}
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled call: %v", err)
	}
	if got := fake.methods("turn/interrupt"); len(got) != 1 || !strings.HasPrefix(got[0]["params"].(map[string]any)["threadId"].(string), "thread-") {
		t.Fatalf("turn/interrupt %v", got)
	}
	close(fake.gate)
}

func TestCodexModelSessionsLogARetryingAndUnfinishedTurn(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	defer slog.SetDefault(previous)
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	defer close(fake.gate)
	fake.script(modelSessionTurn{text: `{"ok":1}`, input: 100, gated: true, retry: "stream disconnected; retrying 1/5"})
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if _, err := sessions.Run(ctx, CodexModelRuntime{}, modelSessionCall("context-a")); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timed-out call: %v", err)
	}
	text := logs.String()
	for _, want := range []string{
		`phase=codex_retrying`, `message="stream disconnected; retrying 1/5"`,
		`phase=turn_unfinished`, `last_event=error`, `quiet_ms=`,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("log lacks %s:\n%s", want, text)
		}
	}
}

func TestCodexModelSessionsInterruptAReplyPastItsOutputLimit(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	defer close(fake.gate)
	fake.script(modelSessionTurn{text: `{"ok":1}`, input: 100, gated: true, deltas: []string{"ab", "abababababab", "abababababab"}})
	call := modelSessionCall("context-a")
	call.MaxOutputChars = 20
	answer, err := sessions.Run(context.Background(), CodexModelRuntime{}, call)
	if !errors.Is(err, ErrCodexModelOutputLimit) {
		t.Fatalf("over-limit call: %v", err)
	}
	if answer.Text != "ab"+strings.Repeat("ab", 12) {
		t.Fatalf("partial reply %q", answer.Text)
	}
	if got := fake.methods("turn/interrupt"); len(got) != 1 {
		t.Fatalf("turn/interrupt %v", got)
	}
	// The interrupted thread is retired; the next call starts a new one.
	if _, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a")); err != nil {
		t.Fatal(err)
	}
	if got := fake.methods("thread/start"); len(got) != 2 {
		t.Fatalf("thread/start %d", len(got))
	}
}

// A structured reply whose schema forbids what the model wants to write next
// can stream whitespace until its output limit; with no cap it is stopped
// after a run of codexModelBlankRun.
func TestCodexModelSessionsInterruptAReplyStuckOnWhitespace(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	defer close(fake.gate)
	blank := strings.Repeat(" \n", codexModelBlankRun/4)
	fake.script(modelSessionTurn{text: `{"ok":1}`, input: 100, gated: true, deltas: []string{`{"relations":{"clients":[]`, blank, blank, blank}})
	answer, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a"))
	if !errors.Is(err, ErrCodexModelOutputLimit) {
		t.Fatalf("whitespace reply: %v", err)
	}
	if !strings.HasPrefix(answer.Text, `{"relations":{"clients":[]`) || len(answer.Text) < codexModelBlankRun {
		t.Fatalf("partial reply %q", answer.Text[:min(len(answer.Text), 40)])
	}
	if got := fake.methods("turn/interrupt"); len(got) != 1 {
		t.Fatalf("turn/interrupt %v", got)
	}
}

// Whitespace between content resets the run, so a reply with shorter runs
// finishes.
func TestCodexModelSessionsKeepAReplyWithShortWhitespaceRuns(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	gap := strings.Repeat(" ", codexModelBlankRun-1)
	fake.script(modelSessionTurn{text: `{"ok":1}`, input: 100, deltas: []string{"{", gap, `"ok":`, gap, "1}"}})
	if _, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-a")); err != nil {
		t.Fatalf("reply with short runs: %v", err)
	}
	if got := fake.methods("turn/interrupt"); len(got) != 0 {
		t.Fatalf("turn/interrupt %v", got)
	}
}

func TestCodexModelSessionsReturnWhatATimedOutTurnStreamed(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	defer close(fake.gate)
	fake.script(modelSessionTurn{text: `{"ok":1}`, input: 100, gated: true, deltas: []string{"{\"actions\":", " [ ]"}})
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	answer, err := sessions.Run(ctx, CodexModelRuntime{}, modelSessionCall("context-a"))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timed-out call: %v", err)
	}
	if answer.Text != `{"actions": [ ]` {
		t.Fatalf("partial reply %q", answer.Text)
	}
}

func TestTruncateBytesKeepsWholeRunes(t *testing.T) {
	if got := truncateBytes("abあい", 4); got != "ab" {
		t.Fatalf("truncateBytes %q", got)
	}
	if got := truncateBytes("abあい", 5); got != "abあ" {
		t.Fatalf("truncateBytes %q", got)
	}
}

func TestCodexModelSessionsPreserveUsageAcrossFailuresAndFallbacks(t *testing.T) {
	liveCamelUsage := map[string]any{
		"inputTokens":           int64(1200),
		"cachedInputTokens":     int64(800),
		"cacheWriteInputTokens": int64(50),
		"outputTokens":          int64(40),
		"reasoningOutputTokens": int64(12),
	}
	wantLive := CodexModelAnswer{
		Model:       "gpt-fake",
		Input:       1200,
		CachedInput: 800,
		CacheWrite:  50,
		Output:      40,
		Reasoning:   12,
	}
	assertUsage := func(t *testing.T, got, want CodexModelAnswer) {
		t.Helper()
		if got.Model != want.Model ||
			got.Input != want.Input ||
			got.CachedInput != want.CachedInput ||
			got.CacheWrite != want.CacheWrite ||
			got.Output != want.Output ||
			got.Reasoning != want.Reasoning {
			t.Fatalf("usage = %+v, want %+v", got, want)
		}
	}

	t.Run("output_limited preserves live usage", func(t *testing.T) {
		fake := newModelSessionFake()
		sessions := newTestModelSessions(fake)
		defer sessions.Close()
		defer close(fake.gate)
		fake.script(modelSessionTurn{
			text:                 "abcdef",
			gated:                true,
			deltas:               []string{"abcdef"},
			tokenUsageBeforeGate: liveCamelUsage,
		})
		call := modelSessionCall("context-limit")
		call.MaxOutputChars = 4
		answer, err := sessions.Run(context.Background(), CodexModelRuntime{}, call)
		if !errors.Is(err, ErrCodexModelOutputLimit) {
			t.Fatalf("err = %v, want ErrCodexModelOutputLimit", err)
		}
		assertUsage(t, answer, wantLive)
	})

	t.Run("canceled turn preserves live usage", func(t *testing.T) {
		fake := newModelSessionFake()
		sessions := newTestModelSessions(fake)
		defer sessions.Close()
		defer close(fake.gate)
		fake.script(modelSessionTurn{
			text:                 "partial",
			gated:                true,
			deltas:               []string{"partial"},
			tokenUsageBeforeGate: liveCamelUsage,
		})
		ctx, cancel := context.WithCancel(context.Background())
		type runOut struct {
			answer CodexModelAnswer
			err    error
		}
		done := make(chan runOut, 1)
		go func() {
			answer, err := sessions.Run(ctx, CodexModelRuntime{}, modelSessionCall("context-cancel"))
			done <- runOut{answer: answer, err: err}
		}()
		<-fake.started
		<-fake.turnStarted
		cancel()
		res := <-done
		if !errors.Is(res.err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", res.err)
		}
		if got := fake.methods("turn/interrupt"); len(got) != 1 {
			t.Fatalf("turn/interrupt = %v, want 1", got)
		}
		assertUsage(t, res.answer, wantLive)
	})

	t.Run("canceled during turn/start preserves live usage", func(t *testing.T) {
		fake := newModelSessionFake()
		sessions := newTestModelSessions(fake)
		turnStartGate := make(chan struct{})
		defer sessions.Close()
		defer close(fake.gate)
		defer close(turnStartGate)
		fake.script(modelSessionTurn{
			text:                 "partial",
			gated:                true,
			deltas:               []string{"partial"},
			tokenUsageBeforeGate: liveCamelUsage,
			turnStartGate:        turnStartGate,
		})
		ctx, cancel := context.WithCancel(context.Background())
		type runOut struct {
			answer CodexModelAnswer
			err    error
		}
		done := make(chan runOut, 1)
		go func() {
			answer, err := sessions.Run(ctx, CodexModelRuntime{}, modelSessionCall("context-cancel-turn-start"))
			done <- runOut{answer: answer, err: err}
		}()
		<-fake.started
		cancel()
		res := <-done
		if !errors.Is(res.err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", res.err)
		}
		if got := fake.methods("turn/interrupt"); len(got) != 0 {
			t.Fatalf("turn/interrupt = %v, want 0", got)
		}
		assertUsage(t, res.answer, wantLive)
	})

	t.Run("transport death preserves live usage", func(t *testing.T) {
		fake := newModelSessionFake()
		sessions := newTestModelSessions(fake)
		defer sessions.Close()
		fake.script(modelSessionTurn{
			text:                 "partial",
			deltas:               []string{"partial"},
			tokenUsageBeforeGate: liveCamelUsage,
			dropTransport:        true,
		})
		answer, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-dead"))
		if err == nil {
			t.Fatal("expected transport failure error")
		}
		assertUsage(t, answer, wantLive)
	})

	t.Run("failed turn preserves live usage", func(t *testing.T) {
		fake := newModelSessionFake()
		sessions := newTestModelSessions(fake)
		defer sessions.Close()
		fake.script(modelSessionTurn{
			status:               "failed",
			tokenUsageBeforeGate: liveCamelUsage,
		})
		answer, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-failed"))
		if err == nil {
			t.Fatal("expected failed turn error")
		}
		assertUsage(t, answer, wantLive)
	})

	t.Run("turn/completed usage fallback populates answer when token update is absent", func(t *testing.T) {
		fake := newModelSessionFake()
		sessions := newTestModelSessions(fake)
		defer sessions.Close()
		fake.script(modelSessionTurn{
			text:            `{"ok":true}`,
			skipTokenUpdate: true,
			turnUsage: map[string]any{
				"input_tokens":            int64(900),
				"cached_input_tokens":     int64(300),
				"cache_write_tokens":      int64(25),
				"output_tokens":           int64(70),
				"reasoning_output_tokens": int64(18),
			},
		})
		answer, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-fallback"))
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if answer.Text != `{"ok":true}` {
			t.Fatalf("Text = %q, want %q", answer.Text, `{"ok":true}`)
		}
		assertUsage(t, answer, CodexModelAnswer{
			Model:       "gpt-fake",
			Input:       900,
			CachedInput: 300,
			CacheWrite:  25,
			Output:      70,
			Reasoning:   18,
		})
	})
}

func TestCodexModelSessionsCancelAtTurnEndRetiresThread(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()

	fake.script(
		modelSessionTurn{
			text:   `{"ok":true}`,
			deltas: []string{`{"ok":`, `true}`},
		},
		modelSessionTurn{
			text: `{"ok":true}`,
		},
	)

	ctx1, cancel1 := context.WithCancel(t.Context())
	call1 := modelSessionCall("cancel-end")
	call1.OnDelta = func(_ string) {
		cancel1()
	}
	ans1, _ := sessions.Run(ctx1, CodexModelRuntime{}, call1)
	if ans1.SessionRetained || ans1.SessionInstanceID != "" {
		t.Fatalf("canceled turn 1 must not claim SessionRetained: %+v", ans1)
	}

	// Next call starts a fresh thread cleanly and retains it.
	ans2, err := sessions.Run(t.Context(), CodexModelRuntime{}, modelSessionCall("cancel-end"))
	if err != nil || !ans2.SessionRetained || ans2.SessionInstanceID == "" {
		t.Fatalf("turn 2 = (%+v, %v), want healthy retained thread", ans2, err)
	}
	if threads := len(fake.methods("thread/start")); threads != 2 {
		t.Fatalf("expected 2 thread starts after cancel retirement, got %d", threads)
	}
}

func TestCodexModelSessionsBlockedOnDeltaDoesNotDeadlockReadLoopOrInterrupt(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	defer close(fake.gate)

	// Emit many deltas while onDelta is blocked so pending text coalesces in
	// memory; the shared readLoop must stay responsive for both sibling sessions
	// and turn/interrupt replies.
	manyDeltas := make([]string, 100)
	for i := range manyDeltas {
		manyDeltas[i] = "x"
	}
	fake.script(
		modelSessionTurn{
			text:   "gated-reply",
			gated:  true,
			deltas: manyDeltas,
		},
		modelSessionTurn{
			text: `{"ok":true}`,
		},
	)

	deltaBlocked := make(chan struct{})
	releaseDelta := make(chan struct{})
	var blockOnce sync.Once
	defer close(releaseDelta)

	ctx1, cancel1 := context.WithCancel(t.Context())
	defer cancel1()

	type runOut struct {
		answer CodexModelAnswer
		err    error
	}
	turn1Done := make(chan runOut, 1)
	go func() {
		call1 := modelSessionCall("slow-delta-session")
		call1.OnDelta = func(_ string) {
			blockOnce.Do(func() { close(deltaBlocked) })
			<-releaseDelta
		}
		ans, err := sessions.Run(ctx1, CodexModelRuntime{}, call1)
		turn1Done <- runOut{answer: ans, err: err}
	}()

	select {
	case <-deltaBlocked:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for turn 1 onDelta to block")
	}
	select {
	case <-fake.turnStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for turn 1 to start")
	}

	// Sibling session on the SAME shared readLoop must complete while turn 1's onDelta is blocked.
	siblingDone := make(chan runOut, 1)
	go func() {
		ans, err := sessions.Run(t.Context(), CodexModelRuntime{}, modelSessionCall("healthy-sibling"))
		siblingDone <- runOut{answer: ans, err: err}
	}()
	select {
	case res := <-siblingDone:
		if res.err != nil || res.answer.Text != `{"ok":true}` {
			t.Fatalf("sibling turn failed while turn 1 onDelta blocked: (%+v, %v)", res.answer, res.err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("shared readLoop deadlocked: sibling session could not complete while turn 1 onDelta was blocked")
	}

	// Canceling turn 1 must send turn/interrupt, receive its reply over readLoop,
	// and return promptly even while releaseDelta is still closed/blocked.
	cancel1()
	select {
	case res := <-turn1Done:
		if !errors.Is(res.err, context.Canceled) {
			t.Fatalf("turn 1 err = %v, want context.Canceled", res.err)
		}
		if got := fake.methods("turn/interrupt"); len(got) != 1 {
			t.Fatalf("turn/interrupt count = %d, want 1", len(got))
		}
	case <-time.After(3 * time.Second):
		t.Fatal("turn 1 cancel/interrupt deadlocked while onDelta was blocked")
	}
}

func TestCodexModelSessionsCoalescesDeltasUnderBackpressureWithoutGaps(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()

	deltas := make([]string, 0, 102)
	deltas = append(deltas, `{"speech":"`)
	for i := range 100 {
		deltas = append(deltas, fmt.Sprintf("w%02d ", i))
	}
	deltas = append(deltas, `","tool_calls":[]}`)
	wantStreamed := strings.Join(deltas, "")

	fake.script(
		modelSessionTurn{
			text:   wantStreamed,
			gated:  true,
			deltas: deltas,
		},
		modelSessionTurn{
			text: `{"ok":true}`,
		},
	)

	firstBlocked := make(chan struct{})
	release := make(chan struct{})
	var blockOnce sync.Once
	var receivedMu sync.Mutex
	var chunks []string

	call := modelSessionCall("coalesce-session")
	call.OnDelta = func(chunk string) {
		blockOnce.Do(func() {
			close(firstBlocked)
			<-release
		})
		receivedMu.Lock()
		chunks = append(chunks, chunk)
		receivedMu.Unlock()
	}

	type runOut struct {
		answer CodexModelAnswer
		err    error
	}
	done := make(chan runOut, 1)
	go func() {
		ans, err := sessions.Run(t.Context(), CodexModelRuntime{}, call)
		done <- runOut{answer: ans, err: err}
	}()

	select {
	case <-firstBlocked:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first delta callback")
	}
	select {
	case <-fake.started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for fake to write all turn 1 deltas")
	}

	// Completing a sibling turn on the same readLoop guarantees readLoop has
	// already processed and coalesced all 102 turn 1 deltas while callback #1
	// is still blocked.
	siblingAns, siblingErr := sessions.Run(t.Context(), CodexModelRuntime{}, modelSessionCall("coalesce-sibling"))
	if siblingErr != nil || siblingAns.Text != `{"ok":true}` {
		t.Fatalf("sibling turn = (%+v, %v), want ok", siblingAns, siblingErr)
	}

	close(release)
	close(fake.gate)

	select {
	case res := <-done:
		if res.err != nil {
			t.Fatalf("Run error = %v", res.err)
		}
		if res.answer.Text != wantStreamed {
			t.Fatalf("answer.Text mismatch: got %d bytes, want %d", len(res.answer.Text), len(wantStreamed))
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for turn completion")
	}

	receivedMu.Lock()
	defer receivedMu.Unlock()
	gotStreamed := strings.Join(chunks, "")
	if gotStreamed != wantStreamed {
		t.Fatalf("coalesced delta stream lost or reordered bytes:\ngot  %q\nwant %q", gotStreamed, wantStreamed)
	}
	if len(chunks) >= len(deltas) {
		t.Fatalf("expected backpressure coalescing to reduce callback count below %d, got %d", len(deltas), len(chunks))
	}
	for i, chunk := range chunks {
		if len(chunk) > codexModelDeltaChunkBytes {
			t.Fatalf("chunk[%d] length %d exceeds codexModelDeltaChunkBytes %d", i, len(chunk), codexModelDeltaChunkBytes)
		}
	}
}

func TestCodexModelTurnTakePendingDeltaSlicesUTF8BoundariesAndAbortsOnOverflow(t *testing.T) {
	turn := &codexModelTurn{
		done:        make(chan struct{}),
		overflow:    make(chan struct{}),
		started:     time.Now(),
		deltaNotify: make(chan struct{}, 1),
	}
	// Place a 3-byte UTF-8 rune straddling codexModelDeltaChunkBytes.
	prefix := strings.Repeat("a", codexModelDeltaChunkBytes-1)
	wide := "\u00e9\u2603" // 2-byte + 3-byte UTF-8
	tail := "tail"
	want := prefix + wide + tail
	turn.observe("item/agentMessage/delta", &codexNotification{Delta: want})
	turn.closeDeltaInput()

	var parts []string
	for {
		chunk, closed := turn.takePendingDelta()
		if chunk != "" {
			if len(chunk) > codexModelDeltaChunkBytes {
				t.Fatalf("chunk length %d > %d", len(chunk), codexModelDeltaChunkBytes)
			}
			parts = append(parts, chunk)
			continue
		}
		if closed {
			break
		}
	}
	if got := strings.Join(parts, ""); got != want {
		t.Fatalf("reassembled UTF-8 chunks mismatch: got len=%d, want len=%d", len(got), len(want))
	}
	if len(parts) != 2 || parts[0] != prefix {
		t.Fatalf("expected clean UTF-8 boundary split before multi-byte rune, got %d chunks with first len=%d", len(parts), len(parts[0]))
	}

	// Overflowing codexModelDeltaMaxBytes must abort streaming permanently for
	// the turn so later deltas are never delivered after a gap.
	overflowTurn := &codexModelTurn{
		done:        make(chan struct{}),
		overflow:    make(chan struct{}),
		started:     time.Now(),
		deltaNotify: make(chan struct{}, 1),
	}
	overflowTurn.observe("item/agentMessage/delta", &codexNotification{Delta: strings.Repeat("b", codexModelDeltaMaxBytes+1)})
	overflowTurn.observe("item/agentMessage/delta", &codexNotification{Delta: "late-after-overflow"})
	chunk, closed := overflowTurn.takePendingDelta()
	if chunk != "" || !closed {
		t.Fatalf("overflowed turn returned (%q, %v), want (\"\", true)", chunk, closed)
	}
}

func TestCodexModelSessionsCancelJoinsDeltaSenderBeforeReturn(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()
	defer close(fake.gate)

	fake.script(modelSessionTurn{
		text:   "gated-reply",
		gated:  true,
		deltas: []string{"part-1", "part-2", "part-3"},
	})

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	inCallback := make(chan struct{})
	var enterOnce sync.Once
	// Intentionally non-atomic/unlocked state written inside OnDelta and read
	// immediately after Run() returns: under -race this proves stopDeltas()
	// joined runDeltaSender before Run() returned.
	callbackCompleted := false
	callbackCount := 0

	call := modelSessionCall("join-on-cancel")
	call.OnDelta = func(_ string) {
		callbackCount++
		enterOnce.Do(func() {
			close(inCallback)
			<-ctx.Done()
			// Hold the callback briefly after ctx cancels to ensure stopDeltas
			// actually waits for runDeltaSender to exit rather than racing past.
			time.Sleep(30 * time.Millisecond)
			callbackCompleted = true
		})
	}

	type runOut struct {
		answer CodexModelAnswer
		err    error
	}
	done := make(chan runOut, 1)
	go func() {
		ans, err := sessions.Run(ctx, CodexModelRuntime{}, call)
		done <- runOut{answer: ans, err: err}
	}()

	select {
	case <-inCallback:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnDelta callback")
	}
	select {
	case <-fake.turnStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for turn/start")
	}

	cancel()
	select {
	case res := <-done:
		if !errors.Is(res.err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", res.err)
		}
		if res.answer.SessionRetained {
			t.Fatalf("canceled turn must not retain session: %+v", res.answer)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for canceled Run to return")
	}

	if !callbackCompleted {
		t.Fatal("Run() returned before in-flight OnDelta callback finished")
	}
	if callbackCount != 1 {
		t.Fatalf("callbackCount = %d, want 1 (no extra chunks after cancel)", callbackCount)
	}
}

func TestCodexModelSessionsRetireReplyOverMaxBuffer(t *testing.T) {
	fake := newModelSessionFake()
	sessions := newTestModelSessions(fake)
	defer sessions.Close()

	oversized := strings.Repeat("a", ModelSessionMaxBuffer+100)
	fake.script(
		modelSessionTurn{text: oversized, input: 100},
		modelSessionTurn{text: `{"ok":true}`, input: 100},
	)
	ans, err := sessions.Run(t.Context(), CodexModelRuntime{}, modelSessionCall("oversized-reply"))
	if !errors.Is(err, ErrCodexModelOutputLimit) {
		t.Fatalf("err = %v, want ErrCodexModelOutputLimit", err)
	}
	if ans.SessionRetained || ans.SessionInstanceID != "" {
		t.Fatalf("oversized reply must retire session, got %+v", ans)
	}
	if len(ans.Text) != codexModelPartialBytes {
		t.Fatalf("partial text len = %d, want %d", len(ans.Text), codexModelPartialBytes)
	}

	ans2, err := sessions.Run(t.Context(), CodexModelRuntime{}, modelSessionCall("oversized-reply"))
	if err != nil || !ans2.SessionRetained {
		t.Fatalf("follow-up turn = (%+v, %v), want healthy fresh thread", ans2, err)
	}
	if got := len(fake.methods("thread/start")); got != 2 {
		t.Fatalf("thread/start count = %d, want 2 after retiring oversized thread", got)
	}
}

func TestCodexModelServerRunTurnPreservesCompletedTurnOnImmediateEOF(t *testing.T) {
	for i := range 50 {
		fake := newModelSessionFake()
		fake.script(modelSessionTurn{
			text:               `{"ok":true}`,
			input:              500,
			closeAfterComplete: true,
		})
		sessions := &CodexModelSessions{
			start: func(ctx context.Context, rt CodexModelRuntime) (*codexModelServer, error) {
				server, err := fake.start(ctx, rt)
				if err != nil {
					return nil, err
				}
				// Wait until transport.dead closes (after turn/completed closed
				// turn.done on readLoop) so both channels are ready when runTurn
				// enters select.
				server.onTurnStarted = func() {
					select {
					case <-server.transport.dead:
					case <-time.After(5 * time.Second):
					}
				}
				return server, nil
			},
		}
		answer, err := sessions.Run(context.Background(), CodexModelRuntime{}, modelSessionCall("context-eof"))
		sessions.Close()
		if err != nil || answer.Text != `{"ok":true}` {
			t.Fatalf("iter %d: answer=%+v err=%v, want completed answer", i, answer, err)
		}
	}
}
