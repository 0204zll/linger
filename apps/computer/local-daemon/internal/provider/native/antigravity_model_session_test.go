package native

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAntigravityModelSessionsReuseProcessAndSubtractDeltaUsage(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	userHome := seedFakeAntigravityHome(t, base)
	workDir := filepath.Join(base, "work")
	rootDir := filepath.Join(base, "sessions")
	for _, d := range []string{workDir, rootDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	recordPath := filepath.Join(base, "turns.jsonl")
	sessions := &AntigravityModelSessions{}
	defer sessions.Close()

	runtimeCfg := AntigravityModelRuntime{
		Executable:      program,
		Version:         "1.5.21",
		Model:           "gemini-flash",
		Environment:     map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke", agyFakeRecordEnv: recordPath},
		Dir:             workDir,
		Root:            rootDir,
		AuthFingerprint: "fp-1",
	}
	schema := json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"}}}`)

	ans1, err := sessions.Run(t.Context(), runtimeCfg, AntigravityModelCall{
		Session:      "task-1",
		Instructions: "System rules.",
		Input:        "step one",
		OutputSchema: schema,
		Effort:       "low",
	})
	if err != nil {
		t.Fatal(err)
	}
	if ans1.Text != `{"ok":true,"turn":1}` || ans1.Model != "gemini-flash" ||
		ans1.Input != 28 || ans1.CachedInput != 5 || ans1.CacheWrite != 3 || ans1.Output != 8 || ans1.Reasoning != 2 {
		t.Fatalf("turn 1 answer = %+v", ans1)
	}

	ans2, err := sessions.Run(t.Context(), runtimeCfg, AntigravityModelCall{
		Session:      "task-1",
		Instructions: "System rules.",
		Input:        "step two",
		OutputSchema: schema,
		Effort:       "low",
	})
	if err != nil {
		t.Fatal(err)
	}
	// Turn 2 delta: input=4 + cache_read=25 = 29, output=6, reasoning=1.
	if ans2.Text != `{"ok":true,"turn":2}` || ans2.Model != "gemini-flash" ||
		ans2.Input != 29 || ans2.CachedInput != 25 || ans2.CacheWrite != 0 || ans2.Output != 6 || ans2.Reasoning != 1 {
		t.Fatalf("turn 2 answer = %+v", ans2)
	}

	records := readAgyPrintRecords(t, recordPath)
	if len(records) != 2 {
		t.Fatalf("expected 2 records, got %d", len(records))
	}
	if records[0].PID != records[1].PID {
		t.Fatalf("expected same PID across turns, got %d and %d", records[0].PID, records[1].PID)
	}
	if !strings.Contains(records[0].Content, "System rules.") || !strings.Contains(records[0].Content, "step one") {
		t.Fatalf("turn 1 content missing instructions/input: %q", records[0].Content)
	}
	if strings.Contains(records[1].Content, "System rules.") || records[1].Content != "step two" {
		t.Fatalf("turn 2 content should send only new input, got %q", records[1].Content)
	}

	// Changing schema must retire the previous process and start a new PID.
	schema2 := json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"},"v":{"type":"integer"}}}`)
	ans3, err := sessions.Run(t.Context(), runtimeCfg, AntigravityModelCall{
		Session:      "task-1",
		Instructions: "System rules.",
		Input:        "step three",
		OutputSchema: schema2,
		Effort:       "low",
	})
	if err != nil {
		t.Fatal(err)
	}
	if ans3.Text != `{"ok":true,"turn":1}` {
		t.Fatalf("turn 3 after schema change = %+v, want fresh turn 1", ans3)
	}
	records = readAgyPrintRecords(t, recordPath)
	if len(records) != 3 || records[2].PID == records[1].PID {
		t.Fatalf("expected new PID after schema change: %+v", records)
	}
}

func TestAntigravityModelSessionsRetiresOnMaxInputLimitAndBusyFallback(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	userHome := seedFakeAntigravityHome(t, base)
	workDir := filepath.Join(base, "work")
	rootDir := filepath.Join(base, "sessions")
	for _, d := range []string{workDir, rootDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	schema := json.RawMessage(`{"type":"object"}`)

	t.Run("max_input_tokens_retires", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "turns.jsonl")
		sessions := &AntigravityModelSessions{MaxInputTokens: 100_000}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-heavy-input", agyFakeRecordEnv: recordPath},
			Dir:         workDir,
			Root:        rootDir,
		}
		call := AntigravityModelCall{Session: "heavy", Instructions: "Rules", Input: "a", OutputSchema: schema, Effort: "low"}
		if _, err := sessions.Run(t.Context(), rt, call); err != nil {
			t.Fatal(err)
		}
		if _, err := sessions.Run(t.Context(), rt, call); err != nil {
			t.Fatal(err)
		}
		records := readAgyPrintRecords(t, recordPath)
		if len(records) != 2 || records[0].PID == records[1].PID {
			t.Fatalf("expected process rotation after heavy input: %+v", records)
		}
	})

	t.Run("max_output_chars_returns_output_limited", func(t *testing.T) {
		sessions := &AntigravityModelSessions{}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-large-structured"},
			Dir:         workDir,
			Root:        rootDir,
		}
		ans, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:        "cap",
			Instructions:   "Rules",
			Input:          "go",
			OutputSchema:   schema,
			Effort:         "low",
			MaxOutputChars: 100,
		})
		if !errors.Is(err, ErrAntigravityModelOutputLimit) || ans.Text == "" {
			t.Fatalf("got ans=%+v err=%v, want ErrAntigravityModelOutputLimit", ans, err)
		}
	})

	t.Run("busy_session_and_idle_cleanup", func(t *testing.T) {
		gate := filepath.Join(t.TempDir(), "gate")
		sessions := &AntigravityModelSessions{Idle: 50 * time.Millisecond}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke", agyFakeGateEnv: gate},
			Dir:         workDir,
			Root:        rootDir,
		}
		call := AntigravityModelCall{Session: "concurrent", Instructions: "Rules", Input: "first", OutputSchema: schema, Effort: "low"}
		firstDone := make(chan error, 1)
		go func() {
			_, runErr := sessions.Run(t.Context(), rt, call)
			firstDone <- runErr
		}()
		deadline := time.Now().Add(10 * time.Second)
		for {
			if _, statErr := os.Stat(gate + ".started"); statErr == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("first call did not reach gate")
			}
			time.Sleep(10 * time.Millisecond)
		}
		if _, busyErr := sessions.Run(t.Context(), rt, call); !errors.Is(busyErr, ErrAntigravityModelSessionBusy) {
			t.Fatalf("concurrent call err = %v, want ErrAntigravityModelSessionBusy", busyErr)
		}
		if err := os.WriteFile(gate, []byte("go"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := <-firstDone; err != nil {
			t.Fatal(err)
		}
		// Wait past Idle and confirm the session directory is cleaned up.
		cleanDeadline := time.Now().Add(5 * time.Second)
		for {
			entries, _ := os.ReadDir(rootDir)
			if len(entries) == 0 {
				break
			}
			if time.Now().After(cleanDeadline) {
				t.Fatalf("idle session dirs survived: %v", entries)
			}
			time.Sleep(20 * time.Millisecond)
		}
	})
}
