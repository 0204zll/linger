// The resolver computes an Agent's effective Skill set: its Agent Type
// defaults plus its enabled explicit bindings.

package skill

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const maxSkills = 100

var (
	ErrInvalid    = errors.New("invalid Skill Context request")
	ErrConflict   = errors.New("Skill Context has conflicting Skills")
	ErrDependency = errors.New("Skill Context dependency is unavailable")
)

type Identity struct {
	AgentID      string
	AgentActorID string
	TenantID     string
	AgentType    string
}

// Item is a Skill manifest selected by the Agent's effective policy.
type Item struct {
	SkillID         string
	ManifestID      string
	ManifestVersion string
	Name            string
	Description     string
	ThinkingEffort  string
	PackageSHA256   string
	Source          string
	Config          map[string]any
}

// ResolveEffectiveInTx reads current Agent policy without creating a Context,
// generation, or access credential. Callers own a consistent read Tx.
func ResolveEffectiveInTx(ctx context.Context, tx pgx.Tx, identity Identity) ([]Item, string, error) {
	if tx == nil || !validIdentity(identity) {
		return nil, "", ErrInvalid
	}
	items, err := resolveEffectiveItems(ctx, tx, identity)
	if err != nil {
		return nil, "", err
	}
	digest, err := effectiveDigest(items)
	if err != nil {
		return nil, "", err
	}
	return items, hex.EncodeToString(digest), nil
}

// ValidateEffectiveInTx applies the same policy as ResolveEffectiveInTx. Write
// paths call it before committing a registration or binding change, while
// Context activation resolves the set again.
func ValidateEffectiveInTx(ctx context.Context, tx pgx.Tx, identity Identity) error {
	if tx == nil || !validPolicyIdentity(identity) {
		return ErrInvalid
	}
	_, err := resolveEffectiveItems(ctx, tx, identity)
	return err
}

// HasEffectiveSkillInTx checks the same default and explicit Skill policy
// that Context activation will resolve, without creating a Context generation.
// It matches the Skill identity, so any effective version of the Skill counts.
func HasEffectiveSkillInTx(ctx context.Context, tx pgx.Tx, identity Identity, skillID string) (bool, error) {
	if tx == nil || !validPolicyIdentity(identity) || skillID == "" {
		return false, ErrInvalid
	}
	items, err := resolveEffectiveItems(ctx, tx, identity)
	if err != nil {
		return false, err
	}
	for _, item := range items {
		if item.SkillID == skillID {
			return true, nil
		}
	}
	return false, nil
}

// ValidateDefaultBaselineInTx validates the final default-only policy for an
// Agent Type, including types that do not have a persisted Agent yet.
func ValidateDefaultBaselineInTx(ctx context.Context, tx pgx.Tx, agentType string) error {
	if tx == nil || !validAgentType(agentType) {
		return ErrInvalid
	}
	items, err := queryDefaultItems(ctx, tx, agentType)
	if err != nil {
		return err
	}
	_, err = validateResolvedItems(items)
	return err
}

func resolveEffectiveItems(ctx context.Context, tx pgx.Tx, identity Identity) ([]Item, error) {
	defaults, err := queryDefaultItems(ctx, tx, identity.AgentType)
	if err != nil {
		return nil, err
	}
	// Every enabled binding must resolve; one that no longer does needs repair
	// rather than silently dropping out of the effective set.
	rows, err := store.New(tx).ListEffectiveExplicitSkills(ctx, store.ListEffectiveExplicitSkillsParams{
		AgentActorID: identity.AgentActorID, TenantID: identity.TenantID,
	})
	if err != nil {
		return nil, err
	}
	explicit, err := effectiveItems(rows, "explicit")
	if err != nil {
		return nil, err
	}
	return validateResolvedItems(append(defaults, explicit...))
}

