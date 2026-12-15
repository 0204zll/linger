package daemon

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestFinishOperationClassifiesByokAuthenticationFailures(t *testing.T) {
	statusCode := func(code int) *int { return &code }
	const raw401Detail = `401: {"type":"authentication_error","message":"missing or wrong API key"}`

	cases := []struct {
		name        string
		provider    string
		model       string
		defaultMod  string
		gatewayMode string
		version     string
		result      provider.Result
		wantCode    string
	}{
		{
			name:     "pi explicit byok structured 401 authentication_error",
			provider: "pi",
			model:    "localmodels-byok/deepseek/deepseek-v4.1-flash-1017",
			version:  "1.5.2",
			result: provider.Result{
				Status:       "failed",
				FailureCode:  "authentication_required",
				PublicDetail: raw401Detail,
				Diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: statusCode(401)},
			},
			wantCode: "byok_authentication_failed",
		},
		{
			name:     "pi explicit byok status-only 401",
			provider: "pi",
			model:    "localmodels-byok/gpt-5",
			version:  "1.5.2",
			result: provider.Result{
				Status:       "failed",
				PublicDetail: "401 status code (no body)",
				Diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: statusCode(401)},
			},
			wantCode: "byok_authentication_failed",
		},
		{
			name:     "pi explicit byok status-only 403",
			provider: "pi",
			model:    "localmodels-byok/gpt-5",
			version:  "1.5.2",
			result: provider.Result{
				Status:       "failed",
				PublicDetail: "403 Forbidden",
				Diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: statusCode(403)},
			},
			wantCode: "byok_authentication_failed",
		},
		{
			name:     "pi legacy byok sentinel",
			provider: "pi",
			model:    "localmodels/localmodels-byok",
			version:  "1.5.2",
			result: provider.Result{
				Status:       "failed",
				FailureCode:  "authentication_required",
				PublicDetail: raw401Detail,
				Diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: statusCode(401)},
			},
			wantCode: "byok_authentication_failed",
		},
		{
			name:        "pi default model while gateway mode is byok",
			provider:    "pi",
			model:       "pi-default",
			gatewayMode: "byok",
			version:     "1.5.2",
			result: provider.Result{
				Status:       "failed",
				FailureCode:  "authentication_required",
				PublicDetail: raw401Detail,
				Diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: statusCode(401)},
			},
			wantCode: "byok_authentication_failed",
		},
		{
			name:       "pi empty model with byok catalog default",
			provider:   "pi",
			model:      "",
			defaultMod: "localmodels-byok/vendor/model",
			version:    "1.5.2",
			result: provider.Result{
				Status:       "failed",
				FailureCode:  "authentication_required",
				PublicDetail: raw401Detail,
			},
			wantCode: "byok_authentication_failed",
		},
		{
			name:     "pi byok non-auth failure keeps its own code",
			provider: "pi",
			model:    "localmodels-byok/gpt-5",
			version:  "1.5.2",
			result: provider.Result{
				Status:       "failed",
				FailureCode:  "rate_limited",
				PublicDetail: "429 Too Many Requests",
				Diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: statusCode(429)},
			},
			wantCode: "rate_limited",
		},
		{
			name:        "pi explicit non-byok model keeps authentication_required even when gateway mode is byok",
			provider:    "pi",
			model:       "anthropic/claude-sonnet-4",
			gatewayMode: "byok",
			version:     "1.5.2",
			result: provider.Result{
				Status:       "failed",
				FailureCode:  "authentication_required",
				PublicDetail: "401 Unauthorized",
				Diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: statusCode(401)},
			},
			wantCode: "authentication_required",
		},
		{
			name:     "pi non-byok default model keeps authentication_required",
			provider: "pi",
			model:    "pi-default",
			version:  "1.5.2",
			result: provider.Result{
				Status:      "failed",
				FailureCode: "authentication_required",
			},
			wantCode: "authentication_required",
		},
		{
			name:     "codex subscription 401 keeps authentication_required",
			provider: "codex",
			model:    "gpt-5.4",
			version:  "0.170.0",
			result: provider.Result{
				Status:      "failed",
				Diagnostics: native.RuntimeFailureDiagnostics{Code: "httpConnectionFailed", StatusCode: statusCode(401)},
			},
			wantCode: "authentication_required",
		},
		{
			name:     "claude subscription authentication_required stays unchanged",
			provider: "claude",
			model:    "claude-sonnet-4-6",
			version:  "2.1.322",
			result: provider.Result{
				Status:      "failed",
				FailureCode: "authentication_required",
			},
			wantCode: "authentication_required",
		},
		{
			name:     "antigravity sign-in required stays authentication_required",
			provider: "antigravity",
			model:    "gemini-2.5-pro",
			version:  "1.5.16",
			result: provider.Result{
				Status:      "failed",
				FailureCode: "authentication_required",
			},
			wantCode: "authentication_required",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stream := &fakeStream{}
			opts := Options{
				ComputerID:        "computer-1",
				ControlPlane:      fakeControlPlane{stream: stream},
				IdentityStore:     fakeStore{},
				OperationResolver: fakeOperationResolver{},
			}
			if tc.gatewayMode != "" {
				opts.ModelSource = &fakeModelSourceManager{gatewayMode: tc.gatewayMode}
			}
			d, err := newTestDaemon(t, opts)
			if err != nil {
				t.Fatal(err)
			}
			d.operationStream = stream
			d.runtimeFailureDetail.Store(true)
			d.byokAuthenticationFailed.Store(true)

			start := daemonOperationStart("op-byok-auth", "agent-1")
			start.RuntimeType = tc.provider
			if _, err := d.ledger.Begin(t.Context(), operationIdentity(start)); err != nil {
				t.Fatal(err)
			}
			_, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)
			d.activeOperations[start.OperationID] = &activeOperation{identity: operationIdentity(start), cancel: cancel}

			d.finishOperation(t.Context(), start, provider.OperationSpec{
				OperationKind: "run.start",
				Provider:      tc.provider,
				Model:         tc.model,
				DefaultModel:  tc.defaultMod,
				CodexVersion:  tc.version,
			}, tc.result)

			events := stream.snapshotEvents()
			if len(events) != 1 || events[0].Type != protocol.EventOperationFailed {
				t.Fatalf("events = %+v, want 1 operation.failed", events)
			}
			var payload struct {
				Failure provider.RuntimeExecutionFailure `json:"failure"`
			}
			if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
				t.Fatal(err)
			}
			if payload.Failure.Code != tc.wantCode || payload.Failure.RuntimeType != tc.provider || payload.Failure.RuntimeVersion != tc.version {
				t.Fatalf("failure = %+v, want code=%q runtime=%q version=%q", payload.Failure, tc.wantCode, tc.provider, tc.version)
			}
			if tc.result.PublicDetail != "" && payload.Failure.Detail != tc.result.PublicDetail {
				t.Fatalf("detail = %q, want %q", payload.Failure.Detail, tc.result.PublicDetail)
			}
		})
	}
}

