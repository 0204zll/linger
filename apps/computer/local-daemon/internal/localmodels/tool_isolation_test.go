package localmodels

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func envEntries(env []string) map[string][]string {
	entries := make(map[string][]string, len(env))
	for _, item := range env {
		key, value, ok := strings.Cut(item, "=")
		if !ok {
			continue
		}
		entries[key] = append(entries[key], value)
	}
	return entries
}

func envValue(t *testing.T, env []string, key string) string {
	t.Helper()
	entries := envEntries(env)
	values := entries[key]
	if len(values) != 1 {
		t.Fatalf("%s occurrences = %v, want exactly 1", key, values)
	}
	return values[0]
}

func TestDerivedLocalmodelsSiblingPaths(t *testing.T) {
	if ToolsDirectory("") != "" || HarnessRoot("") != "" || RegionFile("") != "" {
		t.Fatal("empty stateDir must return empty sibling paths")
	}
	stateDir := filepath.Join(t.TempDir(), "runtime", "localmodels", "state")
	parent := filepath.Dir(stateDir)
	if got := ToolsDirectory(stateDir); got != filepath.Join(parent, "tools") {
		t.Fatalf("ToolsDirectory = %q, want %q", got, filepath.Join(parent, "tools"))
	}
	if got := HarnessRoot(stateDir); got != filepath.Join(filepath.Dir(parent), "harness") {
		t.Fatalf("HarnessRoot = %q, want %q", got, filepath.Join(filepath.Dir(parent), "harness"))
	}
	if got := RegionFile(stateDir); got != filepath.Join(filepath.Dir(parent), "region.json") {
		t.Fatalf("RegionFile = %q, want %q", got, filepath.Join(filepath.Dir(parent), "region.json"))
	}
}

func TestCommandArgsIsolatesStateAndStripsAmbientEnvCaseInsensitively(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "runtime", "localmodels", "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tool := Tool{
		Python:          filepath.Join(root, "python"),
		ModuleDirectory: filepath.Join(root, "modules"),
		StateDirectory:  stateDir,
		BaseDirectory:   filepath.Join(root, "runtime", "localmodels", "models"),
	}
	ambient := map[string]string{
		"PATH":                  "/usr/bin",
		"localmodels_state":     "/foreign/state",
		"LOCALMODELS_TOOLS_DIR": "/foreign/tools",
		"localmodels_tools_dir": "/foreign/tools-lower",
		"pythonhome":            "/foreign/python",
	}

	cmd := tool.commandArgs(ambient, tool.arguments(Action{Name: ActionRefresh}))
	entries := envEntries(cmd.Env)

	for _, stripped := range []string{
		"localmodels_state",
		"localmodels_tools_dir",
		"LOCALMODELS_DIRECT",
		"pythonhome",
		"PYTHONHOME",
	} {
		if _, found := entries[stripped]; found {
			t.Fatalf("unexpected key %q in cmd.Env: %v", stripped, entries[stripped])
		}
	}
	if got := envValue(t, cmd.Env, "LOCALMODELS_STATE"); got != stateDir {
		t.Fatalf("LOCALMODELS_STATE = %q, want %q", got, stateDir)
	}
	if got := envValue(t, cmd.Env, "LOCALMODELS_TOOLS_DIR"); got != ToolsDirectory(stateDir) {
		t.Fatalf("LOCALMODELS_TOOLS_DIR = %q, want %q", got, ToolsDirectory(stateDir))
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(ToolsDirectory(stateDir))
		if err != nil {
			t.Fatalf("expected private tools dir: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o700 {
			t.Fatalf("tools dir perm = %o, want 700", perm)
		}
	}

	// Empty StateDirectory strips inherited LOCALMODELS_* and SIMPLEX_REGION_FILE
	// without setting relative paths.
	emptyTool := Tool{Python: tool.Python, ModuleDirectory: tool.ModuleDirectory}
	emptyCmd := emptyTool.commandArgs(ambient, []string{"-P", "-s", "-m", "localmodels", "library", "status"})
	emptyEntries := envEntries(emptyCmd.Env)
	if _, found := emptyEntries["LOCALMODELS_TOOLS_DIR"]; found {
		t.Fatalf("empty StateDirectory set LOCALMODELS_TOOLS_DIR = %v", emptyEntries["LOCALMODELS_TOOLS_DIR"])
	}
	if _, found := emptyEntries["SIMPLEX_REGION_FILE"]; found {
		t.Fatalf("empty StateDirectory set SIMPLEX_REGION_FILE = %v", emptyEntries["SIMPLEX_REGION_FILE"])
	}
	if got := envValue(t, emptyCmd.Env, "SIMPLEX_REGION"); got != "auto" {
		t.Fatalf("empty StateDirectory SIMPLEX_REGION = %q, want auto", got)
	}
}

