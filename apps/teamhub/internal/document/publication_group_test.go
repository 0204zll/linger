package document

import (
	"bytes"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestExtractTextExcerpt(t *testing.T) {
	t.Run("strips frontmatter, redundant heading, markdown formatting, and code fences", func(t *testing.T) {
		raw := "\uFEFF---\ntitle: Test\ntags: [qa]\n---\n\n# 01-desktop-install\n\n```bash\necho skip\n```\n\nCovers **macOS**, _Windows_, and [Linux](https://example.test) install checklists.\n- Upgrade retention check\n"
		got := ExtractTextExcerpt("text/markdown", "01-desktop-install.md", []byte(raw))
		want := "Covers macOS, _Windows_, and Linux install checklists. Upgrade retention check"
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	})

	t.Run("handles UTF-8 truncation boundary cleanly", func(t *testing.T) {
		repeated := strings.Repeat("\u4e2d\u6587\u6d4b\u8bd5", 100)
		// Cut in the middle of a 3-byte UTF-8 rune.
		raw := []byte(repeated)[:199]
		got := ExtractTextExcerpt("text/plain", "notes.txt", raw)
		if !utf8.ValidString(got) {
			t.Fatalf("expected valid UTF-8, got %q", got)
		}
		if got == "" {
			t.Fatal("expected non-empty excerpt")
		}
		if runes := utf8.RuneCountInString(got); runes > ExcerptMaxRunes {
			t.Fatalf("expected <= %d runes, got %d", ExcerptMaxRunes, runes)
		}
	})

	t.Run("truncates long text with ellipsis", func(t *testing.T) {
		long := strings.Repeat("word ", 60)
		got := ExtractTextExcerpt("text/plain", "readme.txt", []byte(long))
		if !strings.HasSuffix(got, "\u2026") {
			t.Fatalf("expected ellipsis suffix, got %q", got)
		}
		if runes := utf8.RuneCountInString(got); runes > ExcerptMaxRunes {
			t.Fatalf("expected <= %d runes, got %d", ExcerptMaxRunes, runes)
		}
	})

	t.Run("ignores binary payloads and non-text media types", func(t *testing.T) {
		if got := ExtractTextExcerpt("image/png", "shot.png", []byte("not-text")); got != "" {
			t.Fatalf("expected empty for image/png, got %q", got)
		}
		if got := ExtractTextExcerpt("text/plain", "weird.txt", bytes.Join([][]byte{[]byte("hi"), {0}, []byte("there")}, nil)); got != "" {
			t.Fatalf("expected empty for NUL bytes, got %q", got)
		}
	})
}

func TestSanitizeArchiveRootName(t *testing.T) {
	cases := []struct {
		raw, fallback, want string
	}{
		{"linger-test-map-v3.8", "group_1", "linger-test-map-v3.8"},
		{"room_1/sub/docs", "group_1", "docs"},
		{"..\\..\\evil:dir*", "group_1", "evil_dir_"},
		{"..", "group_1", "group_1"},
		{"...", "...", "folder"},
	}
	for _, tc := range cases {
		if got := SanitizeArchiveRootName(tc.raw, tc.fallback); got != tc.want {
			t.Errorf("SanitizeArchiveRootName(%q, %q) = %q, want %q", tc.raw, tc.fallback, got, tc.want)
		}
	}
}

func TestSanitizeArchiveEntryPath(t *testing.T) {
	used := map[string]int{}
	p1, err := SanitizeArchiveEntryPath("docs/00-index.md", "00-index.md", used)
	if err != nil || p1 != "docs/00-index.md" {
		t.Fatalf("unexpected p1=%q err=%v", p1, err)
	}
	// Case-insensitive collision is disambiguated cleanly.
	p2, err := SanitizeArchiveEntryPath("docs/00-INDEX.md", "00-INDEX.md", used)
	if err != nil || p2 != "docs/00-INDEX (2).md" {
		t.Fatalf("unexpected p2=%q err=%v", p2, err)
	}

	for _, bad := range []string{
		"",
		"/etc/passwd",
		"../secret.txt",
		"a/../../secret.txt",
		"C:/windows/system32/cmd.exe",
		"foo\x00bar.txt",
		"./hidden.md",
	} {
		if got, err := SanitizeArchiveEntryPath(bad, "fallback.txt", map[string]int{}); err == nil {
			t.Errorf("expected error for unsafe path %q, got %q", bad, got)
		}
	}
}
