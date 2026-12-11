package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pelletier/go-toml/v2"
)

func TestCodexAppServerArgs(t *testing.T) {
	want := []string{
		"app-server", "--disable", "plugins", "--disable", "goals", "--listen", "stdio://",
		"--config", "tool_output_token_limit=12000", "x",
		"--config", "features.memories=false", "--config", "features.memory_tool=false", "--config", "features.apps=false",
		"--config", "features.image_generation=false", "--config", "project_root_markers=[]", "--config", "skills.bundled.enabled=false",
		"--config", "features.multi_agent=false", "--config", "features.multi_agent_v2=false", "--config", "agents.enabled=false",
	}
	if got := CodexAppServerArgs("x"); !slices.Equal(got, want) {
		t.Fatalf("args = %q", got)
	}
}

// User arguments cannot turn sub-agents back on: --enable applies after every
// --config override, so the adapter strips the names rather than outvoting
// them.
func TestCodexExecutionArgsKeepSubAgentsOff(t *testing.T) {
	spec := RunSpec{
		ComputerArgs: []string{"--enable", "multi_agent_v2,other", "-c", "agents.enabled=true"},
		AgentArgs:    []string{"--enable=multi_agent", "-c", "features.multi_agent_v2=true", "-c", "agents.max_threads=8"},
	}
	args := codexExecutionArgs(Profile{}, spec, "", slog.New(slog.DiscardHandler))
	for _, banned := range []string{"multi_agent_v2,other", "--enable=multi_agent", "agents.enabled=true", "features.multi_agent_v2=true"} {
		if slices.Contains(args, banned) {
			t.Fatalf("user override %q survived: %q", banned, args)
		}
	}
	for _, kept := range []string{"other", "agents.max_threads=8"} {
		if !slices.Contains(args, kept) {
			t.Fatalf("unrelated %q was dropped: %q", kept, args)
		}
	}
	if !slices.Equal(args[len(args)-6:], []string{"--config", "features.multi_agent=false", "--config", "features.multi_agent_v2=false", "--config", "agents.enabled=false"}) {
		t.Fatalf("sub-agent overrides are not last: %q", args)
	}
}

func TestCodexImmediateUnloadNeedsAnOwnedHome(t *testing.T) {
	if !codexUnloadsImmediately("/home") || codexUnloadsImmediately(" ") {
		t.Fatal("unload must follow the Daemon-owned home")
	}
	spec := RunSpec{AgentArgs: []string{"-c", "thread_unload_delay_secs=60"}}
	args := codexExecutionArgs(Profile{}, spec, "/home", slog.New(slog.DiscardHandler))
	if !slices.Equal(args[len(args)-2:], []string{"-c", "thread_unload_delay_secs=0"}) || !slices.Contains(args, "thread_unload_delay_secs=60") {
		t.Fatalf("args = %q", args)
	}
	args = codexExecutionArgs(Profile{}, spec, "", slog.New(slog.DiscardHandler))
	if slices.Contains(args, "thread_unload_delay_secs=0") {
		t.Fatalf("no home got unload: %q", args)
	}
}

func TestCodexOverrideFiltering(t *testing.T) {
	logger := slog.New(slog.DiscardHandler)
	got := NormalizeCodexLaunchArgs(
		[]string{"-c=mcp_servers.a.command=\"x\"", "-cmcp_servers.b.url=\"y\"", "-c", "mcp_oauth_credentials_store=\"keyring\"", "--listen", "ws://x", "--model", "kept"},
		[]string{"--config", `profiles."work".'mcp_servers'.c.command="z"`, "-c", "model=\"m\""},
		logger)
	if !slices.Equal(got, []string{"--model", "kept", "-c", `model="m"`}) {
		t.Fatalf("normalized = %q", got)
	}
	spec := RunSpec{
		ComputerArgs: []string{"-c", `profiles."a.b".shell_environment_policy.set.X="1"`, "--enable=goals,safe_feature,memories"},
		AgentArgs:    []string{"-c", "profiles.work.features={apps=true}", "--disable", "apps", "-c", "features.other=true"},
	}
	args := codexExecutionArgs(Profile{CodexConfigArgs: []string{"-c", "sandbox_mode=\"x\""}}, spec, "/home", logger)
	joined := strings.Join(args, " ")
	if strings.Contains(joined, "shell_environment_policy") || !strings.Contains(joined, "--enable=safe_feature ") ||
		strings.Contains(joined, "apps=true") || strings.Contains(joined, "--disable apps") || !strings.Contains(joined, "features.other=true") {
		t.Fatalf("args = %q", args)
	}
	if i := slices.Index(args, "sandbox_mode=\"x\""); i < 0 || args[i-1] != "-c" || i > slices.Index(args, "features.other=true") {
		t.Fatalf("config args must come first: %q", args)
	}
	if path, ok := codexOverridePath(`'a=b'.c=1`); !ok || !slices.Equal(path, []string{"a=b", "c"}) {
		t.Fatalf("quoted key = %v %t", path, ok)
	}
	if _, ok := codexOverridePath(`not a key=1`); ok {
		t.Fatal("invalid key parsed")
	}
}

