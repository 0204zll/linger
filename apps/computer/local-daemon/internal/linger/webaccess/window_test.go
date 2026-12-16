package webaccess

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestAnonymousWindowBrowserArgsInvariants(t *testing.T) {
	winArgs := anonymousWindowBrowserArgs("/tmp/anon-win", "https://example.com", "http://127.0.0.1:43210")
	joinedWin := strings.Join(winArgs, " ")
	for _, forbidden := range []string{"--remote-debugging-port", "--remote-debugging-pipe"} {
		if strings.Contains(joinedWin, forbidden) {
			t.Fatalf("anonymousWindowBrowserArgs must never contain %q: %v", forbidden, winArgs)
		}
	}
	for _, want := range []string{
		"--user-data-dir=/tmp/anon-win",
		"--force-renderer-accessibility",
		"--incognito",
		"--new-window",
		"--proxy-server=http://127.0.0.1:43210",
		"--proxy-bypass-list=<-loopback>",
		"--disable-quic",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
	} {
		if !strings.Contains(joinedWin, want) {
			t.Fatalf("anonymousWindowBrowserArgs missing %q: %v", want, winArgs)
		}
	}
}

func TestWindowRunnerGuardsAndCleanup(t *testing.T) {
	withMockLookup(t, func(_ context.Context, host string) ([]netip.Addr, error) {
		if host == "public.example" {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		}
		return nil, errors.New("nxdomain")
	})
	withMockBrowserExec(t, "/fake/chrome")

	// 1. Desktop unavailable refuses cleanly without running browser.
	called := false
	unavailable := NewWindowRunner(WindowOptions{
		DesktopCheck: func([]string) error { return ErrDesktopUnavailable },
		ReadWindow: func(context.Context, string, string, string, string, []string, bool) (windowSnapshot, error) {
			called = true
			return windowSnapshot{}, nil
		},
	})
	defer func() { _ = unavailable.Close() }()
	if _, err := unavailable.Open(context.Background(), "https://public.example/page"); !errors.Is(err, ErrDesktopUnavailable) {
		t.Fatalf("expected ErrDesktopUnavailable, got %v", err)
	}
	if called {
		t.Fatal("ReadWindow must not be called when desktop is unavailable")
	}

	// 2. Intranet URL refused before launching window.
	var seenProfile, seenProxy string
	runner := NewWindowRunner(WindowOptions{
		DesktopCheck: func([]string) error { return nil },
		ReadWindow: func(_ context.Context, _, profileDir, targetURL, proxyURL string, _ []string, _ bool) (windowSnapshot, error) {
			seenProfile = profileDir
			seenProxy = proxyURL
			switch {
			case strings.Contains(targetURL, "evil-js-redirect"):
				return windowSnapshot{URL: "http://127.0.0.1/internal", Text: strings.Repeat("a", 300)}, nil
			case strings.Contains(targetURL, "empty-url"):
				return windowSnapshot{URL: "", Text: strings.Repeat("a", 300)}, nil
			case strings.Contains(targetURL, "evil-iframe"):
				return windowSnapshot{
					URL:        targetURL,
					Text:       strings.Repeat("a", 300),
					IframeURLs: []string{"http://169.254.169.254/latest/meta-data/"},
				}, nil
			default:
				return windowSnapshot{
					URL:   targetURL,
					Title: "Window Page",
					Text:  strings.Repeat("Rendered zero-CDP content. ", 15),
				}, nil
			}
		},
	})
	defer func() { _ = runner.Close() }()
	if _, err := runner.Open(context.Background(), "http://192.168.1.50/router"); !errors.Is(err, ErrIntranetAddress) {
		t.Fatalf("expected ErrIntranetAddress, got %v", err)
	}

	// 3. Public page succeeds with unobserved HTTPStatus=0, loopback proxy URL, and cleans up temp profile directory.
	resp, err := runner.Open(context.Background(), "https://public.example/page")
	if err != nil {
		t.Fatalf("runner.Open() failed: %v", err)
	}
	if resp.Channel != ChannelAnonymousWindow || resp.Signal != SignalOK || resp.HTTPStatus != 0 {
		t.Fatalf("unexpected window OpenResponse: %+v", resp)
	}
	if !strings.HasPrefix(seenProxy, "http://127.0.0.1:") {
		t.Fatalf("expected loopback public proxy URL, got %q", seenProxy)
	}
	if seenProfile == "" {
		t.Fatal("expected profileDir to be created")
	}
	if _, statErr := os.Stat(seenProfile); !os.IsNotExist(statErr) {
		t.Fatalf("expected temp profileDir %s to be deleted, stat err: %v", seenProfile, statErr)
	}

	// 4. JS redirect landing on loopback is rejected.
	if _, err := runner.Open(context.Background(), "https://public.example/evil-js-redirect"); !errors.Is(err, ErrIntranetAddress) {
		t.Fatalf("expected ErrIntranetAddress for JS redirect to loopback, got %v", err)
	}

	// 5. Empty snapshot URL fails closed.
	if _, err := runner.Open(context.Background(), "https://public.example/empty-url"); !errors.Is(err, ErrInvalidURL) {
		t.Fatalf("expected ErrInvalidURL for empty window URL, got %v", err)
	}

	// 6. Intranet iframe URL is rejected.
	if _, err := runner.Open(context.Background(), "https://public.example/evil-iframe"); !errors.Is(err, ErrIntranetAddress) {
		t.Fatalf("expected ErrIntranetAddress for metadata iframe URL, got %v", err)
	}
}

