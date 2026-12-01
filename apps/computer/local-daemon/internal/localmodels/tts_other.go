//go:build !windows

package localmodels

import "os/exec"

func (t *TtsLibrary) ensureTtsPlatformPreload() string {
	return ""
}

func (t *TtsLibrary) prepareTtsCommand(_ *exec.Cmd) {}
