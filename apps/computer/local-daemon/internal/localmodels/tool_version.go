package localmodels

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

const (
	maxToolManifestBytes = 4 << 20
	maxToolPackageBytes  = 64 << 10
	maxToolInitPyBytes   = 16 << 10
)

var (
	toolInitVersionPattern = regexp.MustCompile(`(?m)^\s*__version__\s*=\s*["']([^"'\r\n]+)["']`)

	toolVersionMu    sync.Mutex
	toolVersionCache = make(map[toolVersionCacheKey]string)
)

type toolVersionCacheKey struct {
	python    string
	moduleDir string
	stateDir  string
}

type toolManifestDoc struct {
	Version     string            `json:"version"`
	ToolVersion string            `json:"tool_version"`
	Subcommands []string          `json:"subcommands"`
	Assets      map[string]string `json:"assets"`
}

func (t *Tool) versionCacheKey() toolVersionCacheKey {
	if t == nil {
		return toolVersionCacheKey{}
	}
	return toolVersionCacheKey{
		python:    filepath.Clean(strings.TrimSpace(t.Python)),
		moduleDir: filepath.Clean(strings.TrimSpace(t.ModuleDirectory)),
		stateDir:  filepath.Clean(strings.TrimSpace(t.StateDirectory)),
	}
}

// CachedVersion returns the memoized localmodels version for this Tool, or "".
func (t *Tool) CachedVersion() string {
	if t == nil {
		return ""
	}
	key := t.versionCacheKey()
	if key.python == "." && key.moduleDir == "." && key.stateDir == "." {
		return ""
	}
	toolVersionMu.Lock()
	v := toolVersionCache[key]
	toolVersionMu.Unlock()
	return v
}

// CacheVersion stores a non-empty localmodels version in memory for this Tool.
func (t *Tool) CacheVersion(version string) {
	if t == nil {
		return
	}
	normalized := normalizeToolVersion(version)
	if normalized == "" {
		return
	}
	key := t.versionCacheKey()
	if key.python == "." && key.moduleDir == "." && key.stateDir == "." {
		return
	}
	toolVersionMu.Lock()
	toolVersionCache[key] = normalized
	toolVersionMu.Unlock()
}

// normalizeToolVersion accepts PEP 440 versions as-is and converts npm kit
// prerelease strings such as "0.1.0-dev.103" into "0.1.0.dev103".
func normalizeToolVersion(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if _, ok := parsePEP440Version(trimmed); ok {
		return trimmed
	}
	if strings.Contains(trimmed, "-dev.") {
		candidate := strings.Replace(trimmed, "-dev.", ".dev", 1)
		if _, ok := parsePEP440Version(candidate); ok {
			return candidate
		}
	}
	return trimmed
}

func (t *Tool) manifestCandidatePaths() []string {
	if t == nil {
		return nil
	}
	candidates := make([]string, 0, 3)
	add := func(path string) {
		if path == "" || slices.Contains(candidates, path) {
			return
		}
		candidates = append(candidates, path)
	}
	if modDir := strings.TrimSpace(t.ModuleDirectory); modDir != "" {
		cleanMod := filepath.Clean(modDir)
		add(filepath.Join(cleanMod, "tool.json"))
		add(filepath.Join(filepath.Dir(cleanMod), "tool.json"))
	}
	if stateDir := strings.TrimSpace(t.StateDirectory); stateDir != "" {
		cleanState := filepath.Clean(stateDir)
		add(filepath.Join(filepath.Dir(cleanState), "tool.json"))
	}
	return candidates
}

func readToolManifest(path string) (toolManifestDoc, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return toolManifestDoc{}, false
	}
	raw, err := readBounded(path, maxToolManifestBytes)
	if err != nil {
		return toolManifestDoc{}, false
	}
	var doc toolManifestDoc
	if json.Unmarshal(raw, &doc) != nil {
		return toolManifestDoc{}, false
	}
	return doc, true
}

