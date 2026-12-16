package webaccess

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultWindowOpenTimeout   = 30 * time.Second
	defaultWindowGoogleTimeout = 5 * time.Second
)

// WindowOptions configures WindowRunner (CH3 anonymous zero-CDP real window).
type WindowOptions struct {
	Environment        []string
	OpenTimeout        time.Duration
	GoogleProbeTimeout time.Duration
	Proxy              *publicProxy
	GoogleSearchURL    func(req SearchRequest) string
	BingSearchURL      func(req SearchRequest) string
	ReachabilityProbe  func(ctx context.Context, rawURL string) error
	DesktopCheck       func(env []string) error
	ReadWindow         func(ctx context.Context, executable, profileDir, targetURL, proxyURL string, env []string, isSERP bool) (windowSnapshot, error)
}

type windowSnapshot struct {
	URL              string     `json:"url"`
	Title            string     `json:"title"`
	Text             string     `json:"text"`
	HasPasswordInput bool       `json:"has_password_input"`
	IframeURLs       []string   `json:"iframe_urls"`
	Links            []serpLink `json:"links"`
}

// WindowRunner executes CH3 anonymous page opens and searches in a real
// desktop browser window with zero CDP flags, throwaway blank profile, and
// serialized single-window concurrency.
type WindowRunner struct {
	opts       WindowOptions
	sem        chan struct{}
	mu         sync.Mutex
	closed     bool
	ownedProxy *publicProxy
}

// NewWindowRunner creates an anonymous zero-CDP window runner.
func NewWindowRunner(opts WindowOptions) *WindowRunner {
	if opts.OpenTimeout <= 0 {
		opts.OpenTimeout = defaultWindowOpenTimeout
	}
	if opts.GoogleProbeTimeout <= 0 {
		opts.GoogleProbeTimeout = defaultWindowGoogleTimeout
	}
	if opts.GoogleSearchURL == nil {
		opts.GoogleSearchURL = buildGoogleSearchURL
	}
	if opts.BingSearchURL == nil {
		opts.BingSearchURL = buildBingSearchURL
	}
	if opts.ReachabilityProbe == nil {
		opts.ReachabilityProbe = probePublicReachable
	}
	if len(opts.Environment) == 0 {
		opts.Environment = stripProxyEnv(os.Environ())
	} else {
		opts.Environment = stripProxyEnv(opts.Environment)
	}
	if opts.DesktopCheck == nil {
		opts.DesktopCheck = checkDesktopAvailable
	}
	if opts.ReadWindow == nil {
		opts.ReadWindow = openAndReadAnonymousWindow
	}
	return &WindowRunner{
		opts: opts,
		sem:  make(chan struct{}, 1),
	}
}

// DesktopAvailable reports whether an interactive desktop session is ready.
func (w *WindowRunner) DesktopAvailable() bool {
	return w.opts.DesktopCheck(w.opts.Environment) == nil
}

// Close prevents new anonymous window runs from starting, waits briefly for
// any active window cleanup to finish, and closes any owned proxy.
func (w *WindowRunner) Close() error {
	w.mu.Lock()
	w.closed = true
	ownedProxy := w.ownedProxy
	w.ownedProxy = nil
	w.mu.Unlock()

	// Acquire the single window slot briefly so an in-flight cancelled window
	// has time to terminate its child browser and remove its temp profile.
	timer := time.NewTimer(3 * time.Second)
	select {
	case w.sem <- struct{}{}:
		timer.Stop()
		<-w.sem
	case <-timer.C:
	}

	if ownedProxy != nil {
		return ownedProxy.Close()
	}
	return nil
}

func (w *WindowRunner) ensureProxyURL() (string, error) {
	if proxyURL := w.opts.Proxy.URL(); proxyURL != "" {
		return proxyURL, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return "", errors.New("window runner closed")
	}
	if w.ownedProxy == nil {
		started, err := startPublicProxy()
		if err != nil {
			return "", fmt.Errorf("start window public proxy: %w", err)
		}
		w.ownedProxy = started
	}
	return w.ownedProxy.URL(), nil
}

func (w *WindowRunner) acquire(ctx context.Context) (func(), error) {
	select {
	case w.sem <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		<-w.sem
		return nil, errors.New("window runner closed")
	}
	w.mu.Unlock()
	var once sync.Once
	return func() { once.Do(func() { <-w.sem }) }, nil
}

// anonymousWindowBrowserArgs builds the real-window Chromium launch flags for
// CH3. It MUST NEVER include --remote-debugging-port or --remote-debugging-pipe.
func anonymousWindowBrowserArgs(profileDir, targetURL, proxyURL string) []string {
	args := []string{
		"--user-data-dir=" + profileDir,
		"--force-renderer-accessibility",
		"--incognito",
		"--disable-extensions",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-background-timer-throttling",
		"--disable-features=Translate",
		"--mute-audio",
		"--use-mock-keychain",
		"--window-size=1280,900",
	}
	if proxyURL != "" {
		args = append(args,
			"--proxy-server="+proxyURL,
			"--proxy-bypass-list=<-loopback>",
			"--disable-quic",
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
		)
	}
	if runtime.GOOS == "linux" {
		args = append(args, "--password-store=basic")
	}
	return append(args, "--new-window", targetURL)
}

