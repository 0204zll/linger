package native

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestInvokeAntigravityModelIsolatedAndClampsEffort(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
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

	// gemini-flash in agyFakeSession offers only "medium"; requesting "high" must clamp to "medium".
	outcome, reportedModel, err := InvokeAntigravityModel(
		t.Context(),
		Profile{Program: program, Env: env},
		workDir,
		scratchDir,
		"Return concise text.",
		"gemini-flash",
		"hello world",
		"high",
	)
	if err != nil {
		t.Fatal(err)
	}
	if outcome.Status != statusCompleted || !outcome.ExitConfirmed || reportedModel != "gemini-flash" || outcome.Output != "Antigravity answer: hello world" {
		t.Fatalf("outcome=%+v model=%q", outcome, reportedModel)
	}
	if usage := outcome.Usage["gemini-flash"]; usage != (TokenCount{Input: 20, Output: 8, CacheRead: 5, CacheWrite: 3}) {
		t.Fatalf("usage=%+v", outcome.Usage)
	}

	// Verify isolated --gemini-dir, --include-default-customizations=false, and credential seeding.
	metaBytes, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatal(err)
	}
	var meta struct {
		Args      []string `json:"args"`
		GeminiDir string   `json:"geminiDir"`
		AddDir    string   `json:"addDir"`
		Token     string   `json:"token"`
		Settings  string   `json:"settings"`
	}
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(meta.Args, "--include-default-customizations=false") {
		t.Fatalf("expected --include-default-customizations=false in args: %v", meta.Args)
	}
	if !strings.HasPrefix(meta.GeminiDir, scratchDir) || meta.Token != "seeded-oauth" || meta.Settings != `{"theme":"dark"}` {
		t.Fatalf("unexpected isolated meta: %+v", meta)
	}
	// Verify zero pollution of user ~/.gemini/antigravity-cli (only the two original files exist).
	entries, err := os.ReadDir(userAppData)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("user ~/.gemini/antigravity-cli was polluted: %v", entries)
	}

	// Verify systemPrompt.append and clamped thought_level="medium" in ACP requests.
	reqs := readAgyRequests(t, recordPath)
	if len(reqs["session/new"]) != 1 {
		t.Fatalf("session/new=%v", reqs["session/new"])
	}
	newParams := reqs["session/new"][0]["params"].(map[string]any)
	metaParam := newParams["_meta"].(map[string]any)["antigravity"].(map[string]any)["systemPrompt"].(map[string]any)
	if metaParam["append"] != "Return concise text." {
		t.Fatalf("systemPrompt.append=%v", metaParam["append"])
	}
	var thoughtValue string
	for _, req := range reqs["session/set_config_option"] {
		params := req["params"].(map[string]any)
		if params["configId"] == "thought_level" {
			thoughtValue, _ = params["value"].(string)
		}
	}
	if thoughtValue != "medium" {
		t.Fatalf("thought_level=%q, want clamped medium", thoughtValue)
	}

	// gemini-pro in agyFakeSession offers ["low", "high"]; requesting "none" must clamp to "low".
	noneRecordPath := filepath.Join(base, "requests-none.jsonl")
	noneWorkDir := t.TempDir()
	noneScratchDir := t.TempDir()
	noneEnv := map[string]string{
		"HOME":           userHome,
		agyFakeEnv:       "model-invoke",
		agyFakeRecordEnv: noneRecordPath,
	}
	noneOutcome, noneModel, err := InvokeAntigravityModel(
		t.Context(),
		Profile{Program: program, Env: noneEnv},
		noneWorkDir,
		noneScratchDir,
		"",
		"gemini-pro",
		"hello none",
		"none",
	)
	if err != nil {
		t.Fatal(err)
	}
	if noneOutcome.Status != statusCompleted || noneModel != "gemini-pro" {
		t.Fatalf("none outcome=%+v model=%q", noneOutcome, noneModel)
	}
	noneThought := ""
	for _, req := range readAgyRequests(t, noneRecordPath)["session/set_config_option"] {
		params := req["params"].(map[string]any)
		if params["configId"] == "thought_level" {
			noneThought, _ = params["value"].(string)
		}
	}
	if noneThought != "low" {
		t.Fatalf("none thought_level=%q, want clamped low", noneThought)
	}

	// gemini-lite advertises gemini-lite-none and gemini-lite-low in ACP availableModels;
	// antigravityCatalog must parse "none" so InvokeAntigravityModel preserves thought_level="none".
	supportedRecordPath := filepath.Join(base, "requests-none-supported.jsonl")
	supportedWorkDir := t.TempDir()
	supportedScratchDir := t.TempDir()
	supportedEnv := map[string]string{
		"HOME":                userHome,
		agyFakeEnv:            "model-invoke",
		agyFakeRecordEnv:      supportedRecordPath,
		agyFakeExtraModelsEnv: "gemini-lite",
		agyFakeExtraPairsEnv:  "gemini-lite-none,gemini-lite-low",
	}
	supportedOutcome, supportedModel, err := InvokeAntigravityModel(
		t.Context(),
		Profile{Program: program, Env: supportedEnv},
		supportedWorkDir,
		supportedScratchDir,
		"",
		"gemini-lite",
		"hello supported none",
		"none",
	)
	if err != nil {
		t.Fatal(err)
	}
	if supportedOutcome.Status != statusCompleted || supportedModel != "gemini-lite" {
		t.Fatalf("supported none outcome=%+v model=%q", supportedOutcome, supportedModel)
	}
	supportedThought := ""
	for _, req := range readAgyRequests(t, supportedRecordPath)["session/set_config_option"] {
		params := req["params"].(map[string]any)
		if params["configId"] == "thought_level" {
			supportedThought, _ = params["value"].(string)
		}
	}
	if supportedThought != "none" {
		t.Fatalf("supported none thought_level=%q, want none", supportedThought)
	}
}

