package voice

import (
	"strings"
	"unicode"
)

// NormalizeCaptureTranscript classifies a Capture transcript before it is stored.
func NormalizeCaptureTranscript(text string) string {
	// Ignore formatting-only windows from both live and recovered speech.
	// Keep the existing key for accepted speech so earlier observations can be retried.
	if strings.TrimFunc(text, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsPunct(r) || r == '\ufeff'
	}) == "" {
		return ""
	}
	return strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\t', '\n', '\r', '。', '！', '？', '，', ',', '.', '!', '?', '：', ':':
			return -1
		default:
			return r
		}
	}, text)
}