func TestCodexManagedProjection(t *testing.T) {
	home := t.TempDir()
	config := filepath.Join(home, "config.toml")
	if err := os.WriteFile(config, []byte("model = \"keep\"\nmcp_oauth_credentials_store = \"keyring\"\n[mcp_servers.old]\ncommand = \"old\"\n[profiles.work]\nmodel = \"p\"\n[profiles.work.mcp_servers.x]\ncommand = \"x\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	raw := json.RawMessage(`{"mcpServers":{"remote":{"type":"HTTP","url":"http://127.0.0.1:1/mcp","headers":{"Authorization":"Bearer t"},"tools":["a"]},"local":{"command":"bin","args":["-v"],"env":{"N":1.5}}}}`)
	if err := codexProjectMCP(home, raw); err != nil {
		t.Fatal(err)
	}
	first, _ := os.ReadFile(config)
	var parsed map[string]any
	if err := toml.Unmarshal(first, &parsed); err != nil {
		t.Fatal(err)
	}
	servers := parsed["mcp_servers"].(map[string]any)
	remote := servers["remote"].(map[string]any)
	if parsed["model"] != "keep" || parsed[codexOAuthStoreKey] != "file" || servers["old"] != nil || remote["type"] != nil || remote["tools"] != nil || remote["headers"] != nil ||
		remote["http_headers"].(map[string]any)["Authorization"] != "Bearer t" || len(remote) != 2 {
		t.Fatalf("projected = %s", first)
	}
	if work := parsed["profiles"].(map[string]any)["work"].(map[string]any); work["mcp_servers"] != nil || work["model"] != "p" {
		t.Fatalf("profile = %v", work)
	}
	if info, _ := os.Stat(config); !privateModeMatches(info, 0o600) {
		t.Fatalf("mode = %v", info.Mode())
	}
	if err := codexProjectMCP(home, raw); err != nil {
		t.Fatal(err)
	}
	if again, _ := os.ReadFile(config); string(again) != string(first) {
		t.Fatal("projection is not byte-stable")
	}
	if err := codexProjectMCP(home, json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	if cleared, _ := os.ReadFile(config); strings.Contains(string(cleared), "Bearer") || strings.Contains(string(cleared), "remote") {
		t.Fatalf("{} kept servers: %s", cleared)
	}
	before, _ := os.ReadFile(config)
	if err := codexProjectMCP(home, nil); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{`[]`, `{"mcpServers":null}`, `{"mcpServers":{"a.b":{}}}`, `{"mcpServers":{"a":null}}`} {
		if err := codexProjectMCP(home, json.RawMessage(bad)); err == nil {
			t.Fatalf("%s accepted", bad)
		}
	}
	if after, _ := os.ReadFile(config); string(after) != string(before) {
		t.Fatal("absent or rejected config changed the file")
	}
	if err := os.WriteFile(config, []byte("not = = toml"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := codexProjectMCP(home, raw); err == nil || !strings.HasPrefix(err.Error(), "decode Codex configuration: ") {
		t.Fatalf("malformed TOML = %v", err)
	}
	if data, _ := os.ReadFile(config); string(data) != "not = = toml" {
		t.Fatal("malformed config overwritten")
	}
	target := filepath.Join(t.TempDir(), "outside.toml")
	_ = os.WriteFile(target, []byte("x = 1\n"), 0o600)
	_ = os.Remove(config)
	if symlinkOrSkip(t, target, config) {
		if err := codexProjectMCP(home, raw); err == nil {
			t.Fatal("symlinked config accepted")
		}
		if data, _ := os.ReadFile(target); string(data) != "x = 1\n" {
			t.Fatal("symlink target modified")
		}
	}
	if err := codexProjectMCP("", raw); !errors.Is(err, errCodexMissingHome) {
		t.Fatalf("missing home = %v", err)
	}
}

func TestCodexMemoryPolicy(t *testing.T) {
	allowed := []string{
		`{"config":{"features":{"memories":false,"memory_tool":false}}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":null}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profiles":{"x":{"features":{"memories":true}}}}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":"p","profiles":{"p":{}}}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":"p","profiles":{"p":{"features":{"memories":false,"memory_tool":false}}}}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":"p","profiles":{"p":{"features":{"memories":false}}}}}`,
	}
	rejected := []string{
		`not json`, `{}`, `{"config":{}}`, `{"config":{"features":{"memories":false}}}`,
		`{"config":{"features":{"memories":true,"memory_tool":false}}}`,
		`{"config":{"features":{"memories":"false","memory_tool":false}}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":3}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":""}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":"p","profiles":{}}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":"p","profiles":{"p":{"features":null}}}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":"p","profiles":{"p":{"features":{"memory_tool":true}}}}}`,
		`{"config":{"features":{"memories":false,"memory_tool":false},"profile":"p","profiles":{"p":{"features":{"memories":"false"}}}}}`,
	}
	for _, raw := range allowed {
		if !codexMemoryDisabled(json.RawMessage(raw)) {
			t.Fatalf("rejected %s", raw)
		}
	}
	for _, raw := range rejected {
		if codexMemoryDisabled(json.RawMessage(raw)) {
			t.Fatalf("allowed %s", raw)
		}
	}
}

func TestCodexReasoningTitles(t *testing.T) {
	long := strings.Repeat("x", 250)
	for text, want := range map[string]string{
		"Reviewing the request\nDetails":      "Reviewing the request",
		"### **Preparing tests**\nDetails":    "Preparing tests",
		"\ufeff\u00a0Checking\u3000files\r\n": "Checking files",
		"- Planning\u2003steps\r\nmore":       "Planning steps",
		long:                                  long,
		"**\ufeff**":                          "",
	} {
		if got, _ := ReasoningTitle(text, true); got != want {
			t.Fatalf("%q -> %q, want %q", text, got, want)
		}
	}
	if _, ok := ReasoningTitle("no newline yet", false); ok {
		t.Fatal("incomplete line resolved")
	}
}

func TestReasoningTitleBoundsLength(t *testing.T) {
	overLimit := strings.Repeat("a", MaxReasoningTitleRunes+100)
	if got, ok := ReasoningTitle(overLimit, false); !ok || got == "" {
		t.Fatalf("over-limit incomplete line stayed buffered: ok=%v len=%d", ok, len(got))
	}

	unclosedBold := "**" + strings.Repeat("b", MaxReasoningTitleRunes+100)
	if got, ok := ReasoningTitle(unclosedBold, false); !ok || got == "" {
		t.Fatalf("over-limit unclosed bold span stayed buffered: ok=%v len=%d", ok, len(got))
	}
}

func codexWriteRollout(t *testing.T, home, dir, name string, lines ...string) string {
	t.Helper()
	path := filepath.Join(home, "sessions", dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestCodexRolloutScan(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CODEX_HOME", t.TempDir())
	codexWriteRollout(t, home, "2026/10/29", "named-thread-a.jsonl", `{"type":"session_meta","payload":{"id":"other"}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":999}}}}`)
	codexWriteRollout(t, home, "2026/10/29", "rollout.jsonl", `{"type":"session_meta","payload":{"id":"thread-a"}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":30,"cached_input_tokens":10,"output_tokens":7}}}}`)
	real := codexWriteRollout(t, home, "x", "target.jsonl", `{"type":"session_meta","payload":{"id":"thread-b"}}`)
	symlinkOrSkip(t, real, filepath.Join(home, "sessions", "link.jsonl"))
	rollout, ok := codexScanRollout(home, "thread-a", time.Time{}, false)
	if !ok || rollout.usage.receipt() != (TokenCount{Input: 20, CacheRead: 10, Output: 7}) {
		t.Fatalf("rollout = %+v %t", rollout, ok)
	}
	if path := codexFindRollout(home, "thread-b"); path != real {
		t.Fatalf("symlink considered: %s", path)
	}

	start := time.Now().UTC()
	stamp := func(offset time.Duration) string { return start.Add(offset).Format(time.RFC3339Nano) }
	resumed := t.TempDir()
	codexWriteRollout(t, resumed, "a", "r.jsonl", `{"type":"session_meta","payload":{"id":"t"}}`,
		`{"timestamp":"`+stamp(-time.Minute)+`","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":10}}}}`,
		`{"timestamp":"`+stamp(0)+`","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":140,"cached_input_tokens":30,"output_tokens":30}}}}`,
		`{"timestamp":"`+stamp(time.Minute)+`","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":10,"cached_input_tokens":2,"output_tokens":3},"last_token_usage":{"input_tokens":10,"cached_input_tokens":2,"output_tokens":3}}}}`)
	rollout, ok = codexScanRollout(resumed, "t", start, true)
	if !ok || rollout.usage.receipt() != (TokenCount{Input: 38, CacheRead: 12, Output: 23}) || rollout.last.receipt().Input != 8 {
		t.Fatalf("resumed = %+v", rollout)
	}

	oversized := t.TempDir()
	path := codexWriteRollout(t, oversized, "a", "r.jsonl", `{"type":"session_meta","payload":{"id":"t"}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":5}}}}`)
	file, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	_, _ = file.WriteString(strings.Repeat("x", 33<<20) + "\n")
	_ = file.Close()
	if _, ok := codexScanRollout(oversized, "t", time.Time{}, false); ok {
		t.Fatal("oversized line produced a receipt")
	}
}

// codexPipeTransport wires a transport to in-memory pipes.
func codexPipeTransport(t *testing.T) (*codexTransport, *io.PipeReader, *io.PipeWriter) {
	t.Helper()
	requestsR, requestsW := io.Pipe()
	repliesR, repliesW := io.Pipe()
	transport := newCodexTransport(requestsW)
	go transport.readLoop(repliesR)
	t.Cleanup(func() { _ = repliesW.Close(); _ = requestsR.Close() })
	return transport, requestsR, repliesW
}

func TestCodexTransportCorrelation(t *testing.T) {
	transport, requests, replies := codexPipeTransport(t)
	results := make(chan string, 2)
	for _, method := range []string{"a", "b"} {
		go func() {
			result, _, err := transport.call(context.Background(), method, map[string]any{}, 0, nil)
			if err != nil {
				results <- "error"
				return
			}
			results <- method + "=" + string(result)
		}()
	}
	decoder := json.NewDecoder(requests)
	ids := map[string]int{}
	for range 2 {
		var request struct {
			ID     int    `json:"id"`
			Method string `json:"method"`
		}
		if err := decoder.Decode(&request); err != nil {
			t.Fatal(err)
		}
		ids[request.Method] = request.ID
	}
	_, _ = io.WriteString(replies, `{"id":`+jsonNumber(ids["b"])+`,"result":"B"}`+"\n"+`{"id":`+jsonNumber(ids["a"])+`,"result":"A"}`+"\n"+`{"id":`+jsonNumber(ids["a"])+`,"result":"dup"}`+"\n")
	got := []string{<-results, <-results}
	slices.Sort(got)
	if !slices.Equal(got, []string{`a="A"`, `b="B"`}) || transport.inflight() != 0 {
		t.Fatalf("results = %v pending = %d", got, transport.inflight())
	}
	// Process death wakes a pending request with the process error.
	errs := make(chan error, 1)
	go func() {
		_, _, err := transport.call(context.Background(), "c", nil, 0, nil)
		errs <- err
	}()
	var discard map[string]any
	_ = decoder.Decode(&discard)
	for range 3 {
		go transport.fail(errCodexChildGone)
	}
	if err := <-errs; !errors.Is(err, errCodexChildGone) {
		t.Fatalf("death = %v", err)
	}
}

func jsonNumber(n int) string {
	encoded, _ := json.Marshal(n)
	return string(encoded)
}

func TestCodexTransportBlockedWriteTimesOut(t *testing.T) {
	// Nobody reads requests, so the write blocks.
	transport, _, _ := codexPipeTransport(t)
	started := time.Now()
	_, _, err := transport.call(context.Background(), "initialize", map[string]any{}, 40*time.Millisecond, nil)
	if !codexIsHandshakeTimeout(err) || !errors.Is(err, context.DeadlineExceeded) || err.Error() != "codex app-server handshake timeout: initialize exceeded 40ms" || time.Since(started) > time.Second {
		t.Fatalf("err = %v after %s", err, time.Since(started))
	}
}

func TestCodexLateTurnStartAckFeedsCleanup(t *testing.T) {
	transport, requests, replies := codexPipeTransport(t)
	proc := &codexProcess{transport: transport}
	proc.trackTurnStart("thread-1")
	ctx, cancel := context.WithCancel(context.Background())
	errs := make(chan error, 1)
	go func() {
		_, _, err := transport.call(ctx, "turn/start", map[string]any{}, 0, &codexCallHooks{observe: proc.trackTurnAck})
		errs <- err
	}()
	decoder := json.NewDecoder(requests)
	var request struct {
		ID int `json:"id"`
	}
	if err := decoder.Decode(&request); err != nil {
		t.Fatal(err)
	}
	// The request is delivered; cancel only after the writer has reported it,
	// so the cancellation cannot be mistaken for a blocked write.
	for deadline := time.Now().Add(time.Second); len(transport.writeSlot) != 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("turn/start write did not finish")
		}
	}
	cancel()
	if err := <-errs; !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
	_, _ = io.WriteString(replies, `{"id":`+jsonNumber(request.ID)+`,"result":{"turn":{"id":"turn-late"}}}`+"\n")
	deadline := time.Now().Add(time.Second)
	for proc.trackerSnapshot().turnID != "turn-late" {
		if time.Now().After(deadline) {
			t.Fatal("late ack not recorded")
		}
		time.Sleep(5 * time.Millisecond)
	}
	previous := codexCleanupBudget.set(200 * time.Millisecond)
	defer codexCleanupBudget.set(previous)
	cleanup := make(chan error, 1)
	go func() { cleanup <- proc.cleanupTurn() }()
	var interrupt struct {
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	}
	if err := decoder.Decode(&interrupt); err != nil || interrupt.Method != "turn/interrupt" || interrupt.Params["turnId"] != "turn-late" {
		t.Fatalf("interrupt = %+v, %v", interrupt, err)
	}
	if err := <-cleanup; err == nil {
		t.Fatal("cleanup without an answer must stay unconfirmed")
	}
}

func TestCodexCleanupTerminatesOnlyCurrentTurnTerminals(t *testing.T) {
	for _, tc := range []struct {
		name       string
		rejection  *codexRPCError
		threadRead string
		completeOn string
		wantError  bool
	}{
		{name: "completion notification"},
		{
			name:       "completion before rejection",
			rejection:  &codexRPCError{Code: -32600, Message: "interrupt rejected"},
			completeOn: "turn/interrupt",
		},
		{
			name:       "completion while thread read is held",
			rejection:  &codexRPCError{Code: -32600, Message: "interrupt rejected"},
			completeOn: "thread/read",
		},
		{
			name:       "already idle",
			rejection:  &codexRPCError{Code: -32600, Message: "interrupt rejected"},
			threadRead: `{"thread":{"id":"thread-1","status":{"type":"idle"}}}`,
		},
		{
			name:       "different active turn",
			rejection:  &codexRPCError{Code: -32600, Message: "expected active turn id turn-2 but found turn-3"},
			threadRead: `{"thread":{"id":"thread-1","status":{"type":"active","activeFlags":[]}}}`,
			wantError:  true,
		},
		{
			name:       "different thread",
			rejection:  &codexRPCError{Code: -32600, Message: "no active turn to interrupt"},
			threadRead: `{"thread":{"id":"thread-9","status":{"type":"idle"}}}`,
			wantError:  true,
		},
		{
			name:       "missing status",
			rejection:  &codexRPCError{Code: -32600, Message: "no active turn to interrupt"},
			threadRead: `{"thread":{"id":"thread-1"}}`,
			wantError:  true,
		},
		{
			name:       "malformed status",
			rejection:  &codexRPCError{Code: -32600, Message: "no active turn to interrupt"},
			threadRead: `{"thread":{"id":"thread-1","status":{"type":true}}}`,
			wantError:  true,
		},
		{
			name:      "server error",
			rejection: &codexRPCError{Code: -32603, Message: "no active turn to interrupt"},
			wantError: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			testCodexCleanupCurrentTurnTerminals(t, tc.rejection, tc.threadRead, tc.completeOn, tc.wantError)
		})
	}
}

func testCodexCleanupCurrentTurnTerminals(t *testing.T, rejection *codexRPCError, threadRead, completeOn string, wantError bool) {
	t.Helper()
	// An expected failure runs the whole budget; a success returns early.
	if wantError {
		previous := codexCleanupBudget.set(500 * time.Millisecond)
		t.Cleanup(func() { codexCleanupBudget.set(previous) })
	}
	transport, requests, replies := codexPipeTransport(t)
	proc := &codexProcess{transport: transport}
	proc.trackTurnStart("thread-1")
	proc.trackTurnAck(codexReply{result: json.RawMessage(`{"turn":{"id":"turn-2"}}`)})
	proc.trackNotification("item/started", "thread-1", "turn-2", codexItem{ID: "cmd-a", Type: "commandExecution"})
	proc.trackNotification("item/started", "thread-1", "turn-1", codexItem{ID: "cmd-old", Type: "commandExecution"})
	cleanup := make(chan error, 1)
	go func() {
		cleanup <- proc.cleanupTurn()
		_ = requests.Close()
	}()
	decoder := json.NewDecoder(requests)
	var terminated []string
	lists := 0
	for {
		var request struct {
			ID     int            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		if err := decoder.Decode(&request); err != nil {
			cleanupErr := <-cleanup
			var rpcErr *codexRPCError
			if !wantError || !errors.As(cleanupErr, &rpcErr) || *rpcErr != *rejection {
				t.Fatalf("cleanup stopped before checking terminals: %v", cleanupErr)
			}
			return
		}
		reply := func(result string) {
			_, _ = io.WriteString(replies, `{"id":`+jsonNumber(request.ID)+`,"result":`+result+`}`+"\n")
		}
		switch request.Method {
		case "turn/interrupt":
			if request.Params["threadId"] != "thread-1" || request.Params["turnId"] != "turn-2" {
				t.Fatalf("unexpected interrupt: %v", request.Params)
			}
			// An item that started while the interrupt raced still counts.
			proc.trackNotification("item/started", "thread-1", "turn-2", codexItem{ID: "cmd-b", Type: "commandExecution"})
			if completeOn == request.Method {
				proc.trackNotification("turn/completed", "thread-1", "turn-2", codexItem{})
			}
			if rejection != nil {
				_, _ = fmt.Fprintf(replies, `{"id":%d,"error":{"code":%d,"message":%q}}`+"\n", request.ID, rejection.Code, rejection.Message)
				continue
			}
			reply(`{}`)
			proc.trackNotification("turn/completed", "thread-1", "turn-2", codexItem{})
		case "thread/read":
			if request.Params["threadId"] != "thread-1" || (threadRead == "" && completeOn != request.Method) {
				t.Fatalf("unexpected thread read: %v", request.Params)
			}
			if completeOn == request.Method {
				proc.trackNotification("turn/completed", "thread-1", "turn-2", codexItem{})
				continue
			}
			reply(threadRead)
		case "thread/backgroundTerminals/list":
			if wantError {
				t.Fatal("cleanup inspected terminals while the interrupt outcome was unconfirmed")
			}
			if pending := transport.inflight(); pending != 1 {
				t.Fatalf("pending requests during terminal cleanup = %d, want 1", pending)
			}
			lists++
			switch {
			case len(terminated) >= 2:
				reply(`{"data":[{"itemId":"cmd-old","processId":"p-old"}],"nextCursor":null}`)
				if err := <-cleanup; err != nil || !slices.Equal(terminated, []string{"p-a", "p-b"}) {
					t.Fatalf("cleanup = %v terminated = %v", err, terminated)
				}
				return
			case request.Params["cursor"] == nil:
				reply(`{"data":[{"itemId":"cmd-a","processId":"p-a"},{"itemId":"cmd-old","processId":"p-old"}],"nextCursor":"c1"}`)
			default:
				reply(`{"data":[{"itemId":"cmd-b","processId":"p-b"}],"nextCursor":null}`)
			}
		case "thread/backgroundTerminals/terminate":
			terminated = append(terminated, request.Params["processId"].(string))
			reply(`{}`)
		}
		if lists > 10 {
			t.Fatal("cleanup did not finish")
		}
	}
}

func TestCodexUnsentRequestLeavesNothingPending(t *testing.T) {
	transport, _, _ := codexPipeTransport(t)
	// Another write holds the slot, so a cancelled call cannot start its own.
	transport.writeSlot <- struct{}{}
	defer func() { <-transport.writeSlot }()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	hooks := &codexCallHooks{observe: func(codexReply) {}}
	_, _, err := transport.call(ctx, "turn/start", map[string]any{}, 0, hooks)
	if !codexUnsent(err) || !errors.Is(err, context.Canceled) || transport.inflight() != 0 {
		t.Fatalf("err = %v unsent = %v pending = %d", err, codexUnsent(err), transport.inflight())
	}
}

func TestCodexToolOutputTokenLimitFollowsContextWindow(t *testing.T) {
	for window, want := range map[int]int{0: 12000, -1: 12000, 16384: 4000, 32768: 4915, 64896: 9734, 131072: 19660, 166667: 25000, 1048576: 25000} {
		if got := toolOutputTokenLimit(window); got != want {
			t.Fatalf("window %d: limit %d, want %d", window, got, want)
		}
	}
	spec := RunSpec{Dir: "/work", Model: "local", ContextWindow: 64896}
	small := codexBindingFingerprint("/home", "", "openai", nil, spec)
	spec.ContextWindow = 272000
	if large := codexBindingFingerprint("/home", "", "openai", nil, spec); large == small {
		t.Fatal("a different tool output limit must rebind the thread")
	}
	spec.ContextWindow = 400000
	if capped := codexBindingFingerprint("/home", "", "openai", nil, spec); capped != codexBindingFingerprint("/home", "", "openai", nil, RunSpec{Dir: "/work", Model: "local", ContextWindow: 1048576}) {
		t.Fatal("windows that keep the same limit must keep the thread")
	}
}

// A cleanup that failed only because the process had gone, which the stop
// may have counted as its own exit, still lets a reaped, empty group confirm
// the stop; any other cleanup failure does not.
func TestCodexCleanupExcusedWhenTheProcessHadGone(t *testing.T) {
	gone := fmt.Errorf("turn/start outcome unconfirmed: %w", errCodexChildGone)
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{nil, true},
		{gone, true},
		{fmt.Errorf("interrupt Codex turn: %w", context.DeadlineExceeded), false},
	} {
		if got := codexCleanupExcused(tc.err); got != tc.want {
			t.Fatalf("codexCleanupExcused(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}

func TestCodexExecutionArgsDisableWebSearchLast(t *testing.T) {
	spec := RunSpec{AgentArgs: []string{"-c", `web_search="live"`}}
	args := codexExecutionArgs(Profile{}, spec, "", slog.New(slog.DiscardHandler))
	if slices.Contains(args, `web_search="disabled"`) {
		t.Fatalf("subscription Codex lost web search: %q", args)
	}
	spec.WithoutNativeWebTools = true
	args = codexExecutionArgs(Profile{}, spec, "", slog.New(slog.DiscardHandler))
	if !slices.Equal(args[len(args)-2:], []string{"--config", `web_search="disabled"`}) {
		t.Fatalf("gateway Codex keeps web search: %q", args)
	}
	process := &codexProcess{withoutWebTools: false}
	if fields := codexMismatch(Profile{}, spec, "")(process); !slices.Contains(fields, "web_tools") {
		t.Fatalf("a process with web search served a gateway Operation: %v", fields)
	}
}

func TestCodexMismatchDetectsPathChange(t *testing.T) {
	process := &codexProcess{pathEnv: `C:\Windows\system32`}
	if fields := codexMismatch(Profile{Env: map[string]string{"PATH": `C:\Windows\system32;C:\Program Files\nodejs`}}, RunSpec{}, "")(process); !slices.Contains(fields, "path") {
		t.Fatalf("expected path mismatch, got %v", fields)
	}
	if fields := codexMismatch(Profile{Env: map[string]string{"PATH": `C:\Windows\system32`}}, RunSpec{}, "")(process); slices.Contains(fields, "path") {
		t.Fatalf("unexpected path mismatch for identical PATH: %v", fields)
	}
}

func TestCodexDetachedNoticesFeedTracker(t *testing.T) {
	proc := &codexProcess{}
	proc.trackTurnStart("thread-1")
	proc.dispatchNotice("turn/started", json.RawMessage(`{"threadId":"thread-1","turn":{"id":"turn-2"}}`))
	if got := proc.trackerSnapshot().turnID; got != "turn-2" {
		t.Fatalf("turnID = %q", got)
	}
	proc.dispatchNotice("item/started", json.RawMessage(`{"threadId":"thread-1","turnId":"turn-2","item":{"id":"cmd-a","type":"commandExecution"}}`))
	if commands := proc.turnCommands("turn-2"); !commands["cmd-a"] {
		t.Fatalf("commands = %v", commands)
	}
	proc.dispatchNotice("turn/completed", json.RawMessage(`not json`))
	proc.dispatchNotice("turn/completed", json.RawMessage(`{"threadId":`))
	proc.dispatchNotice("codex/event/task_complete", json.RawMessage(`{"threadId":"thread-1","turn":{"id":"turn-2"}}`))
	proc.dispatchNotice("turn/completed", json.RawMessage(`{"threadId":"thread-9","turn":{"id":"turn-2"}}`))
	proc.dispatchNotice("turn/completed", json.RawMessage(`{"threadId":"thread-1","turn":{"id":"turn-9"}}`))
	if proc.trackerSnapshot().completed {
		t.Fatal("an unrelated notification completed the tracked turn")
	}
	proc.dispatchNotice("turn/completed", json.RawMessage(`{"threadId":"thread-1","turn":{"id":"turn-2"}}`))
	if !proc.trackerSnapshot().completed {
		t.Fatal("tracked turn completion was dropped")
	}
}

func TestCodexDetachedStopRetrySeesCompletion(t *testing.T) {
	transport, requests, replies := codexPipeTransport(t)
	proc := &codexProcess{transport: transport}
	proc.trackTurnStart("thread-1")
	proc.trackTurnAck(codexReply{result: json.RawMessage(`{"turn":{"id":"turn-2"}}`)})
	cleanup := make(chan error, 1)
	go func() {
		cleanup <- proc.cleanupTurn()
		_ = requests.Close()
	}()
	decoder := json.NewDecoder(requests)
	for {
		var request struct {
			ID     int    `json:"id"`
			Method string `json:"method"`
		}
		if err := decoder.Decode(&request); err != nil {
			break
		}
		if request.Method != "turn/interrupt" {
			t.Fatalf("unexpected request %q", request.Method)
		}
		_, _ = io.WriteString(replies, `{"id":`+jsonNumber(request.ID)+`,"result":{}}`+"\n")
		proc.dispatchNotice("turn/completed", json.RawMessage(`{"threadId":"thread-1","turn":{"id":"turn-2","status":"interrupted"}}`))
	}
	select {
	case err := <-cleanup:
		if err != nil {
			t.Fatalf("cleanup = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cleanup did not see the completion")
	}
}

func TestCodexCollectUsageContextSkipsRolloutWithLiveUsageAndStopsOnCancel(t *testing.T) {
	home := t.TempDir()
	// Write a rollout file claiming thread-a; collectUsageContext must ignore it when
	// live usage already arrived, and abort scanning when ctx is already canceled.
	codexWriteRollout(t, home, "2026/10/29", "rollout.jsonl",
		`{"type":"session_meta","payload":{"id":"thread-a"}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":999,"cached_input_tokens":0,"output_tokens":99}}}}`,
	)
	proc := &codexProcess{home: home, threadID: "thread-a", model: "gpt-5"}
	op := newCodexOperation(proc, Profile{}, RunSpec{Model: "gpt-5"}, "", 0, false, true, nil)
	op.liveUsage = &codexUsage{Input: 40, Cached: 10, Output: 5}
	var out Outcome
	op.collectUsageContext(context.Background(), &out)
	if out.Usage["gpt-5"] != (TokenCount{Input: 30, CacheRead: 10, Output: 5}) {
		t.Fatalf("live usage = %+v", out.Usage)
	}

	// Without live usage, a canceled context aborts the rollout scan immediately.
	opNoLive := newCodexOperation(proc, Profile{}, RunSpec{Model: "gpt-5"}, "", 0, false, true, nil)
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	var canceledOut Outcome
	opNoLive.collectUsageContext(canceledCtx, &canceledOut)
	if len(canceledOut.Usage) != 0 {
		t.Fatalf("canceled collectUsageContext scanned rollout: %+v", canceledOut.Usage)
	}
}

func TestCodexEffectiveAndDeclaredModelProvider(t *testing.T) {
	for _, tc := range []struct {
		name string
		raw  string
		want string
	}{
		{"empty config defaults to openai", `{"config":{"features":{"memories":false,"memory_tool":false}}}`, "openai"},
		{"null model_provider defaults to openai", `{"config":{"model_provider":null}}`, "openai"},
		{"top-level custom provider", `{"config":{"model_provider":"custom"}}`, "custom"},
		{"active profile overrides top-level", `{"config":{"model_provider":"openai","profile":"work","profiles":{"work":{"model_provider":"gateway"}}}}`, "gateway"},
		{"inactive profile ignored", `{"config":{"model_provider":"openai","profiles":{"work":{"model_provider":"gateway"}}}}`, "openai"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := codexEffectiveModelProvider(json.RawMessage(tc.raw)); got != tc.want {
				t.Fatalf("codexEffectiveModelProvider = %q, want %q", got, tc.want)
			}
		})
	}

	if got := codexNormalizeModelProvider(""); got != "openai" {
		t.Fatalf("default model provider = %q", got)
	}
	if got := codexNormalizeModelProvider(" custom "); got != "custom" {
		t.Fatalf("trimmed custom provider = %q", got)
	}

	spec := RunSpec{Dir: "/work", Model: "gpt-5"}
	defaultFP := codexBindingFingerprint("/home", "digest", "", nil, spec)
	openaiFP := codexBindingFingerprint("/home", "digest", "openai", nil, spec)
	customFP := codexBindingFingerprint("/home", "digest", "custom", nil, spec)
	overrideFP := codexBindingFingerprint("/home", "digest", "custom", []string{"-c", `model_providers.custom.base_url="http://127.0.0.1:9999/v1"`}, spec)
	if defaultFP != openaiFP {
		t.Fatal("empty and openai providers must share the same binding fingerprint")
	}
	if customFP == openaiFP {
		t.Fatal("distinct model providers must not share a binding fingerprint")
	}
	if overrideFP == customFP {
		t.Fatal("distinct launch config overrides must not share a binding fingerprint")
	}
	process := &codexProcess{modelProvider: "custom"}
	if fields := codexMismatch(Profile{CodexModelProvider: "openai"}, spec, "")(process); !slices.Contains(fields, "model_provider") {
		t.Fatalf("expected model_provider mismatch, got %v", fields)
	}
	if fields := codexMismatch(Profile{CodexModelProvider: "custom"}, spec, "")(process); slices.Contains(fields, "model_provider") {
		t.Fatalf("unexpected model_provider mismatch: %v", fields)
	}
	// Changing or removing -c overrides on AgentArgs/ComputerArgs (such as a
	// profile provider override or provider base_url) must recycle the resident.
	overrideSpec := RunSpec{Dir: "/work", Model: "gpt-5", AgentArgs: []string{"-c", `profiles.work.model_provider="custom"`}}
	overrideProc := &codexProcess{
		configArgs:    codexLaunchConfigArgs(Profile{CodexModelProvider: "openai"}, overrideSpec, "", slog.New(slog.DiscardHandler)),
		modelProvider: codexNormalizeModelProvider("openai"),
		dir:           "/work",
		model:         "gpt-5",
	}
	if fields := codexMismatch(Profile{CodexModelProvider: "openai"}, spec, "")(overrideProc); !slices.Contains(fields, "config_args") {
		t.Fatalf("removing -c profiles.work.model_provider must mismatch config_args, got %v", fields)
	}
	urlSpecA := RunSpec{Dir: "/work", Model: "gpt-5", AgentArgs: []string{"-c", `model_providers.custom.base_url="http://127.0.0.1:1111/v1"`}}
	urlSpecB := RunSpec{Dir: "/work", Model: "gpt-5", AgentArgs: []string{"-c", `model_providers.custom.base_url="http://127.0.0.1:2222/v1"`}}
	urlProc := &codexProcess{
		configArgs:    codexLaunchConfigArgs(Profile{CodexModelProvider: "custom"}, urlSpecA, "", slog.New(slog.DiscardHandler)),
		modelProvider: codexNormalizeModelProvider("custom"),
		dir:           "/work",
		model:         "gpt-5",
	}
	if fields := codexMismatch(Profile{CodexModelProvider: "custom"}, urlSpecB, "")(urlProc); !slices.Contains(fields, "config_args") {
		t.Fatalf("changing -c model_providers.custom.base_url must mismatch config_args, got %v", fields)
	}
}

// TestCodexUnhandledItemAfterRetryEmitsWorking checks the status transition on model progress.
func TestCodexUnhandledItemAfterRetryEmitsWorking(t *testing.T) {
	proc := &codexProcess{home: "/home"}
	op := newCodexOperation(proc, Profile{}, RunSpec{}, "hi", 1, true, false, slog.New(slog.DiscardHandler))
	op.startStream(t.Context())
	defer op.cancelStream(nil)
	op.noteRetry(time.Now(), "reconnecting", RuntimeFailureDiagnostics{Code: "responseStreamDisconnected"})
	op.item("item/started", &codexItem{ID: "plan-1", Type: "plan"})
	op.closeStream()
	for ev := range op.events {
		if ev.Kind != EventStatus || ev.Status != "working" || ev.TurnID != "" {
			t.Fatalf("unexpected event after plan item: %+v", ev)
		}
		return
	}
	t.Fatal("expected working status event when an unhandled non-input item ends a retry")
}

func TestCodexCompletedTurnWinsOverTimeoutFailure(t *testing.T) {
	proc := &codexProcess{home: "/home"}
	op := newCodexOperation(proc, Profile{}, RunSpec{}, "hi", 1, true, false, slog.New(slog.DiscardHandler))
	op.noteRetry(time.Now(), "rate limited", RuntimeFailureDiagnostics{Code: "rateLimitExceeded"})
	op.turnFinished(&codexNotification{
		Turn: struct {
			ID     string `json:"id"`
			Status string `json:"status"`
			Error  *struct {
				Message        string          `json:"message"`
				CodexErrorInfo json.RawMessage `json:"codexErrorInfo"`
			} `json:"error"`
			Usage json.RawMessage `json:"usage"`
		}{ID: "turn-1", Status: "completed"},
	})
	got := op.timeoutFailure(CodexRetryTimeoutMarker, time.Second)
	if got.status != statusCompleted || got.err != "" {
		t.Fatalf("timeoutFailure after completed turn = %+v, want completed", got)
	}
}

func TestCodexWaitTurnRetryNeverResetsTimers(t *testing.T) {
	newWaitOp := func(spec RunSpec) *codexOperation {
		proc := &codexProcess{
			home:      "/home",
			transport: &codexTransport{dead: make(chan struct{})},
		}
		return newCodexOperation(proc, Profile{}, spec, "hi", 1, true, false, slog.New(slog.DiscardHandler))
	}
	streamRetries := func(op *codexOperation, stop <-chan struct{}, interval time.Duration, diag RuntimeFailureDiagnostics) <-chan struct{} {
		done := make(chan struct{})
		go func() {
			defer close(done)
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				op.noteRetry(time.Now(), "retrying", diag)
				select {
				case <-stop:
					return
				case <-ticker.C:
				}
			}
		}()
		return done
	}

	t.Run("first-progress deadline does not reset under continuous retries", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			op := newWaitOp(RunSpec{
				FirstProgressBudget: 80 * time.Millisecond,
				SilenceBudget:       5 * time.Second,
				RetryBudget:         5 * time.Second,
			})
			op.turnStarted(&codexNotification{Turn: struct {
				ID     string `json:"id"`
				Status string `json:"status"`
				Error  *struct {
					Message        string          `json:"message"`
					CodexErrorInfo json.RawMessage `json:"codexErrorInfo"`
				} `json:"error"`
				Usage json.RawMessage `json:"usage"`
			}{ID: "turn-1"}})
			stop := make(chan struct{})
			streamDone := streamRetries(op, stop, 15*time.Millisecond, RuntimeFailureDiagnostics{Code: "responseStreamDisconnected"})
			start := time.Now()
			ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			failure := op.waitTurn(ctx)
			elapsed := time.Since(start)
			close(stop)
			<-streamDone
			if failure.status != statusTimeout || !strings.HasPrefix(failure.err, CodexFirstTurnNoProgressMarker) {
				t.Fatalf("failure = %+v (elapsed=%v)", failure, elapsed)
			}
			if elapsed != 80*time.Millisecond {
				t.Fatalf("first-progress timer elapsed = %v, want exact 80ms", elapsed)
			}
		})
	})

	t.Run("silence deadline does not reset under continuous retries", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			op := newWaitOp(RunSpec{
				FirstProgressBudget: 5 * time.Second,
				SilenceBudget:       90 * time.Millisecond,
				RetryBudget:         5 * time.Second,
			})
			op.noteProgress(time.Now())
			stop := make(chan struct{})
			status503 := 503
			streamDone := streamRetries(op, stop, 15*time.Millisecond, RuntimeFailureDiagnostics{Code: "httpConnectionFailed", StatusCode: &status503})
			start := time.Now()
			ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			failure := op.waitTurn(ctx)
			elapsed := time.Since(start)
			close(stop)
			<-streamDone
			if failure.status != statusTimeout || !strings.HasPrefix(failure.err, CodexSemanticInactivityMarker) {
				t.Fatalf("failure = %+v (elapsed=%v)", failure, elapsed)
			}
			if elapsed != 90*time.Millisecond {
				t.Fatalf("silence timer elapsed = %v, want exact 90ms", elapsed)
			}
		})
	})

	t.Run("retry budget does not reset under continuous retries", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			op := newWaitOp(RunSpec{
				FirstProgressBudget: 5 * time.Second,
				SilenceBudget:       5 * time.Second,
				RetryBudget:         80 * time.Millisecond,
			})
			op.noteProgress(time.Now())
			stop := make(chan struct{})
			streamDone := streamRetries(op, stop, 15*time.Millisecond, RuntimeFailureDiagnostics{Code: "rateLimitExceeded"})
			start := time.Now()
			ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			failure := op.waitTurn(ctx)
			elapsed := time.Since(start)
			close(stop)
			<-streamDone
			if failure.status != statusTimeout || !strings.HasPrefix(failure.err, CodexRetryTimeoutMarker) {
				t.Fatalf("failure = %+v (elapsed=%v)", failure, elapsed)
			}
			if elapsed != 80*time.Millisecond {
				t.Fatalf("retry budget timer elapsed = %v, want exact 80ms", elapsed)
			}
		})
	})

	t.Run("progress ends first retry episode and arms fresh budget for second retry episode", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			op := newWaitOp(RunSpec{
				FirstProgressBudget: 5 * time.Second,
				SilenceBudget:       5 * time.Second,
				RetryBudget:         90 * time.Millisecond,
			})
			op.noteProgress(time.Now())
			ctx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
			defer cancel()
			driverDone := make(chan struct{})
			go func() {
				defer close(driverDone)
				op.noteRetry(time.Now(), "network blip", RuntimeFailureDiagnostics{Code: "responseStreamDisconnected"})
				time.Sleep(40 * time.Millisecond)
				op.noteProgress(time.Now())
				time.Sleep(70 * time.Millisecond)
				// Past the original 90ms window; must still be running and start a fresh 90ms episode.
				status429 := 429
				op.noteRetry(time.Now(), "rate limit", RuntimeFailureDiagnostics{Code: "httpConnectionFailed", StatusCode: &status429})
			}()
			start := time.Now()
			failure := op.waitTurn(ctx)
			elapsed := time.Since(start)
			<-driverDone
			if failure.status != statusTimeout || !strings.HasPrefix(failure.err, CodexRetryTimeoutMarker) {
				t.Fatalf("failure = %+v (elapsed=%v)", failure, elapsed)
			}
			if elapsed != 200*time.Millisecond {
				t.Fatalf("second retry episode elapsed = %v, want exact 200ms", elapsed)
			}
			op.mu.Lock()
			code, diag := op.failureCode, op.turnDiag
			op.mu.Unlock()
			if code != "rate_limited" || diag.StatusCode == nil || *diag.StatusCode != 429 {
				t.Fatalf("code/diag = %q / %+v, want rate_limited/429", code, diag)
			}
		})
	})
}