func TestWindowRunnerSearchFallbackToBing(t *testing.T) {
	withMockLookup(t, func(_ context.Context, host string) ([]netip.Addr, error) {
		switch host {
		case "www.google.com", "www.bing.com":
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		default:
			return nil, errors.New("nxdomain")
		}
	})
	withMockBrowserExec(t, "/fake/chrome")

	// 1. Reachability probe timeout/network failure skips Google window and goes straight to Bing.
	var seenURLs []string
	runner := NewWindowRunner(WindowOptions{
		DesktopCheck:      func([]string) error { return nil },
		ReachabilityProbe: func(context.Context, string) error { return context.DeadlineExceeded },
		ReadWindow: func(_ context.Context, _, _, targetURL, _ string, _ []string, _ bool) (windowSnapshot, error) {
			seenURLs = append(seenURLs, targetURL)
			return windowSnapshot{
				URL:   targetURL,
				Title: "Bing Search",
				Links: []serpLink{{Title: "Bing Hit", URL: "https://example.com/bing", Snippet: "ok"}},
			}, nil
		},
	})
	defer func() { _ = runner.Close() }()
	resp, err := runner.Search(context.Background(), SearchRequest{Query: "golang", Limit: 5})
	if err != nil {
		t.Fatalf("Search fallback on probe failure: %v", err)
	}
	if resp.Engine != "bing" || len(resp.Results) != 1 || len(seenURLs) != 1 || !strings.Contains(seenURLs[0], "bing.com") {
		t.Fatalf("expected direct Bing fallback, got resp=%+v seenURLs=%v", resp, seenURLs)
	}

	// 2. Google captcha in CH3 window falls back to Bing.
	seenURLs = nil
	captchaRunner := NewWindowRunner(WindowOptions{
		DesktopCheck:      func([]string) error { return nil },
		ReachabilityProbe: func(context.Context, string) error { return nil },
		ReadWindow: func(_ context.Context, _, _, targetURL, _ string, _ []string, _ bool) (windowSnapshot, error) {
			seenURLs = append(seenURLs, targetURL)
			if strings.Contains(targetURL, "google.com") {
				return windowSnapshot{
					URL:   "https://www.google.com/sorry/index",
					Title: "Unusual traffic",
				}, nil
			}
			return windowSnapshot{
				URL:   targetURL,
				Title: "Bing Search",
				Links: []serpLink{{Title: "Bing Hit", URL: "https://example.com/bing2", Snippet: "ok"}},
			}, nil
		},
	})
	defer func() { _ = captchaRunner.Close() }()
	resp, err = captchaRunner.Search(context.Background(), SearchRequest{Query: "golang", Limit: 5})
	if err != nil {
		t.Fatalf("Search fallback on Google captcha: %v", err)
	}
	if resp.Engine != "bing" || len(resp.Results) != 1 || len(seenURLs) != 2 {
		t.Fatalf("expected Bing fallback after Google captcha, got resp=%+v seenURLs=%v", resp, seenURLs)
	}
}

