//go:build windows

package localmodels

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Windows 11 ships an older onnxruntime.dll in System32. When Electron launches
// the Daemon with PreferSystem32Images enabled, child Python workers inherit
// that mitigation and native ORT extensions resolve System32's older DLL unless
// the venv's own onnxruntime.dll is preloaded by absolute path first.
const windowsSpeechSiteCustomize = `import ctypes, os, sys
if sys.platform == "win32":
    for _p in list(sys.path):
        if not _p:
            continue
        for _rel in (("sherpa_onnx", "lib", "onnxruntime.dll"), ("onnxruntime", "capi", "onnxruntime.dll")):
            _d = os.path.join(_p, *_rel)
            if os.path.isfile(_d):
                try:
                    if hasattr(os, "add_dll_directory"):
                        os.add_dll_directory(os.path.dirname(_d))
                    ctypes.WinDLL(_d)
                except OSError:
                    pass
                break
`

const windowsSpeechVenvPth = "import ctypes, os, sys; _d = os.path.join(sys.prefix, \"Lib\", \"site-packages\", \"sherpa_onnx\", \"lib\", \"onnxruntime.dll\"); (ctypes.WinDLL(_d) if (sys.platform == \"win32\" and os.path.isfile(_d)) else None)\n"

const windowsOrtCapiVenvPth = "import ctypes, os, sys; _d = os.path.join(sys.prefix, \"Lib\", \"site-packages\", \"onnxruntime\", \"capi\", \"onnxruntime.dll\"); ((os.add_dll_directory(os.path.dirname(_d)) if hasattr(os, \"add_dll_directory\") else None), ctypes.WinDLL(_d)) if (sys.platform == \"win32\" and os.path.isfile(_d)) else None\n"

type windowsOrtFrontend struct {
	name    string
	pthName string
	content string
}

var windowsSpeechOrtFrontends = []windowsOrtFrontend{
	{name: "speech-sv", pthName: "_linger_sherpa_ort_preload.pth", content: windowsSpeechVenvPth},
}

func ortPreloadDir(tool *Tool, jobDirectory string) string {
	if tool != nil && tool.StateDirectory != "" {
		return filepath.Join(tool.StateDirectory, "speech-preload")
	}
	if jobDirectory != "" {
		return filepath.Join(jobDirectory, "speech-preload")
	}
	return ""
}

func ensureOrtPlatformPreload(tool *Tool, jobDirectory string, frontends []windowsOrtFrontend) string {
	preloadDir := ortPreloadDir(tool, jobDirectory)
	if preloadDir != "" {
		if err := os.MkdirAll(preloadDir, 0o700); err == nil {
			writeFileIfChanged(filepath.Join(preloadDir, "sitecustomize.py"), []byte(windowsSpeechSiteCustomize))
		} else {
			preloadDir = ""
		}
	}
	if tool != nil && tool.BaseDirectory != "" {
		for _, frontend := range frontends {
			sitePackages := filepath.Join(tool.BaseDirectory, "frontends", frontend.name, "Lib", "site-packages")
			if dirExists(sitePackages) {
				writeFileIfChanged(filepath.Join(sitePackages, frontend.pthName), []byte(frontend.content))
			}
		}
	}
	return preloadDir
}

func prepareOrtCommand(cmd *exec.Cmd, preloadDir string) {
	if preloadDir == "" {
		return
	}
	sep := string(os.PathListSeparator)
	for i, entry := range cmd.Env {
		key, val, ok := strings.Cut(entry, "=")
		if !ok || !strings.EqualFold(key, "PYTHONPATH") {
			continue
		}
		if val == "" {
			cmd.Env[i] = key + "=" + preloadDir
		} else if !pathListContains(val, preloadDir) {
			cmd.Env[i] = key + "=" + preloadDir + sep + val
		}
		return
	}
	cmd.Env = append(cmd.Env, "PYTHONPATH="+preloadDir)
}

func (s *SpeechLibrary) ensureSpeechPlatformPreload() string {
	return ensureOrtPlatformPreload(s.currentTool(), s.jobDirectory, windowsSpeechOrtFrontends)
}

func (s *SpeechLibrary) prepareSpeechCommand(cmd *exec.Cmd) {
	prepareOrtCommand(cmd, s.ensureSpeechPlatformPreload())
}

func pathListContains(list, target string) bool {
	cleaned := strings.ToLower(filepath.Clean(target))
	for _, entry := range filepath.SplitList(list) {
		if strings.TrimSpace(entry) == "" {
			continue
		}
		if strings.ToLower(filepath.Clean(entry)) == cleaned {
			return true
		}
	}
	return false
}

func writeFileIfChanged(path string, content []byte) {
	if existing, err := os.ReadFile(path); err == nil && bytes.Equal(existing, content) {
		return
	}
	_ = os.WriteFile(path, content, 0o600)
}
