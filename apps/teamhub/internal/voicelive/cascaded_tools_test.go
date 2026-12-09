package voicelive

import (
	"regexp"
	"slices"
	"strings"
	"testing"
)

func TestCascadedDescriptionsAreCompactAndPreserveToolContracts(t *testing.T) {
	served := slices.Concat(Tools, []Tool{BrowserTool}, AppTools)
	servedByName := make(map[string]Tool, len(served))
	for _, tool := range served {
		servedByName[tool.Name] = tool
	}
	for name := range cascadedToolDescriptions {
		if _, ok := servedByName[name]; !ok {
			t.Fatalf("cascadedToolDescriptions has unknown tool %q", name)
		}
	}

	snakeIdent := regexp.MustCompile(`\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b`)
	formatMarkers := []string{"document-asset:", "YYYY-MM-DD", "RFC 3339", "HH:MM", "./playground"}
	const maxCompactRunes = 950
	totalChars := 0
	for _, tool := range served {
		compact := CascadedDescription(tool)
		if strings.TrimSpace(compact) == "" {
			t.Fatalf("tool %q has empty CascadedDescription", tool.Name)
		}
		if len(compact) > len(tool.Description) {
			t.Errorf("tool %q CascadedDescription (%d bytes) is longer than full Description (%d bytes)", tool.Name, len(compact), len(tool.Description))
		}
		if len([]rune(compact)) > maxCompactRunes {
			t.Errorf("tool %q CascadedDescription is %d runes (> %d): %s", tool.Name, len([]rune(compact)), maxCompactRunes, compact)
		}
		totalChars += len(compact)

		// Every snake_case identifier (error code, status, parameter, or sibling
		// tool) present in the full xAI description must stay present in the
		// cascaded description so text LLMs never lose an operational contract.
		for _, token := range snakeIdent.FindAllString(tool.Description, -1) {
			if !strings.Contains(compact, token) {
				t.Errorf("tool %q CascadedDescription dropped identifier %q", tool.Name, token)
			}
		}
		for _, marker := range formatMarkers {
			if strings.Contains(tool.Description, marker) && !strings.Contains(compact, marker) {
				t.Errorf("tool %q CascadedDescription dropped format marker %q", tool.Name, marker)
			}
		}
	}
	t.Logf("total CascadedDescription chars across %d tools = %d", len(served), totalChars)
	if totalChars > 22000 {
		t.Fatalf("total CascadedDescription chars across %d tools = %d (> 22000)", len(served), totalChars)
	}
	if got := CascadedDescription(Tool{Name: "custom_unlisted", Description: "Fallback text."}); got != "Fallback text." {
		t.Fatalf("fallback = %q", got)
	}
}
