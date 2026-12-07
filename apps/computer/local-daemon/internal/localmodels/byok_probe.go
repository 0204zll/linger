package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	byokCredentialsSchema   = "localmodels.byok-credentials/v2"
	byokCredentialsV1Schema = "localmodels.byok-credentials/v1"
	byokCredentialsFileName = "byok.json"

	defaultByokContextWindow = uint64(131072)
	maxByokContextWindow     = uint64(2147483647)
	minByokConcurrency       = uint64(1)
	maxByokConcurrency       = uint64(32)
	byokPropsProbeTimeout    = 2 * time.Second
	maxByokURLBytes          = 2048
	maxByokURLPathBytes      = 256
	maxByokAPIKeyBytes       = 4096
	maxByokProbeBytes        = 8 << 20
	maxByokErrorBytes        = 64 << 10
	maxByokListedModels      = 1000
	byokAnthropicAPIVersion  = "2023-06-01"
	byokUserAgent            = "linger-computer-daemon"
)

var (
	byokModelIDPattern = regexp.MustCompile(`^[-a-zA-Z0-9_./:@]{1,256}$`)
	byokURLPathPattern = regexp.MustCompile(`^(?:/[^/?#\s\\]+)*$`)

	byokProtocolEndpoints = map[string]string{
		"openai-chat":      "/chat/completions",
		"openai-responses": "/responses",
		"anthropic":        "/messages",
	}
	byokProtocolReplyFields = map[string]string{
		"openai-chat":      "choices",
		"openai-responses": "output",
		"anthropic":        "content",
	}
)

// ByokCredentials holds validated BYOK endpoint settings persisted in
// <state_dir>/byok.json with owner-only permissions.
type ByokCredentials struct {
	Schema        string `json:"schema"`
	Protocol      string `json:"protocol"`
	BaseURL       string `json:"base_url"`
	Path          string `json:"path"`
	Endpoint      string `json:"endpoint"`
	APIKey        string `json:"api_key"`
	ModelID       string `json:"model_id"`
	ContextWindow uint64 `json:"context_window"`
	Concurrency   uint64 `json:"concurrency,omitempty"`
	ProbedSlots   uint64 `json:"probed_slots,omitempty"`
	KeySaved      bool   `json:"key_saved"`
}

// EffectiveConcurrency returns the operator-configured BYOK concurrency when
// set, otherwise the statically probed slot count from a private llama.cpp
// /props endpoint, or zero when automatic dynamic scheduling applies.
func (c *ByokCredentials) EffectiveConcurrency() uint64 {
	if c == nil {
		return 0
	}
	if c.Concurrency >= minByokConcurrency {
		return min(c.Concurrency, maxByokConcurrency)
	}
	if c.ProbedSlots >= minByokConcurrency {
		return min(c.ProbedSlots, maxByokConcurrency)
	}
	return 0
}

// ByokEndpoint is a validated BYOK target ready for probing, model listing, or
// writing a Pi provider configuration.
type ByokEndpoint struct {
	BaseURL               string
	Path                  string
	Endpoint              string
	Protocol              string
	APIKey                string
	ModelID               string
	ContextWindow         uint64
	ExplicitContextWindow bool
	Concurrency           uint64
	Private               bool
}

// RequestURL returns the concrete upstream URL where inference requests go.
func (e ByokEndpoint) RequestURL() string {
	return e.BaseURL + e.Path + e.Endpoint
}

// ModelsURL returns the concrete upstream URL that lists available models.
func (e ByokEndpoint) ModelsURL() string {
	return e.BaseURL + e.Path + "/models"
}

// RequestURL returns the concrete upstream URL where inference requests go.
func (c ByokCredentials) RequestURL() string {
	return c.BaseURL + c.Path + c.Endpoint
}

// ModelsURL returns the concrete upstream URL that lists available models.
func (c ByokCredentials) ModelsURL() string {
	return c.BaseURL + c.Path + "/models"
}

