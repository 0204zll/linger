//go:build !windows

package localmodels

import "os/exec"

func (s *SpeechLibrary) ensureSpeechPlatformPreload() string {
	return ""
}

func (s *SpeechLibrary) prepareSpeechCommand(_ *exec.Cmd) {}
