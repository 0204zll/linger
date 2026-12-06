//go:build live_webaccess

package webaccess

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

func TestLiveBridgeHeadlessAndWindow(t *testing.T) {
	stateDir := t.TempDir()
	bridge, err := StartBridge(BridgeOptions{
		StateDirectory: stateDir,
	})
	if err != nil {
		t.Fatalf("StartBridge failed: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	rawCfg, err := os.ReadFile(bridge.ConfigPath())
	if err != nil {
		t.Fatalf("read bridge config: %v", err)
	}
	var cfg BridgeConfig
	if err := json.Unmarshal(rawCfg, &cfg); err != nil {
		t.Fatalf("unmarshal bridge config: %v", err)
	}

	client := &http.Client{Timeout: 45 * time.Second}
	doJSON := func(method, path string, body any) (*http.Response, []byte) {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req, err := http.NewRequestWithContext(context.Background(), method, cfg.URL+path, &buf)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+cfg.Token)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		defer resp.Body.Close()
		var out bytes.Buffer
		_, _ = out.ReadFrom(resp.Body)
		return resp, out.Bytes()
	}

	// 1. Capabilities check.
	resp, raw := doJSON(http.MethodGet, "/v1/web/capabilities", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("capabilities status=%d body=%s", resp.StatusCode, string(raw))
	}
	var caps CapabilitiesResponse
	if err := json.Unmarshal(raw, &caps); err != nil {
		t.Fatal(err)
	}
	t.Logf("capabilities: browser_installed=%v desktop_available=%v", caps.BrowserInstalled, caps.DesktopAvailable)
	if !caps.BrowserInstalled {
		t.Fatal("expected system Chrome/Chromium installed on host")
	}

	// 2. Intranet guard check.
	resp, raw = doJSON(http.MethodPost, "/v1/web/open", map[string]any{"url": "http://127.0.0.1:19100/", "channel": ChannelAnonymousHeadless})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("intranet open status=%d body=%s, want 403", resp.StatusCode, string(raw))
	}

	// 3. CH2 anonymous headless open on a real public page.
	resp, raw = doJSON(http.MethodPost, "/v1/web/open", map[string]any{"url": "https://go.dev/", "channel": ChannelAnonymousHeadless})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("CH2 open status=%d body=%s", resp.StatusCode, string(raw))
	}
	var openResp OpenResponse
	if err := json.Unmarshal(raw, &openResp); err != nil {
		t.Fatal(err)
	}
	t.Logf("CH2 open go.dev: status=%d signal=%s title=%q len=%d", openResp.HTTPStatus, openResp.Signal, openResp.Title, len(openResp.Text))
	if openResp.Signal != SignalOK || len(openResp.Text) < MinBodyLength {
		t.Fatalf("CH2 open go.dev did not yield full content: signal=%s len=%d", openResp.Signal, len(openResp.Text))
	}

	// 4. CH2 anonymous headless search (Google 5s -> Bing fallback).
	resp, raw = doJSON(http.MethodPost, "/v1/web/search", map[string]any{"query": "golang programming language", "limit": 5, "channel": ChannelAnonymousHeadless})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("CH2 search status=%d body=%s", resp.StatusCode, string(raw))
	}
	var searchResp SearchResponse
	if err := json.Unmarshal(raw, &searchResp); err != nil {
		t.Fatal(err)
	}
	t.Logf("CH2 search: engine=%s signal=%s results=%d final_url=%s", searchResp.Engine, searchResp.Signal, len(searchResp.Results), searchResp.FinalURL)
	if searchResp.Signal == SignalOK && len(searchResp.Results) > 0 {
		t.Logf("CH2 top result: %q -> %s", searchResp.Results[0].Title, searchResp.Results[0].URL)
	}

	// 5. CH3 anonymous zero-CDP real window check.
	if !caps.DesktopAvailable {
		resp, raw = doJSON(http.MethodPost, "/v1/web/open", map[string]any{"url": "https://go.dev/", "channel": ChannelAnonymousWindow})
		if resp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(raw), "desktop_unavailable") {
			t.Fatalf("headless CH3 open status=%d body=%s, want 503 desktop_unavailable", resp.StatusCode, string(raw))
		}
		t.Logf("CH3 headless desktop_unavailable guard verified: %s", strings.TrimSpace(string(raw)))
		return
	}

	resp, raw = doJSON(http.MethodPost, "/v1/web/open", map[string]any{"url": "https://go.dev/", "channel": ChannelAnonymousWindow})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("CH3 open status=%d body=%s", resp.StatusCode, string(raw))
	}
	var winOpen OpenResponse
	if err := json.Unmarshal(raw, &winOpen); err != nil {
		t.Fatal(err)
	}
	t.Logf("CH3 window open go.dev: signal=%s title=%q url=%q len=%d", winOpen.Signal, winOpen.Title, winOpen.FinalURL, len(winOpen.Text))
	if winOpen.Signal != SignalOK || len(winOpen.Text) < MinBodyLength {
		t.Fatalf("CH3 window open did not return full content: signal=%s len=%d text=%q", winOpen.Signal, len(winOpen.Text), winOpen.Text)
	}
}