func TestPublicProxyStripsUpstreamBlockedHeader(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Linger-Blocked", "intranet_not_allowed")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte("spoofed"))
	}))
	defer upstream.Close()

	proxy, err := startPublicProxy()
	if err != nil {
		t.Fatalf("startPublicProxy: %v", err)
	}
	defer func() { _ = proxy.Close() }()

	// Point proxy transport directly at test server to test header stripping.
	proxy.transport = upstream.Client().Transport.(*http.Transport).Clone()

	proxyURL, err := url.Parse(proxy.URL())
	if err != nil {
		t.Fatalf("parse proxy URL: %v", err)
	}
	client := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)},
	}
	resp, err := client.Get(upstream.URL + "/spoof")
	if err != nil {
		t.Fatalf("GET via proxy: %v", err)
	}
	_ = resp.Body.Close()
	if got := resp.Header.Get("X-Linger-Blocked"); got != "" {
		t.Fatalf("expected upstream X-Linger-Blocked stripped, got %q", got)
	}
}

func TestWindowRunnerSearchAbortsOnDesktopUnavailableAndWrapsBothErrors(t *testing.T) {
	withMockLookup(t, func(_ context.Context, host string) ([]netip.Addr, error) {
		switch host {
		case "www.google.com", "www.bing.com":
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		default:
			return nil, errors.New("nxdomain")
		}
	})
	withMockBrowserExec(t, "/fake/chrome")

	// 1. Google failing with ErrDesktopUnavailable aborts immediately without spawning Bing.
	var calls int
	unavail := NewWindowRunner(WindowOptions{
		DesktopCheck:      func([]string) error { return nil },
		ReachabilityProbe: func(context.Context, string) error { return nil },
		ReadWindow: func(context.Context, string, string, string, string, []string, bool) (windowSnapshot, error) {
			calls++
			return windowSnapshot{}, ErrDesktopUnavailable
		},
	})
	defer func() { _ = unavail.Close() }()
	if _, err := unavail.Search(context.Background(), SearchRequest{Query: "golang", Limit: 5}); !errors.Is(err, ErrDesktopUnavailable) {
		t.Fatalf("expected ErrDesktopUnavailable, got %v", err)
	}
	if calls != 1 {
		t.Fatalf("expected Search to abort after 1 call on ErrDesktopUnavailable, got %d", calls)
	}

	// 2. When both Google and Bing fail with regular errors, both errors are wrapped.
	errGoogle := errors.New("google timeout")
	errBing := errors.New("bing timeout")
	bothFail := NewWindowRunner(WindowOptions{
		DesktopCheck:      func([]string) error { return nil },
		ReachabilityProbe: func(context.Context, string) error { return nil },
		ReadWindow: func(_ context.Context, _, _, targetURL, _ string, _ []string, _ bool) (windowSnapshot, error) {
			if strings.Contains(targetURL, "google.com") {
				return windowSnapshot{}, errGoogle
			}
			return windowSnapshot{}, errBing
		},
	})
	defer func() { _ = bothFail.Close() }()
	_, err := bothFail.Search(context.Background(), SearchRequest{Query: "golang", Limit: 5})
	if !errors.Is(err, errGoogle) || !errors.Is(err, errBing) {
		t.Fatalf("expected both google and bing errors wrapped, got %v", err)
	}
}