// queryDefaultItems reads the latest Manifest of every Platform Skill that is
// a default for agentType; a default without an active sealed latest Manifest
// needs repair.
func queryDefaultItems(ctx context.Context, tx pgx.Tx, agentType string) ([]Item, error) {
	rows, err := store.New(tx).ListEffectiveDefaultSkills(ctx, agentType)
	if err != nil {
		return nil, err
	}
	return effectiveItems(rows, "default")
}

func validateResolvedItems(candidates []Item) ([]Item, error) {
	items := make([]Item, 0, len(candidates))
	seenIDs := make(map[string]string, len(candidates))
	seenNames := make(map[string]string, len(candidates))
	for _, item := range candidates {
		if _, exists := seenIDs[item.SkillID]; exists {
			return nil, newPolicyConflict("duplicate Skill selection", item.SkillID)
		}
		foldedName := strings.ToLower(item.Name)
		if previous, exists := seenNames[foldedName]; exists {
			return nil, newPolicyConflict("Skills share a Runtime name", previous, item.SkillID)
		}
		seenIDs[item.SkillID] = item.Source
		seenNames[foldedName] = item.SkillID
		items = append(items, item)
	}
	if len(items) > maxSkills {
		return nil, newPolicyConflict(fmt.Sprintf("effective Skill count %d exceeds %d", len(items), maxSkills))
	}
	sort.Slice(items, func(left, right int) bool { return items[left].SkillID < items[right].SkillID })
	return items, nil
}

func effectiveItems[T store.ListEffectiveDefaultSkillsRow | store.ListEffectiveExplicitSkillsRow](rows []T, source string) ([]Item, error) {
	var items []Item
	var unavailable []string
	for _, raw := range rows {
		row := store.ListEffectiveDefaultSkillsRow(raw)
		if row.Problem != "" {
			unavailable = append(unavailable, row.Problem)
			continue
		}
		item := Item{
			SkillID: row.SkillID, ManifestID: row.ManifestID, ManifestVersion: row.ManifestVersion,
			Name: row.Name, PackageSHA256: row.PackageSha256, Source: source,
			Description: row.Description, ThinkingEffort: OptionalFrontmatterThinkingEffort(row.FrontmatterExtra),
		}
		if err := json.Unmarshal(row.Config, &item.Config); err != nil || item.Config == nil {
			return nil, newPolicyConflict("invalid Skill configuration", item.SkillID)
		}
		compiled, err := ValidateManifest(row.ConfigSchema)
		if err != nil || ValidateConfig(compiled, row.Config) != nil {
			return nil, newPolicyConflict("invalid Skill configuration", item.SkillID)
		}
		items = append(items, item)
	}
	if len(unavailable) > 0 {
		return nil, newPolicyConflict("invalid Skill references", unavailable...)
	}
	return items, nil
}

func effectiveDigest(items []Item) ([]byte, error) {
	type digestItem struct {
		SkillID         string         `json:"skill_id"`
		ManifestID      string         `json:"manifest_id"`
		ManifestVersion string         `json:"manifest_version"`
		Name            string         `json:"name"`
		PackageSHA256   string         `json:"package_sha256"`
		Source          string         `json:"source"`
		Config          map[string]any `json:"config"`
	}
	canonical := make([]digestItem, len(items))
	for index, item := range items {
		canonical[index] = digestItem{
			SkillID: item.SkillID, ManifestID: item.ManifestID,
			ManifestVersion: item.ManifestVersion, Name: item.Name,
			PackageSHA256: item.PackageSHA256, Source: item.Source, Config: item.Config,
		}
	}
	encoded, err := json.Marshal(struct {
		Schema string       `json:"schema"`
		Items  []digestItem `json:"items"`
	}{Schema: "teamhub.effective-skill-set.v1", Items: canonical})
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	return digest[:], nil
}

func validIdentity(identity Identity) bool {
	return identity.AgentID != "" && validPolicyIdentity(identity)
}

func validPolicyIdentity(identity Identity) bool {
	return identity.AgentActorID != "" && identity.TenantID != "" &&
		validAgentType(identity.AgentType)
}

func validAgentType(agentType string) bool {
	return agentType == "general" || agentType == "anotherme"
}