func TestCodexActiveToolNoticesRefreshSilence(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		proc := &codexProcess{threadID: "thread", transport: &codexTransport{dead: make(chan struct{})}}
		op := newCodexOperation(proc, Profile{}, RunSpec{SilenceBudget: 2 * time.Second}, "", 1, true, false, slog.New(slog.DiscardHandler))
		proc.op = op
		op.gateArmed, op.gateTurn, op.turnID = true, "turn", "turn"
		op.startStream(t.Context())
		defer op.cancelStream(nil)
		for _, item := range []codexItem{{ID: "cmd", Type: "commandExecution"}, {ID: "patch", Type: "fileChange"}, {ID: "mcp", Type: "mcpToolCall"}} {
			op.item("item/started", &item)
		}
		publish := func(method, turn, id string) {
			proc.dispatchNotice(method, json.RawMessage(fmt.Sprintf(`{"threadId":"thread","turnId":%q,"itemId":%q,"delta":"private stdout","message":"private prose","diff":"private patch"}`, turn, id)))
		}
		wait := make(chan codexFailure, 1)
		go func() { wait <- op.waitTurn(t.Context()) }()
		synctest.Wait()
		for i := range 7 {
			time.Sleep(time.Second)
			if i == 0 {
				op.noteRetry(time.Now(), "retry", RuntimeFailureDiagnostics{})
			}
			publish("item/commandExecution/outputDelta", "turn", "cmd")
			publish("item/fileChange/patchUpdated", "turn", "patch")
			publish("item/mcpToolCall/progress", "turn", "mcp")
			publish("turn/diff/updated", "turn", "cmd")
			publish("item/mcpToolCall/progress", "turn", "unknown")
		}
		op.item("item/completed", &codexItem{ID: "cmd", Type: "commandExecution"})
		publish("item/commandExecution/outputDelta", "turn", "cmd")
		last := op.lastProgressAt
		time.Sleep(time.Second)
		publish("item/commandExecution/outputDelta", "stale", "cmd")
		op.item("item/started", &codexItem{Type: "userMessage"})
		op.item("item/completed", &codexItem{Type: "hookPrompt"})
		if !op.lastProgressAt.Equal(last) {
			t.Fatal("foreign or input notice refreshed liveness")
		}
		select {
		case early := <-wait:
			t.Fatalf("turn ended despite active output: %+v", early)
		default:
		}
		if failure := <-wait; failure.status != statusTimeout || !strings.Contains(failure.err, CodexSemanticInactivityMarker) || time.Since(last) != 2*time.Second {
			t.Fatalf("silence after command: %+v after %v", failure, time.Since(last))
		}
		op.closeStream()
		details := map[string]string{"cmd": "Receiving output", "patch": "Applying patch", "mcp": "Running tool"}
		counts := map[string]int{}
		working := 0
		for event := range op.events {
			switch event.Kind {
			case EventToolProgress:
				if want, ok := details[event.InvocationID]; !ok || event.Body != want {
					t.Fatalf("unsafe or unowned progress: %+v", event)
				}
				counts[event.InvocationID]++
			case EventStatus:
				if event.Status == "working" {
					working++
				}
			}
		}
		if working != 1 || counts["cmd"] != 2 || counts["patch"] != 2 || counts["mcp"] != 2 {
			t.Fatalf("working=%d, progress=%v", working, counts)
		}
	})
}

