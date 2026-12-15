package native

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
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
		var logs strings.Builder
		rt := AntigravityModelRuntime{
			Logger:      slog.New(slog.NewTextHandler(&logs, nil)),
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
		if !strings.Contains(logs.String(), "stage=result") || strings.Contains(logs.String(), "aaaaa") {
			t.Fatalf("unexpected session limit log: %s", logs.String())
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

	t.Run("prunes_stale_dirs_and_retains_unconfirmed_exit_until_stopped", func(t *testing.T) {
		sessRoot := t.TempDir()
		abandoned := filepath.Join(sessRoot, localworkspace.TaskTempDirPrefix+"crashed")
		if err := os.MkdirAll(abandoned, 0o700); err != nil {
			t.Fatal(err)
		}
		lock, err := localworkspace.LockTaskTempDir(abandoned)
		if err != nil {
			t.Fatal(err)
		}
		localworkspace.ReleaseTaskTempLock(lock)

		sessions := &AntigravityModelSessions{}
		var allowConfirm atomic.Bool
		check := func(*exec.Cmd, time.Duration) bool {
			return allowConfirm.Load()
		}
		previous := antigravityTreeCheck.Swap(&check)
		t.Cleanup(func() {
			allowConfirm.Store(true)
			sessions.Close()
			_, _ = StopAllParkedResidents()
			antigravityTreeCheck.Store(previous)
		})
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke"},
			Dir:         workDir,
			Root:        sessRoot,
		}
		call := AntigravityModelCall{Session: "retain-test", Instructions: "Rules", Input: "hi", OutputSchema: schema, Effort: "low"}
		if _, err := sessions.Run(t.Context(), rt, call); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(abandoned); !os.IsNotExist(err) {
			t.Fatalf("stale abandoned session dir was not pruned on startup: %v", err)
		}

		// Close while tree exit is unconfirmed: hooks and session dir must stay retained.
		sessions.Close()
		runtime.GC()
		if removed, _ := localworkspace.PruneTaskTempDirs(sessRoot, nil); removed != 0 {
			t.Fatalf("PruneTaskTempDirs removed %d retained session dirs", removed)
		}
		entries, err := os.ReadDir(sessRoot)
		if err != nil || len(entries) != 1 {
			t.Fatalf("expected 1 retained session dir while unconfirmed, got %v (err=%v)", entries, err)
		}
		retainedHooks := filepath.Join(sessRoot, entries[0].Name(), "antigravity-hooks")
		if _, err := os.Stat(retainedHooks); err != nil {
			t.Fatalf("retained session hooks dir removed prematurely: %v", err)
		}

		allowConfirm.Store(true)
		if _, err := StopAllParkedResidents(); err != nil {
			t.Fatalf("StopAllParkedResidents: %v", err)
		}
		after, _ := os.ReadDir(sessRoot)
		if len(after) != 0 {
			t.Fatalf("retained session dir survived confirmed stop: %v", after)
		}
	})

	t.Run("signed_out_google_api_key_fallback_reuses_resident_process", func(t *testing.T) {
		for _, fakeMode := range []string{"signed-out", "signed-out-result"} {
			recordPath := filepath.Join(t.TempDir(), "api-key-turns.ndjson")
			sessions := &AntigravityModelSessions{}
			t.Cleanup(sessions.Close)

			rt := AntigravityModelRuntime{
				Executable: program,
				Version:    "1.5.21",
				Model:      "gemini-flash",
				Environment: map[string]string{
					"HOME":           t.TempDir(),
					"Gemini_Api_Key": "  ",
					"GOOGLE_API_KEY": "fixture-google-key",
					agyFakeEnv:       fakeMode,
					agyFakeRecordEnv: recordPath,
				},
				Dir:  workDir,
				Root: t.TempDir(),
			}
			ans1, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
				Session:      "api-key-sess",
				Instructions: "Rules",
				Input:        "turn-1",
				OutputSchema: schema,
				Effort:       "low",
			})
			if err != nil || ans1.Text == "" {
				t.Fatalf("%s turn 1 err=%v ans=%+v", fakeMode, err, ans1)
			}
			ans2, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
				Session:      "api-key-sess",
				Instructions: "Rules",
				Input:        "turn-2",
				OutputSchema: schema,
				Effort:       "low",
			})
			if err != nil || ans2.Text == "" {
				t.Fatalf("%s turn 2 err=%v ans=%+v", fakeMode, err, ans2)
			}
			rawRecords, err := os.ReadFile(recordPath)
			if err != nil {
				t.Fatal(err)
			}
			lines := strings.Split(strings.TrimSpace(string(rawRecords)), "\n")
			if fakeMode == "signed-out-result" {
				// Attempt 1 records 1 failed turn before exiting; retry records turns 1 and 2.
				if len(lines) != 3 {
					t.Fatalf("%s recorded turns = %d, want 3:\n%s", fakeMode, len(lines), rawRecords)
				}
				lines = lines[1:]
			} else if len(lines) != 2 {
				t.Fatalf("%s recorded turns = %d, want 2:\n%s", fakeMode, len(lines), rawRecords)
			}
			var rec1, rec2 struct {
				PID           int    `json:"pid"`
				Turn          int    `json:"turn"`
				ModelProvider string `json:"modelProvider"`
			}
			if err := json.Unmarshal([]byte(lines[0]), &rec1); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(lines[1]), &rec2); err != nil {
				t.Fatal(err)
			}
			if rec1.PID == 0 || rec1.PID != rec2.PID || rec1.Turn != 1 || rec2.Turn != 2 || rec1.ModelProvider != "gemini" {
				t.Fatalf("%s records mismatch: rec1=%+v rec2=%+v", fakeMode, rec1, rec2)
			}
		}
	})

	t.Run("cancel_at_turn_end_and_stopping_alive_check_retire_cleanly", func(t *testing.T) {
		sessions := &AntigravityModelSessions{}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-stream"},
			Dir:         workDir,
			Root:        t.TempDir(),
		}
		ctx1, cancel1 := context.WithCancel(t.Context())
		ans1, err := sessions.Run(ctx1, rt, AntigravityModelCall{
			Session:      "agy-cancel-race",
			Instructions: "Rules",
			Input:        "turn-1",
			Effort:       "low",
			OnDelta: func(_ string) {
				cancel1()
			},
		})
		if err == nil || ans1.SessionRetained || ans1.SessionInstanceID != "" {
			t.Fatalf("turn 1 = (%+v, %v), want canceled & retired session", ans1, err)
		}
		if remaining := sessions.pool.count(); remaining != 0 {
			t.Fatalf("expected canceled Antigravity session removed from pool, remaining=%d", remaining)
		}

		// Turn 2 gets a clean retained process.
		ans2, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:      "agy-cancel-race",
			Instructions: "Rules",
			Input:        "turn-2",
			Effort:       "low",
		})
		if err != nil || !ans2.SessionRetained || ans2.SessionInstanceID == "" {
			t.Fatalf("turn 2 = (%+v, %v), want retained fresh session", ans2, err)
		}

		// Mark the underlying process as stopping (gone()==false, alive()==false):
		// acquire must reject reuse with ErrModelSessionMismatch instead of reusing a stopping process.
		sess2, ok := sessions.pool.lookup("agy-cancel-race")
		if !ok || sess2 == nil {
			t.Fatal("expected retained Antigravity session in pool")
		}
		sess2.proc.res.stopping.Store(true)
		if sess2.proc.gone() {
			t.Fatal("expected proc.gone()=false while only stopping flag is set")
		}
		if sess2.proc.alive() {
			t.Fatal("expected proc.alive()=false when stopping flag is set")
		}
		if _, mismatchErr := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:                   "agy-cancel-race",
			ExpectedSessionInstanceID: ans2.SessionInstanceID,
			Instructions:              "Rules",
			Input:                     "turn-3",
			Effort:                    "low",
		}); !errors.Is(mismatchErr, ErrModelSessionMismatch) {
			t.Fatalf("expected ErrModelSessionMismatch on stopping process, got %v", mismatchErr)
		}
	})
}
