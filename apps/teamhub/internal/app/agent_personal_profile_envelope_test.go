package app

import (
	"bytes"
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalprofile"
)

func TestAgentPersonalProfileWriteEnvelopeRequiresAllModuleKeys(t *testing.T) {
	t.Run("accepts explicit empty modules when at least one module has content", func(t *testing.T) {
		raw := `{
			"invocation_id": "inv_1",
			"profile": {
				"name": "Alice",
				"background": {"overview": "", "points": [], "timeline": []},
				"communication_style": {"overview": "", "points": []},
				"working_style": {"overview": "", "points": []},
				"preferences": {"overview": "Prefers concise summaries.", "points": []},
				"writing_style": {"overview": "", "points": []}
			}
		}`
		var env agentPersonalProfileWriteEnvelope
		if err := decodeStrictJSON(bytes.NewBufferString(raw), &env, "invalid"); err != nil {
			t.Fatalf("decodeStrictJSON failed: %v", err)
		}
		doc, err := env.Profile.toDocument()
		if err != nil {
			t.Fatalf("expected explicit empty modules to decode, got %v", err)
		}
		if _, err := personalprofile.NormalizeDocument(agentProfileDocument(doc)); err != nil {
			t.Fatalf("expected NormalizeDocument to accept partial profile, got %v", err)
		}
	})

	cases := []struct {
		name      string
		raw       string
		wantField string
	}{
		{
			name: "missing working_style key",
			raw: `{
				"invocation_id": "inv_2",
				"profile": {
					"name": "Alice",
					"background": {"overview": "", "points": [], "timeline": []},
					"communication_style": {"overview": "", "points": []},
					"preferences": {"overview": "Concise.", "points": []},
					"writing_style": {"overview": "", "points": []}
				}
			}`,
			wantField: "working_style",
		},
		{
			name: "missing background.timeline key",
			raw: `{
				"invocation_id": "inv_3",
				"profile": {
					"name": "Alice",
					"background": {"overview": "Staff engineer.", "points": []},
					"communication_style": {"overview": "", "points": []},
					"working_style": {"overview": "", "points": []},
					"preferences": {"overview": "Concise.", "points": []},
					"writing_style": {"overview": "", "points": []}
				}
			}`,
			wantField: "background.timeline",
		},
		{
			name: "missing preferences.points key",
			raw: `{
				"invocation_id": "inv_4",
				"profile": {
					"name": "Alice",
					"background": {"overview": "", "points": [], "timeline": []},
					"communication_style": {"overview": "", "points": []},
					"working_style": {"overview": "", "points": []},
					"preferences": {"overview": "Concise."},
					"writing_style": {"overview": "", "points": []}
				}
			}`,
			wantField: "preferences.points",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var env agentPersonalProfileWriteEnvelope
			if err := decodeStrictJSON(bytes.NewBufferString(tc.raw), &env, "invalid"); err != nil {
				t.Fatalf("decodeStrictJSON failed: %v", err)
			}
			_, err := env.Profile.toDocument()
			var docErr *personalprofile.DocumentError
			if !errors.As(err, &docErr) || docErr.Code != personalprofile.DocumentInvalid || docErr.Field != tc.wantField {
				t.Fatalf("toDocument() err = %v, want DocumentInvalid on %q", err, tc.wantField)
			}
		})
	}
}