// TestCodexEventStreamOverflowAndConcurrentClose checks count limits and safe producer shutdown.
func TestCodexEventStreamOverflowAndConcurrentClose(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		op := newCodexOperation(&codexProcess{}, Profile{}, RunSpec{}, "", 1, true, false, slog.New(slog.DiscardHandler))
		op.startStream(t.Context())
		for range codexEventQueueLimit + 1 {
			op.emit(Event{Kind: EventToolProgress})
		}
		if op.streamCtx.Err() != nil {
			t.Fatal("advisory backlog failed the turn")
		}
		for range codexEventQueueLimit + 1 {
			op.emit(Event{Kind: EventText, Body: "critical"})
		}
		if !errors.Is(context.Cause(op.streamCtx), errCodexEventOverflow) || op.terminalFailure().err != errCodexEventOverflow.Error() {
			t.Fatal("critical queue overflow did not fail the operation")
		}
		go op.closeStream()
		go op.emit(Event{Kind: EventStatus})
		go op.cancelStream(nil)
		op.closeStream()
		synctest.Wait()
	})
}

// TestCodexEventStreamByteBudget checks credit release on delivery and failure on overflow.
func TestCodexEventStreamByteBudget(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		op := newCodexOperation(&codexProcess{}, Profile{}, RunSpec{}, "", 1, true, false, slog.New(slog.DiscardHandler))
		op.startStream(t.Context())
		output := strings.Repeat("x", codexEventMaxBytes/2)
		op.emit(Event{Kind: EventToolOutput, Output: output})
		for event := range op.events {
			if event.Output != output {
				t.Fatal("missing tool output")
			}
			break
		}
		op.emit(Event{Kind: EventToolOutput, Output: output})
		if op.streamCtx.Err() != nil {
			t.Fatal("delivered output still consumed the byte budget")
		}
		op.emit(Event{Kind: EventToolCall, Input: map[string]any{"command": []any{output}}})
		if !errors.Is(context.Cause(op.streamCtx), errCodexEventOverflow) || op.terminalFailure().err != errCodexEventOverflow.Error() {
			t.Fatal("oversized backlog did not fail the operation")
		}
		op.closeStream()
	})
}