func TestFinishOperationDowngradesByokAuthFailureOnDeliveryAndReplay(t *testing.T) {
	const raw401Detail = `401: {"type":"authentication_error","message":"missing or wrong API key"}`
	olderStream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: olderStream},
		IdentityStore:     fakeStore{},
		OperationResolver: fakeOperationResolver{},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.operationStream = olderStream
	d.runtimeFailureDetail.Store(true)
	d.byokAuthenticationFailed.Store(false)

	start := daemonOperationStart("op-byok-downgrade", "agent-1")
	start.RuntimeType = "pi"
	if _, err := d.ledger.Begin(t.Context(), operationIdentity(start)); err != nil {
		t.Fatal(err)
	}
	_, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)
	d.activeOperations[start.OperationID] = &activeOperation{identity: operationIdentity(start), cancel: cancel}

	d.finishOperation(t.Context(), start, provider.OperationSpec{
		OperationKind: "run.start",
		Provider:      "pi",
		Model:         "localmodels-byok/deepseek/deepseek-v4.1-flash-1017",
		CodexVersion:  "1.5.2",
	}, provider.Result{
		Status:       "failed",
		FailureCode:  "authentication_required",
		PublicDetail: raw401Detail,
	})

	decodeFailure := func(events []protocol.Event) provider.RuntimeExecutionFailure {
		t.Helper()
		if len(events) != 1 || events[0].Type != protocol.EventOperationFailed {
			t.Fatalf("events = %+v, want 1 operation.failed", events)
		}
		var payload struct {
			Failure provider.RuntimeExecutionFailure `json:"failure"`
		}
		if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
			t.Fatal(err)
		}
		return payload.Failure
	}

	// Live delivery to an older Agent Service downgrades to authentication_required
	// while preserving runtime metadata and detail.
	live := decodeFailure(olderStream.snapshotEvents())
	if live.Code != "authentication_required" || live.RuntimeVersion != "1.5.2" || live.Detail != raw401Detail {
		t.Fatalf("live downgraded failure = %+v", live)
	}

	// Replaying the retained ledger entry to a newer Agent Service delivers the
	// canonical byok_authentication_failed code.
	newerStream := &fakeStream{}
	d.byokAuthenticationFailed.Store(true)
	if err := d.replayRetainedEvents(context.Background(), newerStream, []string{start.OperationID}); err != nil {
		t.Fatal(err)
	}
	replayedNewer := decodeFailure(newerStream.snapshotEvents())
	if replayedNewer.Code != "byok_authentication_failed" || replayedNewer.RuntimeVersion != "1.5.2" || replayedNewer.Detail != raw401Detail {
		t.Fatalf("replayed newer failure = %+v", replayedNewer)
	}

	// Replaying to an older Agent Service again still downgrades safely.
	olderReplayStream := &fakeStream{}
	d.byokAuthenticationFailed.Store(false)
	if err := d.replayRetainedEvents(context.Background(), olderReplayStream, []string{start.OperationID}); err != nil {
		t.Fatal(err)
	}
	replayedOlder := decodeFailure(olderReplayStream.snapshotEvents())
	if replayedOlder.Code != "authentication_required" || replayedOlder.Detail != raw401Detail {
		t.Fatalf("replayed older failure = %+v", replayedOlder)
	}
}
