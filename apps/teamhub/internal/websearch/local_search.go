package websearch

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxLocalSearchEngines is the upper bound matching all supported local
	// browser engines (no artificial cap below the full engine list).
	MaxLocalSearchEngines = 7
	// MinLocalSearchLimit is the minimum per-search merged result count.
	MinLocalSearchLimit = 1
	// DefaultLocalSearchLimit is the default per-search merged result count.
	DefaultLocalSearchLimit = 10
	// MaxLocalSearchLimit is the maximum per-search merged result count.
	MaxLocalSearchLimit = 20
)

var (
	// AvailableLocalSearchEngines lists every supported local browser search engine.
	AvailableLocalSearchEngines = []string{"google", "bing", "baidu", "brave_web", "sogou", "yahoo", "yandex"}
	// DefaultLocalSearchSources lists the out-of-the-box local browser search engines.
	DefaultLocalSearchSources = []string{"google", "bing", "baidu"}
	// AvailableFreeSearchSources lists built-in keyless parallel free sources run locally.
	AvailableFreeSearchSources = []string{"duckduckgo", "you"}
	// DefaultFreeSearchSources lists the built-in keyless parallel free sources enabled by default.
	DefaultFreeSearchSources = []string{"duckduckgo", "you"}
)

// LocalSearchConfig is a Human's per-tenant local and free search preference.
type LocalSearchConfig struct {
	Enabled              bool     `json:"enabled"`
	Sources              []string `json:"sources"`
	FreeSources          []string `json:"free_sources"`
	Limit                int      `json:"limit"`
	AvailableEngines     []string `json:"available_engines"`
	AvailableFreeSources []string `json:"available_free_sources"`
	MaxEngines           int      `json:"max_engines"`
}

// LocalSearchPatch holds optional fields for updating a Human's LocalSearchConfig.
type LocalSearchPatch struct {
	Enabled     *bool
	Sources     *[]string
	FreeSources *[]string
	Limit       *int
}

// Empty reports whether no update field was supplied.
func (p LocalSearchPatch) Empty() bool {
	return p.Enabled == nil && p.Sources == nil && p.FreeSources == nil && p.Limit == nil
}

// DefaultLocalSearchConfig returns the default local and parallel free search configuration.
func DefaultLocalSearchConfig() LocalSearchConfig {
	return LocalSearchConfig{
		Enabled:              true,
		Sources:              slices.Clone(DefaultLocalSearchSources),
		FreeSources:          slices.Clone(DefaultFreeSearchSources),
		Limit:                DefaultLocalSearchLimit,
		AvailableEngines:     slices.Clone(AvailableLocalSearchEngines),
		AvailableFreeSources: slices.Clone(AvailableFreeSearchSources),
		MaxEngines:           MaxLocalSearchEngines,
	}
}

// ApplyLocalSearchPatch validates and merges patch onto base, returning ErrInvalid
// when any engine, free source, cardinality, or limit is invalid.
func ApplyLocalSearchPatch(base LocalSearchConfig, patch LocalSearchPatch) (LocalSearchConfig, error) {
	out := LocalSearchConfig{
		Enabled:              base.Enabled,
		Sources:              slices.Clone(base.Sources),
		FreeSources:          slices.Clone(base.FreeSources),
		Limit:                base.Limit,
		AvailableEngines:     slices.Clone(AvailableLocalSearchEngines),
		AvailableFreeSources: slices.Clone(AvailableFreeSearchSources),
		MaxEngines:           MaxLocalSearchEngines,
	}
	if len(out.Sources) == 0 {
		out.Sources = slices.Clone(DefaultLocalSearchSources)
	}
	if out.FreeSources == nil {
		out.FreeSources = []string{}
	}
	if out.Limit < MinLocalSearchLimit || out.Limit > MaxLocalSearchLimit {
		out.Limit = DefaultLocalSearchLimit
	}
	if patch.Enabled != nil {
		out.Enabled = *patch.Enabled
	}
	if patch.Sources != nil {
		cleaned, err := normalizeDistinctValues(*patch.Sources, AvailableLocalSearchEngines, 1, MaxLocalSearchEngines)
		if err != nil {
			return LocalSearchConfig{}, err
		}
		out.Sources = cleaned
	}
	if patch.FreeSources != nil {
		cleaned, err := normalizeDistinctValues(*patch.FreeSources, AvailableFreeSearchSources, 0, len(AvailableFreeSearchSources))
		if err != nil {
			return LocalSearchConfig{}, err
		}
		out.FreeSources = cleaned
	}
	if patch.Limit != nil {
		if *patch.Limit < MinLocalSearchLimit || *patch.Limit > MaxLocalSearchLimit {
			return LocalSearchConfig{}, ErrInvalid
		}
		out.Limit = *patch.Limit
	}
	return out, nil
}

