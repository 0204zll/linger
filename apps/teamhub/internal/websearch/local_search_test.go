package websearch

import (
	"errors"
	"reflect"
	"slices"
	"testing"
)

func TestApplyLocalSearchPatchValidation(t *testing.T) {
	base := DefaultLocalSearchConfig()
	if !base.Enabled || base.Limit != 10 || base.MaxEngines != 7 {
		t.Fatalf("unexpected default config: %+v", base)
	}
	if !reflect.DeepEqual(base.Sources, []string{"google", "bing", "baidu"}) {
		t.Fatalf("unexpected default sources: %v", base.Sources)
	}
	if !reflect.DeepEqual(base.FreeSources, []string{"duckduckgo", "you"}) {
		t.Fatalf("unexpected default free sources: %v", base.FreeSources)
	}

	disabled := false
	sources := []string{"Bing", "baidu", "yahoo", "brave_web", "sogou", "bing"}
	free := []string{"duckduckgo"}
	limit := 15
	updated, err := ApplyLocalSearchPatch(base, LocalSearchPatch{
		Enabled:     &disabled,
		Sources:     &sources,
		FreeSources: &free,
		Limit:       &limit,
	})
	if err != nil {
		t.Fatalf("expected valid patch to succeed, got %v", err)
	}
	if updated.Enabled {
		t.Fatalf("expected enabled=false")
	}
	if !reflect.DeepEqual(updated.Sources, []string{"bing", "baidu", "yahoo", "brave_web", "sogou"}) {
		t.Fatalf("unexpected deduplicated sources: %v", updated.Sources)
	}
	if !reflect.DeepEqual(updated.FreeSources, []string{"duckduckgo"}) {
		t.Fatalf("unexpected free sources: %v", updated.FreeSources)
	}
	if updated.Limit != 15 {
		t.Fatalf("expected limit 15, got %d", updated.Limit)
	}

	// Selecting all 7 engines at once is allowed (no 4-engine cap).
	allEngines := slices.Clone(AvailableLocalSearchEngines)
	withAll, err := ApplyLocalSearchPatch(updated, LocalSearchPatch{Sources: &allEngines})
	if err != nil {
		t.Fatalf("expected all 7 engines to succeed, got %v", err)
	}
	if len(withAll.Sources) != 7 {
		t.Fatalf("expected 7 engines, got %v", withAll.Sources)
	}

	// Empty free_sources is valid (user may disable parallel DDG/You.com).
	emptyFree := []string{}
	cleared, err := ApplyLocalSearchPatch(updated, LocalSearchPatch{FreeSources: &emptyFree})
	if err != nil {
		t.Fatalf("expected empty free_sources to succeed, got %v", err)
	}
	if len(cleared.FreeSources) != 0 {
		t.Fatalf("expected empty free_sources, got %v", cleared.FreeSources)
	}

	// Reject 0 engines, unknown/retired engine, unknown free source, out-of-range limit.
	emptySources := []string{}
	badEngine := []string{"google", "so360"}
	badFree := []string{"tavily"}
	lowLimit := 0
	highLimit := 21
	for name, patch := range map[string]LocalSearchPatch{
		"empty_engines":  {Sources: &emptySources},
		"unknown_engine": {Sources: &badEngine},
		"unknown_free":   {FreeSources: &badFree},
		"limit_too_low":  {Limit: &lowLimit},
		"limit_too_high": {Limit: &highLimit},
	} {
		if _, err := ApplyLocalSearchPatch(base, patch); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: expected ErrInvalid, got %v", name, err)
		}
	}
}

func TestSanitizeNoticeEngines(t *testing.T) {
	got, ok := SanitizeNoticeEngines([]string{"Google", "baidu", "duckduckgo", "you", "baidu"})
	if !ok || !reflect.DeepEqual(got, []string{"google", "baidu", "duckduckgo", "you"}) {
		t.Fatalf("unexpected sanitized engines: (%v, %v)", got, ok)
	}
	if _, ok := SanitizeNoticeEngines([]string{"google", "evil https://phish.example"}); ok {
		t.Fatal("expected arbitrary engine string to be rejected")
	}
	if _, ok := SanitizeNoticeEngines(make([]string, 11)); ok {
		t.Fatal("expected >10 engines to be rejected")
	}
}