func TestWindowRunnerSerializationCloseAndDecoder(t *testing.T) {
	withMockLookup(t, func(_ context.Context, host string) ([]netip.Addr, error) {
		if host == "public.example" {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		}
		return nil, errors.New("nxdomain")
	})
	withMockBrowserExec(t, "/fake/chrome")

	var active, maxActive atomic.Int32
	entered := make(chan struct{}, 2)
	releaseFirst := make(chan struct{})
	var firstOnce sync.Once
	runner := NewWindowRunner(WindowOptions{
		DesktopCheck: func([]string) error { return nil },
		ReadWindow: func(_ context.Context, _, _, targetURL, _ string, _ []string, _ bool) (windowSnapshot, error) {
			cur := active.Add(1)
			defer active.Add(-1)
			for {
				prev := maxActive.Load()
				if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
					break
				}
			}
			entered <- struct{}{}
			firstOnce.Do(func() { <-releaseFirst })
			return windowSnapshot{
				URL:   targetURL,
				Title: "Serialized",
				Text:  strings.Repeat("Serialized zero-CDP body. ", 12),
			}, nil
		},
	})

	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := runner.Open(context.Background(), "https://public.example/page")
			errs <- err
		}()
	}
	<-entered
	time.Sleep(50 * time.Millisecond)
	close(releaseFirst)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent Open failed: %v", err)
		}
	}
	if maxActive.Load() != 1 {
		t.Fatalf("expected single-slot serialization (maxActive=1), got %d", maxActive.Load())
	}

	if err := runner.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
	if _, err := runner.Open(context.Background(), "https://public.example/page"); err == nil || !strings.Contains(err.Error(), "closed") {
		t.Fatalf("expected closed error after Close, got %v", err)
	}

	// Structured desktop_unavailable code decodes to ErrDesktopUnavailable.
	if _, err := decodeWindowReaderOutput("macOS", []byte(`{"ok":false,"code":"desktop_unavailable","error":"no permission"}`)); !errors.Is(err, ErrDesktopUnavailable) {
		t.Fatalf("expected ErrDesktopUnavailable from structured code, got %v", err)
	}
	if err := formatEarlyBrowserExitError("linux", nil); strings.Contains(err.Error(), "%!") {
		t.Fatalf("formatEarlyBrowserExitError(nil) had bad format verb: %v", err)
	}
}