func TestAntigravityClampModelInvokeEffort(t *testing.T) {
	var session acpSession
	raw := []byte(`{
		"sessionId": "session-1",
		"models": {
			"availableModels": [
				{"modelId": "gemini-lite-none", "name": "Gemini Lite (None)"},
				{"modelId": "gemini-lite-low", "name": "Gemini Lite (Low)"},
				{"modelId": "gemini-pro-low", "name": "Gemini Pro (Low)"},
				{"modelId": "gemini-pro-high", "name": "Gemini Pro (High)"}
			],
			"currentModelId": "gemini-lite-low"
		},
		"configOptions": [
			{
				"id": "model",
				"category": "model",
				"currentValue": "gemini-lite",
				"options": [
					{"value": "gemini-lite", "name": "Gemini Lite"},
					{"value": "gemini-pro", "name": "Gemini Pro"}
				]
			}
		]
	}`)
	if err := json.Unmarshal(raw, &session); err != nil {
		t.Fatal(err)
	}
	catalog := antigravityCatalog(session, nil)
	if got, listed := antigravityClampModelInvokeEffort(catalog, "gemini-lite", "none"); got != "none" || !listed {
		t.Fatalf("supported none = (%q, %v), want (none, true)", got, listed)
	}
	if got, listed := antigravityClampModelInvokeEffort(catalog, "gemini-pro", "none"); got != "low" || !listed {
		t.Fatalf("clamped none = (%q, %v), want (low, true)", got, listed)
	}
}

func TestInvokeAntigravityModelDeniesToolsAndPermissions(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	workDir := filepath.Join(base, "work")
	scratchDir := filepath.Join(base, "scratch")
	for _, d := range []string{workDir, scratchDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	outcome, _, err := InvokeAntigravityModel(
		t.Context(),
		Profile{Program: program, Env: map[string]string{"HOME": base, agyFakeEnv: "model-invoke-tool"}},
		workDir,
		scratchDir,
		"",
		"",
		"run tool",
		"low",
	)
	if err != nil {
		t.Fatal(err)
	}
	// Pre-tool scratch must be reset on tool_call, PreToolUse must deny, and permission must deny.
	if outcome.Status != statusCompleted || !outcome.ExitConfirmed || outcome.Output != "hook=deny perm=deny" {
		t.Fatalf("outcome=%+v, want hook=deny perm=deny", outcome)
	}
}

func TestInvokeAntigravityModelFailuresAndCancel(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Run("signed_out", func(t *testing.T) {
		base := t.TempDir()
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": base, agyFakeEnv: "signed-out"}},
			base,
			t.TempDir(),
			"",
			"",
			"hi",
			"low",
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "authentication_required" || !outcome.ExitConfirmed {
			t.Fatalf("signed_out outcome=%+v err=%v", outcome, err)
		}
	})

	t.Run("unknown_model", func(t *testing.T) {
		base := t.TempDir()
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": base, agyFakeEnv: "model-invoke"}},
			base,
			t.TempDir(),
			"",
			"unknown-model",
			"hi",
			"low",
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "model_not_offered" || !outcome.ExitConfirmed {
			t.Fatalf("unknown_model outcome=%+v err=%v", outcome, err)
		}
	})

	t.Run("prompt_auth_error", func(t *testing.T) {
		base := t.TempDir()
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": base, agyFakeEnv: "prompt-auth-error"}},
			base,
			t.TempDir(),
			"",
			"",
			"hi",
			"low",
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "authentication_required" || !outcome.ExitConfirmed {
			t.Fatalf("prompt_auth_error outcome=%+v err=%v", outcome, err)
		}
	})

	t.Run("prompt_structured_429", func(t *testing.T) {
		base := t.TempDir()
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": base, agyFakeEnv: "prompt-error-429"}},
			base,
			t.TempDir(),
			"",
			"",
			"hi",
			"low",
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "rate_limited" ||
			outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 429 || !outcome.ExitConfirmed {
			t.Fatalf("prompt_structured_429 outcome=%+v err=%v", outcome, err)
		}
	})

	t.Run("cancel", func(t *testing.T) {
		base := t.TempDir()
		recordPath := filepath.Join(base, "requests.jsonl")
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan Outcome, 1)
		go func() {
			out, _, _ := InvokeAntigravityModel(
				ctx,
				Profile{Program: program, Env: map[string]string{"HOME": base, agyFakeEnv: "model-invoke-hang", agyFakeRecordEnv: recordPath}},
				base,
				t.TempDir(),
				"",
				"",
				"hang",
				"low",
			)
			done <- out
		}()
		deadline := time.Now().Add(10 * time.Second)
		for {
			if raw, readErr := os.ReadFile(recordPath); readErr == nil && strings.Contains(string(raw), `"session/prompt"`) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("model-invoke-hang did not send session/prompt")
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

func readAgyRequests(t *testing.T, path string) map[string][]map[string]any {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	out := map[string][]map[string]any{}
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 1<<20), 1<<20)
	for scanner.Scan() {
		var frame map[string]any
		if json.Unmarshal(scanner.Bytes(), &frame) != nil {
			t.Fatalf("invalid JSON line: %s", scanner.Text())
		}
		method, _ := frame["method"].(string)
		out[method] = append(out[method], frame)
	}
	return out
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
