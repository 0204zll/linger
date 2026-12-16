package native

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func piSkillHintForDescription(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "SKILL.md")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return piSkillHintFromMarkdown(path)
}

func TestPiMinimalSkillIndexSharesHintBudget(t *testing.T) {
	dir := t.TempDir()
	writeSkill := func(name, description string) {
		t.Helper()
		skill := filepath.Join(dir, ".agents", "skills", name)
		if err := os.MkdirAll(skill, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(skill, "SKILL.md"), []byte("---\ndescription: "+description+"\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Two-byte runes cost more estimated tokens per byte than ASCII or CJK.
	for i := range 6 {
		writeSkill(fmt.Sprintf("doc-%03d", i), strings.Repeat("é", 160))
	}
	index := piMinimalSkillIndex(dir)
	if tokens := piTextTokens(index); tokens > 375 || len(index) > 1500 || !utf8.ValidString(index) {
		t.Fatalf("two-byte index = %d bytes, %d estimated tokens", len(index), tokens)
	}
	for i := range 6 {
		if !strings.Contains(index, fmt.Sprintf("\ndoc-%03d: é", i)) {
			t.Fatalf("skill %d lost its hint", i)
		}
	}

	for i := range 59 {
		writeSkill(fmt.Sprintf("doc-%03d", i), strings.Repeat("\u6587", 160))
	}
	writeSkill("doc-059", "Export PDF.")
	index = piMinimalSkillIndex(dir)
	if len(index) > 1500 || piTextTokens(index) > 375 || !utf8.ValidString(index) {
		t.Fatalf("invalid minimal index of %d bytes", len(index))
	}
	for i := range 59 {
		if !strings.Contains(index, fmt.Sprintf("\ndoc-%03d: \u6587", i)) {
			t.Fatalf("skill %d lost its hint", i)
		}
	}
	if !strings.Contains(index, "\ndoc-059: Export PDF\n") {
		t.Fatal("short hint at the end of the index was truncated")
	}

	// Names alone can exceed the budget. Every skill must still be discoverable.
	for i := 60; i < 100; i++ {
		writeSkill(fmt.Sprintf("doc-%03d-with-a-long-package-name", i), "Long name.")
	}
	index = piMinimalSkillIndex(dir)
	if strings.Count(index, "\ndoc-") != 100 || strings.Contains(index, ": ") {
		t.Fatal("expected all 100 names without hints")
	}
}

func TestPiSkillHintKeepsFirstSentenceRouting(t *testing.T) {
	description := "Draft content that will be sent to a recipient, such as an email body or message, before it is shared. Use for writing outbound text."
	hint := piSkillHintForDescription(t, "---\nname: canvas\ndescription: "+description+"\n---\n")
	want := "Draft content that will be sent to a recipient, such as an email body or message, before it is shared"
	if hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintCapsLongSentenceAtWordBoundary(t *testing.T) {
	description := strings.TrimSpace(strings.Repeat("alpha ", 60))
	hint := piSkillHintForDescription(t, "---\nname: long\ndescription: "+description+"\n---\n")
	if want := strings.TrimSpace(strings.Repeat("alpha ", 26)); hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintKeepsUnspacedCJKAfterPrefix(t *testing.T) {
	description := "PDF " + strings.Repeat("\u6587", 170)
	hint := piSkillHintForDescription(t, "---\ndescription: "+description+"\n---\n")
	if want := "PDF " + strings.Repeat("\u6587", 156); hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintKeepsWordEndingAtRuneLimit(t *testing.T) {
	want := strings.Repeat("alpha ", 26) + "beta"
	hint := piSkillHintForDescription(t, "---\ndescription: "+want+" gamma\n---\n")
	if hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintHardCutsUnbrokenToken(t *testing.T) {
	description := strings.Repeat("x", piSkillHintMaxRunes+40)
	hint := piSkillHintForDescription(t, "---\nname: token\ndescription: "+description+"\n---\n")
	if hint != description[:piSkillHintMaxRunes] {
		t.Fatalf("hint = %d runes, want the first %d runes", utf8.RuneCountInString(hint), piSkillHintMaxRunes)
	}
}

func TestPiSkillHintCJKPunctuation(t *testing.T) {
	for description, want := range map[string]string{
		"\u6574\u7406\u6587\u6863。\u5bfc\u51fa": "\u6574\u7406\u6587\u6863",
		"Export \u6587\u6863！then share":        "Export \u6587\u6863",
		"\u5bfc\u51fa PDF？\u4fdd\u5b58":         "\u5bfc\u51fa PDF",
		"\u6587\u6863，；：、":                      "\u6587\u6863",
	} {
		hint := piSkillHintForDescription(t, "---\ndescription: "+description+"\n---\n")
		if hint != want {
			t.Errorf("hint for %q = %q, want %q", description, hint, want)
		}
	}
}

func TestPiSkillHintCapsUnspacedCJKAt160Runes(t *testing.T) {
	description := strings.Repeat("\u6587", 200) + "。\u5bfc\u51fa"
	hint := piSkillHintForDescription(t, "---\ndescription: "+description+"\n---\n")
	if want := strings.Repeat("\u6587", 160); hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintEmptyOrInvalidFrontmatterIsEmpty(t *testing.T) {
	for name, content := range map[string]string{
		"missing frontmatter":  "# Just a heading\n",
		"empty description":    "---\nname: empty\ndescription: \"   \"\n---\n",
		"invalid yaml":         "---\nname: bad\ndescription: [unclosed\n---\n",
		"unterminated front":   "---\nname: open\ndescription: text\n",
		"invalid utf8 in meta": "---\nname: bytes\ndescription: \"\xff\"\n---\n",
	} {
		if hint := piSkillHintForDescription(t, content); hint != "" {
			t.Fatalf("%s: hint = %q, want empty", name, hint)
		}
	}
}

func TestPiSkillHintKeepsAbbreviationInsideSentence(t *testing.T) {
	description := "Use for X, e.g. docs. Other."
	hint := piSkillHintForDescription(t, "---\nname: abbrev\ndescription: "+description+"\n---\n")
	want := "Use for X, e.g. docs"
	if hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiFirstSentenceEndRules(t *testing.T) {
	cases := map[string]string{
		"First one. Second one.":       "First one.",
		"Use for X, e.g. docs. Other.": "Use for X, e.g. docs.",
		"Ready! 2 items follow.":       "Ready!",
		"Ends at the period.":          "Ends at the period.",
		"no terminator here":           "no terminator here",
		"Glued.Words stay put.":        "Glued.Words stay put.",
		"\u6587\u6863。\u5bfc\u51fa":    "\u6587\u6863。",
		"Ready！next":                   "Ready！",
		"PDF？\u5bfc\u51fa":             "PDF？",

		"Export files, e.g. PDF and DOCX. Next.": "Export files, e.g. PDF and DOCX.",
		"Use with U.S. Tax forms. Next.":         "Use with U.S. Tax forms.",
		"Read examples.md. Next.":                "Read examples.md.",
	}
	for input, want := range cases {
		if got := piFirstSentence(input); got != want {
			t.Errorf("piFirstSentence(%q) = %q, want %q", input, got, want)
		}
	}
}
