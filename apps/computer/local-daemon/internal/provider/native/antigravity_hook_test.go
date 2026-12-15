package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityHookEndpointWritesHooksConfigAndRoutesBySession(t *testing.T) {
	if AntigravityHookTimeout != 15*time.Second {
		t.Fatalf("AntigravityHookTimeout = %v, want 15s", AntigravityHookTimeout)
	}
	ep, err := newAntigravityHookEndpoint("/opt/linger/daemon's-bin", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })

	hooksPath := filepath.Join(ep.Dir(), ".agents", "hooks.json")
	raw, err := os.ReadFile(hooksPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]map[string][]map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("hooks.json is invalid JSON: %v", err)
	}
	entry := doc["linger-steer"]
	if len(entry["PreInvocation"]) != 1 || len(entry["Stop"]) != 1 {
		t.Fatalf("unexpected hooks.json structure: %s", raw)
	}
	for _, hook := range entry["PreToolUse"] {
		nested, _ := hook["hooks"].([]any)
		if len(nested) != 1 {
			t.Fatalf("unexpected PreToolUse hooks: %v", hook)
		}
		cmd, _ := nested[0].(map[string]any)["command"].(string)
		if !strings.Contains(cmd, ep.URL()+"?event=PreToolUse") {
			t.Fatalf("PreToolUse hook command=%q missing ?event=PreToolUse", cmd)
		}
	}
	cmd, _ := entry["PreInvocation"][0]["command"].(string)
	if !strings.Contains(cmd, "antigravity-hook") || !strings.Contains(cmd, ep.URL()) || strings.Contains(cmd, "?event=PreToolUse") {
		t.Fatalf("hook command=%q unexpected for PreInvocation URL %q", cmd, ep.URL())
	}

	// Unregistered sessions fail open with {} for PreInvocation and {"decision":"allow"} for PreToolUse.
	var out, errBuf bytes.Buffer
	code := AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreInvocation","conversationId":"unknown","invocationNum":1}`), &out, &errBuf, ep.URL())
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("unregistered PreInvocation code=%d out=%q", code, out.String())
	}
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"unknown","toolCall":{"name":"run_command"}}`), &out, &errBuf, ep.URL())
	if code != 0 || strings.TrimSpace(out.String()) != `{"decision":"allow"}` {
		t.Fatalf("unregistered PreToolUse code=%d out=%q", code, out.String())
	}
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse"}`), &out, &errBuf, ep.URL())
	if code != 0 || strings.TrimSpace(out.String()) != `{"decision":"allow"}` {
		t.Fatalf("missing conversationId PreToolUse code=%d out=%q", code, out.String())
	}

	// Registered session receives the event and returns injectSteps; empty PreToolUse decision defaults to allow.
	var seenReq AntigravityHookRequest
	unreg := ep.Register("sess-1", func(_ context.Context, req AntigravityHookRequest) AntigravityHookResponse {
		seenReq = req
		if req.HookEventName == "PreInvocation" {
			return AntigravityHookResponse{
				InjectSteps: []AntigravityInjectStep{{UserMessage: "change direction"}},
			}
		}
		return AntigravityHookResponse{}
	})
	defer unreg()

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreInvocation","conversationId":"sess-1","invocationNum":2}`), &out, &errBuf, ep.URL())
	if code != 0 {
		t.Fatalf("registered hook exit code=%d", code)
	}
	if seenReq.ConversationID != "sess-1" || seenReq.InvocationNum != 2 || seenReq.HookEventName != "PreInvocation" {
		t.Fatalf("seenReq=%+v", seenReq)
	}
	var resp AntigravityHookResponse
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response %q: %v", out.String(), err)
	}
	if len(resp.InjectSteps) != 1 || resp.InjectSteps[0].UserMessage != "change direction" {
		t.Fatalf("resp=%+v", resp)
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1","toolCall":{"name":"run_command"}}`), &out, &errBuf, ep.URL())
	if code != 0 || strings.TrimSpace(out.String()) != `{"decision":"allow"}` {
		t.Fatalf("empty PreToolUse response should default to allow: code=%d out=%q", code, out.String())
	}

	// After unregistering, the session fails open again.
	unreg()
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"Stop","conversationId":"sess-1","fullyIdle":false}`), &out, &errBuf, ep.URL())
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("after unregister code=%d out=%q", code, out.String())
	}
}

func TestAntigravityRunHookFailsOpenAndSupportsDenyTools(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	url := ep.URL()
	_ = ep.Close()

	var out, errBuf bytes.Buffer
	code := AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreInvocation","conversationId":"sess-1"}`), &out, &errBuf, url)
	if code != 0 || out.String() != "{}\n" {
		t.Fatalf("unreachable PreInvocation hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1"}`), &out, &errBuf, url)
	if code != 0 || out.String() != "{\"decision\":\"allow\"}\n" {
		t.Fatalf("unreachable PreToolUse hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse"}`), &out, &errBuf, "https://example.com/not-loopback")
	if code != 0 || out.String() != "{\"decision\":\"allow\"}\n" {
		t.Fatalf("non-loopback PreToolUse hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{}`), &out, &errBuf, "http://127.0.0.1:1/bad")
	if code != 0 || out.String() != "{}\n" {
		t.Fatalf("closed port hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{}`), &out, &errBuf, "https://example.com/not-loopback")
	if code != 0 || out.String() != "{}\n" {
		t.Fatalf("non-loopback hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","toolCall":{"name":"run_command"}}`), &out, &errBuf, antigravityHookDenyToolsArg)
	var denyResp AntigravityHookResponse
	if code != 0 || json.Unmarshal(out.Bytes(), &denyResp) != nil || denyResp.Decision != "deny" || denyResp.Reason == "" {
		t.Fatalf("deny-tools hook code=%d out=%q", code, out.String())
	}

	// --deny-tools-allow-finish allows only the structured-output `finish` tool
	// and fails closed on every other tool or malformed input.
	for _, tc := range []struct {
		name         string
		stdin        string
		wantDecision string
	}{
		{name: "allow_finish", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":"finish"}}`, wantDecision: "allow"},
		{name: "allow_finish_case", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":" FINISH "}}`, wantDecision: "allow"},
		{name: "deny_run_command", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":"run_command"}}`, wantDecision: "deny"},
		{name: "deny_read_file", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":"read_file"}}`, wantDecision: "deny"},
		{name: "deny_missing_tool", stdin: `{"hookEventName":"PreToolUse"}`, wantDecision: "deny"},
		{name: "deny_invalid_json", stdin: `{not-json`, wantDecision: "deny"},
		{name: "deny_oversized", stdin: strings.Repeat("x", maxAntigravityHookBytes+16), wantDecision: "deny"},
	} {
		t.Run("deny_tools_allow_finish_"+tc.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			gotCode := AntigravityRunHook(strings.NewReader(tc.stdin), &stdout, &stderr, antigravityHookDenyToolsAllowFinishArg)
			var resp AntigravityHookResponse
			if gotCode != 0 || json.Unmarshal(stdout.Bytes(), &resp) != nil || resp.Decision != tc.wantDecision {
				t.Fatalf("code=%d out=%q, want decision=%q", gotCode, stdout.String(), tc.wantDecision)
			}
		})
	}

	// PreToolUse URL fails open with {"decision":"allow"} even when stdin exceeds 1 MiB or is invalid JSON.
	liveEP, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = liveEP.Close() })
	preToolUseURL := liveEP.URL() + "?event=PreToolUse"
	oversized := strings.Repeat("x", maxAntigravityHookBytes+16)

	for name, body := range map[string]string{
		"oversized":    oversized,
		"invalid_json": "{not-json",
	} {
		t.Run("run_hook_pretooluse_"+name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			code := AntigravityRunHook(strings.NewReader(body), &stdout, &stderr, preToolUseURL)
			if code != 0 || stdout.String() != "{\"decision\":\"allow\"}\n" {
				t.Fatalf("PreToolUse %s code=%d out=%q, want allow", name, code, stdout.String())
			}
		})
		t.Run("endpoint_serve_pretooluse_"+name, func(t *testing.T) {
			resp, postErr := http.Post(preToolUseURL, "application/json", strings.NewReader(body))
			if postErr != nil {
				t.Fatal(postErr)
			}
			defer resp.Body.Close()
			respBody, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != http.StatusOK || strings.TrimSpace(string(respBody)) != `{"decision":"allow"}` {
				t.Fatalf("serve PreToolUse %s status=%d body=%q, want allow", name, resp.StatusCode, string(respBody))
			}
		})
	}
}

func TestAntigravitySharedHookEndpointCloseCleansTempDir(t *testing.T) {
	t.Cleanup(func() { _ = CloseAntigravitySharedHookEndpoint() })

	ep1, err := AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatal(err)
	}
	dir1 := ep1.Dir()
	if _, err := os.Stat(filepath.Join(dir1, ".agents", "hooks.json")); err != nil {
		t.Fatalf("expected hooks.json in %q: %v", dir1, err)
	}
	if err := CloseAntigravitySharedHookEndpoint(); err != nil {
		t.Fatalf("CloseAntigravitySharedHookEndpoint error: %v", err)
	}
	if _, err := os.Stat(dir1); !os.IsNotExist(err) {
		t.Fatalf("expected temp dir %q removed after close, stat err=%v", dir1, err)
	}
	if err := CloseAntigravitySharedHookEndpoint(); err != nil {
		t.Fatalf("idempotent close error: %v", err)
	}

	ep2, err := AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatalf("re-init error: %v", err)
	}
	if ep2.Dir() == dir1 {
		t.Fatalf("expected fresh temp dir after close, got %q again", dir1)
	}
}

