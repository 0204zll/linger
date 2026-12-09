package provider

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestClaudeOneShotUsesSystemPromptFileOutsideWorkspace(t *testing.T) {
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{"claudeAiOauth":{"accessToken":"tok"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("non_workspace_passes_system_prompt_file_and_raw_input_stdin", func(t *testing.T) {
		var observedArgs []string
		var observedSystemPrompt string
		var observedStdin string
		invoker := ModelInvoker{
			TempBase: filepath.Join(t.TempDir(), "op-tmp"),
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: "/fixture/claude",
					Version:        "2.1.335",
					Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
				}, runtimeType == "claude", nil
			},
			Run: func(_ context.Context, command *exec.Cmd) error {
				observedArgs = append([]string(nil), command.Args...)
				if path := argValue(command.Args, "--system-prompt-file"); path != "" {
					data, err := os.ReadFile(path)
					if err != nil {
						return err
					}
					observedSystemPrompt = string(data)
				}
				stdinBytes, err := io.ReadAll(command.Stdin)
				if err != nil {
					return err
				}
				observedStdin = string(stdinBytes)
				_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":false,"result":"OK"}`)
				return nil
			},
		}
		res := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "claude",
			Mode:            ModelInvokeText,
			ReasoningEffort: "none",
			Instructions:    "Be a short voice assistant.",
			Input:           "What time is it?",
			Timeout:         time.Minute,
		})
		if res.Outcome != ModelInvokeCompleted || res.Text != "OK" {
			t.Fatalf("result = %+v", res)
		}
		if observedSystemPrompt != "Be a short voice assistant." {
			t.Fatalf("system prompt file = %q, want instructions", observedSystemPrompt)
		}
		if observedStdin != "What time is it?" {
			t.Fatalf("stdin = %q, want raw input without duplicated instructions", observedStdin)
		}
		if !slices.Contains(observedArgs, "--system-prompt-file") {
			t.Fatalf("args missing --system-prompt-file: %q", observedArgs)
		}
	})

	t.Run("workspace_preserves_builtin_system_prompt_and_combined_stdin", func(t *testing.T) {
		var observedArgs []string
		var observedStdin string
		invoker := ModelInvoker{
			TempBase: filepath.Join(t.TempDir(), "op-tmp"),
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: "/fixture/claude",
					Version:        "2.1.335",
					Environment:    map[string]string{"HOME": home, "CLAUDE_CONFIG_DIR": claudeDir, "PATH": "/usr/bin"},
				}, runtimeType == "claude", nil
			},
			Run: func(_ context.Context, command *exec.Cmd) error {
				observedArgs = append([]string(nil), command.Args...)
				stdinBytes, err := io.ReadAll(command.Stdin)
				if err != nil {
					return err
				}
				observedStdin = string(stdinBytes)
				_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":false,"result":"done"}`)
				return nil
			},
		}
		res := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:    "claude",
			Mode:           ModelInvokeWorkspace,
			Instructions:   "Edit the note carefully.",
			Input:          "Append hello.",
			WorkspaceFiles: []ModelInvokeFile{{Path: "note.txt", Content: []byte("hi")}},
			Timeout:        time.Minute,
		})
		if res.Outcome != ModelInvokeCompleted {
			t.Fatalf("workspace result = %+v", res)
		}
		if slices.Contains(observedArgs, "--system-prompt-file") {
			t.Fatalf("workspace mode must not pass --system-prompt-file: %q", observedArgs)
		}
		if !strings.Contains(observedStdin, "Edit the note carefully.") || !strings.Contains(observedStdin, "Append hello.") {
			t.Fatalf("workspace stdin missing instructions or input: %q", observedStdin)
		}
	})
}

