package native

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func seedFakeAntigravityHome(t *testing.T, base string) string {
	t.Helper()
	userHome := filepath.Join(base, "user-home")
	userAppData := filepath.Join(userHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(userAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userAppData, "antigravity-oauth-token"), []byte("seeded-oauth"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userAppData, "settings.json"), []byte(`{"theme":"dark"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	return userHome
}

func TestAntigravityStopsReadingOversizedLineBeforeNewline(t *testing.T) {
	for _, limit := range []int{10, 30, 32} {
		r, w := io.Pipe()
		// Keep the producer open after the first excess byte.
		timeout := time.AfterFunc(2*time.Second, func() { _ = w.CloseWithError(context.DeadlineExceeded) })
		go func() {
			_, _ = io.WriteString(w, strings.Repeat("x", limit+1))
		}()
		_, oversized, err := readAntigravityStreamLine(bufio.NewReaderSize(r, 16), limit)
		stopped := timeout.Stop()
		_ = r.Close()
		_ = w.Close()
		if !stopped || !oversized || err != nil {
			t.Fatalf("limit %d: oversized=%v timeout=%v err=%v", limit, oversized, !stopped, err)
		}
	}
}

func TestAntigravityAcceptsFrameAtLimit(t *testing.T) {
	for _, limit := range []int{10, 30, 32} {
		for _, frame := range []string{strings.Repeat("x", limit), strings.Repeat("x", limit-1) + "\n", strings.Repeat("x", limit) + "\n"} {
			line, oversized, err := readAntigravityStreamLine(bufio.NewReaderSize(strings.NewReader(frame), 16), limit)
			if err != nil || oversized != (len(frame) > limit) || (!oversized && string(line) != strings.TrimSuffix(frame, "\n")) {
				t.Fatalf("limit=%d frame=%q line=%q oversized=%v err=%v", limit, frame, line, oversized, err)
			}
		}
	}
}

func TestAntigravityOutputLimitLogs(t *testing.T) {
	for _, tc := range []struct{ stage, wire, field string }{
		{"frame", "private-reply" + strings.Repeat("x", antigravityModelMaxLineBytes), "max_bytes=4194304"},
		{"stream", `{"event":"step_update","step_update":{"text_delta":"private-reply"}}`, "max_output_chars=4"},
	} {
		var logs strings.Builder
		logger := slog.New(slog.NewTextHandler(&logs, nil))
		stops := 0
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(tc.wire)), logger, 4, false, nil, func() { stops++ })
		if !out.overflowed || stops != 1 || !strings.Contains(logs.String(), "stage="+tc.stage) ||
			!strings.Contains(logs.String(), tc.field) || strings.Contains(logs.String(), "private-reply") {
			t.Fatalf("%s: overflow=%t stops=%d log=%s", tc.stage, out.overflowed, stops, logs.String())
		}
	}
}

func TestInvokeAntigravityModelIsolatedAndStructured(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	userHome := seedFakeAntigravityHome(t, base)
	userAppData := filepath.Join(userHome, ".gemini", "antigravity-cli")

	workDir := filepath.Join(base, "work")
	scratchDir := filepath.Join(base, "scratch")
	for _, d := range []string{workDir, scratchDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	recordPath := filepath.Join(base, "requests.jsonl")
	metaPath := filepath.Join(base, "meta.json")
	env := map[string]string{
		"HOME":           userHome,
		agyFakeEnv:       "model-invoke",
		agyFakeRecordEnv: recordPath,
		agyFakeMetaEnv:   metaPath,
	}

	schema := json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}`)
	outcome, reportedModel, err := InvokeAntigravityModel(
		t.Context(),
		Profile{Program: program, Env: env},
		AntigravityModelInvokeOptions{
			WorkDir:      workDir,
			ScratchDir:   scratchDir,
			Instructions: "Return concise JSON.",
			Input:        "hello world",
			Model:        "gemini-flash",
			Effort:       "none",
			OutputSchema: schema,
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if outcome.Status != statusCompleted || !outcome.ExitConfirmed || reportedModel != "gemini-flash" || outcome.Output != `{"ok":true}` {
		t.Fatalf("outcome=%+v model=%q", outcome, reportedModel)
	}
	// stream-json output_tokens (8) already includes thinking_tokens (2).
	if usage := outcome.Usage["gemini-flash"]; usage != (TokenCount{Input: 20, Output: 8, CacheRead: 5, CacheWrite: 3, Reasoning: 2}) {
		t.Fatalf("usage=%+v", outcome.Usage)
	}

	metaBytes, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatal(err)
	}
	var meta struct {
		Args      []string `json:"args"`
		GeminiDir string   `json:"geminiDir"`
		Effort    string   `json:"effort"`
		Schema    string   `json:"schema"`
		Token     string   `json:"token"`
		Settings  string   `json:"settings"`
	}
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(meta.Args, "--disable-slash-commands") || !slices.Contains(meta.Args, "--json-schema") || slices.Contains(meta.Args, "acp") {
		t.Fatalf("unexpected print args: %v", meta.Args)
	}
	if meta.Effort != "low" {
		t.Fatalf("effort = %q, want clamped low for none", meta.Effort)
	}
	if meta.Schema != string(schema) {
		t.Fatalf("schema = %q, want %q", meta.Schema, string(schema))
	}
	if !strings.HasPrefix(meta.GeminiDir, scratchDir) || meta.Token != "seeded-oauth" || meta.Settings != `{"theme":"dark"}` {
		t.Fatalf("unexpected isolated meta: %+v", meta)
	}

	// Verify instructions and input were passed via stdin without appending raw schema prose.
	turns := readAgyPrintRecords(t, recordPath)
	if len(turns) != 1 || !strings.Contains(turns[0].Content, "Return concise JSON.") || !strings.Contains(turns[0].Content, "<input>\nhello world\n</input>") {
		t.Fatalf("unexpected stdin records: %+v", turns)
	}

	// Verify zero pollution of user ~/.gemini/antigravity-cli (only the two original files exist).
	entries, err := os.ReadDir(userAppData)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("user ~/.gemini/antigravity-cli was polluted: %v", entries)
	}
}

func TestInvokeAntigravityModelHookPolicyForStructuredAndText(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	userHome := seedFakeAntigravityHome(t, base)
	workDir := filepath.Join(base, "work")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Structured mode allows only `finish` and denies `run_command` and `read_file`.
	structuredOut, _, err := InvokeAntigravityModel(
		t.Context(),
		Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-tool"}},
		AntigravityModelInvokeOptions{
			WorkDir:      workDir,
			ScratchDir:   t.TempDir(),
			Input:        "run tool",
			Effort:       "low",
			OutputSchema: json.RawMessage(`{"type":"object"}`),
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	var decisions map[string]string
	if structuredOut.Status != statusCompleted || !structuredOut.ExitConfirmed || json.Unmarshal([]byte(structuredOut.Output), &decisions) != nil {
		t.Fatalf("structured tool outcome = %+v", structuredOut)
	}
	if decisions["run"] != "deny" || decisions["read"] != "deny" || decisions["finish"] != "allow" {
		t.Fatalf("structured tool decisions = %+v, want run=deny read=deny finish=allow", decisions)
	}

	// Text mode denies every tool including `finish`.
	textOut, _, err := InvokeAntigravityModel(
		t.Context(),
		Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-tool"}},
		AntigravityModelInvokeOptions{
			WorkDir:    workDir,
			ScratchDir: t.TempDir(),
			Input:      "run tool",
			Effort:     "low",
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if textOut.Status != statusCompleted || !textOut.ExitConfirmed || textOut.Output != "run=deny finish=deny" {
		t.Fatalf("text tool outcome = %+v, want run=deny finish=deny", textOut)
	}
}

func TestInvokeAntigravityModelFailuresAndCancel(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Run("keychain_auth_succeeds_without_oauth_token_file", func(t *testing.T) {
		emptyHome := t.TempDir()
		metaPath := filepath.Join(t.TempDir(), "meta.json")
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{
				"HOME":           emptyHome,
				"GEMINI_API_KEY": "unused-when-signed-in",
				agyFakeEnv:       "model-invoke",
				agyFakeMetaEnv:   metaPath,
			}},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Input:      "hi",
			},
		)
		if err != nil || outcome.Status != statusCompleted || !outcome.ExitConfirmed {
			t.Fatalf("keychain_auth outcome=%+v err=%v", outcome, err)
		}
		rawMeta, err := os.ReadFile(metaPath)
		if err != nil {
			t.Fatal(err)
		}
		var meta map[string]any
		if err := json.Unmarshal(rawMeta, &meta); err != nil {
			t.Fatal(err)
		}
		if got, _ := meta["modelProvider"].(string); got != "" {
			t.Fatalf("signed-in invocation overrode Google sign-in with modelProvider=%q", got)
		}
	})

	t.Run("signed_out_api_key_fallback_supports_gemini_and_google_keys", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			env  map[string]string
		}{
			{name: "GEMINI_API_KEY", env: map[string]string{"GEMINI_API_KEY": "fixture-key"}},
			{name: "GOOGLE_API_KEY_with_blank_mixed_case_gemini", env: map[string]string{"Gemini_Api_Key": "   ", "GOOGLE_API_KEY": "fixture-key"}},
		} {
			emptyHome := t.TempDir()
			metaPath := filepath.Join(t.TempDir(), "meta-"+tc.name+".json")
			env := map[string]string{
				"HOME":         emptyHome,
				agyFakeEnv:     "signed-out",
				agyFakeMetaEnv: metaPath,
			}
			for k, v := range tc.env {
				env[k] = v
			}
			outcome, _, err := InvokeAntigravityModel(
				t.Context(),
				Profile{Program: program, Env: env},
				AntigravityModelInvokeOptions{
					WorkDir:    t.TempDir(),
					ScratchDir: t.TempDir(),
					Input:      "hi",
				},
			)
			if err != nil || outcome.Status != statusCompleted || !outcome.ExitConfirmed {
				t.Fatalf("%s fallback outcome=%+v err=%v", tc.name, outcome, err)
			}
			rawMeta, err := os.ReadFile(metaPath)
			if err != nil {
				t.Fatal(err)
			}
			var meta map[string]any
			if err := json.Unmarshal(rawMeta, &meta); err != nil {
				t.Fatal(err)
			}
			if got, _ := meta["modelProvider"].(string); got != "gemini" {
				t.Fatalf("%s fallback modelProvider=%q, want gemini", tc.name, got)
			}
		}
	})

	t.Run("expired_token_oauth_prompt_cancels_without_url_leak", func(t *testing.T) {
		userHome := seedFakeAntigravityHome(t, t.TempDir())
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "signed-out"}},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Input:      "hi",
			},
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "authentication_required" || !outcome.ExitConfirmed {
			t.Fatalf("signed_out outcome=%+v err=%v", outcome, err)
		}
		if strings.Contains(outcome.Error, "oauth2") || strings.Contains(outcome.Error, "secret-token") {
			t.Fatalf("auth error leaked OAuth URL: %q", outcome.Error)
		}
	})

	t.Run("unknown_model", func(t *testing.T) {
		userHome := seedFakeAntigravityHome(t, t.TempDir())
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke"}},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Model:      "unknown-model",
				Input:      "hi",
				Effort:     "low",
			},
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "model_not_offered" || !outcome.ExitConfirmed {
			t.Fatalf("unknown_model outcome=%+v err=%v", outcome, err)
		}
	})

	t.Run("prompt_structured_429", func(t *testing.T) {
		userHome := seedFakeAntigravityHome(t, t.TempDir())
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "prompt-error-429"}},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Input:      "hi",
				Effort:     "low",
			},
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "rate_limited" ||
			outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 429 || !outcome.ExitConfirmed {
			t.Fatalf("prompt_structured_429 outcome=%+v err=%v", outcome, err)
		}
	})

	t.Run("cancel", func(t *testing.T) {
		base := t.TempDir()
		userHome := seedFakeAntigravityHome(t, base)
		recordPath := filepath.Join(base, "requests.jsonl")
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan Outcome, 1)
		go func() {
			out, _, _ := InvokeAntigravityModel(
				ctx,
				Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-hang", agyFakeRecordEnv: recordPath}},
				AntigravityModelInvokeOptions{
					WorkDir:    base,
					ScratchDir: t.TempDir(),
					Input:      "hang",
					Effort:     "low",
				},
			)
			done <- out
		}()
		deadline := time.Now().Add(10 * time.Second)
		for {
			if raw, readErr := os.ReadFile(recordPath); readErr == nil && strings.Contains(string(raw), `"turn":1`) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("model-invoke-hang did not start")
			}
			time.Sleep(10 * time.Millisecond)
		}
		cancel()
		select {
		case out := <-done:
			if out.Status != statusAborted || !out.ExitConfirmed {
				t.Fatalf("canceled outcome=%+v", out)
			}
		case <-time.After(15 * time.Second):
			t.Fatal("canceled model invoke did not return")
		}
	})
}