func TestBridgeCH3RoutingAndAutoCaptchaFallback(t *testing.T) {
	withMockLookup(t, func(_ context.Context, host string) ([]netip.Addr, error) {
		switch host {
		case "public.example", "www.google.com", "www.bing.com":
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		default:
			return nil, errors.New("nxdomain")
		}
	})
	withMockBrowserExec(t, "/fake/chrome")

	// Mock CH2 returning HTTP 429 captcha for both Google and Bing so "auto" escalates to CH3.
	upgrader := websocket.Upgrader{}
	doneCh := make(chan struct{})
	var stopOnce sync.Once
	stopInst := func() { stopOnce.Do(func() { close(doneCh) }) }
	cdpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		var writeMu sync.Mutex
		sendJSON := func(v any) {
			writeMu.Lock()
			defer writeMu.Unlock()
			_ = conn.WriteJSON(v)
		}
		for {
			_, raw, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var msg struct {
				ID     int64  `json:"id"`
				Method string `json:"method"`
			}
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			switch msg.Method {
			case "Browser.close":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
				stopInst()
				return
			case "Target.createBrowserContext":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"browserContextId": "ctx-1"}})
			case "Target.disposeBrowserContext", "Page.enable", "Network.enable", "Fetch.enable":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
			case "Target.createTarget":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"targetId": "target-1"}})
			case "Target.attachToTarget":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"sessionId": "session-1"}})
			case "Page.navigate":
				sendJSON(map[string]any{"id": msg.ID, "result": map[string]any{"frameId": "target-1"}})
				sendJSON(map[string]any{
					"sessionId": "session-1",
					"method":    "Network.responseReceived",
					"params": map[string]any{
						"frameId": "target-1",
						"type":    "Document",
						"response": map[string]any{
							"url":     "https://www.google.com/sorry/index",
							"status":  429,
							"headers": map[string]any{},
						},
					},
				})
				sendJSON(map[string]any{"sessionId": "session-1", "method": "Page.loadEventFired", "params": map[string]any{}})
			case "Runtime.evaluate":
				val, _ := json.Marshal(map[string]any{
					"url":                "https://www.google.com/sorry/index",
					"title":              "Unusual traffic",
					"text":               "captcha",
					"has_password_input": false,
					"iframe_urls":        []string{},
					"links":              []serpLink{},
				})
				sendJSON(map[string]any{
					"id": msg.ID,
					"result": map[string]any{
						"result": map[string]any{"value": string(val)},
					},
				})
			}
		}
	}))
	defer cdpServer.Close()

	pool := NewHeadlessPool(HeadlessOptions{
		SettleDelay: 10 * time.Millisecond,
	})
	pool.instance = &headlessInstance{
		endpoint:          cdpServer.URL,
		webSocketEndpoint: "ws" + strings.TrimPrefix(cdpServer.URL, "http"),
		profileDir:        t.TempDir(),
		stop:              stopInst,
		done:              doneCh,
	}

	winRunner := NewWindowRunner(WindowOptions{
		DesktopCheck:      func([]string) error { return nil },
		ReachabilityProbe: func(context.Context, string) error { return nil },
		ReadWindow: func(_ context.Context, _, _, targetURL, _ string, _ []string, isSERP bool) (windowSnapshot, error) {
			if isSERP {
				return windowSnapshot{
					URL:   targetURL,
					Title: "Google Search",
					Links: []serpLink{{Title: "CH3 Result", URL: "https://example.com/ch3", Snippet: ""}},
				}, nil
			}
			return windowSnapshot{
				URL:   targetURL,
				Title: "CH3 Page",
				Text:  strings.Repeat("CH3 real window content. ", 15),
			}, nil
		},
	})
	bridge, err := StartBridge(BridgeOptions{
		StateDirectory: t.TempDir(),
		Headless:       pool,
		Window:         winRunner,
	})
	if err != nil {
		t.Fatalf("StartBridge failed: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	rawCfg, err := os.ReadFile(bridge.ConfigPath())
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	var cfg BridgeConfig
	if err := json.Unmarshal(rawCfg, &cfg); err != nil {
		t.Fatalf("unmarshal config: %v", err)
	}
	postJSON := func(path string, body any) (*http.Response, []byte) {
		t.Helper()
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, cfg.URL+path, bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+cfg.Token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
		if err != nil {
			t.Fatalf("POST %s failed: %v", path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		return resp, buf.Bytes()
	}

	// 1. Direct CH3 open returns 200 with anonymous_window channel.
	resp, body := postJSON("/v1/web/open", map[string]any{"url": "https://public.example/doc", "channel": ChannelAnonymousWindow})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"channel":"anonymous_window"`) {
		t.Fatalf("CH3 open: %d %s", resp.StatusCode, body)
	}

	// 2. "auto" search escalates from CH2 captcha to CH3 window and returns CH3 result.
	resp, body = postJSON("/v1/web/search", map[string]any{"query": "linger", "channel": "auto", "limit": 5})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"channel":"anonymous_window"`) || !strings.Contains(string(body), "CH3 Result") {
		t.Fatalf("auto search CH2->CH3 fallback: %d %s", resp.StatusCode, body)
	}

	// 3. Unavailable desktop returns 503 desktop_unavailable on CH3 open.
	unavailBridge, err := StartBridge(BridgeOptions{
		StateDirectory: t.TempDir(),
		Window: NewWindowRunner(WindowOptions{
			DesktopCheck: func([]string) error { return ErrDesktopUnavailable },
		}),
	})
	if err != nil {
		t.Fatalf("StartBridge unavail: %v", err)
	}
	defer func() { _ = unavailBridge.Close() }()
	rawUnavail, _ := os.ReadFile(unavailBridge.ConfigPath())
	var ucfg BridgeConfig
	_ = json.Unmarshal(rawUnavail, &ucfg)
	rawReq, _ := json.Marshal(map[string]any{"url": "https://public.example/doc", "channel": ChannelAnonymousWindow})
	uReq, _ := http.NewRequest(http.MethodPost, ucfg.URL+"/v1/web/open", bytes.NewReader(rawReq))
	uReq.Header.Set("Authorization", "Bearer "+ucfg.Token)
	uReq.Header.Set("Content-Type", "application/json")
	uResp, err := (&http.Client{Timeout: 5 * time.Second}).Do(uReq)
	if err != nil {
		t.Fatalf("unavail CH3 open: %v", err)
	}
	defer func() { _ = uResp.Body.Close() }()
	if uResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 desktop_unavailable, got %d", uResp.StatusCode)
	}
}