func TestCommandArgsResolvesRegionFromEnvAndRegionFile(t *testing.T) {
	writeRegion := func(t *testing.T, path string, payload any) {
		t.Helper()
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	newHomeTool := func(t *testing.T) (Tool, string) {
		t.Helper()
		root := t.TempDir()
		stateDir := filepath.Join(root, "runtime", "localmodels", "state")
		if err := os.MkdirAll(stateDir, 0o700); err != nil {
			t.Fatal(err)
		}
		tool := Tool{
			Python:          filepath.Join(root, "python"),
			ModuleDirectory: filepath.Join(root, "modules"),
			StateDirectory:  stateDir,
			BaseDirectory:   filepath.Join(root, "runtime", "localmodels", "models"),
		}
		return tool, RegionFile(stateDir)
	}

	t.Run("explicit SIMPLEX_REGION overrides region.json and strips case variants", func(t *testing.T) {
		tool, regionPath := newHomeTool(t)
		writeRegion(t, regionPath, map[string]any{
			"schema":      regionSchema,
			"region":      "global",
			"resolved_at": time.Now().UTC().Format(time.RFC3339Nano),
			"method":      "probe",
		})
		cmd := tool.commandArgs(map[string]string{
			"simplex_region":      "cn",
			"simplex_region_file": "/foreign/region.json",
		}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "cn" {
			t.Fatalf("SIMPLEX_REGION = %q, want cn", got)
		}
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION_FILE"); got != regionPath {
			t.Fatalf("SIMPLEX_REGION_FILE = %q, want %q", got, regionPath)
		}
		entries := envEntries(cmd.Env)
		if _, found := entries["simplex_region"]; found {
			t.Fatalf("expected lowercase simplex_region stripped: %v", entries)
		}
		if _, found := entries["simplex_region_file"]; found {
			t.Fatalf("expected lowercase simplex_region_file stripped: %v", entries)
		}
	})

	t.Run("passes auto for a fresh probe or fallback cache", func(t *testing.T) {
		tool, regionPath := newHomeTool(t)
		writeRegion(t, regionPath, map[string]any{
			"schema":      regionSchema,
			"region":      "cn",
			"resolved_at": time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano),
			"method":      "fallback",
			"host_net_fp": "kept",
		})
		for _, env := range []map[string]string{
			{},
			{"SIMPLEX_REGION": "auto"},
			{"SIMPLEX_REGION": ""},
		} {
			cmd := tool.commandArgs(env, tool.arguments(Action{Name: ActionRefresh}))
			if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
				t.Fatalf("env %v -> SIMPLEX_REGION = %q, want auto", env, got)
			}
			if got := envValue(t, cmd.Env, "SIMPLEX_REGION_FILE"); got != regionPath {
				t.Fatalf("env %v -> SIMPLEX_REGION_FILE = %q, want %q", env, got, regionPath)
			}
		}
	})

	t.Run("passes a user preference even after the probe TTL", func(t *testing.T) {
		tool, regionPath := newHomeTool(t)
		writeRegion(t, regionPath, map[string]any{
			"schema":              regionSchema,
			"region":              "cn",
			"resolved_at":         time.Now().UTC().Add(-48 * time.Hour).Format(time.RFC3339Nano),
			"method":              "user",
			"host_net_fp":         "kept",
			"network_fingerprint": "unchanged",
		})
		cmd := tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "cn" {
			t.Fatalf("user preference SIMPLEX_REGION = %q, want cn", got)
		}
		state := ReadDownloadSourceState(map[string]string{}, regionPath, time.Now().UTC())
		if state.Preference != "cn" || state.Method != "user" || state.EnvForced {
			t.Fatalf("user state = %+v", state)
		}
		if _, err := SetDownloadSourcePreference(map[string]string{"SIMPLEX_REGION": "global"}, regionPath, "cn"); !errors.Is(err, ErrDownloadSourceEnvForced) {
			t.Fatalf("env override err = %v", err)
		}
	})

	t.Run("missing, malformed, stale, or invalid region.json falls back to auto safely", func(t *testing.T) {
		tool, regionPath := newHomeTool(t)
		// Missing file.
		cmd := tool.commandArgs(map[string]string{"SIMPLEX_REGION": "invalid"}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("missing region.json SIMPLEX_REGION = %q, want auto", got)
		}
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION_FILE"); got != regionPath {
			t.Fatalf("missing region.json SIMPLEX_REGION_FILE = %q, want %q", got, regionPath)
		}

		// Malformed JSON.
		if err := os.WriteFile(regionPath, []byte("{not json"), 0o600); err != nil {
			t.Fatal(err)
		}
		cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("malformed region.json SIMPLEX_REGION = %q, want auto", got)
		}

		// Stale probe (older than 6h) is not a forced region.
		writeRegion(t, regionPath, map[string]any{
			"schema":      regionSchema,
			"region":      "cn",
			"resolved_at": time.Now().UTC().Add(-7 * time.Hour).Format(time.RFC3339Nano),
			"method":      "probe",
		})
		cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("stale region.json SIMPLEX_REGION = %q, want auto", got)
		}

		// Wrong schema or unsupported region value.
		writeRegion(t, regionPath, map[string]any{
			"schema":      "other/v1",
			"region":      "cn",
			"resolved_at": time.Now().UTC().Format(time.RFC3339Nano),
			"method":      "probe",
		})
		cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("wrong schema region.json SIMPLEX_REGION = %q, want auto", got)
		}

		writeRegion(t, regionPath, map[string]any{
			"schema":      regionSchema,
			"region":      "mars",
			"resolved_at": time.Now().UTC().Format(time.RFC3339Nano),
			"method":      "probe",
		})
		cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("unknown region value SIMPLEX_REGION = %q, want auto", got)
		}

		// Future timestamp is ignored safely.
		writeRegion(t, regionPath, map[string]any{
			"schema":      regionSchema,
			"region":      "cn",
			"resolved_at": time.Now().UTC().Add(10 * time.Minute).Format(time.RFC3339Nano),
			"method":      "probe",
		})
		cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
		if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
			t.Fatalf("future region.json SIMPLEX_REGION = %q, want auto", got)
		}

		// Symlink region.json is rejected rather than dereferenced.
		targetPath := filepath.Join(t.TempDir(), "outside-region.json")
		writeRegion(t, targetPath, map[string]any{
			"schema":      regionSchema,
			"region":      "cn",
			"resolved_at": time.Now().UTC().Format(time.RFC3339Nano),
			"method":      "probe",
		})
		if err := os.Remove(regionPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(targetPath, regionPath); err == nil {
			cmd = tool.commandArgs(map[string]string{}, tool.arguments(Action{Name: ActionRefresh}))
			if got := envValue(t, cmd.Env, "SIMPLEX_REGION"); got != "auto" {
				t.Fatalf("symlink region.json SIMPLEX_REGION = %q, want auto", got)
			}
		}
	})
}