// ValidateByokURL validates an upstream base URL and reports whether its host
// targets loopback or a private network.
func ValidateByokURL(raw string) (cleaned string, private bool, err error) {
	if strings.TrimSpace(raw) == "" || len(raw) > maxByokURLBytes {
		return "", false, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL is required."}
	}
	value := strings.TrimRight(strings.TrimSpace(raw), "/")
	if strings.Contains(value, "#") {
		return "", false, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL format is invalid."}
	}
	parsed, parseErr := url.Parse(value)
	if parseErr != nil ||
		(parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.Hostname() == "" ||
		strings.HasSuffix(parsed.Host, ":") ||
		parsed.User != nil ||
		parsed.ForceQuery ||
		parsed.RawQuery != "" ||
		parsed.Fragment != "" {
		return "", false, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL format is invalid."}
	}
	if _, pathErr := validateByokURLPath(parsed.Path, "Endpoint URL path"); pathErr != nil {
		return "", false, pathErr
	}
	if portText := parsed.Port(); portText != "" {
		port, portErr := strconv.Atoi(portText)
		if portErr != nil || port < 1 || port > 65535 {
			return "", false, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL port is invalid."}
		}
	}
	private, err = classifyByokHost(parsed.Hostname())
	if err != nil {
		return "", false, err
	}
	if parsed.Scheme == "http" && !private {
		return "", false, &ModelSourceError{
			Code:    "BYOK_INVALID_CONFIG",
			Message: "Plain HTTP is allowed only for localhost and private network endpoints.",
		}
	}
	return value, private, nil
}

func mapByokNetguardError(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, netguard.ErrEmptyHost):
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL requires a hostname."}
	case errors.Is(err, netguard.ErrMetadataHost):
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Metadata endpoints are not allowed."}
	case errors.Is(err, netguard.ErrDisallowedIP):
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Link-local, multicast, metadata and unspecified addresses are not allowed."}
	case errors.Is(err, netguard.ErrPlainHTTPPublic):
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Plain HTTP is allowed only for localhost and private network endpoints."}
	default:
		return err
	}
}

func classifyByokHost(hostname string) (bool, error) {
	private, err := netguard.ClassifyHost(hostname)
	return private, mapByokNetguardError(err)
}

func validateByokURLPath(raw, label string) (string, error) {
	if len(raw) > maxByokURLPathBytes || !byokURLPathPattern.MatchString(raw) {
		return "", &ModelSourceError{
			Code:    "BYOK_INVALID_CONFIG",
			Message: fmt.Sprintf("%s must be empty or a path such as /v1.", label),
		}
	}
	return raw, nil
}

func validByokProtocol(protocol string) bool {
	_, ok := byokProtocolEndpoints[protocol]
	return ok
}

func validateByokAPIKey(raw string) error {
	if len(raw) > maxByokAPIKeyBytes {
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "API key format is invalid."}
	}
	for i := range len(raw) {
		if raw[i] <= 32 || raw[i] == 127 {
			return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "API key format is invalid."}
		}
	}
	return nil
}

func sameByokOrigin(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	if a == b {
		return true
	}
	ua, errA := url.Parse(a)
	ub, errB := url.Parse(b)
	if errA != nil || errB != nil {
		return false
	}
	return strings.EqualFold(ua.Scheme, ub.Scheme) && strings.EqualFold(ua.Host, ub.Host)
}

