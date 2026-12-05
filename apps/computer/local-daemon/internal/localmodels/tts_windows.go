//go:build windows

package localmodels

import "os/exec"

var windowsTtsOrtFrontends = []windowsOrtFrontend{
	{name: "tts-kokoro", pthName: "_linger_sherpa_ort_preload.pth", content: windowsSpeechVenvPth},
	{name: "tts-moss", pthName: "_linger_ort_capi_preload.pth", content: windowsOrtCapiVenvPth},
	{name: "speech-sv", pthName: "_linger_sherpa_ort_preload.pth", content: windowsSpeechVenvPth},
}

func (t *TtsLibrary) ensureTtsPlatformPreload() string {
	return ensureOrtPlatformPreload(t.currentTool(), t.jobDirectory, windowsTtsOrtFrontends)
}

func (t *TtsLibrary) prepareTtsCommand(cmd *exec.Cmd) {
	prepareOrtCommand(cmd, t.ensureTtsPlatformPreload())
}
