package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const (
	kitCapabilitiesSchema  = "localmodels.capabilities/v1"
	defaultKitSmokeTimeout = 30 * time.Second
	defaultKitMigrateTime  = 30 * time.Second
	maxKitCapabilitiesOut  = 256 << 10
	maxKitMigrateOut       = 256 << 10
)

// KitSmokeOptions configures isolated pre-activation smoke checks for a staged kit.
type KitSmokeOptions struct {
	Environment map[string]string
	StepTimeout time.Duration
}

type kitCapabilitiesDoc struct {
	Schema        string `json:"schema"`
	Compatibility struct {
		CLIContract string `json:"cliContract"`
	} `json:"compatibility"`
}

type kitMigrateResult struct {
	Migrated       []string `json:"migrated"`
	SkippedRunning []string `json:"skipped_running"`
	Errors         []string `json:"errors"`
}

// RunKitSmokeTests spawns a staged localmodels kit against an isolated
// temporary state and base directory, verifying both `capabilities --json`
// (schema localmodels.capabilities/v1 and cliContract major 3) and
// `library status --base-dir <tmp> --json` (schema localmodels.library-status/v1)
// before live state or active.json is modified.
func RunKitSmokeTests(ctx context.Context, pythonPath, moduleDir string, opts KitSmokeOptions) error {
	if strings.TrimSpace(pythonPath) == "" || strings.TrimSpace(moduleDir) == "" {
		return errors.New("smoke test requires python and module directory")
	}
	stepTimeout := opts.StepTimeout
	if stepTimeout <= 0 {
		stepTimeout = defaultKitSmokeTimeout
	}

	tmpRoot, err := os.MkdirTemp("", "linger-kit-smoke-*")
	if err != nil {
		return fmt.Errorf("create smoke temp root: %w", err)
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()
	_ = os.Chmod(tmpRoot, 0o700) //nolint:gosec // G302: private temporary directory

	smokeStateDir := filepath.Join(tmpRoot, "runtime", "localmodels", "state")
	smokeBaseDir := filepath.Join(tmpRoot, "runtime", "localmodels", "models")
	smokeTempDir := filepath.Join(tmpRoot, "tmp")
	for _, dir := range []string{smokeStateDir, smokeBaseDir, smokeTempDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("prepare smoke directory: %w", err)
		}
	}

	stagedTool := Tool{
		Python:          pythonPath,
		ModuleDirectory: moduleDir,
		StateDirectory:  smokeStateDir,
		BaseDirectory:   smokeBaseDir,
	}

	// Step 1: Verify `capabilities --json` contract and CLI contract major.
	capCtx, capCancel := context.WithTimeout(ctx, stepTimeout)
	stdout, stderr, exitCode, runErr := stagedTool.runBuffered(
		capCtx,
		opts.Environment,
		smokeTempDir,
		"kit-smoke-cap",
		maxKitCapabilitiesOut,
		[]string{"-P", "-s", "-m", "localmodels", "capabilities", "--json"},
		nil,
	)
	capCancel()
	if runErr != nil {
		return fmt.Errorf("smoke capabilities execution failed: %w", runErr)
	}
	if exitCode != 0 {
		return fmt.Errorf("smoke capabilities exited with code %d: %s", exitCode, summarizeSmokeStderr(stderr))
	}
	var capDoc kitCapabilitiesDoc
	if err := json.Unmarshal(stdout, &capDoc); err != nil {
		return fmt.Errorf("smoke capabilities returned invalid JSON: %w", err)
	}
	if capDoc.Schema != kitCapabilitiesSchema {
		return fmt.Errorf("smoke capabilities unexpected schema %q", capDoc.Schema)
	}
	cliMajor, _, ok := parseMajorMinor(capDoc.Compatibility.CLIContract)
	if !ok || cliMajor != SupportedKitCLIContractMajor {
		return fmt.Errorf("smoke capabilities unsupported cliContract %q", capDoc.Compatibility.CLIContract)
	}

	// Step 2: Verify `library status --base-dir <tmp> --json` against isolated dirs.
	statusCtx, statusCancel := context.WithTimeout(ctx, stepTimeout)
	stdout, stderr, exitCode, runErr = stagedTool.runBuffered(
		statusCtx,
		opts.Environment,
		smokeTempDir,
		"kit-smoke-status",
		maxStatusOutputBytes,
		stagedTool.arguments(Action{Name: ActionRefresh}),
		nil,
	)
	statusCancel()
	if runErr != nil {
		return fmt.Errorf("smoke library status execution failed: %w", runErr)
	}
	if exitCode != 0 {
		return fmt.Errorf("smoke library status exited with code %d: %s", exitCode, summarizeSmokeStderr(stderr))
	}
	var statusDoc struct {
		Schema string `json:"schema"`
	}
	if err := json.Unmarshal(stdout, &statusDoc); err != nil {
		return fmt.Errorf("smoke library status returned invalid JSON: %w", err)
	}
	if statusDoc.Schema != statusSchema {
		return fmt.Errorf("smoke library status unexpected schema %q", statusDoc.Schema)
	}
	return nil
}

func runKitMigrate(
	ctx context.Context,
	tool *Tool,
	environment map[string]string,
	tempDir string,
	timeout time.Duration,
) (kitMigrateResult, error) {
	if tool == nil || strings.TrimSpace(tool.Python) == "" || strings.TrimSpace(tool.BaseDirectory) == "" {
		return kitMigrateResult{}, nil
	}
	if timeout <= 0 {
		timeout = defaultKitMigrateTime
	}
	migrateCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	stdout, stderr, exitCode, err := tool.runBuffered(
		migrateCtx,
		environment,
		tempDir,
		"kit-migrate",
		maxKitMigrateOut,
		[]string{"-P", "-s", "-m", "localmodels", "kit", "migrate", "--base-dir", tool.BaseDirectory, "--json"},
		nil,
	)
	if err != nil {
		return kitMigrateResult{}, fmt.Errorf("kit migrate execution failed: %w", err)
	}
	if exitCode != 0 {
		return kitMigrateResult{}, fmt.Errorf("kit migrate exited with code %d: %s", exitCode, summarizeSmokeStderr(stderr))
	}
	if len(strings.TrimSpace(string(stdout))) == 0 {
		return kitMigrateResult{}, nil
	}
	var res kitMigrateResult
	if err := json.Unmarshal(stdout, &res); err != nil {
		return kitMigrateResult{}, fmt.Errorf("kit migrate returned invalid JSON: %w", err)
	}
	return res, nil
}

func summarizeSmokeStderr(stderr []byte) string {
	text := strings.TrimSpace(redact.Text(string(stderr)))
	if text == "" {
		return "no stderr output"
	}
	if len(text) > 240 {
		return text[:240] + "..."
	}
	return text
}
