package localmodels

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func readRawPiModelJSON(t *testing.T, piDir, providerID string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(piDir, "models.json"))
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var doc struct {
		Providers map[string]struct {
			Models []map[string]any `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal models.json: %v", err)
	}
	provider, ok := doc.Providers[providerID]
	if !ok || len(provider.Models) == 0 {
		t.Fatalf("provider %q missing or empty in models.json: %s", providerID, raw)
	}
	return provider.Models[0]
}

func assertRawCompatSupportsDeveloperRole(t *testing.T, model map[string]any, wantCompat bool, wantSupportsDeveloperRole bool) {
	t.Helper()
	rawCompat, hasCompat := model["compat"]
	if !wantCompat {
		if hasCompat {
			t.Fatalf("model compat = %#v, want omitted", rawCompat)
		}
		return
	}
	if !hasCompat {
		t.Fatalf("model compat omitted, want supportsDeveloperRole=%v", wantSupportsDeveloperRole)
	}
	compatMap, ok := rawCompat.(map[string]any)
	if !ok {
		t.Fatalf("model compat = %T (%#v), want JSON object", rawCompat, rawCompat)
	}
	got, ok := compatMap["supportsDeveloperRole"].(bool)
	if !ok || got != wantSupportsDeveloperRole {
		t.Fatalf("model compat.supportsDeveloperRole = %#v, want %v", compatMap["supportsDeveloperRole"], wantSupportsDeveloperRole)
	}
	if len(compatMap) != 1 {
		t.Fatalf("model compat = %#v, want only supportsDeveloperRole", compatMap)
	}
}

func TestWriteByokPiProfileCompat(t *testing.T) {
	for _, tc := range []struct {
		name       string
		protocol   string
		baseURL    string
		path       string
		endpoint   string
		piBaseURL  string
		piAPI      string
		modelID    string
		wantCompat bool
	}{
		{
			name:       "alibaba bailian openai-completions disables developer role",
			protocol:   "openai-chat",
			baseURL:    "https://dashscope.aliyuncs.com",
			path:       "/compatible-mode/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://dashscope.aliyuncs.com/compatible-mode/v1",
			piAPI:      "openai-completions",
			modelID:    "qwen4-35b-a3b",
			wantCompat: true,
		},
		{
			name:       "third-party openai-compatible provider disables developer role",
			protocol:   "openai-chat",
			baseURL:    "https://api.siliconflow.cn",
			path:       "/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://api.siliconflow.cn/v1",
			piAPI:      "openai-completions",
			modelID:    "Qwen/Qwen3-32B",
			wantCompat: true,
		},
		{
			name:       "loopback self-hosted or path-proxied openai-completions disables developer role",
			protocol:   "openai-chat",
			baseURL:    "http://127.0.0.1:8000",
			path:       "/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "http://127.0.0.1:8000/v1",
			piAPI:      "openai-completions",
			modelID:    "local-qwen",
			wantCompat: true,
		},
		{
			name:       "host spoof containing api.openai.com as prefix disables developer role",
			protocol:   "openai-chat",
			baseURL:    "https://api.openai.com.example.com",
			path:       "/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://api.openai.com.example.com/v1",
			piAPI:      "openai-completions",
			modelID:    "proxy-model",
			wantCompat: true,
		},
		{
			name:       "path containing api.openai.com on third-party host disables developer role",
			protocol:   "openai-chat",
			baseURL:    "https://gateway.example.com",
			path:       "/api.openai.com/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://gateway.example.com/api.openai.com/v1",
			piAPI:      "openai-completions",
			modelID:    "proxy-model",
			wantCompat: true,
		},
		{
			name:       "official openai preserves built-in compat",
			protocol:   "openai-chat",
			baseURL:    "https://api.openai.com",
			path:       "/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://api.openai.com/v1",
			piAPI:      "openai-completions",
			modelID:    "gpt-5",
			wantCompat: false,
		},
		{
			name:       "official openai uppercase with port and trailing dot preserves built-in compat",
			protocol:   "openai-chat",
			baseURL:    "https://API.OPENAI.COM.:443",
			path:       "/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://API.OPENAI.COM.:443/v1",
			piAPI:      "openai-completions",
			modelID:    "o3",
			wantCompat: false,
		},
		{
			name:       "openrouter preserves pi built-in per-model compat",
			protocol:   "openai-chat",
			baseURL:    "https://openrouter.ai",
			path:       "/api/v1",
			endpoint:   "/chat/completions",
			piBaseURL:  "https://openrouter.ai/api/v1",
			piAPI:      "openai-completions",
			modelID:    "openai/o3",
			wantCompat: false,
		},
		{
			name:       "openai-responses omits compat even for third-party host",
			protocol:   "openai-responses",
			baseURL:    "https://dashscope.aliyuncs.com",
			path:       "/compatible-mode/v1",
			endpoint:   "/responses",
			piBaseURL:  "https://dashscope.aliyuncs.com/compatible-mode/v1",
			piAPI:      "openai-responses",
			modelID:    "qwen4-max",
			wantCompat: false,
		},
		{
			name:       "anthropic-messages omits compat",
			protocol:   "anthropic",
			baseURL:    "https://proxy.example.com",
			path:       "/v1",
			endpoint:   "/messages",
			piBaseURL:  "https://proxy.example.com",
			piAPI:      "anthropic-messages",
			modelID:    "claude-sonnet-4-5",
			wantCompat: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stateDir := t.TempDir()
			piDir, _, err := WriteByokPiProfile(stateDir, ByokCredentials{
				Protocol:      tc.protocol,
				BaseURL:       tc.baseURL,
				Path:          tc.path,
				Endpoint:      tc.endpoint,
				APIKey:        "sk-test",
				ModelID:       tc.modelID,
				ContextWindow: 131072,
			}, tc.piBaseURL, tc.piAPI)
			if err != nil {
				t.Fatalf("WriteByokPiProfile: %v", err)
			}
			model := readRawPiModelJSON(t, piDir, byokPiProviderID)
			assertRawCompatSupportsDeveloperRole(t, model, tc.wantCompat, false)
		})
	}
}

func TestSyncLocalPiProfileCompatAndByokPreservation(t *testing.T) {
	stateDir := t.TempDir()
	byokCreds := ByokCredentials{
		Protocol:      "openai-chat",
		BaseURL:       "https://dashscope.aliyuncs.com",
		Path:          "/compatible-mode/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-bailian",
		ModelID:       "qwen4-35b-a3b",
		ContextWindow: 131072,
	}
	if _, _, err := WriteByokPiProfile(stateDir, byokCreds, "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions"); err != nil {
		t.Fatalf("WriteByokPiProfile: %v", err)
	}

	specs := []DirectPiModelSpec{
		{
			Provider:      "localmodels-lib-qwen",
			Model:         "qwen3-8b",
			PiModel:       "localmodels-lib-qwen/qwen3-8b",
			Name:          "Qwen3 8B",
			API:           "openai-completions",
			BaseURL:       "http://127.0.0.1:18080/v1",
			ContextTokens: 65536,
			Efforts:       []string{"low", "medium", "high"},
			DefaultEffort: "medium",
		},
		{
			Provider:      "localmodels-lib-default-api",
			Model:         "llama-8b",
			PiModel:       "localmodels-lib-default-api/llama-8b",
			Name:          "Llama 8B",
			BaseURL:       "http://127.0.0.1:18081/v1",
			ContextTokens: 32768,
		},
		{
			Provider:      "localmodels-lib-responses",
			Model:         "resp-model",
			PiModel:       "localmodels-lib-responses/resp-model",
			Name:          "Responses Model",
			API:           "openai-responses",
			BaseURL:       "http://127.0.0.1:18082/v1",
			ContextTokens: 32768,
		},
	}

	piDir, _, err := SyncLocalPiProfile(stateDir, specs, "")
	if err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}

	assertRawCompatSupportsDeveloperRole(t, readRawPiModelJSON(t, piDir, "localmodels-lib-qwen"), true, false)
	assertRawCompatSupportsDeveloperRole(t, readRawPiModelJSON(t, piDir, "localmodels-lib-default-api"), true, false)
	assertRawCompatSupportsDeveloperRole(t, readRawPiModelJSON(t, piDir, "localmodels-lib-responses"), false, false)
	// Existing BYOK compat must survive SyncLocalPiProfile round-trip.
	assertRawCompatSupportsDeveloperRole(t, readRawPiModelJSON(t, piDir, byokPiProviderID), true, false)
}

func TestEnsureGatewayRewritesStaleModelsJSONMissingCompat(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://dashscope.aliyuncs.com",
		Path:          "/compatible-mode/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-bailian",
		ModelID:       "qwen4-35b-a3b",
		ContextWindow: 131072,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	piDir := ManagedPiDir(stateDir)
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/qwen4-35b-a3b",
		"model_label":   "qwen4-35b-a3b",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": piDir},
	})
	// Simulate an existing pre-fix models.json entry lacking compat.
	staleEntry := buildByokProviderEntry(creds, "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions")
	staleEntry.Models[0].Compat = nil
	if err := writePrivateJSON(filepath.Join(piDir, "models.json"), piModelsFile{
		Providers: map[string]piProviderEntry{byokPiProviderID: staleEntry},
	}); err != nil {
		t.Fatal(err)
	}

	if managedPiMatchesByok(stateDir, creds, "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions") {
		t.Fatal("managedPiMatchesByok = true for stale models.json missing compat, want false")
	}

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway: %v", err)
	}

	assertRawCompatSupportsDeveloperRole(t, readRawPiModelJSON(t, piDir, byokPiProviderID), true, false)
	if !managedPiMatchesByok(stateDir, creds, "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions") {
		t.Fatal("managedPiMatchesByok = false after EnsureGateway rewrite, want true")
	}
}

func TestManagedPiMatchesLocalSpecDetectsMissingCompat(t *testing.T) {
	stateDir := t.TempDir()
	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-qwen",
		Model:         "qwen3-8b",
		PiModel:       "localmodels-lib-qwen/qwen3-8b",
		Name:          "Qwen3 8B",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18080/v1",
		ContextTokens: 65536,
		Efforts:       []string{"low", "medium", "high"},
	}
	piDir := ManagedPiDir(stateDir)
	if err := writePrivateJSON(filepath.Join(piDir, "models.json"), piModelsFile{
		Providers: map[string]piProviderEntry{
			spec.Provider: {
				BaseURL: spec.BaseURL,
				API:     spec.API,
				APIKey:  defaultDirectAPIKey,
				Models: []piModelEntry{
					{ID: spec.Model, Name: spec.Name, Reasoning: true},
				},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	if managedPiMatchesLocalSpec(stateDir, spec) {
		t.Fatal("managedPiMatchesLocalSpec = true for stale local models.json missing compat, want false")
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, ""); err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}
	assertRawCompatSupportsDeveloperRole(t, readRawPiModelJSON(t, piDir, spec.Provider), true, false)
	if !managedPiMatchesLocalSpec(stateDir, spec) {
		t.Fatal("managedPiMatchesLocalSpec = false after SyncLocalPiProfile, want true")
	}
}