// TestCodexCompletedToolProgressKeepsRetryDeadline checks open and closed items during a retry.
func TestCodexCompletedToolProgressKeepsRetryDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		op := newCodexOperation(&codexProcess{}, Profile{}, RunSpec{}, "", 1, true, false, slog.New(slog.DiscardHandler))
		item := codexItem{ID: "command", Type: "commandExecution"}
		op.item("item/started", &item)
		op.project("item/commandExecution/outputDelta", &codexNotification{ItemID: item.ID})
		reported := op.toolProgress[item.ID]
		op.noteRetry(time.Now(), "retrying", RuntimeFailureDiagnostics{})
		time.Sleep(time.Second)
		op.project("item/commandExecution/outputDelta", &codexNotification{ItemID: item.ID})
		if op.inRetry || !op.lastProgressAt.Equal(time.Now()) || !op.toolProgress[item.ID].Equal(reported) {
			t.Fatal("throttled output for an open command must refresh liveness")
		}
		op.item("item/completed", &item)
		last := op.lastProgressAt
		retry := time.Now()
		op.noteRetry(retry, "retrying", RuntimeFailureDiagnostics{})
		time.Sleep(time.Second)
		op.project("item/commandExecution/outputDelta", &codexNotification{ItemID: item.ID})
		if !op.inRetry || !op.retrySince.Equal(retry) || !op.lastProgressAt.Equal(last) {
			t.Fatal("late output refreshed progress during retry")
		}
	})
}