func readPackageJSONVersion(kitDir string) string {
	path := filepath.Join(kitDir, "package.json")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	raw, err := readBounded(path, maxToolPackageBytes)
	if err != nil {
		return ""
	}
	var doc struct {
		Version string `json:"version"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return ""
	}
	return normalizeToolVersion(doc.Version)
}

func readInitPyVersion(moduleDir string) string {
	if strings.TrimSpace(moduleDir) == "" {
		return ""
	}
	path := filepath.Join(filepath.Clean(moduleDir), "localmodels", "__init__.py")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	raw, err := readBounded(path, maxToolInitPyBytes)
	if err != nil {
		return ""
	}
	match := toolInitVersionPattern.FindSubmatch(raw)
	if len(match) < 2 {
		return ""
	}
	return normalizeToolVersion(string(match[1]))
}

// VersionFromDisk reads the installed localmodels version from local kit
// metadata (tool.json, sibling package.json, or localmodels/__init__.py) in
// pure Go without spawning Python.
func (t *Tool) VersionFromDisk() string {
	if t == nil {
		return ""
	}
	for _, manifestPath := range t.manifestCandidatePaths() {
		doc, ok := readToolManifest(manifestPath)
		if !ok {
			continue
		}
		if v := normalizeToolVersion(doc.Version); v != "" {
			return v
		}
		if v := normalizeToolVersion(doc.ToolVersion); v != "" {
			return v
		}
		if v := readPackageJSONVersion(filepath.Dir(manifestPath)); v != "" {
			return v
		}
	}
	return readInitPyVersion(t.ModuleDirectory)
}

// CachedOrDiskVersion returns the memoized tool version, populating the cache
// from on-disk kit metadata when available without running Python.
func (t *Tool) CachedOrDiskVersion() string {
	if t == nil {
		return ""
	}
	if cached := t.CachedVersion(); cached != "" {
		return cached
	}
	if disk := t.VersionFromDisk(); disk != "" {
		t.CacheVersion(disk)
		return disk
	}
	return ""
}

// Version returns the installed localmodels version, reading the in-memory
// cache and tool.json / kit metadata first and falling back to Python
// `library status --json` only when no on-disk version is present.
func (t *Tool) Version(ctx context.Context, environment map[string]string, tempDir string) (string, bool) {
	if t == nil {
		return "", false
	}
	if v := t.CachedOrDiskVersion(); v != "" {
		return v, true
	}
	if !t.installed() {
		return "", false
	}
	args := t.arguments(Action{Name: ActionRefresh})
	stdout, _, exitCode, err := t.runBuffered(ctx, environment, tempDir, "tool-version", maxEventLine, args, nil)
	if err != nil || exitCode != 0 {
		return "", false
	}
	var doc struct {
		Schema      string `json:"schema"`
		ToolVersion string `json:"tool_version"`
	}
	if json.Unmarshal(stdout, &doc) != nil || doc.Schema != statusSchema {
		return "", false
	}
	v := normalizeToolVersion(doc.ToolVersion)
	if v == "" {
		return "", false
	}
	t.CacheVersion(v)
	return v, true
}

// HasSubcommandFromDisk checks whether the installed kit's tool.json manifest
// or module tree includes the CLI module for subcommand ("speech" or "tts")
// without spawning Python. known is false when neither manifest assets nor a
// Python module tree is present on disk (e.g., synthetic test fixtures).
func (t *Tool) HasSubcommandFromDisk(subcommand string) (supported bool, known bool) {
	if t == nil || subcommand == "" {
		return false, false
	}
	var cliModule string
	switch subcommand {
	case "speech":
		cliModule = "localmodels/speech_cli.py"
	case "tts":
		cliModule = "localmodels/tts_cli.py"
	default:
		return false, false
	}

	for _, manifestPath := range t.manifestCandidatePaths() {
		doc, ok := readToolManifest(manifestPath)
		if !ok {
			continue
		}
		if len(doc.Subcommands) > 0 {
			return slices.Contains(doc.Subcommands, subcommand), true
		}
		if len(doc.Assets) > 0 {
			isLocalmodelsManifest := false
			hasCLI := false
			for asset := range doc.Assets {
				normalized := strings.ReplaceAll(asset, `\`, "/")
				if normalized == "localmodels/__main__.py" || strings.HasSuffix(normalized, "/localmodels/__main__.py") ||
					normalized == "localmodels/library_cli.py" || strings.HasSuffix(normalized, "/localmodels/library_cli.py") {
					isLocalmodelsManifest = true
				}
				if normalized == cliModule || strings.HasSuffix(normalized, "/"+cliModule) {
					hasCLI = true
				}
			}
			if isLocalmodelsManifest || hasCLI {
				return hasCLI, true
			}
		}
	}

	if modDir := strings.TrimSpace(t.ModuleDirectory); modDir != "" {
		cleanMod := filepath.Clean(modDir)
		mainPy := filepath.Join(cleanMod, "localmodels", "__main__.py")
		if info, err := os.Lstat(mainPy); err == nil && info.Mode().IsRegular() {
			cliPath := filepath.Join(cleanMod, filepath.FromSlash(cliModule))
			cliInfo, cliErr := os.Lstat(cliPath)
			return cliErr == nil && cliInfo.Mode().IsRegular(), true
		}
	}
	return false, false
}
