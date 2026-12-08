package native

import (
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

// piMinimalSkillsMaxContextWindow matches MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW
// in apps/node-services/src/agent/prompt/instruction-tier.ts: models at or below
// this window omit Pi's full-description --skill expansion and read a compact
// inline skill index instead. Keep both constants equal.
const piMinimalSkillsMaxContextWindow = 32 * 1024
const piLegacyMinimalSkillsMaxContextWindow = 16 * 1024

const (
	piSkillFrontmatterReadLimit = 16 * 1024
	piSkillHintMaxWords         = 7
	piSkillHintMaxRunes         = 56
)

func piMicroPrefixEnabled(rawFeatures string) bool {
	trimmed := strings.TrimSpace(strings.ToLower(rawFeatures))
	if trimmed == "" || trimmed == "all" {
		return true
	}
	if trimmed == "off" || trimmed == "none" || trimmed == "0" || trimmed == "false" {
		return false
	}
	tokens := strings.Split(trimmed, ",")
	hasPositiveAllowlist := false
	for _, raw := range tokens {
		t := strings.TrimSpace(raw)
		if t == "" || t == "all" || strings.HasPrefix(t, "-") || strings.HasPrefix(t, "!") {
			continue
		}
		hasPositiveAllowlist = true
		break
	}
	enabled := !hasPositiveAllowlist
	for _, raw := range tokens {
		t := strings.TrimSpace(raw)
		switch t {
		case "", "all":
			if t == "all" {
				enabled = true
			}
		case "off", "none", "0", "false":
			enabled = false
		case "-micro_prefix", "!micro_prefix":
			enabled = false
		case "micro_prefix", "+micro_prefix":
			enabled = true
		}
	}
	return enabled
}

func usesMinimalSkillIndex(spec RunSpec) bool {
	limit := piMinimalSkillsMaxContextWindow
	if !piMicroPrefixEnabled(spec.UIFeatures) {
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
	words := strings.Fields(fm.Description)
	if len(words) == 0 {
		return ""
	}
	if len(words) > piSkillHintMaxWords {
		words = words[:piSkillHintMaxWords]
	}
	hint := strings.Join(words, " ")
	runes := []rune(hint)
	if len(runes) > piSkillHintMaxRunes {
		hint = string(runes[:piSkillHintMaxRunes])
	}
	return strings.TrimRight(hint, " \t\r\n.,;:-–—")
}