func validateWindowSnapshotURLs(ctx context.Context, snap windowSnapshot) (string, error) {
	finalURL := strings.TrimSpace(snap.URL)
	if finalURL == "" {
		return "", fmt.Errorf("%w: browser window returned empty URL", ErrInvalidURL)
	}
	if _, err := ValidatePublicURL(ctx, finalURL); err != nil {
		return "", err
	}
	for _, rawIframe := range snap.IframeURLs {
		trimmed := strings.TrimSpace(rawIframe)
		lower := strings.ToLower(trimmed)
		if trimmed == "" || lower == "about:blank" || lower == "about:srcdoc" ||
			strings.HasPrefix(lower, "data:") || strings.HasPrefix(lower, "blob:") ||
			strings.HasPrefix(lower, "javascript:") {
			continue
		}
		if _, err := ValidatePublicURL(ctx, trimmed); err != nil {
			if errors.Is(err, ErrIntranetAddress) {
				return "", err
			}
		}
	}
	return finalURL, nil
}

// Open opens a single public URL in a throwaway zero-CDP browser window,
// reads rendered text and structured signals via the OS accessibility tree,
// closes the window, and removes the temporary profile.
func (w *WindowRunner) Open(ctx context.Context, rawURL string) (OpenResponse, error) {
	if err := w.opts.DesktopCheck(w.opts.Environment); err != nil {
		return OpenResponse{}, err
	}
	validated, err := PreflightPublicRedirects(ctx, rawURL, defaultMaxRedirects)
	if err != nil {
		return OpenResponse{}, err
	}
	executable := discoverBrowserExecutable(w.opts.Environment)
	if executable == "" {
		return OpenResponse{}, ErrBrowserUnavailable
	}
	openCtx, cancel := context.WithTimeout(ctx, w.opts.OpenTimeout)
	defer cancel()

	release, err := w.acquire(openCtx)
	if err != nil {
		return OpenResponse{}, err
	}
	defer release()

	proxyURL, err := w.ensureProxyURL()
	if err != nil {
		return OpenResponse{}, err
	}

	profileDir, err := createAnonymousProfileDir(executable, w.opts.Environment, "linger-web-win")
	if err != nil {
		return OpenResponse{}, fmt.Errorf("create anonymous window profile: %w", err)
	}
	defer func() { _ = os.RemoveAll(profileDir) }()

	snap, err := w.opts.ReadWindow(openCtx, executable, profileDir, validated.String(), proxyURL, w.opts.Environment, false)
	if err != nil {
		return OpenResponse{}, err
	}
	finalURL, err := validateWindowSnapshotURLs(openCtx, snap)
	if err != nil {
		return OpenResponse{}, err
	}
	body, truncated := truncateBody(snap.Text)
	obs := PageObservation{
		URL:              finalURL,
		Title:            snap.Title,
		Text:             body,
		HasPasswordInput: snap.HasPasswordInput,
		IframeURLs:       snap.IframeURLs,
	}
	return OpenResponse{
		Channel:    ChannelAnonymousWindow,
		URL:        validated.String(),
		FinalURL:   finalURL,
		Title:      strings.TrimSpace(snap.Title),
		Text:       body,
		Truncated:  truncated,
		HTTPStatus: 0,
		Signal:     ClassifyPage(obs),
	}, nil
}