func TestAntigravityHookEndpointCanonicalizesDir(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })

	resolved, err := filepath.EvalSymlinks(ep.Dir())
	if err != nil {
		t.Fatalf("EvalSymlinks(%q): %v", ep.Dir(), err)
	}
	if ep.Dir() != resolved {
		t.Fatalf("ep.Dir()=%q, want canonical symlink-resolved path %q", ep.Dir(), resolved)
	}
}

func TestAntigravityHookCommandForOS(t *testing.T) {
	const endpointURL = "http://127.0.0.1:54321/antigravity-hook/0123456789abcdef"

	winStandard := antigravityHookCommandForOS("windows", `C:\Program Files\Linger\linger-computer-daemon.exe`, endpointURL)
	wantWinStandard := `"C:\Program Files\Linger\linger-computer-daemon.exe" antigravity-hook ` + endpointURL
	if winStandard != wantWinStandard {
		t.Fatalf("windows standard command=%q, want %q", winStandard, wantWinStandard)
	}
	if strings.HasPrefix(winStandard, `"`) && strings.HasSuffix(winStandard, `"`) && strings.Count(winStandard, `"`) > 2 {
		t.Fatalf("windows standard command would have quotes stripped by cmd /c: %q", winStandard)
	}

	for _, specialExe := range []string{
		`C:\Program Files (x86)\Linger\linger-computer-daemon.exe`,
		`C:\Users\A&B\linger-computer-daemon.exe`,
	} {
		got := antigravityHookCommandForOS("windows", specialExe, endpointURL)
		want := `""` + specialExe + `" antigravity-hook "` + endpointURL + `""`
		if got != want {
			t.Fatalf("windows special exe (%q) command=%q, want %q", specialExe, got, want)
		}
	}

	posix := antigravityHookCommandForOS("darwin", "/opt/linger/daemon's-bin", endpointURL)
	wantPosix := `'/opt/linger/daemon'\''s-bin' antigravity-hook '` + endpointURL + `'`
	if posix != wantPosix {
		t.Fatalf("posix command=%q, want %q", posix, wantPosix)
	}
}

