package native

import (
	"encoding/json"
	"testing"
)

func TestParseStructuredAPIErrorVariants(t *testing.T) {
	statusEqual := func(a, b *int) bool {
		if a == nil || b == nil {
			return a == b
		}
		return *a == *b
	}
	tests := []struct {
		name string
		raw  string
		want StructuredAPIError
		ok   bool
	}{
		{
			name: "llama top-level string code",
			raw:  `400 {"type":"exceed_context_size_error","code":"400","message":"request (20000 tokens) exceeds the available context size (16384 tokens)"}`,
			want: StructuredAPIError{
				Code:       "400",
				Type:       "exceed_context_size_error",
				Message:    "request (20000 tokens) exceeds the available context size (16384 tokens)",
				StatusCode: intPointer(400),
			},
			ok: true,
		},
		{
			name: "llama top-level numeric code",
			raw:  `POST http://127.0.0.1:8080/v1/chat/completions: 400 {"type":"exceed_context_size_error","code":400,"message":"too many tokens"}`,
			want: StructuredAPIError{
				Code:    "400",
				Type:    "exceed_context_size_error",
				Message: "too many tokens",
			},
			ok: true,
		},
		{
			name: "llama top-level type only",
			raw:  `{"type":"exceed_context_size_error"}`,
			want: StructuredAPIError{
				Type: "exceed_context_size_error",
			},
			ok: true,
		},
		{
			name: "openai nested error object",
			raw:  `{"error":{"code":"context_length_exceeded","type":"invalid_request_error","message":"maximum context length exceeded"}}`,
			want: StructuredAPIError{
				Code:    "context_length_exceeded",
				Type:    "invalid_request_error",
				Message: "maximum context length exceeded",
			},
			ok: true,
		},
		{
			name: "nested numeric code",
			raw:  `{"error":{"code":429,"type":"rate_limit_exceeded","message":"slow down"}}`,
			want: StructuredAPIError{
				Code:    "429",
				Type:    "rate_limit_exceeded",
				Message: "slow down",
			},
			ok: true,
		},
		{
			name: "outer wrapper keeps nested error",
			raw:  `{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"unsupported model","code":"model_not_found"}}`,
			want: StructuredAPIError{
				Code:    "model_not_found",
				Type:    "invalid_request_error",
				Message: "unsupported model",
			},
			ok: true,
		},
		{
			name: "ignores non-string non-number code",
			raw:  `{"code":true,"message":"plain"}`,
			ok:   false,
		},
		{
			name: "ignores message-only json",
			raw:  `{"error":{"message":"something failed"}}`,
			ok:   false,
		},
		{
			name: "plain text",
			raw:  "Request was aborted",
			ok:   false,
		},
		{
			name: "prose with leading number does not parse as HTTP status",
			raw:  "500 tokens exceeded",
			ok:   false,
		},
		{
			name: "bodyless 429 status code",
			raw:  "429 status code (no body)",
			want: StructuredAPIError{StatusCode: intPointer(429)},
			ok:   true,
		},
		{
			name: "429 insufficient_quota json",
			raw:  `429: {"type":"insufficient_quota","message":"quota exceeded"}`,
			want: StructuredAPIError{
				Type:       "insufficient_quota",
				Message:    "quota exceeded",
				StatusCode: intPointer(429),
			},
			ok: true,
		},
		{
			name: "provider wrapper 429 without body",
			raw:  "OpenAI API error (429): 429 status code (no body)",
			want: StructuredAPIError{StatusCode: intPointer(429)},
			ok:   true,
		},
		{
			name: "503 prefix without json",
			raw:  "503: service unavailable",
			want: StructuredAPIError{StatusCode: intPointer(503)},
			ok:   true,
		},
		{
			name: "503 prefix with message-only json",
			raw:  `503 {"error":{"message":"upstream busy"}}`,
			want: StructuredAPIError{StatusCode: intPointer(503)},
			ok:   true,
		},
		{
			name: "bodyless 400 status code",
			raw:  "400 status code (no body)",
			want: StructuredAPIError{StatusCode: intPointer(400)},
			ok:   true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := ParseStructuredAPIError(tc.raw)
			if ok != tc.ok || got.Code != tc.want.Code || got.Type != tc.want.Type ||
				got.Message != tc.want.Message || !statusEqual(got.StatusCode, tc.want.StatusCode) {
				t.Fatalf("ParseStructuredAPIError(%q) = (%+v, %v), want (%+v, %v)", tc.raw, got, ok, tc.want, tc.ok)
			}
		})
	}
}

