package native

import (
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

// piMinimalSkillsMaxContextWindow matches MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW
// in apps/node-services/src/agent/prompt/instruction-tier.ts: models at or below
// this window omit Pi's full-description --skill expansion and read a compact
// inline skill index instead. Keep both constants equal.
// Note: disabling micro_prefix on the Local Computer Daemon reverts only this
// local Pi skill-index cutoff to 16K; Agent Service's server-side 32K minimal
// prompt tier remains a static cross-service baseline.
const piMinimalSkillsMaxContextWindow = 32 * 1024
const piLegacyMinimalSkillsMaxContextWindow = 16 * 1024

const (
	piSkillFrontmatterReadLimit = 16 * 1024
	piSkillHintMaxRunes         = 160
)

func usesMinimalSkillIndex(spec RunSpec) bool {
	limit := piMinimalSkillsMaxContextWindow
	if spec.DisableMicroPrefix {
		limit = piLegacyMinimalSkillsMaxContextWindow
	}
	return spec.ContextWindow > 0 && spec.ContextWindow <= limit
}

// piEffectiveSystemPrompt returns spec.SystemPrompt with the compact skill
// index appended at the end (after StaticPrefixEndMarker) for 16K-class models.
// Keeping it after the marker preserves KV prefix alignment with warmup.
func piEffectiveSystemPrompt(spec RunSpec) string {
	if !usesMinimalSkillIndex(spec) {
		return spec.SystemPrompt
	}
	index := piMinimalSkillIndex(spec.Dir)
	if index == "" {
		return spec.SystemPrompt
	}
	if strings.TrimSpace(spec.SystemPrompt) == "" {
		return index
	}
	return strings.TrimRight(spec.SystemPrompt, "\n") + "\n\n" + index
}

func piMinimalSkillIndex(dir string) string {
	if strings.TrimSpace(dir) == "" {
		return ""
	}
	skillsDir := filepath.Join(dir, ".agents", "skills")
	entries, err := os.ReadDir(skillsDir)
	if err != nil {
		return ""
	}
	var lines []string
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		skillFile := filepath.Join(skillsDir, name, "SKILL.md")
		info, statErr := os.Stat(skillFile)
		if statErr != nil || info.IsDir() {
			continue
		}
		hint := piSkillHintFromMarkdown(skillFile)
		if hint != "" {
			lines = append(lines, name+": "+hint)
		} else {
			lines = append(lines, name)
		}
	}
	if len(lines) == 0 {
		return ""
	}
	slices.Sort(lines)
	return "<skills>\nRead .agents/skills/<name>/SKILL.md when a task matches:\n" + strings.Join(lines, "\n") + "\n</skills>"
}

func piSkillHintFromMarkdown(skillFile string) string {
	file, err := os.Open(skillFile)
	if err != nil {
		return ""
	}
	defer file.Close()
	buf, err := io.ReadAll(io.LimitReader(file, piSkillFrontmatterReadLimit))
	if err != nil {
		return ""
	}
	text := strings.ReplaceAll(string(buf), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return ""
	}
	end := strings.Index(text[4:], "\n---\n")
	if end < 0 && strings.HasSuffix(text, "\n---") {
		end = len(text) - 4 - len("\n---")
	}
	if end <= 0 {
		return ""
	}
	frontmatter := text[4 : 4+end]
	if !utf8.ValidString(frontmatter) {
		return ""
	}
	var fm struct {
		Description string `yaml:"description"`
	}
	if err := yaml.Unmarshal([]byte(frontmatter), &fm); err != nil {
		return ""
	}
	description := strings.Join(strings.Fields(fm.Description), " ")
	hint := piFirstSentence(description)
	runes := []rune(hint)
	if len(runes) > piSkillHintMaxRunes {
		hint = string(runes[:piSkillHintMaxRunes])
		// Keep complete words and avoid discarding long stretches of unspaced text.
		if runes[piSkillHintMaxRunes] != ' ' {
			if i := strings.LastIndexByte(hint, ' '); i >= 0 && utf8.RuneCountInString(hint[i+1:]) <= 32 {
				hint = hint[:i]
			}
		}
	}
	return strings.TrimRight(hint, " \t\r\n.,;:-–—。！？，；：、")
}

// piFirstSentence includes the terminator. CJK marks need no following space.
// For ASCII marks, require a gap and an uppercase letter or digit to keep
// abbreviations such as "e.g. docs" intact.
func piFirstSentence(text string) string {
	for i, r := range text {
		switch r {
		case '。', '！', '？':
			return text[:i+utf8.RuneLen(r)]
		case '.', '!', '?':
			rest := text[i+1:]
			trimmed := strings.TrimLeftFunc(rest, unicode.IsSpace)
			if len(trimmed) == len(rest) || trimmed == "" {
				continue
			}
			if next, _ := utf8.DecodeRuneInString(trimmed); unicode.IsUpper(next) || unicode.IsDigit(next) {
				return text[:i+1]
			}
		}
	}
	return text
}