func TestCodexDelegationCompactionAndAnswerPhases(t *testing.T) {
	op := newCodexOperation(&codexProcess{}, Profile{}, RunSpec{}, "", 1, true, false, slog.New(slog.DiscardHandler))
	op.startStream(t.Context())
	defer op.cancelStream(nil)
	commentary := "commentary"
	for _, item := range []codexItem{{ID: "c", Type: "agentMessage", Phase: &commentary}, {ID: "f", Type: "agentMessage"}} {
		op.item("item/started", &item)
		for range 2 {
			op.project("item/agentMessage/delta", &codexNotification{ItemID: item.ID, Delta: "visible"})
		}
		item.Text = "published"
		op.item("item/completed", &item)
	}
	item := codexItem{ID: "d", Type: "collabAgentToolCall", Tool: "spawnAgent", ReceiverThreadIDs: []string{"private-thread"}}
	op.item("item/started", &item)
	item.Status = "declined"
	op.item("item/completed", &item)
	item = codexItem{ID: "compact", Type: "contextCompaction", Status: "cancelled"}
	op.item("item/started", &item)
	op.item("item/completed", &item)
	op.closeStream()
	var got []Event
	for event := range op.events {
		got = append(got, event)
	}
	if len(got) != 7 || got[0].Kind != EventText || got[1].Kind != EventResponding || got[2].Kind != EventText ||
		got[3].Kind != EventToolCall || got[3].InvocationID != "d" || got[3].ActivityKind != ActivityDelegation || len(got[3].Input) != 1 || got[3].Input["receiver_count"] != 1 ||
		got[4].Kind != EventToolOutput || got[4].Status != "declined" || got[5].Kind != EventCompaction || got[5].Status != "" || got[6].Status != "canceled" || op.compactions != 1 {
		t.Fatal(got)
	}
}
