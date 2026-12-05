package localtools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func extractSharedMacQueryBlock(t *testing.T, src, name string) string {
	t.Helper()
	const beginMarker = "// BEGIN LINGER_MAC_CG_QUERY"
	const endMarker = "// END LINGER_MAC_CG_QUERY"
	start := strings.Index(src, beginMarker)
	end := strings.Index(src, endMarker)
	if start < 0 || end < 0 || end <= start {
		t.Fatalf("%s missing shared query markers", name)
	}
	return src[start : end+len(endMarker)]
}

func TestMacCGQueryEmbeddedSwiftMatchesWindowShareQueryHandler(t *testing.T) {
	windowShareSwiftPath := filepath.Join("..", "..", "..", "..", "..", "desktop", "packaging", "mac", "linger-window-share.swift")
	wsRaw, err := os.ReadFile(windowShareSwiftPath)
	if err != nil {
		t.Fatalf("read %s: %v", windowShareSwiftPath, err)
	}
	embeddedSwiftPath := "mac_cg_query_darwin.swift"
	embeddedRaw, err := os.ReadFile(embeddedSwiftPath)
	if err != nil {
		t.Fatalf("read %s: %v", embeddedSwiftPath, err)
	}
	wsSrc := string(wsRaw)
	embeddedSrc := string(embeddedRaw)

	wsBlock := extractSharedMacQueryBlock(t, wsSrc, "linger-window-share.swift")
	embeddedBlock := extractSharedMacQueryBlock(t, embeddedSrc, "mac_cg_query_darwin.swift")
	if wsBlock != embeddedBlock {
		t.Fatal("shared query-daemon block drifted between linger-window-share.swift and mac_cg_query_darwin.swift")
	}

	for _, forbidden := range []string{"ScreenCaptureKit", "SCStream", "NSApplication.shared"} {
		if strings.Contains(embeddedSrc, forbidden) {
			t.Fatalf("mac_cg_query_darwin.swift must not reference %q", forbidden)
		}
	}
	if !strings.Contains(embeddedSrc, "(w[kCGWindowIsOnscreen as String] as? Bool) == true") {
		t.Fatal("queryWindowDisplayInfo must treat omitted kCGWindowIsOnscreen as off-screen")
	}

	queryIdx := strings.Index(wsSrc, `CommandLine.arguments.dropFirst().contains("--query-daemon")`)
	appIdx := strings.Index(wsSrc, "NSApplication.shared")
	if queryIdx < 0 || appIdx < 0 || queryIdx > appIdx {
		t.Fatalf("linger-window-share.swift must handle --query-daemon via dropFirst() before NSApplication.shared (queryIdx=%d appIdx=%d)", queryIdx, appIdx)
	}
}