func TestAntigravityHookEndpointUsesOperationTempBaseAndCleansUp(t *testing.T) {
	opTempBase := filepath.Join(t.TempDir(), "daemon-state", "operation-tmp")
	ep, err := newAntigravityHookEndpoint("/bin/daemon", opTempBase)
	if err != nil {
		t.Fatal(err)
	}
	expectedBase := opTempBase
	if resolved, err := filepath.EvalSymlinks(opTempBase); err == nil && resolved != "" {
		expectedBase = resolved
	}
	hookDir := ep.Dir()
	opTempDir := filepath.Dir(hookDir)
	if !strings.HasPrefix(opTempDir, expectedBase+string(os.PathSeparator)) {
		_ = ep.Close()
		t.Fatalf("hook endpoint dir %q is not under operation-tmp base %q", hookDir, expectedBase)
	}
	if err := privatefs.CheckPath(hookDir, "directory", true); err != nil {
		_ = ep.Close()
		t.Fatalf("hookDir not private: %v", err)
	}
	if err := privatefs.CheckPath(filepath.Join(hookDir, ".agents", "hooks.json"), "file", true); err != nil {
		_ = ep.Close()
		t.Fatalf("hooks.json not private: %v", err)
	}
	if removed, _, err := localworkspace.PruneOperationTemps(opTempBase, nil); err != nil || removed != 0 {
		_ = ep.Close()
		t.Fatalf("prune removed active hook endpoint dir: removed=%d err=%v", removed, err)
	}
	if err := ep.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := os.Stat(opTempDir); !os.IsNotExist(err) {
		t.Fatalf("hook operation temp dir survived Close: %v", err)
	}

	// Shared singleton respects ConfigureAntigravityHookTempBase.
	t.Cleanup(func() {
		_ = CloseAntigravitySharedHookEndpoint()
		ConfigureAntigravityHookTempBase("")
	})
	_ = CloseAntigravitySharedHookEndpoint()
	ConfigureAntigravityHookTempBase(opTempBase)
	shared, err := AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatalf("AntigravitySharedHookEndpoint: %v", err)
	}
	sharedOpDir := filepath.Dir(shared.Dir())
	if !strings.HasPrefix(sharedOpDir, expectedBase+string(os.PathSeparator)) {
		t.Fatalf("shared hook dir %q is not under configured base %q", shared.Dir(), expectedBase)
	}
	if err := CloseAntigravitySharedHookEndpoint(); err != nil {
		t.Fatalf("CloseAntigravitySharedHookEndpoint: %v", err)
	}
	if _, err := os.Stat(sharedOpDir); !os.IsNotExist(err) {
		t.Fatalf("shared hook dir survived close: %v", err)
	}
}

