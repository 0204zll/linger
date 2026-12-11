package localmodels

import (
	"bytes"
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
	kitMigrateSchema       = "localmodels.kit-migrate/v1"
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

type kitMigrateEntry struct {
	Kind    string `json:"kind,omitempty"`
	Name    string `json:"name,omitempty"`
	Path    string `json:"path,omitempty"`
	Reason  string `json:"reason,omitempty"`
	Error   string `json:"error,omitempty"`
	Message string `json:"message,omitempty"`
	Summary string `json:"-"`
}

func (e *kitMigrateEntry) UnmarshalJSON(data []byte) error {
	*e = kitMigrateEntry{}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		e.Summary = strings.TrimSpace(s)
		return nil
	}
	if trimmed[0] != '{' {
		return errors.New("kit migrate entry must be a JSON string or object")
	}

	type rawKitMigrateEntry struct {
		Kind    string `json:"kind"`
		Name    string `json:"name"`
		Path    string `json:"path"`
		Reason  string `json:"reason"`
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	var raw rawKitMigrateEntry
	if err := json.Unmarshal(trimmed, &raw); err == nil {
		e.Kind = strings.TrimSpace(raw.Kind)
		e.Name = strings.TrimSpace(raw.Name)
		e.Path = strings.TrimSpace(raw.Path)
		e.Reason = strings.TrimSpace(raw.Reason)
		e.Error = strings.TrimSpace(raw.Error)
		e.Message = strings.TrimSpace(raw.Message)
		e.Summary = e.formatStructuredSummary()
		if e.Summary != "" {
			return nil
		}
	}

	var generic map[string]any
	if err := json.Unmarshal(trimmed, &generic); err != nil {
		return err
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, trimmed); err == nil {
		e.Summary = compact.String()
	} else {
		e.Summary = string(trimmed)
	}
	return nil
}

func (e kitMigrateEntry) formatStructuredSummary() string {
	var target string
	switch {
	case e.Kind != "" && e.Name != "":
		target = e.Kind + ":" + e.Name
	case e.Name != "":
		target = e.Name
	case e.Kind != "":
		target = e.Kind
	case e.Path != "":
		target = e.Path
	}
	var detail string
	switch {
	case e.Error != "":
		detail = e.Error
	case e.Reason != "":
		detail = e.Reason
	case e.Message != "":
		detail = e.Message
	}
	switch {
	case target != "" && detail != "":
		return fmt.Sprintf("%s (%s)", target, detail)
	case target != "":
		return target
	default:
		return detail
	}
}

func (e kitMigrateEntry) String() string {
	if e.Summary != "" {
		return e.Summary
	}
	return e.formatStructuredSummary()
}

type kitMigrateResult struct {
	Schema         string            `json:"schema,omitempty"`
	ToolVersion    string            `json:"tool_version,omitempty"`
	OK             *bool             `json:"ok,omitempty"`
	Migrated       []kitMigrateEntry `json:"migrated"`
	SkippedRunning []kitMigrateEntry `json:"skipped_running"`
	Errors         []kitMigrateEntry `json:"errors"`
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
	if !ok || !isSupportedKitCLIContractMajor(cliMajor) {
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
	if res.Schema != "" && res.Schema != kitMigrateSchema {
		return kitMigrateResult{}, fmt.Errorf("kit migrate unexpected schema %q", res.Schema)
	}
	if res.OK != nil && !*res.OK {
		if detail := summarizeKitMigrateEntries(res.Errors); detail != "" {
			return res, fmt.Errorf("kit migrate reported ok=false: %s", detail)
		}
		return res, errors.New("kit migrate reported ok=false")
	}
	return res, nil
}

func summarizeKitMigrateEntries(entries []kitMigrateEntry) string {
	parts := make([]string, 0, len(entries))
	for _, entry := range entries {
		if text := strings.TrimSpace(redact.Text(entry.String())); text != "" {
			parts = append(parts, text)
		}
	}
	joined := strings.Join(parts, "; ")
	if runes := []rune(joined); len(runes) > 240 {
		return string(runes[:240]) + "..."
	}
	return joined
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