// LoadByokCredentials reads saved BYOK credentials from <stateDir>/byok.json,
// returning (nil, nil) when absent. Legacy v1 files are upgraded to v2 on disk.
func LoadByokCredentials(stateDir string) (*ByokCredentials, error) {
	if stateDir == "" {
		return nil, nil
	}
	path := filepath.Join(stateDir, byokCredentialsFileName)
	if info, statErr := os.Lstat(path); statErr == nil && info.Mode().IsRegular() {
		// Tighten legacy 0644 or Windows inherited-ACL byok.json files owned by
		// the current user before strict privatefs.ReadFile validation.
		_ = privatefs.ProtectFile(path)
	}
	raw, err := privatefs.ReadFile(path, 64*1024)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials could not be read."}
	}
	var doc struct {
		Schema        string `json:"schema"`
		Protocol      string `json:"protocol"`
		BaseURL       string `json:"base_url"`
		UpstreamURL   string `json:"upstream_url"`
		Path          string `json:"path"`
		Endpoint      string `json:"endpoint"`
		APIKey        string `json:"api_key"`
		ModelID       string `json:"model_id"`
		ContextWindow uint64 `json:"context_window"`
		Concurrency   uint64 `json:"concurrency"`
		ProbedSlots   uint64 `json:"probed_slots"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || !validByokProtocol(doc.Protocol) {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	converted := false
	switch doc.Schema {
	case byokCredentialsSchema:
	case byokCredentialsV1Schema:
		converted = true
		doc.Schema = byokCredentialsSchema
		doc.BaseURL, doc.Path = splitByokV1UpstreamURL(doc.UpstreamURL)
		doc.Endpoint = byokProtocolEndpoints[doc.Protocol]
	default:
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	baseURL, _, err := ValidateByokURL(doc.BaseURL)
	if err != nil {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	urlPath, err := validateByokURLPath(doc.Path, "Path")
	if err != nil {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	endpoint, err := validateByokURLPath(doc.Endpoint, "Endpoint")
	if err != nil {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	modelID := strings.TrimSpace(doc.ModelID)
	if !byokModelIDPattern.MatchString(modelID) {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK model ID is invalid."}
	}
	window := doc.ContextWindow
	if window == 0 || window > maxByokContextWindow {
		window = defaultByokContextWindow
	}
	concurrency := min(doc.Concurrency, maxByokConcurrency)
	probedSlots := min(doc.ProbedSlots, maxByokConcurrency)
	creds := &ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      doc.Protocol,
		BaseURL:       baseURL,
		Path:          urlPath,
		Endpoint:      endpoint,
		APIKey:        doc.APIKey,
		ModelID:       modelID,
		ContextWindow: window,
		Concurrency:   concurrency,
		ProbedSlots:   probedSlots,
		KeySaved:      doc.APIKey != "",
	}
	if converted {
		_ = SaveByokCredentials(stateDir, *creds)
	}
	return creds, nil
}

// SaveByokCredentials atomically persists BYOK credentials with owner-only
// permissions in <stateDir>/byok.json.
func SaveByokCredentials(stateDir string, creds ByokCredentials) error {
	if stateDir == "" {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Model source state directory is not configured."}
	}
	creds.Schema = byokCredentialsSchema
	creds.KeySaved = creds.APIKey != ""
	if err := writePrivateJSON(filepath.Join(stateDir, byokCredentialsFileName), creds); err != nil {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Could not save BYOK credentials on this Computer."}
	}
	return nil
}

// ByokSummaryFrom returns redacted BYOK metadata safe to expose across RPC and UI boundaries.
func ByokSummaryFrom(creds *ByokCredentials) wire.ByokSummary {
	if creds == nil {
		return wire.ByokSummary{Configured: false, KeySaved: false}
	}
	window := creds.ContextWindow
	summary := wire.ByokSummary{
		Configured:    true,
		Protocol:      creds.Protocol,
		BaseURL:       creds.BaseURL,
		Path:          creds.Path,
		Endpoint:      creds.Endpoint,
		ModelID:       creds.ModelID,
		ContextWindow: &window,
		KeySaved:      creds.KeySaved,
	}
	if creds.Concurrency >= minByokConcurrency && creds.Concurrency <= maxByokConcurrency {
		c := creds.Concurrency
		summary.Concurrency = &c
	}
	return summary
}

// ResolveByokEndpoint validates incoming BYOK input, falling back to saved
// credentials when omitted.
func ResolveByokEndpoint(stateDir string, input *wire.ByokConfigInput, requireInput, requireModel bool) (ByokEndpoint, error) {
	saved, err := LoadByokCredentials(stateDir)
	if err != nil {
		if input == nil || (input.ReuseSavedKey != nil && *input.ReuseSavedKey) {
			return ByokEndpoint{}, err
		}
		// Explicit fresh BYOK input without key reuse must be able to recover
		// and overwrite a corrupt or unreadable legacy byok.json file.
		saved = nil
	}
	if input == nil {
		if requireInput || saved == nil {
			return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "BYOK configuration is required."}
		}
		_, private, urlErr := ValidateByokURL(saved.BaseURL)
		if urlErr != nil {
			return ByokEndpoint{}, urlErr
		}
		return ByokEndpoint{
			BaseURL:       saved.BaseURL,
			Path:          saved.Path,
			Endpoint:      saved.Endpoint,
			Protocol:      saved.Protocol,
			APIKey:        saved.APIKey,
			ModelID:       saved.ModelID,
			ContextWindow: saved.ContextWindow,
			Concurrency:   saved.Concurrency,
			Private:       private,
		}, nil
	}
	baseURL, private, err := ValidateByokURL(input.BaseURL)
	if err != nil {
		return ByokEndpoint{}, err
	}
	if !validByokProtocol(input.Protocol) {
		return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Wire format is invalid."}
	}
	urlPath, err := validateByokURLPath(input.Path, "Path")
	if err != nil {
		return ByokEndpoint{}, err
	}
	endpoint, err := validateByokURLPath(input.Endpoint, "Endpoint")
	if err != nil {
		return ByokEndpoint{}, err
	}
	modelID := strings.TrimSpace(input.ModelID)
	if modelID == "" && requireModel && saved != nil {
		modelID = saved.ModelID
	}
	if (requireModel || modelID != "") && !byokModelIDPattern.MatchString(modelID) {
		return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Model ID is invalid."}
	}
	window := defaultByokContextWindow
	explicitWindow := false
	if saved != nil && saved.ContextWindow > 0 && sameByokOrigin(saved.BaseURL, baseURL) && saved.ModelID == modelID {
		window = saved.ContextWindow
	}
	if input.ContextWindow != nil {
		if *input.ContextWindow < 1 || *input.ContextWindow > maxByokContextWindow {
			return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Context window must be a positive integer."}
		}
		window = *input.ContextWindow
		explicitWindow = true
	}
	// Omitting concurrency on an explicit BYOK input resets to automatic
	// concurrency (0) rather than inheriting a previously saved manual limit.
	var concurrency uint64
	if input.Concurrency != nil {
		if *input.Concurrency < minByokConcurrency || *input.Concurrency > maxByokConcurrency {
			return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Concurrency must be an integer between 1 and 32."}
		}
		concurrency = *input.Concurrency
	}
	apiKey, err := resolveByokAPIKey(input.APIKey, input.ReuseSavedKey, saved, baseURL, private)
	if err != nil {
		return ByokEndpoint{}, err
	}
	return ByokEndpoint{
		BaseURL:               baseURL,
		Path:                  urlPath,
		Endpoint:              endpoint,
		Protocol:              input.Protocol,
		APIKey:                apiKey,
		ModelID:               modelID,
		ContextWindow:         window,
		ExplicitContextWindow: explicitWindow,
		Concurrency:           concurrency,
		Private:               private,
	}, nil
}

func resolveByokAPIKey(rawKey string, reuseSavedKey *bool, saved *ByokCredentials, baseURL string, private bool) (string, error) {
	if rawKey != "" {
		if err := validateByokAPIKey(rawKey); err != nil {
			return "", err
		}
		return rawKey, nil
	}
	if reuseSavedKey != nil && *reuseSavedKey {
		if saved == nil || !saved.KeySaved || !sameByokOrigin(saved.BaseURL, baseURL) {
			return "", &ModelSourceError{
				Code:    "BYOK_INVALID_CONFIG",
				Message: "Saved API key can only be reused for the same endpoint origin.",
			}
		}
		return saved.APIKey, nil
	}
	if reuseSavedKey == nil && saved != nil && saved.KeySaved && sameByokOrigin(saved.BaseURL, baseURL) {
		return saved.APIKey, nil
	}
	if private {
		return "", nil
	}
	return "", &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "An API key is required for this endpoint."}
}

func validateByokDialAddr(addr netip.Addr, requirePrivate bool) error {
	return mapByokNetguardError(netguard.ValidateDialAddr(addr, requirePrivate))
}

// splitByokV1UpstreamURL separates a v1 upstream_url into an origin base_url
// and path prefix (defaulting empty path to /v1) so an upstream_url that
// already includes /v1 does not double into /v1/v1 on migration.
func splitByokV1UpstreamURL(raw string) (baseURL, urlPath string) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return raw, "/v1"
	}
	baseURL = parsed.Scheme + "://" + parsed.Host
	p := strings.TrimRight(parsed.Path, "/")
	if p == "" {
		return baseURL, "/v1"
	}
	return baseURL, p
}

func filterByokDialAddrs(ips []netip.Addr, requirePrivate bool) ([]netip.Addr, error) {
	allowed, err := netguard.FilterDialAddrs(ips, requirePrivate)
	return allowed, mapByokNetguardError(err)
}

func byokDialContext(requirePrivate bool) func(ctx context.Context, network, address string) (net.Conn, error) {
	dial := netguard.DialContext(requirePrivate, 30*time.Second)
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := dial(ctx, network, address)
		if err != nil {
			return nil, mapByokNetguardError(err)
		}
		return conn, nil
	}
}

func byokHTTPClient(base *http.Client, private, plainHTTP bool) *http.Client {
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	if base != nil {
		client.Transport = base.Transport
		if base.Timeout > 0 {
			client.Timeout = base.Timeout
		}
		return client
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if private {
		transport.Proxy = nil
	}
	transport.DialContext = byokDialContext(plainHTTP)
	client.Transport = transport
	return client
}

func setByokHeaders(req *http.Request, protocol, apiKey string) {
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", byokUserAgent)
	if protocol == "anthropic" {
		req.Header.Set("anthropic-version", byokAnthropicAPIVersion)
		if apiKey != "" {
			req.Header.Set("x-api-key", apiKey)
		}
		return
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
}

func callByokJSON(ctx context.Context, client *http.Client, method, targetURL, protocol, apiKey string, private bool, body any) (map[string]any, error) {
	var bodyReader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "BYOK request payload is invalid."}
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL format is invalid."}
	}
	setByokHeaders(req, protocol, apiKey)
	plainHTTP := strings.EqualFold(req.URL.Scheme, "http")
	httpClient := byokHTTPClient(client, private, plainHTTP)
	if client == nil {
		defer httpClient.CloseIdleConnections()
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		var sourceErr *ModelSourceError
		if errors.As(err, &sourceErr) {
			return nil, sourceErr
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, &ModelSourceError{
				Code:      "BYOK_CHECK_TIMEOUT",
				Message:   "Timed out while reaching the BYOK endpoint.",
				Retryable: true,
			}
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &ModelSourceError{
			Code:      "BYOK_UNREACHABLE",
			Message:   sanitizeModelSourceMessage(fmt.Sprintf("Could not reach %s.", targetURL), "Could not reach the BYOK endpoint.", apiKey),
			Retryable: true,
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, byokUpstreamStatusError(targetURL, resp.StatusCode, resp.Body, apiKey)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxByokProbeBytes+1))
	if err != nil || len(raw) > maxByokProbeBytes {
		return nil, nil
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, nil
	}
	return doc, nil
}

func byokUpstreamStatusError(targetURL string, statusCode int, body io.Reader, apiKey string) *ModelSourceError {
	detail := readByokUpstreamErrorMessage(body)
	switch {
	case statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden:
		raw := fmt.Sprintf("%s rejected the API key (HTTP %d).", targetURL, statusCode)
		if detail != "" {
			raw = fmt.Sprintf("%s rejected the API key (HTTP %d): %s", targetURL, statusCode, detail)
		}
		return &ModelSourceError{
			Code:    "BYOK_AUTH_FAILED",
			Message: sanitizeModelSourceMessage(raw, "The BYOK endpoint rejected the API key.", apiKey),
		}
	case statusCode == http.StatusNotFound:
		raw := fmt.Sprintf("%s returned HTTP 404: the address or the model was not found.", targetURL)
		if detail != "" {
			raw = fmt.Sprintf("%s returned HTTP 404: %s", targetURL, detail)
		}
		return &ModelSourceError{
			Code:    "BYOK_NOT_FOUND",
			Message: sanitizeModelSourceMessage(raw, "The BYOK endpoint or model was not found.", apiKey),
		}
	default:
		raw := fmt.Sprintf("%s returned HTTP %d.", targetURL, statusCode)
		if detail != "" {
			raw = fmt.Sprintf("%s returned HTTP %d: %s", targetURL, statusCode, detail)
		}
		return &ModelSourceError{
			Code:    "BYOK_UPSTREAM_REJECTED",
			Message: sanitizeModelSourceMessage(raw, "The BYOK endpoint rejected the request.", apiKey),
		}
	}
}

func readByokUpstreamErrorMessage(body io.Reader) string {
	if body == nil {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(body, maxByokErrorBytes))
	if err != nil || len(raw) == 0 {
		return ""
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return ""
	}
	switch errField := doc["error"].(type) {
	case map[string]any:
		if msg, ok := errField["message"].(string); ok {
			if trimmed := strings.TrimSpace(msg); trimmed != "" {
				return trimmed
			}
		}
	case string:
		if trimmed := strings.TrimSpace(errField); trimmed != "" {
			return trimmed
		}
	}
	for _, key := range []string{"message", "detail"} {
		if msg, ok := doc[key].(string); ok {
			if trimmed := strings.TrimSpace(msg); trimmed != "" {
				return trimmed
			}
		}
	}
	return ""
}

// ProbeByokUpstream sends one small request in the endpoint's wire format and
// inspects the model list (best-effort) for its context window.
func ProbeByokUpstream(ctx context.Context, client *http.Client, endpoint ByokEndpoint) (ByokCredentials, error) {
	body := map[string]any{"model": endpoint.ModelID}
	switch endpoint.Protocol {
	case "openai-responses":
		body["input"] = "Reply with OK."
		body["stream"] = false
	case "openai-chat":
		// Output token limits are optional on Chat Completions; newer OpenAI
		// models reject max_tokens while older compatible gateways reject
		// max_completion_tokens, so omit both on the minimal probe.
		body["messages"] = []map[string]string{{"role": "user", "content": "Reply with OK."}}
		body["stream"] = false
	case "anthropic":
		// Anthropic Messages requires max_tokens on every request.
		body["messages"] = []map[string]string{{"role": "user", "content": "Reply with OK."}}
		body["max_tokens"] = 16
	default:
		return ByokCredentials{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Wire format is invalid."}
	}

	reqURL := endpoint.RequestURL()
	doc, err := callByokJSON(ctx, client, http.MethodPost, reqURL, endpoint.Protocol, endpoint.APIKey, endpoint.Private, body)
	if err != nil {
		return ByokCredentials{}, err
	}
	replyField := byokProtocolReplyFields[endpoint.Protocol]
	if doc == nil {
		return ByokCredentials{}, &ModelSourceError{
			Code:    "BYOK_UPSTREAM_REJECTED",
			Message: sanitizeModelSourceMessage(fmt.Sprintf("%s answered in an unexpected format.", reqURL), "The BYOK endpoint answered in an unexpected format.", endpoint.APIKey),
		}
	}
	if _, ok := doc[replyField].([]any); !ok {
		return ByokCredentials{}, &ModelSourceError{
			Code:    "BYOK_UPSTREAM_REJECTED",
			Message: sanitizeModelSourceMessage(fmt.Sprintf("%s answered in an unexpected format.", reqURL), "The BYOK endpoint answered in an unexpected format.", endpoint.APIKey),
		}
	}

	window := endpoint.ContextWindow
	if window == 0 {
		window = defaultByokContextWindow
	}
	if !endpoint.ExplicitContextWindow {
		listBudget := 8 * time.Second
		if deadline, ok := ctx.Deadline(); ok {
			remaining := time.Until(deadline)
			if remaining < listBudget {
				listBudget = remaining
			}
		}
		if listBudget > time.Second {
			listCtx, cancel := context.WithTimeout(ctx, listBudget)
			listed, listErr := ListByokModels(listCtx, client, endpoint)
			cancel()
			if listErr == nil {
				if found := byokListedContextWindow(listed.Models, endpoint.ModelID); found > 0 {
					window = found
				}
			}
		}
	}

	probedSlots := probeByokStaticSlots(ctx, client, endpoint)

	return ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      endpoint.Protocol,
		BaseURL:       endpoint.BaseURL,
		Path:          endpoint.Path,
		Endpoint:      endpoint.Endpoint,
		APIKey:        endpoint.APIKey,
		ModelID:       endpoint.ModelID,
		ContextWindow: window,
		Concurrency:   endpoint.Concurrency,
		ProbedSlots:   probedSlots,
		KeySaved:      endpoint.APIKey != "",
	}, nil
}

// probeByokStaticSlots performs a best-effort GET <baseURL>/props check on
// private BYOK endpoints without an explicit concurrency override to read
// llama.cpp's static total_slots setting. Non-llama.cpp servers, public hosts,
// and errors silently return 0 so automatic scheduling applies instead.
func probeByokStaticSlots(ctx context.Context, client *http.Client, endpoint ByokEndpoint) uint64 {
	if !endpoint.Private || endpoint.Concurrency >= minByokConcurrency {
		return 0
	}
	budget := byokPropsProbeTimeout
	if deadline, ok := ctx.Deadline(); ok {
		remaining := time.Until(deadline)
		if remaining < budget {
			budget = remaining
		}
	}
	if budget < 200*time.Millisecond {
		return 0
	}
	probeCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	doc, err := callByokJSON(probeCtx, client, http.MethodGet, endpoint.BaseURL+"/props", endpoint.Protocol, endpoint.APIKey, endpoint.Private, nil)
	if err != nil || doc == nil {
		return 0
	}
	_, hasGenSettings := doc["default_generation_settings"].(map[string]any)
	modelPath, _ := doc["model_path"].(string)
	buildInfo, _ := doc["build_info"].(string)
	if !hasGenSettings && strings.TrimSpace(modelPath) == "" && strings.TrimSpace(buildInfo) == "" {
		return 0
	}
	slots, ok := parsePositiveUint64(doc["total_slots"], maxByokConcurrency)
	if !ok {
		return 0
	}
	return slots
}

// ListByokModels queries the endpoint's /models address and returns the sorted
// model list.
func ListByokModels(ctx context.Context, client *http.Client, endpoint ByokEndpoint) (wire.ByokModelList, error) {
	targetURL := endpoint.ModelsURL()
	doc, err := callByokJSON(ctx, client, http.MethodGet, targetURL, endpoint.Protocol, endpoint.APIKey, endpoint.Private, nil)
	if err != nil {
		return wire.ByokModelList{}, err
	}
	rows := extractByokModelRows(doc)
	if len(rows) == 0 {
		return wire.ByokModelList{}, &ModelSourceError{
			Code:    "BYOK_UPSTREAM_REJECTED",
			Message: sanitizeModelSourceMessage(fmt.Sprintf("%s listed no models.", targetURL), "The BYOK endpoint listed no models.", endpoint.APIKey),
		}
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].ID < rows[j].ID })
	if len(rows) > maxByokListedModels {
		rows = rows[:maxByokListedModels]
	}
	return wire.ByokModelList{URL: targetURL, Models: rows}, nil
}

func extractByokModelRows(doc map[string]any) []wire.ByokModelListModelsItem {
	if doc == nil {
		return nil
	}
	rawRows, ok := doc["data"].([]any)
	if !ok {
		return nil
	}
	models := make([]wire.ByokModelListModelsItem, 0, len(rawRows))
	for _, entry := range rawRows {
		row, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		id, _ := row["id"].(string)
		if id == "" {
			continue
		}
		item := wire.ByokModelListModelsItem{ID: id}
		if name, ok := row["name"].(string); ok && name != "" && name != id {
			item.Name = name
		} else if displayName, ok := row["display_name"].(string); ok && displayName != "" && displayName != id {
			item.Name = displayName
		}
		for _, field := range []string{"context_length", "context_window", "max_input_tokens"} {
			if value, ok := parsePositiveUint64(row[field], maxByokContextWindow); ok {
				item.ContextWindow = &value
				break
			}
		}
		models = append(models, item)
	}
	return models
}

func parsePositiveUint64(raw any, limit uint64) (uint64, bool) {
	switch value := raw.(type) {
	case float64:
		if value < 1 || value > float64(limit) || value != float64(uint64(value)) {
			return 0, false
		}
		return uint64(value), true
	case int:
		if value < 1 || uint64(value) > limit {
			return 0, false
		}
		return uint64(value), true
	case int64:
		if value < 1 || uint64(value) > limit {
			return 0, false
		}
		return uint64(value), true
	case uint64:
		if value < 1 || value > limit {
			return 0, false
		}
		return value, true
	}
	return 0, false
}

func byokListedContextWindow(rows []wire.ByokModelListModelsItem, target string) uint64 {
	_, targetSuffix, hasTargetSlash := strings.Cut(target, "/")
	for _, row := range rows {
		if row.ID == target && row.ContextWindow != nil && *row.ContextWindow > 0 {
			return *row.ContextWindow
		}
	}
	for _, row := range rows {
		if row.ContextWindow == nil || *row.ContextWindow == 0 {
			continue
		}
		_, rowSuffix, hasRowSlash := strings.Cut(row.ID, "/")
		if (hasRowSlash && rowSuffix == target) || (hasTargetSlash && targetSuffix == row.ID) {
			return *row.ContextWindow
		}
	}
	return 0
}

// isSupportedModelSourceMode reports whether mode is one of the valid modes.
func isSupportedModelSourceMode(mode string) bool {
	return slices.Contains([]string{"local", "subscription", "byok"}, mode)
}