func TestAntigravityHookEndpointCloseJoinsRemoveRootError(t *testing.T) {
	sentinel := os.ErrPermission
	ep := &AntigravityHookEndpoint{
		dir:        t.TempDir(),
		removeRoot: func() error { return sentinel },
	}
	if err := ep.Close(); !errors.Is(err, sentinel) {
		t.Fatalf("Close() = %v, want joined %v", err, sentinel)
	}
}

func TestAntigravityPreToolUseMatchers(t *testing.T) {
	for _, goos := range []string{"windows", "darwin", "linux"} {
		doc := antigravityHooksDocument(goos, "daemon", "http://127.0.0.1:12345/hook")
		group := doc["linger-steer"].(map[string]any)
		if group["PreInvocation"] == nil || group["Stop"] == nil {
			t.Fatalf("%s missing session hooks", goos)
		}
		entries, _ := group["PreToolUse"].([]any)
		var got []string
		for _, entry := range entries {
			got = append(got, entry.(map[string]any)["matcher"].(string))
		}
		want := []string{"write_file", "write_to_file"}
		if goos != "windows" {
			want = append(want, "run_command")
		}
		if !slices.Equal(got, want) {
			t.Errorf("%s matchers = %v, want %v", goos, got, want)
		}
	}
}

func TestAntigravityRelativeWriteHook(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })
	dir := filepath.Join(t.TempDir(), "working dir")
	turn := &antigravityTurn{spec: RunSpec{Dir: dir}, proc: &acpProcess{}}
	t.Cleanup(ep.Register("session", turn.onHook))
	for _, tc := range []struct{ tool, key, path string }{
		{"write_file", "Path", "./playground/a.json"},
		{"write_file", "Path", "playground/a.json"},
		{"write_to_file", "TargetFile", "playground/a.json"},
	} {
		call := &AntigravityHookToolCall{Name: tc.tool, Args: map[string]any{tc.key: tc.path, "Content": "unchanged"}}
		raw, err := json.Marshal(AntigravityHookRequest{HookEventName: "PreToolUse", ConversationID: "session", ToolCall: call})
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if code := AntigravityRunHook(bytes.NewReader(raw), &out, io.Discard, ep.URL()+"?event=PreToolUse"); code != 0 {
			t.Fatalf("hook exit code = %d", code)
		}
		var resp struct {
			Decision  string            `json:"decision"`
			Overwrite map[string]string `json:"overwrite"`
		}
		if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Decision != "allow" || len(resp.Overwrite) != 1 || resp.Overwrite[tc.key] != filepath.Join(dir, "playground", "a.json") {
			t.Errorf("%s %q returned %s", tc.tool, tc.path, out.String())
		}
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("hook created a directory: %v", err)
	}
}

