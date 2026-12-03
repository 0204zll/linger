package localmodels

import (
	"context"
	"net"
	"net/url"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// parseLoopbackHTTPURL accepts only direct HTTP loopback URLs so probes never
// leave the Computer or resolve through proxies.
func parseLoopbackHTTPURL(raw string, requirePort bool) (*url.URL, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, false
	}
	if requirePort && parsed.Port() == "" {
		return nil, false
	}
	host := parsed.Hostname()
	if !strings.EqualFold(host, "localhost") {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return nil, false
		}
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawPath = ""
	return parsed, true
}

// loopbackHealthURL parses rawURL as a loopback HTTP endpoint with an explicit
// port and returns its /health URL, or an empty string when rawURL is empty,
// invalid, or not on loopback. When stripV1 is true, a trailing /v1 segment is
// removed first, matching localmodels' own engine health check.
func loopbackHealthURL(rawURL string, stripV1 bool) string {
	parsed, ok := parseLoopbackHTTPURL(rawURL, true)
	if !ok {
		return ""
	}
	path := parsed.Path
	if stripV1 {
		path = strings.TrimSuffix(path, "/v1")
	}
	return parsed.Scheme + "://" + parsed.Host + path + "/health"
}

// cachedLoadedHealthy probes a cached loaded model's loopback engine endpoint.
// Used only on the cached fast path to decide whether to run library status;
// the tool's own status decides whether the engine itself failed.
func (l *Library) cachedLoadedHealthy(ctx context.Context, row wire.LocalModel) bool {
	if row.Endpoint == nil || row.Endpoint.BaseURL == "" {
		return false
	}
	healthURL := loopbackHealthURL(row.Endpoint.BaseURL, true)
	if healthURL == "" {
		return false
	}
	return l.healthCheck(ctx, healthURL)
}

// needsUnloadBeforeLoad reports whether modelID holds a stale failed record
// whose engine health check failed and must be reset to idle before reloading.
func (l *Library) needsUnloadBeforeLoad(_ context.Context, modelID string) bool {
	l.mu.Lock()
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == modelID })
	l.mu.Unlock()
	if row == nil {
		return false
	}
	return row.State == "failed" && row.Error != nil && row.Error.Code == "HEALTH_CHECK_FAILED"
}
