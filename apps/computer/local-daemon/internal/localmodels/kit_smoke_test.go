package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeKitPythonConfig struct {
	CapabilitiesExit     int    `json:"capabilities_exit"`
	CapabilitiesJSON     string `json:"capabilities_json"`
	StatusExit           int    `json:"status_exit"`
	StatusJSON           string `json:"status_json"`
	LiveStatusExit       int    `json:"live_status_exit"`
	LiveStatusJSON       string `json:"live_status_json"`
	LiveStateDir         string `json:"live_state_dir"`
	LiveStatusMarkerFile string `json:"live_status_marker_file"`
	LiveStatusWaitFile   string `json:"live_status_wait_file"`
	MigrateExit          int    `json:"migrate_exit"`
	MigrateJSON          string `json:"migrate_json"`
	MigrateLogFile       string `json:"migrate_log_file"`
	MigrateWaitFile      string `json:"migrate_wait_file"`
	ToolVersion          string `json:"tool_version"`
}

var (
	windowsFakePyOnce sync.Once
	windowsFakePyBin  []byte
	windowsFakePyErr  error
)

func buildWindowsFakePythonBinary(t *testing.T) []byte {
	t.Helper()
	windowsFakePyOnce.Do(func() {
		dir, err := os.MkdirTemp("", "linger-win-fakepy-*")
		if err != nil {
			windowsFakePyErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		src := `package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type cfg struct {
	CapabilitiesExit     int    ` + "`json:\"capabilities_exit\"`" + `
	CapabilitiesJSON     string ` + "`json:\"capabilities_json\"`" + `
	StatusExit           int    ` + "`json:\"status_exit\"`" + `
	StatusJSON           string ` + "`json:\"status_json\"`" + `
	LiveStatusExit       int    ` + "`json:\"live_status_exit\"`" + `
	LiveStatusJSON       string ` + "`json:\"live_status_json\"`" + `
	LiveStateDir         string ` + "`json:\"live_state_dir\"`" + `
	LiveStatusMarkerFile string ` + "`json:\"live_status_marker_file\"`" + `
	LiveStatusWaitFile   string ` + "`json:\"live_status_wait_file\"`" + `
	MigrateExit          int    ` + "`json:\"migrate_exit\"`" + `
	MigrateJSON          string ` + "`json:\"migrate_json\"`" + `
	MigrateLogFile       string ` + "`json:\"migrate_log_file\"`" + `
	MigrateWaitFile      string ` + "`json:\"migrate_wait_file\"`" + `
}

func waitForFile(path string) {
	if path == "" {
		return
	}
	for range 600 {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func main() {
	modDir := os.Getenv("PYTHONPATH")
	raw, err := os.ReadFile(filepath.Join(modDir, "fake_kit_behavior.json"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	var c cfg
	if err := json.Unmarshal(raw, &c); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	joined := strings.Join(os.Args[1:], " ")
	stateDir := os.Getenv("LOCALMODELS_STATE")
	switch {
	case strings.Contains(joined, "capabilities"):
		fmt.Print(c.CapabilitiesJSON)
		os.Exit(c.CapabilitiesExit)
	case strings.Contains(joined, "kit migrate"):
		if c.MigrateLogFile != "" {
			_ = os.WriteFile(c.MigrateLogFile, []byte(joined+"\n"), 0o600)
		}
		waitForFile(c.MigrateWaitFile)
		fmt.Print(c.MigrateJSON)
		os.Exit(c.MigrateExit)
	case strings.Contains(joined, "library status"):
		if c.LiveStateDir != "" && strings.EqualFold(filepath.Clean(stateDir), filepath.Clean(c.LiveStateDir)) {
			if c.LiveStatusMarkerFile != "" {
				_ = os.WriteFile(c.LiveStatusMarkerFile, []byte("started\n"), 0o600)
			}
			waitForFile(c.LiveStatusWaitFile)
			if c.LiveStatusJSON != "" || c.LiveStatusExit != 0 {
				fmt.Print(c.LiveStatusJSON)
				os.Exit(c.LiveStatusExit)
			}
		}
		fmt.Print(c.StatusJSON)
		os.Exit(c.StatusExit)
	default:
		fmt.Fprintln(os.Stderr, "unexpected args:", joined)
		os.Exit(2)
	}
}
`
		srcPath := filepath.Join(dir, "main.go")
		outPath := filepath.Join(dir, "python.exe")
		if err := os.WriteFile(srcPath, []byte(src), 0o600); err != nil {
			windowsFakePyErr = err
			return
		}
		cmd := exec.Command("go", "build", "-o", outPath, srcPath)
		if out, err := cmd.CombinedOutput(); err != nil {
			windowsFakePyErr = fmt.Errorf("build windows fake python: %w: %s", err, string(out))
			return
		}
		windowsFakePyBin, windowsFakePyErr = os.ReadFile(outPath)
	})
	if windowsFakePyErr != nil {
		t.Fatalf("%v", windowsFakePyErr)
	}
	return windowsFakePyBin
}

func makeFakeKitPythonAndModuleFiles(t *testing.T, cfg fakeKitPythonConfig) (pythonRel string, pythonBytes []byte, moduleFiles map[string][]byte) {
	t.Helper()
	if cfg.CapabilitiesJSON == "" && cfg.CapabilitiesExit == 0 {
		cfg.CapabilitiesJSON = `{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"3.1"}}`
	}
	if cfg.StatusJSON == "" && cfg.StatusExit == 0 {
		ver := cfg.ToolVersion
		if ver == "" {
			ver = "0.1.0.dev120"
		}
		cfg.StatusJSON = fmt.Sprintf(
			`{"schema":"localmodels.library-status/v1","tool_version":%q,"observed_at":"2026-12-06T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[],"models":[]}`,
			ver,
		)
	}
	if cfg.MigrateJSON == "" && cfg.MigrateExit == 0 {
		cfg.MigrateJSON = `{"migrated":[],"skipped_running":[],"errors":[]}`
	}

	if runtime.GOOS == "windows" {
		pythonRel = "python/python.exe"
		pythonBytes = buildWindowsFakePythonBinary(t)
		cfgBytes, err := json.Marshal(cfg)
		if err != nil {
			t.Fatal(err)
		}
		return pythonRel, pythonBytes, map[string][]byte{
			"modules/fake_kit_behavior.json": cfgBytes,
		}
	}

	pythonRel = "python/bin/python3"
	capBytes := []byte(cfg.CapabilitiesJSON)
	statusBytes := []byte(cfg.StatusJSON)
	liveStatusBytes := []byte(cfg.LiveStatusJSON)
	migrateBytes := []byte(cfg.MigrateJSON)
	script := fmt.Sprintf(`#!/bin/sh
set -eu
MOD="${PYTHONPATH:-}"
STATE="${LOCALMODELS_STATE:-}"
ARGS="$*"
case "$ARGS" in
  *" capabilities "*)
    cat "$MOD/cap.json"
    exit %d
    ;;
  *" kit migrate "*)
    if [ -n %q ]; then
      printf '%%s\n' "$ARGS" > %q
    fi
    if [ -n %q ]; then
      while [ ! -f %q ]; do
        sleep 0.01
      done
    fi
    cat "$MOD/migrate.json"
    exit %d
    ;;
  *" library status "*)
    if [ -n %q ] && [ "$STATE" = %q ]; then
      if [ -n %q ]; then
        printf 'started\n' > %q
      fi
      if [ -n %q ]; then
        while [ ! -f %q ]; do
          sleep 0.01
        done
      fi
      if [ -f "$MOD/live_status.json" ] || [ %d -ne 0 ]; then
        if [ -f "$MOD/live_status.json" ]; then
          cat "$MOD/live_status.json"
        fi
        exit %d
      fi
    fi
    cat "$MOD/status.json"
    exit %d
    ;;
  *)
    echo "unexpected args: $ARGS" >&2
    exit 2
    ;;
esac
`,
		cfg.CapabilitiesExit,
		cfg.MigrateLogFile, cfg.MigrateLogFile, cfg.MigrateWaitFile, cfg.MigrateWaitFile, cfg.MigrateExit,
		cfg.LiveStateDir, cfg.LiveStateDir,
		cfg.LiveStatusMarkerFile, cfg.LiveStatusMarkerFile,
		cfg.LiveStatusWaitFile, cfg.LiveStatusWaitFile,
		cfg.LiveStatusExit, cfg.LiveStatusExit,
		cfg.StatusExit,
	)
	files := map[string][]byte{
		"modules/cap.json":     capBytes,
		"modules/status.json":  statusBytes,
		"modules/migrate.json": migrateBytes,
	}
	if cfg.LiveStatusJSON != "" {
		files["modules/live_status.json"] = liveStatusBytes
	}
	return pythonRel, []byte(script), files
}

func createRunnableStagedKitDir(t *testing.T, root string, cfg fakeKitPythonConfig) (pythonPath, moduleDir string) {
	t.Helper()
	pythonRel, pyBytes, modFiles := makeFakeKitPythonAndModuleFiles(t, cfg)
	pythonPath = filepath.Join(root, filepath.FromSlash(pythonRel))
	moduleDir = filepath.Join(root, "modules")
	if err := os.MkdirAll(filepath.Dir(pythonPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(moduleDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pythonPath, pyBytes, 0o700); err != nil {
		t.Fatal(err)
	}
	for rel, body := range modFiles {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return pythonPath, moduleDir
}

func TestRunKitSmokeTestsSuccessAndFailures(t *testing.T) {
	t.Run("valid staged kit passes isolated capabilities and library status", func(t *testing.T) {
		liveState := t.TempDir()
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			LiveStateDir:   liveState,
			LiveStatusExit: 1, // Must NOT be hit because smoke runs in isolated temp state dir!
		})
		err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{
			Environment: map[string]string{"LOCALMODELS_STATE": liveState},
			StepTimeout: 10 * time.Second,
		})
		if err != nil {
			t.Fatalf("RunKitSmokeTests: %v", err)
		}
	})

	t.Run("fails on unsupported cliContract major", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			CapabilitiesJSON: `{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"4.0"}}`,
		})
		err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second})
		if err == nil || !strings.Contains(err.Error(), "cliContract") {
			t.Fatalf("expected cliContract error, got %v", err)
		}
	})

	t.Run("fails on non-zero capabilities exit", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			CapabilitiesExit: 1,
		})
		if err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second}); err == nil {
			t.Fatal("expected smoke error on capabilities exit 1")
		}
	})

	t.Run("fails on invalid library status schema", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			StatusJSON: `{"schema":"localmodels.wrong/v1"}`,
		})
		err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second})
		if err == nil || !strings.Contains(err.Error(), "schema") {
			t.Fatalf("expected status schema error, got %v", err)
		}
	})

	t.Run("runKitMigrate parses migrated and skipped_running", func(t *testing.T) {
		logFile := filepath.Join(t.TempDir(), "migrate.log")
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			MigrateJSON:    `{"migrated":["m1"],"skipped_running":["m2"],"errors":[]}`,
			MigrateLogFile: logFile,
		})
		tool := &Tool{
			Python:          py,
			ModuleDirectory: mod,
			StateDirectory:  t.TempDir(),
			BaseDirectory:   t.TempDir(),
		}
		res, err := runKitMigrate(context.Background(), tool, nil, "", 10*time.Second)
		if err != nil {
			t.Fatalf("runKitMigrate: %v", err)
		}
		if len(res.Migrated) != 1 || res.Migrated[0] != "m1" || len(res.SkippedRunning) != 1 || res.SkippedRunning[0] != "m2" {
			t.Fatalf("unexpected migrate result: %+v", res)
		}
		if raw, err := os.ReadFile(logFile); err != nil || !strings.Contains(string(raw), "--base-dir "+tool.BaseDirectory) {
			t.Fatalf("expected migrate log with --base-dir, got %q err=%v", string(raw), err)
		}
	})
}