func TestAntigravityContextViewWrites(t *testing.T) {
	root := t.TempDir()
	views := filepath.Join(root, "context-views")
	dir := filepath.Join(views, "0123456789abcdef0123456789ab7910", "workspace")
	typo := filepath.Join(views, "0123456789abcdef0123456789ab7e79")
	other := filepath.Join(views, "another", "workspace")
	for _, path := range []string{dir, other} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	turn := antigravityTurn{spec: RunSpec{Dir: dir}}
	for _, tc := range []struct {
		name, tool, key, path, decision string
	}{
		{"typo", "write_file", "Path", filepath.Join(typo, "workspace", "args.json"), "deny"},
		{"existing", "write_to_file", "TargetFile", filepath.Join(other, "args.json"), "deny"},
		{"outside via parent", "write_file", "Path", "../outside.json", "deny"},
		{"relative escape", "write_file", "path", "../../another/workspace/args.json", "deny"},
		{"prefix", "write_file", "Path", filepath.Dir(dir) + "-other/workspace/args.json", "deny"},
		{"nested", "write_file", "Path", filepath.Join(dir, "playground", "new", "args.json"), "allow"},
		{"outside", "write_file", "Path", filepath.Join(root, "context-views-backup", "file"), "allow"},
		{"read", "read_file", "Path", filepath.Join(other, "file"), "allow"},
		{"relative read", "read_file", "Path", "playground/file", "allow"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			call := &AntigravityHookToolCall{Name: tc.tool, Args: map[string]any{tc.key: tc.path}}
			resp := turn.onHook(t.Context(), AntigravityHookRequest{HookEventName: "PreToolUse", ToolCall: call})
			if resp.Decision != tc.decision || len(resp.Overwrite) != 0 || tc.decision == "deny" && !strings.Contains(resp.Reason, dir) {
				t.Errorf("hook response = %+v, want %s", resp, tc.decision)
			}

			// Missing or oversized hooks can leave ACP as the only check.
			var out bytes.Buffer
			turn.proc = &acpProcess{conn: newACPConn(&out, nil)}
			params, err := json.Marshal(map[string]any{
				"toolCall": map[string]any{"name": call.Name, "rawInput": call.Args},
				"options":  []map[string]string{{"kind": "allow_once", "optionId": "allow"}, {"kind": "reject_once", "optionId": "deny"}},
			})
			if err != nil {
				t.Fatal(err)
			}
			turn.permission(acpFrame{ID: json.RawMessage("1"), Params: params})
			if !strings.Contains(out.String(), `"optionId":"`+tc.decision+`"`) {
				t.Errorf("permission response = %s, want %s", out.String(), tc.decision)
			}
		})
	}
	if _, err := os.Stat(typo); !os.IsNotExist(err) {
		t.Fatalf("unexpected view directory: %v", err)
	}
}
