package computercli

import (
	"context"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

// A sign-in must run the same executable discovery found and must hand it
// the Runtime environment, not the CLI's own LINGER_* variables.
func TestRuntimeLoginOpensTheRuntimeTheDaemonStarts(t *testing.T) {
	f := newFixture(t)
	var launched *exec.Cmd
	f.deps.runInteractive = func(cmd *exec.Cmd) (int, error) {
		launched = cmd
		return 0, nil
	}
	f.deps.checkRuntime = func(_ context.Context, runtimeType string, _ runtimeRequest) (runtimeCheck, error) {
		f.diagnoseInputs = append(f.diagnoseInputs, map[string]string{})
		status := "authentication_required"
		if len(f.diagnoseInputs) > 1 {
			status = "ready"
		}
		return runtimeCheck{diagnostic: runtimeDiagnostic{
			Type: runtimeType, Status: status, Available: true, Version: "0.171.0",
			ExecutablePath: "/usr/local/bin/codex", EntryPath: "/usr/local/bin/codex",
		}}, nil
	}
	if code := f.run("runtime", "login", "codex"); code != 0 {
		t.Fatalf("exit=%d stderr=%q", code, f.stderr.String())
	}
	if launched == nil {
		t.Fatalf("no runtime launched: stdout=%q", f.stdout.String())
	}
	if launched.Path != "/usr/local/bin/codex" || !slices.Equal(launched.Args, []string{"/usr/local/bin/codex"}) {
		t.Fatalf("launch=%q %q", launched.Path, launched.Args)
	}
	if launched.Stdin != f.deps.stdin || launched.Stdout != f.deps.stdout || launched.Stderr != f.deps.stderr {
		t.Fatal("runtime does not use the CLI's terminal")
	}
	for _, entry := range launched.Env {
		if strings.HasPrefix(entry, "LINGER_") {
			t.Fatalf("runtime received %q", entry)
		}
	}
	contains(t, f.stdout.String(), "Opening Codex (0.171.0). Sign in, then exit to return here.")
	contains(t, f.stdout.String(), "READY (0.171.0)")
	contains(t, f.stdout.String(), "Codex is ready.")
}

func TestRuntimeLoginRechecksAfterAnInterruptLeavesTheRuntime(t *testing.T) {
	f := newFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	f.deps.runInteractive = func(*exec.Cmd) (int, error) {
		cancel()
		return 0, nil
	}
	calls := 0
	f.deps.checkRuntime = func(ctx context.Context, runtimeType string, _ runtimeRequest) (runtimeCheck, error) {
		// Discovery reports a cancelled probe as an error diagnostic, not an error.
		select {
		case <-ctx.Done():
			return runtimeCheck{diagnostic: runtimeDiagnostic{
				Type: runtimeType, Status: "error", ErrorMessage: "Runtime version probe failed",
			}}, nil
		default:
		}
		calls++
		status := "authentication_required"
		if calls > 1 {
			status = "ready"
		}
		return runtimeCheck{diagnostic: runtimeDiagnostic{
			Type: runtimeType, Status: status, Available: true, Version: "0.171.0",
			ExecutablePath: "/usr/local/bin/codex", EntryPath: "/usr/local/bin/codex",
		}}, nil
	}
	if code := f.runContext(ctx, "runtime", "login", "codex"); code != 0 {
		t.Fatalf("exit=%d stderr=%q", code, f.stderr.String())
	}
	contains(t, f.stdout.String(), "READY (0.171.0)")
	contains(t, f.stdout.String(), "Codex is ready.")
	if strings.Contains(f.stdout.String(), "ERROR") {
		t.Fatalf("stdout=%q", f.stdout.String())
	}
}

func TestRuntimeLoginSkipsTheRowWhenAnInterruptStopsTheRecheck(t *testing.T) {
	f := newFixture(t)
	f.deps.runInteractive = func(*exec.Cmd) (int, error) { return 0, nil }
	f.deps.interruptible = func(ctx context.Context) (context.Context, context.CancelFunc) {
		interrupted, cancel := context.WithCancel(ctx)
		cancel()
		return interrupted, cancel
	}
	calls := 0
	f.deps.checkRuntime = func(ctx context.Context, runtimeType string, _ runtimeRequest) (runtimeCheck, error) {
		// Discovery reports a cancelled probe as an error diagnostic, not an error.
		select {
		case <-ctx.Done():
			return runtimeCheck{diagnostic: runtimeDiagnostic{
				Type: runtimeType, Status: "error", ErrorMessage: "Runtime version probe failed",
			}}, nil
		default:
		}
		calls++
		status := "authentication_required"
		if calls > 1 {
			status = "ready"
		}
		return runtimeCheck{diagnostic: runtimeDiagnostic{
			Type: runtimeType, Status: status, Available: true, Version: "0.171.0",
			ExecutablePath: "/usr/local/bin/codex", EntryPath: "/usr/local/bin/codex",
		}}, nil
	}
	if code := f.run("runtime", "login", "codex"); code != 0 {
		t.Fatalf("exit=%d stderr=%q", code, f.stderr.String())
	}
	contains(t, f.stdout.String(), "Opening Codex")
	if strings.Contains(f.stdout.String(), "ERROR") || strings.Contains(f.stdout.String(), "Codex is ready.") {
		t.Fatalf("stdout=%q", f.stdout.String())
	}
}

func TestRuntimeLoginPointsToTheInstallStep(t *testing.T) {
	f := newFixture(t)
	launched := false
	f.deps.runInteractive = func(*exec.Cmd) (int, error) {
		launched = true
		return 0, nil
	}
	if code := f.run("runtime", "login", "claude"); code != exitCodes[categoryRuntimeUnavailable] {
		t.Fatalf("exit=%d", code)
	}
	if launched {
		t.Fatal("a missing runtime was launched")
	}
	contains(t, f.stdout.String(), "Claude Code is not installed.")
	contains(t, f.stdout.String(), "Install: curl -fsSL https://claude.ai/install.sh | bash")
}

func TestRuntimeLoginRejectsManagedPi(t *testing.T) {
	f := newFixture(t)
	if code := f.run("runtime", "login", "pi"); code != exitCodes[categoryUsage] {
		t.Fatalf("exit=%d stderr=%q", code, f.stderr.String())
	}
	contains(t, f.stderr.String(), "Settings > Models")
}

func TestRuntimeLoginNeedsOneKnownRuntime(t *testing.T) {
	f := newFixture(t)
	if code := f.run("runtime", "login"); code != exitCodes[categoryUsage] {
		t.Fatalf("exit=%d", code)
	}
	contains(t, f.stderr.String(), "runtime login requires one runtime")
	f.clear()
	if code := f.run("runtime", "login", "mystery"); code != exitCodes[categoryUsage] {
		t.Fatalf("exit=%d", code)
	}
	contains(t, f.stderr.String(), "Unknown runtime: mystery")
}

func TestRuntimeLoginHelp(t *testing.T) {
	f := newFixture(t)
	if code := f.run("runtime", "login", "--help"); code != 0 {
		t.Fatalf("exit=%d", code)
	}
	if got := f.stdout.String(); got != commandHelp["runtime login"] {
		t.Fatalf("help=%q", got)
	}
	contains(t, commandHelp["runtime"], "runtime login <codex|claude|antigravity>")
}

func TestRuntimeCheckOverlaysManagedPiHomeAndScrubsUserPiDir(t *testing.T) {
	t.Run("unconfigured scrubs user shell PI_CODING_AGENT_DIR", func(t *testing.T) {
		f := newFixture(t)
		f.deps.environment = map[string]string{
			"HOME":                f.home,
			"PI_CODING_AGENT_DIR": filepath.Join(f.home, "personal-pi"),
		}
		var seen runtimeRequest
		f.deps.checkRuntime = func(_ context.Context, runtimeType string, req runtimeRequest) (runtimeCheck, error) {
			seen = req
			return runtimeCheck{diagnostic: runtimeDiagnostic{Type: runtimeType, Status: "authentication_required"}}, nil
		}
		_ = f.run("runtime", "check", "pi")
		if got := seen.environment["PI_CODING_AGENT_DIR"]; got != "" {
			t.Fatalf("expected user PI_CODING_AGENT_DIR scrubbed, got %q", got)
		}
	})

	t.Run("configured overlays local_models state directory managed pi-home", func(t *testing.T) {
		f := newFixture(t)
		lmState := filepath.Join(t.TempDir(), "local-models-state")
		f.writeConfig(map[string]any{
			"local_models": map[string]any{"state_directory": lmState},
		})
		f.deps.environment = map[string]string{
			"HOME":                f.home,
			"PI_CODING_AGENT_DIR": filepath.Join(f.home, "personal-pi"),
		}
		var seen runtimeRequest
		f.deps.checkRuntime = func(_ context.Context, runtimeType string, req runtimeRequest) (runtimeCheck, error) {
			seen = req
			return runtimeCheck{diagnostic: runtimeDiagnostic{Type: runtimeType, Status: "ready", Available: true}}, nil
		}
		if code := f.run("runtime", "check", "pi", "--config", f.configPath); code != 0 {
			t.Fatalf("exit=%d stderr=%q", code, f.stderr.String())
		}
		wantDir := localmodels.ManagedPiDir(lmState)
		if got := seen.environment["PI_CODING_AGENT_DIR"]; got != wantDir {
			t.Fatalf("PI_CODING_AGENT_DIR = %q, want %q", got, wantDir)
		}
		if seen.localModelsStateDir != lmState {
			t.Fatalf("localModelsStateDir = %q, want %q", seen.localModelsStateDir, lmState)
		}
	})
}