func TestClassifyStructuredAPIErrorMappings(t *testing.T) {
	tests := []struct {
		name     string
		apiErr   StructuredAPIError
		wantCode string
		wantDiag string
	}{
		{"exceed_context_size_error", StructuredAPIError{Code: "400", Type: "exceed_context_size_error"}, "context_too_long", "contextWindowExceeded"},
		{"context_length_exceeded", StructuredAPIError{Code: "context_length_exceeded"}, "context_too_long", "contextWindowExceeded"},
		{"context_window_exceeded", StructuredAPIError{Code: "context_window_exceeded"}, "context_too_long", "contextWindowExceeded"},
		{"contextWindowExceeded", StructuredAPIError{Type: "contextWindowExceeded"}, "context_too_long", "contextWindowExceeded"},
		{"prompt_too_long", StructuredAPIError{Code: "prompt_too_long"}, "context_too_long", "contextWindowExceeded"},
		{"invalid_api_key", StructuredAPIError{Code: "invalid_api_key"}, "authentication_required", ""},
		{"authentication_error", StructuredAPIError{Type: "authentication_error"}, "authentication_required", ""},
		{"authentication_failed", StructuredAPIError{Code: "authentication_failed"}, "authentication_required", ""},
		{"unauthorized", StructuredAPIError{Type: "unauthorized"}, "authentication_required", ""},
		{"UNAUTHENTICATED", StructuredAPIError{Type: "UNAUTHENTICATED"}, "authentication_required", ""},
		{"PERMISSION_DENIED", StructuredAPIError{Code: "PERMISSION_DENIED"}, "authentication_required", ""},
		{"rate_limit_exceeded", StructuredAPIError{Code: "rate_limit_exceeded"}, "rate_limited", ""},
		{"rate_limit", StructuredAPIError{Code: "rate_limit"}, "rate_limited", ""},
		{"rate_limit_error", StructuredAPIError{Type: "rate_limit_error"}, "rate_limited", ""},
		{"too_many_requests", StructuredAPIError{Type: "too_many_requests"}, "rate_limited", ""},
		{"RESOURCE_EXHAUSTED", StructuredAPIError{Type: "RESOURCE_EXHAUSTED"}, "rate_limited", ""},
		{"model_not_found", StructuredAPIError{Code: "model_not_found"}, "model_unavailable", ""},
		{"server_error", StructuredAPIError{Code: "server_error"}, "model_service_error", ""},
		{"overloaded_error", StructuredAPIError{Type: "overloaded_error"}, "model_service_error", ""},
		{"service_unavailable", StructuredAPIError{Code: "service_unavailable"}, "model_service_error", ""},
		{"unavailable_error", StructuredAPIError{Type: "unavailable_error"}, "model_service_error", ""},
		{"model_not_loaded", StructuredAPIError{Code: "model_not_loaded"}, "model_service_error", ""},
		{"UNAVAILABLE", StructuredAPIError{Type: "UNAVAILABLE"}, "model_service_error", ""},
		{"INTERNAL", StructuredAPIError{Code: "INTERNAL"}, "model_service_error", ""},
		{"provider_transport_failure", StructuredAPIError{Code: "provider_transport_failure"}, "network_error", "provider_transport_failure"},
		{"ECONNRESET", StructuredAPIError{Code: "ECONNRESET"}, "network_error", "ECONNRESET"},
		{"ECONNREFUSED", StructuredAPIError{Code: "ECONNREFUSED"}, "network_error", "ECONNREFUSED"},
		{"ETIMEDOUT", StructuredAPIError{Code: "ETIMEDOUT"}, "network_error", "ETIMEDOUT"},
		{"ENOTFOUND", StructuredAPIError{Code: "ENOTFOUND"}, "network_error", "ENOTFOUND"},
		{"EAI_AGAIN", StructuredAPIError{Code: "EAI_AGAIN"}, "network_error", "EAI_AGAIN"},
		{"EPIPE", StructuredAPIError{Code: "EPIPE"}, "network_error", "EPIPE"},
		{"EHOSTUNREACH", StructuredAPIError{Code: "EHOSTUNREACH"}, "network_error", "EHOSTUNREACH"},
		{"ENETUNREACH", StructuredAPIError{Code: "ENETUNREACH"}, "network_error", "ENETUNREACH"},
		{"UND_ERR_CONNECT_TIMEOUT", StructuredAPIError{Code: "UND_ERR_CONNECT_TIMEOUT"}, "network_error", "UND_ERR_CONNECT_TIMEOUT"},
		{"UND_ERR_SOCKET", StructuredAPIError{Code: "UND_ERR_SOCKET"}, "network_error", "UND_ERR_SOCKET"},
		{"UND_ERR_HEADERS_TIMEOUT", StructuredAPIError{Code: "UND_ERR_HEADERS_TIMEOUT"}, "network_error", "UND_ERR_HEADERS_TIMEOUT"},
		{"UND_ERR_BODY_TIMEOUT", StructuredAPIError{Code: "UND_ERR_BODY_TIMEOUT"}, "network_error", "UND_ERR_BODY_TIMEOUT"},
		{"transport_token_in_type", StructuredAPIError{Type: "ECONNRESET"}, "network_error", "ECONNRESET"},
		{"unclassified generic error", StructuredAPIError{Type: "invalid_request_error"}, "", ""},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			code, diag := ClassifyStructuredAPIError(tc.apiErr)
			if code != tc.wantCode || diag.Code != tc.wantDiag {
				t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want (%q, %q)", tc.apiErr, code, diag, tc.wantCode, tc.wantDiag)
			}
		})
	}

	t.Run("anthropic_nested_http_429_envelope", func(t *testing.T) {
		raw := `{"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}`
		apiErr, ok := ParseStructuredAPIError(raw)
		if !ok {
			t.Fatalf("ParseStructuredAPIError(%q) failed", raw)
		}
		code, diag := ClassifyStructuredAPIError(apiErr)
		if code != "rate_limited" || !diag.empty() {
			t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want rate_limited", apiErr, code, diag)
		}
	})

	t.Run("http_status_without_error_token_preserves_status", func(t *testing.T) {
		for _, tc := range []struct {
			raw        string
			wantStatus int
		}{
			{"401 status code (no body)", 401},
			{"403: forbidden", 403},
			{"429 status code (no body)", 429},
			{`429: {"type":"insufficient_quota","message":"quota exceeded"}`, 429},
			{"OpenAI API error (429): 429 status code (no body)", 429},
			{"503: service unavailable", 503},
			{`503 {"error":{"message":"upstream busy"}}`, 503},
			{"400 status code (no body)", 400},
		} {
			t.Run(tc.raw, func(t *testing.T) {
				apiErr, ok := ParseStructuredAPIError(tc.raw)
				if !ok {
					t.Fatalf("ParseStructuredAPIError(%q) = false", tc.raw)
				}
				code, diag := ClassifyStructuredAPIError(apiErr)
				if code != "" || diag.StatusCode == nil || *diag.StatusCode != tc.wantStatus {
					t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want code=%q status=%d", apiErr, code, diag, "", tc.wantStatus)
				}
			})
		}
	})

	t.Run("transport_token_with_http_status_does_not_classify_as_network_error", func(t *testing.T) {
		code, diag := ClassifyStructuredAPIError(StructuredAPIError{
			Code:       "ECONNRESET",
			StatusCode: intPointer(502),
		})
		if code != "" || diag.Code != "" || diag.StatusCode == nil || *diag.StatusCode != 502 {
			t.Fatalf("ClassifyStructuredAPIError = (%q, %+v), want empty code with status 502", code, diag)
		}
	})

	t.Run("http_413_preserved_on_outer_and_multi_field_error_payloads", func(t *testing.T) {
		for _, raw := range []string{
			`{"status":413,"error":{"type":"invalid_request_error","message":"Payload too large"}}`,
			`{"status":500,"statusCode":413,"error":{"type":"invalid_request_error","message":"Payload too large"}}`,
			`{"error":{"status":500,"statusCode":413,"type":"invalid_request_error","message":"Payload too large"}}`,
			`{"status":500,"statusCode":413}`,
			`{"status":500,"statusCode":413,"type":"invalid_request_error"}`,
			`500: {"status":413}`,
			`500: {"status":413,"error":{"type":"invalid_request_error","message":"Payload too large"}}`,
			`500: {"error":{"status":413,"type":"invalid_request_error","message":"Payload too large"}}`,
			`413: {"error":{"status":500,"message":"Payload too large"}}`,
		} {
			apiErr, ok := ParseStructuredAPIError(raw)
			if !ok {
				t.Fatalf("ParseStructuredAPIError(%q) = false", raw)
			}
			code, diag := ClassifyStructuredAPIError(apiErr)
			if code != "context_too_long" || diag.StatusCode == nil || *diag.StatusCode != 413 {
				t.Fatalf("ClassifyStructuredAPIError(%q -> %+v) = (%q, %+v), want context_too_long with status 413", raw, apiErr, code, diag)
			}
		}
		decoded, ok := decodeAPIErrorData(json.RawMessage(`{"status":413,"error":{"status":500,"type":"invalid_request_error","message":"Payload too large"}}`))
		if !ok || decoded.StatusCode == nil || *decoded.StatusCode != 413 {
			t.Fatalf("decodeAPIErrorData mixed 413/500 = (%+v, %v), want status 413", decoded, ok)
		}
	})
}

