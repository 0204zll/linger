//go:build windows

package localmodels

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func (t *TtsLibrary) ttsPreloadDir() string {
	if t.tool != nil && t.tool.StateDirectory != "" {
		return filepath.Join(t.tool.StateDirectory, "speech-preload")
	}
	if t.jobDirectory != "" {
		return filepath.Join(t.jobDirectory, "speech-preload")
	}
	return ""
}

func (t *TtsLibrary) ensureTtsPlatformPreload() string {
	preloadDir := t.ttsPreloadDir()
	if preloadDir != "" {
		if err := os.MkdirAll(preloadDir, 0o700); err == nil {
			writeFileIfChanged(filepath.Join(preloadDir, "sitecustomize.py"), []byte(windowsSpeechSiteCustomize))
		} else {
			preloadDir = ""
		}
	}
	if t.tool != nil && t.tool.BaseDirectory != "" {
		for _, frontend := range []string{"tts-kokoro", "tts-moss", "speech-sv"} {
			sitePackages := filepath.Join(t.tool.BaseDirectory, "frontends", frontend, "Lib", "site-packages")
			if dirExists(sitePackages) {
				writeFileIfChanged(filepath.Join(sitePackages, "_linger_sherpa_ort_preload.pth"), []byte(windowsSpeechVenvPth))
			}
		}
	}
	return preloadDir
}

func (t *TtsLibrary) prepareTtsCommand(cmd *exec.Cmd) {
	preloadDir := t.ensureTtsPlatformPreload()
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
