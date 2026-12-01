package agentregistry

import "testing"

func TestMatchesModelSourceSwitchScopeIncludesLegacyByokAgents(t *testing.T) {
	tests := []struct {
		name            string
		onlyRuntimeType string
		runtimeType     string
		runtimeModel    string
		want            bool
	}{
		{"unscoped matches any runtime", "", "codex", "gpt-5.4", true},
		{"pi scope matches pi agent", "pi", "pi", "localmodels-lib-qwen/Qwen", true},
		{"pi scope skips codex subscription", "pi", "codex", "gpt-5.4", false},
		{"pi scope skips claude subscription", "pi", "claude", "claude-sonnet-4-6", false},
		{"pi scope includes legacy claude BYOK sentinel", "pi", "claude", "localmodels-byok", true},
		{"pi scope includes legacy codex BYOK sentinel", "pi", "codex", "localmodels-byok", true},
		{"pi scope includes legacy slash BYOK sentinel", "pi", "claude", "localmodels/localmodels-byok", true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := matchesModelSourceSwitchScope(tc.onlyRuntimeType, tc.runtimeType, tc.runtimeModel); got != tc.want {
				t.Fatalf("matchesModelSourceSwitchScope(%q, %q, %q) = %v, want %v",
					tc.onlyRuntimeType, tc.runtimeType, tc.runtimeModel, got, tc.want)
			}
		})
	}
}