func TestAntigravityPrintEffortNormalization(t *testing.T) {
	cases := map[string]string{
		"":        "",
		"none":    "low",
		"minimal": "low",
		"low":     "low",
		"medium":  "medium",
		"high":    "high",
		"xhigh":   "xhigh",
		"max":     "max",
		"bogus":   "",
	}
	for input, want := range cases {
		if got := antigravityPrintEffort(input); got != want {
			t.Fatalf("antigravityPrintEffort(%q) = %q, want %q", input, got, want)
		}
	}
}

type agyPrintRecord struct {
	PID     int    `json:"pid"`
	Turn    int    `json:"turn"`
	Content string `json:"content"`
	Model   string `json:"model"`
	Effort  string `json:"effort"`
	Schema  string `json:"schema"`
}

func readAgyPrintRecords(t *testing.T, path string) []agyPrintRecord {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var records []agyPrintRecord
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 1<<20), 1<<20)
	for scanner.Scan() {
		var rec agyPrintRecord
		if err := json.Unmarshal(scanner.Bytes(), &rec); err != nil {
			t.Fatalf("invalid JSON line %q: %v", scanner.Text(), err)
		}
		records = append(records, rec)
	}
	return records
}

func TestAntigravityProbeHomeCaseInsensitiveLookup(t *testing.T) {
	wantWin := filepath.Join(`C:\Users\Alice`, ".gemini", "antigravity-cli")
	if got := localworkspace.AntigravityUserAppDataDir(map[string]string{"UserProfile": `  C:\Users\Alice  `}); got != wantWin {
		t.Fatalf("UserProfile = %q, want %q", got, wantWin)
	}
	wantHome := filepath.Join("/home/alice", ".gemini", "antigravity-cli")
	if got := localworkspace.AntigravityUserAppDataDir(map[string]string{"Home": "/home/alice", "UserProfile": `C:\Users\Bob`}); got != wantHome {
		t.Fatalf("Home precedence = %q, want %q", got, wantHome)
	}
	wantExact := filepath.Join("/exact", ".gemini", "antigravity-cli")
	if got := localworkspace.AntigravityUserAppDataDir(map[string]string{"HOME": "/exact", "Home": "/folded"}); got != wantExact {
		t.Fatalf("exact HOME = %q, want %q", got, wantExact)
	}
}

