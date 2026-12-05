package localtools

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestInstalledToolsRejectCorruptOrRedirectedAssets(t *testing.T) {
	root := t.TempDir()
	toolRoot := filepath.Join(root, "cli", "computer-tools")
	entries := append([]string{"node_modules/@playwright/mcp/cli.js", "extensions/pi-mcp.mjs", "bin/pi"}, quickJSAssets...)
	assets := []map[string]any{}
	for _, name := range entries {
		p := filepath.Join(toolRoot, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		body := []byte("fixture")
		if err := os.WriteFile(p, body, 0o600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(body)
		assets = append(assets, map[string]any{"path": name, "size_bytes": len(body), "sha256": hex.EncodeToString(sum[:])})
	}
	node := filepath.Join(root, "runtime", "bin", "node")
	_ = os.MkdirAll(filepath.Dir(node), 0o700)
	_ = os.WriteFile(node, []byte("fixture"), 0o700)
	manifest := map[string]any{"schema_version": 1, "versions": map[string]string{"playwright": "0.0.86", "pi": "1.5.2", "cua": "0.35.4", "quickjs": "3.6.2"}, "playwright_entry": entries[0], "pi_extension": entries[1], "pi_entry": entries[2], "assets": assets}
	write := func() {
		t.Helper()
		data, _ := json.Marshal(manifest)
		if err := os.WriteFile(filepath.Join(toolRoot, "manifest.json"), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write()
	executable := filepath.Join(root, "daemon", "linger-computer-daemon")
	resolvedTools, err := filepath.EvalSymlinks(toolRoot)
	if err != nil {
		t.Fatal(err)
	}
	result, err := Installed(executable)
	if err != nil || result == nil || result.NodePath != node || result.PiEntry != filepath.Join(resolvedTools, "bin", "pi") || result.PiVersion != "1.5.2" {
		t.Fatalf("valid installation: %+v %v", result, err)
	}
	manifest["pi_entry"] = ""
	write()
	if _, err := Installed(executable); err == nil {
		t.Fatal("missing pi_entry accepted")
	}
	manifest["pi_entry"] = "bin/pi.exe"
	write()
	if _, err := Installed(executable); err == nil {
		t.Fatal("wrong-target pi_entry accepted")
	}
	manifest["pi_entry"] = entries[2]
	write()
	asset := filepath.Join(toolRoot, entries[0])
	_ = os.WriteFile(asset, []byte("truncated or replaced"), 0o600)
	if _, err := Installed(executable); err == nil {
		t.Fatal("corrupt tool accepted")
	}
	_ = os.Remove(asset)
	if err := os.Symlink(node, asset); err == nil {
		if _, err := Installed(executable); err == nil {
			t.Fatal("redirected tool accepted")
		}
		_ = os.Remove(asset)
	}
	_ = os.WriteFile(asset, []byte("fixture"), 0o600)
	extra := filepath.Join(toolRoot, "node_modules", "unexpected.js")
	_ = os.WriteFile(extra, []byte("unlisted"), 0o600)
	if _, err := Installed(executable); err == nil || !strings.HasSuffix(err.Error(), ": node_modules/unexpected.js") {
		t.Fatalf("unlisted tool asset: %v", err)
	}
	_ = os.Remove(extra)
	assets[0]["path"] = "../escape"
	write()
	if _, err := Installed(executable); err == nil {
		t.Fatal("asset escaped its release directory")
	}
}

// File managers write metadata such as Finder's .DS_Store into any directory a
// user opens; only those regular files are tolerated beside the manifest.
func TestInstalledToolsIgnoreFileManagerMetadata(t *testing.T) {
	root := t.TempDir()
	tools := filepath.Join(root, "cli", "computer-tools")
	executable := filepath.Join(root, "daemon", "linger-computer-daemon")
	node := filepath.Join(root, "runtime", "bin", "node")
	if runtime.GOOS == "windows" {
		executable += ".exe"
		node += ".exe"
	}
	piBin := piEntry(executable)
	entries := append([]string{"node_modules/@playwright/mcp/cli.js", "extensions/pi-mcp.mjs", piBin}, quickJSAssets...)
	assets := make([]map[string]any, 0, len(entries))
	for _, name := range entries {
		file := filepath.Join(tools, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
		assets = append(assets, map[string]any{"path": name, "size_bytes": 7})
	}
	manifest, err := json.Marshal(map[string]any{"schema_version": 1, "versions": map[string]string{"playwright": "0.0.86", "pi": "1.5.2", "cua": "0.35.4", "quickjs": "3.6.2"}, "playwright_entry": entries[0], "pi_extension": entries[1], "pi_entry": piBin, "assets": assets})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tools, "manifest.json"), manifest, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(node), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(node, []byte("fixture"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".DS_Store", "node_modules/.DS_Store", "extensions/._pi-mcp.mjs", "Thumbs.db", "node_modules/@playwright/Desktop.ini"} {
		if err := os.WriteFile(filepath.Join(tools, filepath.FromSlash(name)), []byte("metadata"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if result, err := Installed(executable); err != nil || result == nil {
		t.Fatalf("installation with file manager metadata: %+v %v", result, err)
	}
	for _, name := range []string{"node_modules/._", "extensions/DS_Store"} {
		extra := filepath.Join(tools, filepath.FromSlash(name))
		if err := os.WriteFile(extra, []byte("unlisted"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Installed(executable); err == nil || !strings.HasSuffix(err.Error(), ": "+name) {
			t.Fatalf("unlisted %s: %v", name, err)
		}
		_ = os.Remove(extra)
	}
	link := filepath.Join(tools, "extensions", ".DS_Store")
	if err := os.Symlink(node, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if _, err := Installed(executable); err == nil || !strings.HasSuffix(err.Error(), ": extensions/.DS_Store") {
		t.Fatalf("linked .DS_Store: %v", err)
	}
}

// The installer links the bundle's runtime and cli/computer-tools to its
// deps-<sha16> directory; those links are the installed layout, not redirects.
func TestInstalledToolsFollowTheBundleDepsLinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the Windows installer extracts dependencies into the bundle")
	}
	root := t.TempDir()
	deps := filepath.Join(root, "deps-0123456789abcdef")
	bundle := filepath.Join(root, "lib-fedcba9876543210-1")
	entries := append([]string{"node_modules/@playwright/mcp/cli.js", "extensions/pi-mcp.mjs", "bin/pi"}, quickJSAssets...)
	assets := []map[string]any{}
	for _, name := range entries {
		p := filepath.Join(deps, "computer-tools", name)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte("fixture"))
		assets = append(assets, map[string]any{"path": name, "size_bytes": 7, "sha256": hex.EncodeToString(sum[:])})
	}
	data, _ := json.Marshal(map[string]any{"schema_version": 1, "versions": map[string]string{"playwright": "0.0.86", "pi": "1.5.2", "cua": "0.35.4", "quickjs": "3.6.2"}, "playwright_entry": entries[0], "pi_extension": entries[1], "pi_entry": entries[2], "assets": assets})
	if err := os.WriteFile(filepath.Join(deps, "computer-tools", "manifest.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	node := filepath.Join(deps, "runtime", "bin", "node")
	if err := os.MkdirAll(filepath.Dir(node), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(node, []byte("fixture"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(bundle, "cli"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../deps-0123456789abcdef/runtime", filepath.Join(bundle, "runtime")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../../deps-0123456789abcdef/computer-tools", filepath.Join(bundle, "cli", "computer-tools")); err != nil {
		t.Fatal(err)
	}
	result, err := Installed(filepath.Join(bundle, "daemon", "linger-computer-daemon"))
	if err != nil || result == nil {
		t.Fatalf("linked installation: %+v %v", result, err)
	}
}

func TestWindowsInstalledToolsUseExtractedBundle(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows bundle layout")
	}
	root := t.TempDir()
	tools := filepath.Join(root, "cli", "computer-tools")
	entries := append([]string{"node_modules/@playwright/mcp/cli.js", "extensions/pi-mcp.mjs", "bin/pi.exe"}, quickJSAssets...)
	assets := make([]map[string]any, 0, len(entries))
	for _, name := range entries {
		file := filepath.Join(tools, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
		assets = append(assets, map[string]any{"path": name, "size_bytes": 7})
	}
	manifest, err := json.Marshal(map[string]any{"schema_version": 1, "versions": map[string]string{"playwright": "0.0.86", "pi": "1.5.2", "cua": "0.35.4", "quickjs": "3.6.2"}, "playwright_entry": entries[0], "pi_extension": entries[1], "pi_entry": entries[2], "assets": assets})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tools, "manifest.json"), manifest, 0o600); err != nil {
		t.Fatal(err)
	}
	node := filepath.Join(root, "runtime", "bin", "node.exe")
	if err := os.MkdirAll(filepath.Dir(node), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(node, []byte("fixture"), 0o700); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(root, "daemon", "linger-computer-daemon.exe")
	result, err := Installed(executable)
	if err != nil || result == nil || result.NodePath != node || result.PiEntry != filepath.Join(tools, "bin", "pi.exe") || result.PiVersion != "1.5.2" {
		t.Fatalf("extracted installation: %+v %v", result, err)
	}
	if err := os.WriteFile(filepath.Join(tools, "unexpected.js"), []byte("unlisted"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Installed(executable); err == nil {
		t.Fatal("unlisted tool asset accepted")
	}
}

// The Desktop app runs the daemon from resources/computer/ and packages the
// tools as resources/cli/computer-tools and resources/runtime.
func TestInstalledToolsInTheDesktopLayout(t *testing.T) {
	// Installed resolves symlinks, and on macOS the temporary directory sits
	// behind the /var symlink.
	resources, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(resources, "computer", "linger-computer-daemon")
	if got := ToolsDirectory(executable); got != filepath.Join(resources, "cli", "computer-tools") {
		t.Fatalf("tools directory = %s", got)
	}
	if result, err := Installed(executable); result != nil || err != nil {
		t.Fatalf("desktop without tools: %+v %v", result, err)
	}
	tools := ToolsDirectory(executable)
	entries := append([]string{"node_modules/@playwright/mcp/cli.js", "extensions/pi-mcp.mjs", "bin/pi"}, quickJSAssets...)
	assets := make([]map[string]any, 0, len(entries))
	for _, name := range entries {
		file := filepath.Join(tools, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
		assets = append(assets, map[string]any{"path": name, "size_bytes": 7})
	}
	manifest, err := json.Marshal(map[string]any{"schema_version": 1, "versions": map[string]string{"playwright": "0.0.86", "pi": "1.5.2", "cua": "0.35.4", "quickjs": "3.6.2"}, "playwright_entry": entries[0], "pi_extension": entries[1], "pi_entry": entries[2], "assets": assets})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tools, "manifest.json"), manifest, 0o600); err != nil {
		t.Fatal(err)
	}
	node := filepath.Join(resources, "runtime", "bin", "node")
	if err := os.MkdirAll(filepath.Dir(node), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(node, []byte("fixture"), 0o700); err != nil {
		t.Fatal(err)
	}
	result, err := Installed(executable)
	if err != nil || result == nil || result.NodePath != node || result.PlaywrightEntry != filepath.Join(tools, filepath.FromSlash(entries[0])) || result.PiEntry != filepath.Join(tools, "bin", "pi") || result.PiVersion != "1.5.2" {
		t.Fatalf("desktop installation: %+v %v", result, err)
	}
}

// V2 Desktop shares a single Node.js 26 runtime via LINGER_TOOLS_NODE_PATH and
// can point the daemon at an externalized updatable computer-tools directory.
func TestInstalledToolsSupportSharedNodeAndExternalToolsEnv(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	externalTools := filepath.Join(root, "resources", "cli", "computer-tools")
	entries := append([]string{"node_modules/@playwright/mcp/cli.js", "extensions/pi-mcp.mjs", "bin/pi"}, quickJSAssets...)
	assets := make([]map[string]any, 0, len(entries))
	for _, name := range entries {
		file := filepath.Join(externalTools, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
		assets = append(assets, map[string]any{"path": name, "size_bytes": 7})
	}
	manifest, err := json.Marshal(map[string]any{"schema_version": 1, "versions": map[string]string{"playwright": "0.0.86", "pi": "1.5.2", "cua": "0.35.4", "quickjs": "3.6.2"}, "playwright_entry": entries[0], "pi_extension": entries[1], "pi_entry": entries[2], "assets": assets})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(externalTools, "manifest.json"), manifest, 0o600); err != nil {
		t.Fatal(err)
	}
	sharedNode := filepath.Join(root, "infra", "node", "bin", "node")
	if runtime.GOOS == "windows" {
		sharedNode += ".exe"
	}
	if err := os.MkdirAll(filepath.Dir(sharedNode), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedNode, []byte("fixture"), 0o700); err != nil {
		t.Fatal(err)
	}

	t.Setenv("LINGER_COMPUTER_TOOLS_DIR", externalTools)
	t.Setenv("LINGER_TOOLS_NODE_PATH", sharedNode)

	executable := filepath.Join(root, "store", "daemon", "linger-computer-daemon")
	if got := ToolsDirectory(executable); got != externalTools {
		t.Fatalf("ToolsDirectory override = %s, want %s", got, externalTools)
	}
	result, err := Installed(executable)
	if err != nil || result == nil {
		t.Fatalf("externalized installation failed: %+v %v", result, err)
	}
	if result.NodePath != sharedNode {
		t.Fatalf("NodePath = %s, want shared node %s", result.NodePath, sharedNode)
	}
	if result.PlaywrightEntry != filepath.Join(externalTools, filepath.FromSlash(entries[0])) {
		t.Fatalf("PlaywrightEntry = %s", result.PlaywrightEntry)
	}
}

func TestInstalledToolsDetectsBundledWindowsPowerShell(t *testing.T) {
	resources, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	stageFixture := func(daemonName, piName, nodeName string) string {
		tools := filepath.Join(resources, daemonName+"-root", "cli", "computer-tools")
		entries := append([]string{"node_modules/@playwright/mcp/cli.js", "extensions/pi-mcp.mjs", piName}, quickJSAssets...)
		assets := make([]map[string]any, 0, len(entries))
		for _, name := range entries {
			file := filepath.Join(tools, filepath.FromSlash(name))
			if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(file, []byte("fixture"), 0o600); err != nil {
				t.Fatal(err)
			}
			assets = append(assets, map[string]any{"path": name, "size_bytes": 7})
		}
		manifest, err := json.Marshal(map[string]any{
			"schema_version":   1,
			"versions":         map[string]string{"playwright": "0.0.86", "pi": "1.5.2", "cua": "0.35.4", "quickjs": "3.6.2"},
			"playwright_entry": entries[0], "pi_extension": entries[1], "pi_entry": entries[2], "assets": assets,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(tools, "manifest.json"), manifest, 0o600); err != nil {
			t.Fatal(err)
		}
		node := filepath.Join(resources, daemonName+"-root", "runtime", "bin", nodeName)
		if err := os.MkdirAll(filepath.Dir(node), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(node, []byte("fixture"), 0o700); err != nil {
			t.Fatal(err)
		}
		return filepath.Join(resources, daemonName+"-root", "computer", daemonName)
	}

	winExecutable := stageFixture("linger-computer-daemon.exe", "bin/pi.exe", "node.exe")
	result, err := Installed(winExecutable)
	if err != nil || result == nil || result.PowerShellPath != "" {
		t.Fatalf("without bundled pwsh = %+v, err=%v", result, err)
	}
	pwsh := filepath.Join(filepath.Dir(filepath.Dir(winExecutable)), "runtime", "pwsh", "pwsh.exe")
	if err := os.MkdirAll(filepath.Dir(pwsh), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pwsh, []byte("MZ"), 0o700); err != nil {
		t.Fatal(err)
	}
	result, err = Installed(winExecutable)
	if err != nil || result == nil || result.PowerShellPath != pwsh {
		t.Fatalf("with bundled pwsh = %+v, want %q, err=%v", result, pwsh, err)
	}

	// Externalized V2 Windows daemon still resolves Shell-bundled PowerShell 7
	// via LINGER_COMPUTER_TOOLS_DIR (resources/cli/computer-tools -> resources/runtime/pwsh).
	t.Run("externalized V2 Windows daemon resolves Shell pwsh via LINGER_COMPUTER_TOOLS_DIR", func(t *testing.T) {
		shellTools := filepath.Join(filepath.Dir(filepath.Dir(winExecutable)), "cli", "computer-tools")
		shellNode := filepath.Join(filepath.Dir(filepath.Dir(winExecutable)), "runtime", "bin", "node.exe")
		t.Setenv("LINGER_COMPUTER_TOOLS_DIR", shellTools)
		t.Setenv("LINGER_TOOLS_NODE_PATH", shellNode)
		storeExe := filepath.Join(resources, "store", "backend", "abc123", "computer-daemon", "linger-computer-daemon.exe")
		got, err := Installed(storeExe)
		if err != nil || got == nil || got.PowerShellPath != pwsh {
			t.Fatalf("externalized Windows pwsh = %+v, want %q, err=%v", got, pwsh, err)
		}
	})

	posixExecutable := stageFixture("linger-computer-daemon", "bin/pi", "node")
	posixPwsh := filepath.Join(filepath.Dir(filepath.Dir(posixExecutable)), "runtime", "pwsh", "pwsh.exe")
	if err := os.MkdirAll(filepath.Dir(posixPwsh), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(posixPwsh, []byte("MZ"), 0o700); err != nil {
		t.Fatal(err)
	}
	result, err = Installed(posixExecutable)
	if err != nil || result == nil || result.PowerShellPath != "" {
		t.Fatalf("non-Windows daemon unexpectedly set PowerShellPath: %+v, err=%v", result, err)
	}

	gitBash := filepath.Join(filepath.Dir(filepath.Dir(winExecutable)), "runtime", "git-bash", "bin", "bash.exe")
	if err := os.MkdirAll(filepath.Dir(gitBash), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(gitBash, []byte("MZ"), 0o700); err != nil {
		t.Fatal(err)
	}
	result, err = Installed(winExecutable)
	if err != nil || result == nil || result.GitBashPath != gitBash {
		t.Fatalf("with bundled git-bash = %+v, want %q, err=%v", result, gitBash, err)
	}
	t.Run("externalized V2 Windows daemon resolves Shell git-bash via LINGER_COMPUTER_TOOLS_DIR", func(t *testing.T) {
		shellTools := filepath.Join(filepath.Dir(filepath.Dir(winExecutable)), "cli", "computer-tools")
		shellNode := filepath.Join(filepath.Dir(filepath.Dir(winExecutable)), "runtime", "bin", "node.exe")
		t.Setenv("LINGER_COMPUTER_TOOLS_DIR", shellTools)
		t.Setenv("LINGER_TOOLS_NODE_PATH", shellNode)
		storeExe := filepath.Join(resources, "store", "backend", "abc123", "computer-daemon", "linger-computer-daemon.exe")
		got, err := Installed(storeExe)
		if err != nil || got == nil || got.GitBashPath != gitBash {
			t.Fatalf("externalized Windows git-bash = %+v, want %q, err=%v", got, gitBash, err)
		}
	})
	posixGitBash := filepath.Join(filepath.Dir(filepath.Dir(posixExecutable)), "runtime", "git-bash", "bin", "bash.exe")
	if err := os.MkdirAll(filepath.Dir(posixGitBash), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(posixGitBash, []byte("MZ"), 0o700); err != nil {
		t.Fatal(err)
	}
	result, err = Installed(posixExecutable)
	if err != nil || result == nil || result.GitBashPath != "" {
		t.Fatalf("non-Windows daemon unexpectedly set GitBashPath: %+v, err=%v", result, err)
	}
}

func TestIsLegacyWSLBashPath(t *testing.T) {
	for _, path := range []string{
		`C:\Windows\System32\bash.exe`,
		`c:/windows/system32/bash.exe`,
		`C:\Windows\SysWOW64\bash.exe`,
		`C:\Users\alice\AppData\Local\Microsoft\WindowsApps\bash.exe`,
	} {
		if !IsLegacyWSLBashPath(path) {
			t.Errorf("IsLegacyWSLBashPath(%q) = false, want true", path)
		}
	}
	for _, path := range []string{
		`C:\Program Files\Git\bin\bash.exe`,
		`C:\Users\alice\AppData\Local\Programs\Linger\resources\runtime\git-bash\bin\bash.exe`,
		"",
	} {
		if IsLegacyWSLBashPath(path) {
			t.Errorf("IsLegacyWSLBashPath(%q) = true, want false", path)
		}
	}
}

func TestResolveWindowsGitBashPriorityAndWSLExclusion(t *testing.T) {
	existing := map[string]bool{}
	stat := func(path string) bool { return existing[strings.ToLower(path)] }

	bundled := `C:\Linger\resources\runtime\git-bash\bin\bash.exe`
	progGit := `C:\Program Files\Git\bin\bash.exe`
	wslBash := `C:\Windows\System32\bash.exe`
	customGit := `D:\Tools\Git\bin\bash.exe`

	env := map[string]string{
		"ProgramFiles": `C:\Program Files`,
		"Path":         `C:\Windows\System32;D:\Tools\Git\bin`,
	}

	// Only WSL bash exists: must return empty (never pick WSL shim).
	existing[strings.ToLower(wslBash)] = true
	if got := resolveWindowsGitBashWithStat("", env, stat); got != "" {
		t.Fatalf("WSL-only resolve = %q, want empty", got)
	}

	// Non-WSL bash on PATH beats WSL bash earlier on PATH.
	existing[strings.ToLower(customGit)] = true
	if got := resolveWindowsGitBashWithStat("", env, stat); got != customGit {
		t.Fatalf("PATH fallback resolve = %q, want %q", got, customGit)
	}

	// Standard Program Files Git Bash beats arbitrary PATH entry.
	existing[strings.ToLower(progGit)] = true
	if got := resolveWindowsGitBashWithStat("", env, stat); got != progGit {
		t.Fatalf("ProgramFiles resolve = %q, want %q", got, progGit)
	}

	// Bundled PortableGit beats system Git Bash.
	existing[strings.ToLower(bundled)] = true
	if got := resolveWindowsGitBashWithStat(bundled, env, stat); got != bundled {
		t.Fatalf("bundled resolve = %q, want %q", got, bundled)
	}
}