func TestToolArgumentsBuildStatelessLibraryCommands(t *testing.T) {
	tool := Tool{BaseDirectory: "/models"}
	for _, action := range []Action{
		{Name: ActionRefresh},
		{Name: ActionDownload, Model: "qwen3-4b:Q4_K_M"},
		{Name: ActionLoad, Model: "qwen3-4b:Q4_K_M", UnloadFirst: []string{"other:Q4"}},
		{Name: ActionUnload, Model: "qwen3-4b:Q4_K_M"},
		{Name: ActionRemove, Model: "qwen3-4b:Q4_K_M"},
		{Name: ActionCancel, Model: "qwen3-4b:Q4_K_M"},
	} {
		args := tool.arguments(action)
		if slices.Contains(args, "--direct") {
			t.Fatalf("action %q args = %v, must not pass removed --direct flag", action.Name, args)
		}
		if !slices.Contains(args, "--base-dir") {
			t.Fatalf("action %q args = %v, want --base-dir", action.Name, args)
		}
	}
}

func TestCommandArgsHonorsLegacyToolsDirMarker(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "runtime", "localmodels", "state")
	sharedTools := filepath.Join(root, "shared-legacy-tools")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(sharedTools, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(LegacyToolsMarkerFile(stateDir), []byte(sharedTools+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tool := Tool{
		Python:          filepath.Join(root, "python"),
		ModuleDirectory: filepath.Join(root, "modules"),
		StateDirectory:  stateDir,
		BaseDirectory:   filepath.Join(root, "runtime", "localmodels", "models"),
	}
	cmd := tool.commandArgs(map[string]string{"PATH": "/usr/bin"}, tool.arguments(Action{Name: ActionRefresh}))
	if got := envValue(t, cmd.Env, "LOCALMODELS_TOOLS_DIR"); got != sharedTools {
		t.Fatalf("LOCALMODELS_TOOLS_DIR = %q, want legacy shared tools dir %q", got, sharedTools)
	}
}