func TestInvokeAntigravityModelUnconfirmedRetainsTempAndUnlocksOnStop(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	var allowConfirm atomic.Bool
	check := func(*exec.Cmd, time.Duration) bool {
		return allowConfirm.Load()
	}
	previous := antigravityTreeCheck.Swap(&check)
	t.Cleanup(func() {
		allowConfirm.Store(true)
		_, _ = StopAllParkedResidents()
		antigravityTreeCheck.Store(previous)
	})

	userHome := seedFakeAntigravityHome(t, t.TempDir())
	tempBase := t.TempDir()
	outcome, opPath, scratchDir := func() (Outcome, string, string) {
		opTemp, err := localworkspace.PrepareOperationTemp(tempBase)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = opTemp.Close() }()
		scratch := filepath.Join(opTemp.Path, "tmp")
		if err := os.Mkdir(scratch, 0o700); err != nil {
			t.Fatal(err)
		}
		out, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{
				Program:           program,
				Env:               map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke"},
				RetainProcessTemp: opTemp.Retain,
			},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: scratch,
				Input:      "hello",
				Effort:     "low",
			},
		)
		if err != nil {
			t.Fatalf("InvokeAntigravityModel err = %v", err)
		}
		return out, opTemp.Path, scratch
	}()

	if !outcome.ExitUnconfirmed || outcome.ExitConfirmed {
		t.Fatalf("outcome = %+v, want ExitUnconfirmed=true", outcome)
	}
	runtime.GC()
	if removed, _ := localworkspace.PruneTaskTempDirs(tempBase, nil); removed != 0 {
		t.Fatalf("PruneTaskTempDirs removed %d retained dirs", removed)
	}
	if _, err := os.Stat(filepath.Join(scratchDir, "antigravity-hooks")); err != nil {
		t.Fatalf("retained hooks dir was removed prematurely: %v", err)
	}

	allowConfirm.Store(true)
	if _, err := StopAllParkedResidents(); err != nil {
		t.Fatalf("StopAllParkedResidents: %v", err)
	}
	if _, err := os.Stat(opPath); !os.IsNotExist(err) {
		t.Fatalf("OperationTemp %s still exists after confirmed stop: %v", opPath, err)
	}
}