// Search performs a zero-CDP anonymous real-window search (Google first when
// reachable within 5s, otherwise Bing).
func (w *WindowRunner) Search(ctx context.Context, req SearchRequest) (SearchResponse, error) {
	req = normalizeSearchRequest(req)
	if req.Query == "" {
		return SearchResponse{}, errors.New("query is required")
	}
	if err := w.opts.DesktopCheck(w.opts.Environment); err != nil {
		return SearchResponse{}, err
	}
	executable := discoverBrowserExecutable(w.opts.Environment)
	if executable == "" {
		return SearchResponse{}, ErrBrowserUnavailable
	}
	searchCtx, cancel := context.WithTimeout(ctx, w.opts.OpenTimeout)
	defer cancel()

	release, err := w.acquire(searchCtx)
	if err != nil {
		return SearchResponse{}, err
	}
	defer release()

	proxyURL, err := w.ensureProxyURL()
	if err != nil {
		return SearchResponse{}, err
	}

	engine := "google"
	targetURL := w.opts.GoogleSearchURL(req)
	probeCtx, probeCancel := context.WithTimeout(searchCtx, w.opts.GoogleProbeTimeout)
	probeErr := w.opts.ReachabilityProbe(probeCtx, targetURL)
	probeCancel()
	if probeErr != nil {
		if errors.Is(probeErr, ErrIntranetAddress) {
			return SearchResponse{}, probeErr
		}
		engine = "bing"
		targetURL = w.opts.BingSearchURL(req)
	}

	if engine == "google" {
		// Cap Google's window budget so Bing always retains time to run if
		// Google stalls or serves a captcha challenge.
		googleBudget := w.opts.OpenTimeout / 2
		if dl, ok := searchCtx.Deadline(); ok {
			if half := time.Until(dl) / 2; half > 0 && half < googleBudget {
				googleBudget = half
			}
		}
		googleCtx, googleCancel := context.WithTimeout(searchCtx, googleBudget)
		resp, googleErr := w.searchOnEngine(googleCtx, executable, "google", targetURL, proxyURL, req)
		googleCancel()
		if googleErr == nil && resp.Signal == SignalOK {
			return resp, nil
		}
		if googleErr != nil && (errors.Is(googleErr, ErrDesktopUnavailable) || errors.Is(googleErr, ErrIntranetAddress) || searchCtx.Err() != nil) {
			return SearchResponse{}, googleErr
		}
		bingURL := w.opts.BingSearchURL(req)
		bingResp, bingErr := w.searchOnEngine(searchCtx, executable, "bing", bingURL, proxyURL, req)
		if bingErr == nil {
			return bingResp, nil
		}
		if googleErr == nil {
			return resp, nil
		}
		return SearchResponse{}, fmt.Errorf("google: %w; bing: %w", googleErr, bingErr)
	}

	return w.searchOnEngine(searchCtx, executable, engine, targetURL, proxyURL, req)
}

func windowReaderBudget(ctx context.Context, isSERP bool) (string, string) {
	remaining := 20.0
	if dl, ok := ctx.Deadline(); ok {
		if secs := time.Until(dl).Seconds() - 1.5; secs > 2.0 {
			remaining = secs
		} else {
			remaining = 2.0
		}
	}
	serpFlag := "0"
	if isSERP {
		serpFlag = "1"
	}
	return strconv.FormatFloat(remaining, 'f', 1, 64), serpFlag
}

func formatEarlyBrowserExitError(platform string, err error) error {
	if err == nil {
		return fmt.Errorf("anonymous %s browser exited early with status 0", platform)
	}
	return fmt.Errorf("anonymous %s browser exited early: %w", platform, err)
}

func formatWindowReaderExecError(platform string, err error) error {
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && len(exitErr.Stderr) > 0 {
		return fmt.Errorf("read anonymous %s window: %s", platform, strings.TrimSpace(string(exitErr.Stderr)))
	}
	return fmt.Errorf("read anonymous %s window: %w", platform, err)
}

func decodeWindowReaderOutput(platform string, output []byte) (windowSnapshot, error) {
	trimmed := bytes.TrimPrefix(bytes.TrimSpace(output), []byte{0xEF, 0xBB, 0xBF})
	var reply struct {
		OK    bool           `json:"ok"`
		Code  string         `json:"code"`
		Error string         `json:"error"`
		Data  windowSnapshot `json:"data"`
	}
	if err := json.Unmarshal(trimmed, &reply); err != nil {
		return windowSnapshot{}, fmt.Errorf("decode %s window snapshot: %w", platform, err)
	}
	if !reply.OK {
		if reply.Code == "desktop_unavailable" {
			return windowSnapshot{}, fmt.Errorf("%w: %s", ErrDesktopUnavailable, reply.Error)
		}
		return windowSnapshot{}, errors.New(reply.Error)
	}
	return reply.Data, nil
}

func (w *WindowRunner) searchOnEngine(ctx context.Context, executable, engine, targetURL, proxyURL string, req SearchRequest) (SearchResponse, error) {
	validated, err := ValidatePublicURL(ctx, targetURL)
	if err != nil {
		return SearchResponse{}, err
	}
	profileDir, err := createAnonymousProfileDir(executable, w.opts.Environment, "linger-web-win")
	if err != nil {
		return SearchResponse{}, fmt.Errorf("create anonymous window profile: %w", err)
	}
	defer func() { _ = os.RemoveAll(profileDir) }()

	snap, err := w.opts.ReadWindow(ctx, executable, profileDir, validated.String(), proxyURL, w.opts.Environment, true)
	if err != nil {
		return SearchResponse{}, err
	}
	finalURL, err := validateWindowSnapshotURLs(ctx, snap)
	if err != nil {
		return SearchResponse{}, err
	}
	obs := PageObservation{
		URL:              finalURL,
		Title:            snap.Title,
		Text:             snap.Text,
		HasPasswordInput: snap.HasPasswordInput,
		IframeURLs:       snap.IframeURLs,
	}
	signal := ClassifySERP(obs)
	results := extractSERPResults(engine, snap.Links, req.Limit)
	return SearchResponse{
		Channel:  ChannelAnonymousWindow,
		Engine:   engine,
		Query:    req.Query,
		FinalURL: finalURL,
		Signal:   signal,
		Results:  results,
	}, nil
}
