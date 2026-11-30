package native

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
)

// StructuredAPIError describes a structured provider API error object decoded
// from a JSON body or an embedded JSON payload inside an error string.
type StructuredAPIError struct {
	Code       string
	Type       string
	Message    string
	StatusCode *int
}

type apiErrorPayload struct {
	Code    json.RawMessage `json:"code"`
	Type    string          `json:"type"`
	Message string          `json:"message"`
}

var structuredHTTPStatusPatterns = []*regexp.Regexp{
	regexp.MustCompile(`^([45][0-9]{2}):\s`),
	regexp.MustCompile(`^[A-Za-z][A-Za-z0-9._ -]{0,63}\(([45][0-9]{2})\):\s`),
	regexp.MustCompile(`^([45][0-9]{2})\s+status code \(no body\)$`),
	regexp.MustCompile(`^([45][0-9]{2})\s+\{`),
}

func parseStructuredHTTPStatus(text string) *int {
	trimmed := strings.TrimSpace(text)
	for _, pattern := range structuredHTTPStatusPatterns {
		if match := pattern.FindStringSubmatch(trimmed); len(match) == 2 {
			if status, err := strconv.Atoi(match[1]); err == nil && status >= 400 && status <= 599 {
				return intPointer(status)
			}
		}
	}
	return nil
}

// ParseStructuredAPIError extracts a structured provider API error object
// (`{"error":{"code":...,"type":...}}` or top-level `{"code":...,"type":...}`)
// or an anchored HTTP error status prefix from a provider error string.
func ParseStructuredAPIError(text string) (StructuredAPIError, bool) {
	rest := strings.TrimSpace(text)
	statusCode := parseStructuredHTTPStatus(rest)
	for len(rest) > 0 {
		idx := strings.IndexByte(rest, '{')
		if idx < 0 {
			break
		}
		rest = rest[idx:]
		var body struct {
			apiErrorPayload
			Error json.RawMessage `json:"error"`
		}
		dec := json.NewDecoder(strings.NewReader(rest))
		if err := dec.Decode(&body); err == nil {
			if nested, ok := decodeAPIErrorObject(body.Error); ok {
				nested.StatusCode = statusCode
				return nested, true
			}
			if top, ok := structuredAPIErrorFromPayload(body.apiErrorPayload); ok {
				top.StatusCode = statusCode
				return top, true
			}
		}
		rest = rest[1:]
	}
	if statusCode != nil {
		return StructuredAPIError{StatusCode: statusCode}, true
	}
	return StructuredAPIError{}, false
}

func decodeAPIErrorObject(raw json.RawMessage) (StructuredAPIError, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return StructuredAPIError{}, false
	}
	var payload apiErrorPayload
	if json.Unmarshal(trimmed, &payload) != nil {
		return StructuredAPIError{}, false
	}
	return structuredAPIErrorFromPayload(payload)
}

func structuredAPIErrorFromPayload(payload apiErrorPayload) (StructuredAPIError, bool) {
	code := decodeStructuredErrorCode(payload.Code)
	errType := strings.TrimSpace(payload.Type)
	if code == "" && errType == "" {
		return StructuredAPIError{}, false
	}
	return StructuredAPIError{
		Code:    code,
		Type:    errType,
		Message: strings.TrimSpace(payload.Message),
	}, true
}

func decodeStructuredErrorCode(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var text string
	if json.Unmarshal(trimmed, &text) == nil {
		return strings.TrimSpace(text)
	}
	if trimmed[0] == '-' || (trimmed[0] >= '0' && trimmed[0] <= '9') {
		var number json.Number
		if json.Unmarshal(trimmed, &number) == nil {
			return strings.TrimSpace(number.String())
		}
	}
	return ""
}

// ClassifyStructuredAPIError maps a structured provider API error's code or
// type to a public failure code and runtime failure diagnostics, preserving any
// valid HTTP error status code (400..599) on diagnostics.
func ClassifyStructuredAPIError(apiErr StructuredAPIError) (string, RuntimeFailureDiagnostics) {
	var statusCode *int
	if apiErr.StatusCode != nil && *apiErr.StatusCode >= 400 && *apiErr.StatusCode <= 599 {
		statusCode = intPointer(*apiErr.StatusCode)
	}
	if code, diag := classifyStructuredErrorToken(apiErr.Code); code != "" {
		diag.StatusCode = statusCode
		return code, diag
	}
	if code, diag := classifyStructuredErrorToken(apiErr.Type); code != "" {
		diag.StatusCode = statusCode
		return code, diag
	}
	return "", RuntimeFailureDiagnostics{StatusCode: statusCode}
}

func classifyStructuredErrorToken(token string) (string, RuntimeFailureDiagnostics) {
	switch token {
	case "exceed_context_size_error", "context_length_exceeded", "context_window_exceeded", "contextWindowExceeded", "prompt_too_long":
		return "context_too_long", RuntimeFailureDiagnostics{Code: "contextWindowExceeded"}
	case "invalid_api_key", "authentication_error", "authentication_failed", "unauthorized":
		return "authentication_required", RuntimeFailureDiagnostics{}
	case "rate_limit_exceeded", "rate_limit", "rate_limit_error", "too_many_requests":
		return "rate_limited", RuntimeFailureDiagnostics{}
	case "model_not_found":
		return "model_unavailable", RuntimeFailureDiagnostics{}
	case "server_error", "overloaded_error", "service_unavailable", "unavailable_error", "model_not_loaded":
		return "model_service_error", RuntimeFailureDiagnostics{}
	}
	return "", RuntimeFailureDiagnostics{}
}
