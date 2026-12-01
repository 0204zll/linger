package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestModelSourceCLICheckModelsApplyAndStatus(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/chat/completions":
			if r.Header.Get("Authorization") != "Bearer sk-cli-test" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
		case "/v1/models":
			_, _ = io.WriteString(w, `{"data":[{"id":"demo-model","name":"Demo","context_length":65536}]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	stdinDoc, _ := json.Marshal(map[string]any{
		"baseUrl":  upstream.URL,
		"path":     "/v1",
		"endpoint": "/chat/completions",
		"protocol": "openai-chat",
		"apiKey":   "sk-cli-test",
		"modelId":  "demo-model",
	})

	// 1. check
	var out bytes.Buffer
	code := runModelSourceCLI(t.Context(), []string{"check", "--state-dir", stateDir, "--config-stdin", "--json"}, nil, bytes.NewReader(stdinDoc), &out)
	if code != 0 {
		t.Fatalf("check exited %d: %s", code, out.String())
	}
	var checkDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &checkDoc); err != nil || checkDoc["ok"] != true || checkDoc["model_id"] != "demo-model" {
		t.Fatalf("unexpected check output: %s", out.String())
	}

	// 2. models
	out.Reset()
	code = runModelSourceCLI(t.Context(), []string{"models", "--state-dir", stateDir, "--config-stdin", "--json"}, nil, bytes.NewReader(stdinDoc), &out)
	if code != 0 {
		t.Fatalf("models exited %d: %s", code, out.String())
	}
	var modelsDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &modelsDoc); err != nil || modelsDoc["ok"] != true {
		t.Fatalf("unexpected models output: %s", out.String())
	}

	// 3. apply --mode byok
	out.Reset()
	code = runModelSourceCLI(t.Context(), []string{"apply", "--state-dir", stateDir, "--mode", "byok", "--runtime", "pi", "--config-stdin", "--json"}, nil, bytes.NewReader(stdinDoc), &out)
	if code != 0 {
		t.Fatalf("apply exited %d: %s", code, out.String())
	}
	var applyDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &applyDoc); err != nil || applyDoc["mode"] != "byok" || applyDoc["runtime"] != "pi" || applyDoc["runtime_model"] != "localmodels-byok/demo-model" {
		t.Fatalf("unexpected apply output: %s", out.String())
	}
	if strings.Contains(out.String(), "sk-cli-test") {
		t.Fatalf("API key leaked to CLI stdout: %s", out.String())
	}

	// 4. status
	out.Reset()
	code = runModelSourceCLI(t.Context(), []string{"status", "--state-dir", stateDir, "--json"}, nil, nil, &out)
	if code != 0 {
		t.Fatalf("status exited %d: %s", code, out.String())
	}
	var statusDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &statusDoc); err != nil || statusDoc["mode"] != "byok" || statusDoc["runtime"] != "pi" {
		t.Fatalf("unexpected status output: %s", out.String())
	}

	// 5. apply --mode subscription
	out.Reset()
	code = runModelSourceCLI(t.Context(), []string{"apply", "--state-dir", stateDir, "--mode", "subscription", "--runtime", "claude", "--json"}, nil, nil, &out)
	if code != 0 {
		t.Fatalf("subscription apply exited %d: %s", code, out.String())
	}
	if !strings.Contains(out.String(), `"mode":"subscription"`) {
		t.Fatalf("unexpected subscription output: %s", out.String())
	}
}