func TestModelInvokerClaudeResidentSession(t *testing.T) {
	fakeBin := buildAntigravityFakeBinary(t)
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(`{"claudeAiOauth":{"accessToken":"tok"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	makeInvoker := func(extraEnv map[string]string) ModelInvoker {
		env := map[string]string{
			"HOME":                home,
			"CLAUDE_CONFIG_DIR":   claudeDir,
			"PATH":                "/usr/bin",
			"NATIVE_TEST_FIXTURE": "claude-model-session",
		}
		for k, v := range extraEnv {
			env[k] = v
		}
		return ModelInvoker{
			TempBase:         t.TempDir(),
			StableWorkDir:    filepath.Join(t.TempDir(), "stable-work"),
			ClaudeConfigRoot: filepath.Join(t.TempDir(), "claude-config"),
			ClaudeSessions:   &ClaudeSessions{Root: filepath.Join(t.TempDir(), "claude-sessions")},
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: fakeBin,
					Environment:    env,
					Version:        "2.1.335",
					DefaultModel:   "claude-sonnet-4-6",
				}, runtimeType == "claude", nil
			},
		}
	}

	t.Run("reuses_resident_process_and_streams_deltas", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "turns.jsonl")
		invoker := makeInvoker(map[string]string{"CLAUDE_MODEL_SESSION_FAKE_RECORD": recordPath})
		defer invoker.Close()

		var deltas1 []string
		req := ModelInvokeRequest{
			RuntimeType:     "claude",
			Mode:            ModelInvokeStructured,
			Model:           "claude-sonnet-4-6",
			ReasoningEffort: "none",
			Instructions:    "Short voice assistant.",
			Input:           "first question",
			OutputSchema:    json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"}},"required":["speech"]}`),
			SessionKey:      "live:claude-room",
			Timeout:         15 * time.Second,
			OnDelta:         func(chunk string) { deltas1 = append(deltas1, chunk) },
		}
		res1 := invoker.Invoke(t.Context(), req)
		if res1.Outcome != ModelInvokeCompleted || !res1.StatefulSession || res1.Text != `{"speech":"turn 1: first question"}` {
			t.Fatalf("turn 1 = %+v", res1)
		}
		if strings.Join(deltas1, "") != `{"speech":"turn 1: first question"}` || len(deltas1) < 2 {
			t.Fatalf("turn 1 deltas = %q", deltas1)
		}

		var deltas2 []string
		req.Input = "second question"
		req.OnDelta = func(chunk string) { deltas2 = append(deltas2, chunk) }
		res2 := invoker.Invoke(t.Context(), req)
		if res2.Outcome != ModelInvokeCompleted || !res2.StatefulSession || res2.Text != `{"speech":"turn 2: second question"}` {
			t.Fatalf("turn 2 = %+v", res2)
		}
		if strings.Join(deltas2, "") != `{"speech":"turn 2: second question"}` || len(deltas2) < 2 {
			t.Fatalf("turn 2 deltas = %q", deltas2)
		}
		if res2.Usage == nil || res2.Usage.CachedInputTokens != 900 || res2.Usage.InputTokens != 945 {
			t.Fatalf("turn 2 usage = %+v, want cached=900 input=945", res2.Usage)
		}

		rawTurns, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(rawTurns)), "\n")
		if len(lines) != 2 {
			t.Fatalf("expected 2 turn records, got %d: %s", len(lines), rawTurns)
		}
		var t1, t2 struct {
			PID          int    `json:"pid"`
			SystemPrompt string `json:"systemPrompt"`
			Content      string `json:"content"`
		}
		if json.Unmarshal([]byte(lines[0]), &t1) != nil || json.Unmarshal([]byte(lines[1]), &t2) != nil || t1.PID != t2.PID {
			t.Fatalf("expected identical PID across turns: %s", rawTurns)
		}
		if t1.SystemPrompt != "Short voice assistant." || t1.Content != "first question" || t2.Content != "second question" {
			t.Fatalf("unexpected turn payloads: t1=%+v t2=%+v", t1, t2)
		}
	})

	t.Run("classifies_prompt_too_long_and_auth_required", func(t *testing.T) {
		invLong := makeInvoker(map[string]string{"CLAUDE_MODEL_SESSION_FAKE_MODE": "prompt-too-long"})
		defer invLong.Close()
		resLong := invLong.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:  "claude",
			Mode:         ModelInvokeText,
			Instructions: "Rules.",
			Input:        "huge input",
			SessionKey:   "live:long",
			StreamDeltas: true,
			Timeout:      15 * time.Second,
		})
		if resLong.Outcome != ModelInvokeContextTooLong {
			t.Fatalf("prompt-too-long result = %+v, want context_too_long", resLong)
		}

		invAuth := makeInvoker(map[string]string{"CLAUDE_MODEL_SESSION_FAKE_MODE": "signed-out"})
		defer invAuth.Close()
		resAuth := invAuth.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:  "claude",
			Mode:         ModelInvokeText,
			Instructions: "Rules.",
			Input:        "hi",
			SessionKey:   "live:auth",
			StreamDeltas: true,
			Timeout:      15 * time.Second,
		})
		if resAuth.Outcome != ModelInvokeAuthRequired {
			t.Fatalf("signed-out result = %+v, want auth_required", resAuth)
		}
	})

	t.Run("background_non_streaming_session_key_bypasses_resident_pool", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "resident-turns.jsonl")
		oneShotCalls := 0
		invoker := makeInvoker(map[string]string{"CLAUDE_MODEL_SESSION_FAKE_RECORD": recordPath})
		invoker.Run = func(_ context.Context, command *exec.Cmd) error {
			oneShotCalls++
			_, _ = io.WriteString(command.Stdout, `{"type":"result","is_error":false,"result":"{\"answer\":\"one-shot\"}"}`)
			return nil
		}
		defer invoker.Close()

		res := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "claude",
			Mode:            ModelInvokeStructured,
			Model:           "claude-sonnet-4-6",
			ReasoningEffort: "low",
			Instructions:    "Background memory step.",
			Input:           "extract facts",
			OutputSchema:    json.RawMessage(`{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}`),
			SessionKey:      "memory-task/1",
			Timeout:         15 * time.Second,
		})
		if res.Outcome != ModelInvokeCompleted || res.StatefulSession || res.SessionInstanceID != "" {
			t.Fatalf("background call result = %+v, want non-stateful completed", res)
		}
		if oneShotCalls != 1 {
			t.Fatalf("oneShotCalls = %d, want 1", oneShotCalls)
		}
		if _, err := os.Stat(recordPath); !os.IsNotExist(err) {
			t.Fatalf("background non-streaming call unexpectedly spawned resident Claude session (record err=%v)", err)
		}
	})
}
