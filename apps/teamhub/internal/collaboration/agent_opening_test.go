package collaboration

import (
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestBlankAgentQuestionSamplesDistinctOptions(t *testing.T) {
	allowed := make(map[string]string, len(blankAgentOptions))
	for _, option := range blankAgentOptions {
		allowed[option.id] = option.label
	}
	var first []string
	varied := false
	for attempt := 0; attempt < 20; attempt++ {
		opening := blankAgentQuestion()
		if opening.Kind != typedcard.DecisionKindQuestion || opening.Prompt != blankAgentCardTitle || len(opening.Questions) != 1 {
			t.Fatalf("opening=%+v", opening)
		}
		question := opening.Questions[0]
		if question.Prompt != blankAgentPrompt || question.Input != "radio" || len(question.Options) != blankAgentOfferedOption {
			t.Fatalf("question=%+v", question)
		}
		seen := make(map[string]bool, blankAgentOfferedOption)
		labels := make([]string, 0, blankAgentOfferedOption)
		for _, option := range question.Options {
			if !strings.HasPrefix(option.ID, "opening_") || seen[option.ID] || allowed[option.ID] != option.Label {
				t.Fatalf("option=%+v", option)
			}
			seen[option.ID] = true
			labels = append(labels, option.Label)
		}
		if attempt == 0 {
			first = labels
		} else if !slices.Equal(first, labels) {
			varied = true
		}
	}
	if !varied {
		t.Fatalf("expected sampled options to vary, always got %v", first)
	}
}

func TestGreetingName(t *testing.T) {
	for input, want := range map[string]string{
		"Alice Chen":        "Alice",
		"alice@example.com": "alice",
		"  bob  ":           "bob",
		"@example.com":      "there",
		"   ":               "there",
	} {
		if got := GreetingName(input); got != want {
			t.Fatalf("GreetingName(%q)=%q want %q", input, got, want)
		}
	}
}