func normalizeDistinctValues(raw []string, allowed []string, minLen, maxLen int) ([]string, error) {
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		v := strings.ToLower(strings.TrimSpace(item))
		if v == "" || !slices.Contains(allowed, v) {
			return nil, ErrInvalid
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	if len(out) < minLen || len(out) > maxLen {
		return nil, ErrInvalid
	}
	return out, nil
}

func filterKnownLocalEngines(raw []string) []string {
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		v := strings.ToLower(strings.TrimSpace(item))
		if v == "" || !slices.Contains(AvailableLocalSearchEngines, v) {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

// SanitizeNoticeEngines validates engines reported in a Room search tip notice
// against the closed set of supported local browser engines and built-in free
// sources, deduplicating and capping at 10 items. Returns (nil, false) if any
// value is outside the allowlist or the list exceeds 10 items.
func SanitizeNoticeEngines(raw []string) ([]string, bool) {
	if len(raw) > 10 {
		return nil, false
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		v := strings.ToLower(strings.TrimSpace(item))
		if v == "" || (!slices.Contains(AvailableLocalSearchEngines, v) && !slices.Contains(AvailableFreeSearchSources, v)) {
			return nil, false
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out, true
}

// LocalSearchStore persists per-human local search preferences and notice throttles.
type LocalSearchStore interface {
	AcquireAdvisoryTransactionLock(ctx context.Context, key string) error
	GetWebLocalSearchPreference(ctx context.Context, arg store.GetWebLocalSearchPreferenceParams) (store.GetWebLocalSearchPreferenceRow, error)
	GetWebLocalSearchPreferenceForUpdate(ctx context.Context, arg store.GetWebLocalSearchPreferenceForUpdateParams) (store.GetWebLocalSearchPreferenceForUpdateRow, error)
	UpsertWebLocalSearchPreference(ctx context.Context, arg store.UpsertWebLocalSearchPreferenceParams) error
	ListHumanActorsByAccount(ctx context.Context, accountID string) ([]store.ListHumanActorsByAccountRow, error)
	ClaimWebSearchNoticeThrottle(ctx context.Context, arg store.ClaimWebSearchNoticeThrottleParams) (pgtype.Timestamptz, error)
}

// GetLocalSearchConfig loads the Human's per-tenant local search preferences,
// returning DefaultLocalSearchConfig when no custom row exists yet.
func GetLocalSearchConfig(ctx context.Context, q LocalSearchStore, tenantID, humanActorID string) (LocalSearchConfig, error) {
	if q == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(humanActorID) == "" {
		return DefaultLocalSearchConfig(), nil
	}
	row, err := q.GetWebLocalSearchPreference(ctx, store.GetWebLocalSearchPreferenceParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return DefaultLocalSearchConfig(), nil
	}
	if err != nil {
		return LocalSearchConfig{}, err
	}
	cfg := DefaultLocalSearchConfig()
	cfg.Enabled = row.Enabled
	if filtered := filterKnownLocalEngines(row.Sources); len(filtered) > 0 {
		cfg.Sources = filtered
	}
	if row.FreeSources != nil {
		cfg.FreeSources = slices.Clone(row.FreeSources)
	} else {
		cfg.FreeSources = []string{}
	}
	if row.ResultLimit >= MinLocalSearchLimit && row.ResultLimit <= MaxLocalSearchLimit {
		cfg.Limit = int(row.ResultLimit)
	}
	return cfg, nil
}

// UpdateLocalSearchConfig validates and saves a Human's per-tenant local search preferences.
// Callers must pass a transactional store so the advisory lock and FOR UPDATE
// serialize concurrent first-time and subsequent partial patches.
func UpdateLocalSearchConfig(ctx context.Context, q LocalSearchStore, tenantID, humanActorID string, patch LocalSearchPatch) (LocalSearchConfig, error) {
	if q == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(humanActorID) == "" {
		return LocalSearchConfig{}, ErrInvalid
	}
	if err := q.AcquireAdvisoryTransactionLock(ctx, "web-local-search|"+tenantID+"|"+humanActorID); err != nil {
		return LocalSearchConfig{}, err
	}
	current := DefaultLocalSearchConfig()
	row, err := q.GetWebLocalSearchPreferenceForUpdate(ctx, store.GetWebLocalSearchPreferenceForUpdateParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return LocalSearchConfig{}, err
	}
	if err == nil {
		current.Enabled = row.Enabled
		if filtered := filterKnownLocalEngines(row.Sources); len(filtered) > 0 {
			current.Sources = filtered
		}
		if row.FreeSources != nil {
			current.FreeSources = slices.Clone(row.FreeSources)
		} else {
			current.FreeSources = []string{}
		}
		if row.ResultLimit >= MinLocalSearchLimit && row.ResultLimit <= MaxLocalSearchLimit {
			current.Limit = int(row.ResultLimit)
		}
	}
	updated, err := ApplyLocalSearchPatch(current, patch)
	if err != nil {
		return LocalSearchConfig{}, err
	}
	if err := q.UpsertWebLocalSearchPreference(ctx, store.UpsertWebLocalSearchPreferenceParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
		Enabled:      updated.Enabled,
		Sources:      updated.Sources,
		FreeSources:  updated.FreeSources,
		ResultLimit:  int32(updated.Limit),
	}); err != nil {
		return LocalSearchConfig{}, err
	}
	return updated, nil
}

// GetLocalSearchConfigForAccount resolves the signed-in account's Human actor
// (preferring tenantID when supplied) and returns their LocalSearchConfig.
func GetLocalSearchConfigForAccount(ctx context.Context, q LocalSearchStore, accountID, tenantID string) (LocalSearchConfig, error) {
	if q == nil || strings.TrimSpace(accountID) == "" {
		return DefaultLocalSearchConfig(), nil
	}
	humans, err := q.ListHumanActorsByAccount(ctx, accountID)
	if err != nil {
		return LocalSearchConfig{}, err
	}
	if len(humans) == 0 {
		return DefaultLocalSearchConfig(), nil
	}
	selected := humans[0]
	if tid := strings.TrimSpace(tenantID); tid != "" {
		found := false
		for _, h := range humans {
			if h.TenantID == tid {
				selected = h
				found = true
				break
			}
		}
		if !found {
			return LocalSearchConfig{}, ErrInvalid
		}
	}
	return GetLocalSearchConfig(ctx, q, selected.TenantID, selected.ID)
}

// UpdateLocalSearchConfigForAccount updates local search preferences for the
// signed-in account's Human actor in tenantID (or the account's primary Human
// actor when tenantID is omitted, matching GetLocalSearchConfigForAccount).
func UpdateLocalSearchConfigForAccount(ctx context.Context, q LocalSearchStore, accountID, tenantID string, patch LocalSearchPatch) (LocalSearchConfig, error) {
	if q == nil || strings.TrimSpace(accountID) == "" || patch.Empty() {
		return LocalSearchConfig{}, ErrInvalid
	}
	humans, err := q.ListHumanActorsByAccount(ctx, accountID)
	if err != nil {
		return LocalSearchConfig{}, err
	}
	if len(humans) == 0 {
		return LocalSearchConfig{}, ErrInvalid
	}
	target := humans[0]
	if tid := strings.TrimSpace(tenantID); tid != "" {
		found := false
		for _, h := range humans {
			if h.TenantID == tid {
				target = h
				found = true
				break
			}
		}
		if !found {
			return LocalSearchConfig{}, ErrInvalid
		}
	}
	return UpdateLocalSearchConfig(ctx, q, target.TenantID, target.ID, patch)
}