func TestDecodeAPIErrorData(t *testing.T) {
	statusEqual := func(a, b *int) bool {
		if a == nil || b == nil {
			return a == b
		}
		return *a == *b
	}
	tests := []struct {
		name            string
		raw             string
		want            StructuredAPIError
		ok              bool
		wantFailureCode string
		wantDiagCode    string
	}{
		{
			name: "google_canonical_nested_429_resource_exhausted",
			raw:  `{"error":{"code":429,"message":"quota exceeded","status":"RESOURCE_EXHAUSTED"}}`,
			want: StructuredAPIError{
				Code:       "429",
				Type:       "RESOURCE_EXHAUSTED",
				Message:    "quota exceeded",
				StatusCode: intPointer(429),
			},
			ok:              true,
			wantFailureCode: "rate_limited",
		},
		{
			name: "google_canonical_grpc_code_8_omits_http_status",
			raw:  `{"error":{"code":8,"status":"RESOURCE_EXHAUSTED"}}`,
			want: StructuredAPIError{
				Code: "8",
				Type: "RESOURCE_EXHAUSTED",
			},
			ok:              true,
			wantFailureCode: "rate_limited",
		},
		{
			name: "google_canonical_top_level_503",
			raw:  `{"code":503,"status":"UNAVAILABLE"}`,
			want: StructuredAPIError{
				Code:       "503",
				Type:       "UNAVAILABLE",
				StatusCode: intPointer(503),
			},
			ok:              true,
			wantFailureCode: "model_service_error",
		},
		{
			name: "nested_rate_limit_exceeded",
			raw:  `{"error":{"code":"rate_limit_exceeded"}}`,
			want: StructuredAPIError{
				Code: "rate_limit_exceeded",
			},
			ok:              true,
			wantFailureCode: "rate_limited",
		},
		{
			name: "nested_snake_http_status_and_error_code",
			raw:  `{"error":{"http_status_code":503,"error_code":"UNAVAILABLE"}}`,
			want: StructuredAPIError{
				Code:       "UNAVAILABLE",
				StatusCode: intPointer(503),
			},
			ok:              true,
			wantFailureCode: "model_service_error",
		},
		{
			name: "nested_prefers_nested_fields_over_top_level",
			raw:  `{"statusCode":403,"code":"top_code","error":{"status":500,"reason":"PERMISSION_DENIED"}}`,
			want: StructuredAPIError{
				Code:       "PERMISSION_DENIED",
				StatusCode: intPointer(500),
			},
			ok:              true,
			wantFailureCode: "authentication_required",
		},
		{
			name: "nested_fills_missing_status_from_top_level",
			raw:  `{"statusCode":403,"error":{"reason":"PERMISSION_DENIED"}}`,
			want: StructuredAPIError{
				Code:       "PERMISSION_DENIED",
				StatusCode: intPointer(403),
			},
			ok:              true,
			wantFailureCode: "authentication_required",
		},
		{
			name: "status_only_object_succeeds",
			raw:  `{"httpStatusCode":429,"message":"slow down"}`,
			want: StructuredAPIError{
				StatusCode: intPointer(429),
				Message:    "",
			},
			ok: true,
		},
		{
			name: "message_only_object_returns_false",
			raw:  `{"message":"HTTP 429 RESOURCE_EXHAUSTED"}`,
			ok:   false,
		},
		{
			name: "non_object_returns_false",
			raw:  `"429 RESOURCE_EXHAUSTED"`,
			ok:   false,
		},
		{
			name: "prose_string_status_and_bad_code_classify_empty",
			raw:  `{"message":"HTTP 503 UNAVAILABLE","status":"429","code":"bad code"}`,
			want: StructuredAPIError{
				Code:    "bad code",
				Type:    "429",
				Message: "HTTP 503 UNAVAILABLE",
			},
			ok: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := decodeAPIErrorData(json.RawMessage(tc.raw))
			if ok != tc.ok {
				t.Fatalf("decodeAPIErrorData(%s) ok=%v, want %v (got=%+v)", tc.raw, ok, tc.ok, got)
			}
			if !ok {
				return
			}
			if got.Code != tc.want.Code || got.Type != tc.want.Type || !statusEqual(got.StatusCode, tc.want.StatusCode) {
				t.Fatalf("decodeAPIErrorData(%s) = %+v, want %+v", tc.raw, got, tc.want)
			}
			failureCode, diag := ClassifyStructuredAPIError(got)
			if failureCode != tc.wantFailureCode || diag.Code != tc.wantDiagCode || !statusEqual(diag.StatusCode, tc.want.StatusCode) {
				t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want (%q, code=%q status=%v)", got, failureCode, diag, tc.wantFailureCode, tc.wantDiagCode, tc.want.StatusCode)
			}
		})
	}
}
