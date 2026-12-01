package localmodels

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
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
	if ToolsDirectory("") != "" || HarnessRoot("") != "" {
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

	// Empty StateDirectory strips inherited LOCALMODELS_* without setting relative paths.
	emptyTool := Tool{Python: tool.Python, ModuleDirectory: tool.ModuleDirectory}
	emptyCmd := emptyTool.commandArgs(ambient, []string{"-P", "-s", "-m", "localmodels", "library", "status"})
	emptyEntries := envEntries(emptyCmd.Env)
	if _, found := emptyEntries["LOCALMODELS_TOOLS_DIR"]; found {
		t.Fatalf("empty StateDirectory set LOCALMODELS_TOOLS_DIR = %v", emptyEntries["LOCALMODELS_TOOLS_DIR"])
	}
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
