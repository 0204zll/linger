package localmodels

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	staticMetricsMaxModels                = 64
	staticMetricsDeploymentJSONMax        = 128 * 1024
	staticMetricsMaxConfirmedKeys         = 500
	staticMetricsMaxConfirmedKeysPerModel = 200
	staticMetricsMaxConfirmedKeyLen       = 64
	staticMetricsMaxCatalogIDLen          = 160
	staticMetricsMaxPiModelLen            = 240
)

var staticConfirmedKeyPattern = regexp.MustCompile(`^[0-9]+:[0-9]+(?::[0-9]+)?$`)

// ReadStaticMetrics reads purely static, on-demand (0 Hz) local model
// performance rows and VRAM budgets from the Computer's localmodels state
// directory without spawning Python or starting any background sampler.
func (l *Library) ReadStaticMetrics(
	ctx context.Context,
	confirmedKeysByModel map[string][]string,
) (wire.LocalModelsStaticMetricsSnapshot, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return wire.LocalModelsStaticMetricsSnapshot{}, err
		}
	}
	tool := l.currentTool()
	if tool == nil || strings.TrimSpace(tool.StateDirectory) == "" {
		return wire.LocalModelsStaticMetricsSnapshot{
			CapturedAt: time.Now().UTC().Format(time.RFC3339Nano),
			VramBudget: wire.LocalModelStaticMetricsVramBudget{PoolKind: "uma"},
			Models:     []wire.LocalModelStaticMetricsRaw{},
		}, nil
	}
	return ReadStaticMetricsFromDirs(ctx, tool.StateDirectory, tool.BaseDirectory, confirmedKeysByModel)
}

// ReadStaticMetricsFromDirs reads static local model performance rows and VRAM
// capacity directly from the given stateDir and optional models baseDir.
func ReadStaticMetricsFromDirs(
	ctx context.Context,
	stateDir string,
	baseDir string,
	confirmedKeysByModel map[string][]string,
) (wire.LocalModelsStaticMetricsSnapshot, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return wire.LocalModelsStaticMetricsSnapshot{}, err
		}
	}
	sanitized := SanitizeConfirmedKeysByModel(confirmedKeysByModel)
	perModelConfirmed := make(map[string]map[string]struct{}, len(sanitized))
	for modelKey, keys := range sanitized {
		set := make(map[string]struct{}, len(keys))
		for _, k := range keys {
			set[k] = struct{}{}
		}
		perModelConfirmed[modelKey] = set
	}

	facts := readLocalFactsDoc(stateDir)
	vramBudget := resolveHostVramBudgetFromFacts(facts)
	deploymentsRoot := resolveStaticDeploymentsRoot(stateDir, baseDir)
	models := readStaticInstalledModels(stateDir, deploymentsRoot, facts, vramBudget, perModelConfirmed)
	return wire.LocalModelsStaticMetricsSnapshot{
		CapturedAt: time.Now().UTC().Format(time.RFC3339Nano),
		VramBudget: vramBudget,
		Models:     models,
	}, nil
}

// ParseConfirmedKeysByModel decodes and bounds a wire-level
// confirmed_keys_by_model JSON payload using SanitizeConfirmedKeysByModel.
func ParseConfirmedKeysByModel(raw json.RawMessage) map[string][]string {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var decoded map[string][]string
	if err := json.Unmarshal(raw, &decoded); err != nil || len(decoded) == 0 {
		return nil
	}
	return SanitizeConfirmedKeysByModel(decoded)
}

// SanitizeConfirmedKeysByModel normalizes, deduplicates, validates, and enforces
// shared wire bounds on per-model confirmed request keys.
func SanitizeConfirmedKeysByModel(raw map[string][]string) map[string][]string {
	if len(raw) == 0 {
		return nil
	}
	rawModels := make([]string, 0, len(raw))
	for rawModel := range raw {
		rawModels = append(rawModels, rawModel)
	}
	sort.Strings(rawModels)

	out := make(map[string][]string, min(len(rawModels), staticMetricsMaxModels))
	seenByModel := make(map[string]map[string]struct{}, min(len(rawModels), staticMetricsMaxModels))
	total := 0
	for _, rawModel := range rawModels {
		if total >= staticMetricsMaxConfirmedKeys {
			break
		}
		modelKey := strings.ToLower(strings.TrimSpace(rawModel))
		if modelKey == "" || len(modelKey) > staticMetricsMaxCatalogIDLen {
			continue
		}
		seen, exists := seenByModel[modelKey]
		if !exists {
			if len(out) >= staticMetricsMaxModels {
				continue
			}
			seen = map[string]struct{}{}
		}
		existing := out[modelKey]
		budget := min(staticMetricsMaxConfirmedKeysPerModel-len(existing), staticMetricsMaxConfirmedKeys-total)
		if budget <= 0 {
			continue
		}
		cleaned := sanitizeConfirmedKeySlice(raw[rawModel], seen, budget)
		if len(cleaned) == 0 {
			continue
		}
		if !exists {
			seenByModel[modelKey] = seen
		}
		out[modelKey] = append(existing, cleaned...)
		total += len(cleaned)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func sanitizeConfirmedKeySlice(keys []string, seen map[string]struct{}, limit int) []string {
	if len(keys) == 0 || limit <= 0 {
		return nil
	}
	out := make([]string, 0, min(len(keys), limit))
	for _, raw := range keys {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || len(trimmed) > staticMetricsMaxConfirmedKeyLen || !staticConfirmedKeyPattern.MatchString(trimmed) {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
		if len(out) >= limit {
			break
		}
	}
	return out
}

func expandHomePath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if trimmed == "~" || strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			return trimmed
		}
		if trimmed == "~" {
			return filepath.Clean(home)
		}
		return filepath.Join(filepath.Clean(home), trimmed[2:])
	}
	return trimmed
}

func resolveStaticDeploymentsRoot(stateDir, baseDir string) string {
	if expanded := expandHomePath(baseDir); expanded != "" && isSafeAbsolutePath(expanded) {
		return filepath.Join(filepath.Clean(expanded), "deployments")
	}
	if expanded := expandHomePath(stateDir); expanded != "" && isSafeAbsolutePath(expanded) {
		return filepath.Join(filepath.Dir(filepath.Clean(expanded)), "models", "deployments")
	}
	return ""
}

func lookupConfirmedKeysForModel(
	rec diskModelRecord,
	perModelConfirmed map[string]map[string]struct{},
) map[string]struct{} {
	if len(perModelConfirmed) == 0 {
		return nil
	}
	merged := map[string]struct{}{}
	addFrom := func(rawKey string) {
		k := strings.ToLower(strings.TrimSpace(rawKey))
		if k == "" {
			return
		}
		if set, ok := perModelConfirmed[k]; ok {
			for tuple := range set {
				merged[tuple] = struct{}{}
			}
		}
	}
	addFrom(rec.ID)
	addFrom(rec.PiModel)
	if rec.PiModel != "" {
		addFrom(NormalizeLocalPiModel(rec.PiModel))
	}
	if len(merged) == 0 {
		addFrom(rec.CatalogID)
	}
	if len(merged) == 0 {
		return nil
	}
	return merged
}

func mergeStaticDiskRecord(libRec diskModelRecord, idxRec diskModelRecord, hasIdx bool) diskModelRecord {
	if !hasIdx {
		return libRec
	}
	rec := libRec
	if rec.ID == "" {
		rec.ID = idxRec.ID
	}
	if idxRec.State != "" {
		rec.State = idxRec.State
	}
	if idxRec.PiModel != "" {
		rec.PiModel = idxRec.PiModel
	}
	if idxRec.PIDFile != "" {
		rec.PIDFile = idxRec.PIDFile
	}
	if idxRec.Engine != "" && rec.Engine == "" {
		rec.Engine = idxRec.Engine
	}
	if idxRec.Pool != "" {
		rec.Pool = idxRec.Pool
	}
	if idxRec.PoolKind != "" {
		rec.PoolKind = idxRec.PoolKind
	}
	if idxRec.PoolLimitBytes > 0 {
		rec.PoolLimitBytes = idxRec.PoolLimitBytes
	}
	if idxRec.FootprintBytes > 0 {
		rec.FootprintBytes = idxRec.FootprintBytes
	}
	if idxRec.ContextTokens > 0 {
		rec.ContextTokens = idxRec.ContextTokens
	}
	return rec
}

func readStaticInstalledModels(
	stateDir string,
	deploymentsRoot string,
	facts *rawLocalFactsDoc,
	hostBudget wire.LocalModelStaticMetricsVramBudget,
	perModelConfirmed map[string]map[string]struct{},
) []wire.LocalModelStaticMetricsRaw {
	expandedStateDir := expandHomePath(stateDir)
	if expandedStateDir == "" {
		return []wire.LocalModelStaticMetricsRaw{}
	}

	// Reuse library_disk.go decoders: readRuntimeIndex validates schema
	// localmodels.runtime-index/v1 strictly, and scanLibraryModelFiles decodes
	// library/models/*.json via parseDiskModelRecord + engineFromPlan.
	idxByID := map[string]diskModelRecord{}
	var idxOrder []string
	if idx, ok := readRuntimeIndex(expandedStateDir); ok {
		for _, rec := range idx.models {
			idxByID[rec.ID] = rec
			idxOrder = append(idxOrder, rec.ID)
		}
	}
	libScan := scanLibraryModelFiles(expandedStateDir)
	seen := map[string]struct{}{}
	records := make([]diskModelRecord, 0, len(libScan.records)+len(idxOrder))
	for _, libRec := range libScan.records {
		idxRec, hasIdx := idxByID[libRec.ID]
		records = append(records, mergeStaticDiskRecord(libRec, idxRec, hasIdx))
		seen[libRec.ID] = struct{}{}
	}
	for _, id := range idxOrder {
		if _, exists := seen[id]; exists {
			continue
		}
		records = append(records, idxByID[id])
	}

	stateRank := func(s string) int {
		switch s {
		case "loaded":
			return 3
		case "loading":
			return 2
		case "idle":
			return 1
		default:
			return 0
		}
	}
	sort.Slice(records, func(i, j int) bool {
		ri, rj := stateRank(records[i].State), stateRank(records[j].State)
		if ri != rj {
			return ri > rj
		}
		if records[i].UpdatedAt != records[j].UpdatedAt {
			return records[i].UpdatedAt > records[j].UpdatedAt
		}
		return records[i].ID < records[j].ID
	})
	if len(records) > staticMetricsMaxModels {
		records = records[:staticMetricsMaxModels]
	}

	results := make([]wire.LocalModelStaticMetricsRaw, 0, len(records))
	for _, rec := range records {
		catalogID := rec.CatalogID
		if catalogID == "" {
			catalogID = rec.ID
		}
		displayName := rec.DisplayName
		if displayName == "" {
			displayName = catalogID
		}
		state := rec.State
		if state == "" {
			state = "idle"
		}

		confirmed := lookupConfirmedKeysForModel(rec, perModelConfirmed)
		probeKeys := recordedConcurrencyProbeKeys(rec.ID)
		stats := computeStaticStatsForRecord(rec, deploymentsRoot, state, confirmed, probeKeys)

		row := wire.LocalModelStaticMetricsRaw{
			ID:          rec.ID,
			CatalogID:   clip(catalogID, staticMetricsMaxCatalogIDLen),
			PiModel:     clip(rec.PiModel, staticMetricsMaxPiModelLen),
			DisplayName: clip(displayName, 200),
			LogSource:   stats.Source,
			RecentRows:  stats.RecentRows,
		}
		if row.RecentRows == nil {
			row.RecentRows = []wire.LocalModelStaticMetricsLogRow{}
		}
		if rec.ContextTokens > 0 {
			cw := rec.ContextTokens
			row.ContextWindow = &cw
		}
		if vramBytes := resolveModelVramFootprint(rec, facts); vramBytes > 0 {
			vb := vramBytes
			row.VramBytes = &vb
		}
		limitBytes, poolKind := resolveModelVramLimit(rec, facts, hostBudget)
		if limitBytes > 0 {
			lb := limitBytes
			row.VramLimitBytes = &lb
		}
		if poolKind != "" {
			row.VramPoolKind = poolKind
		}
		if stats.Source == "library" {
			row.FallbackDecodeTokPerSec = finitePositivePtr(rec.TokensPerSecond)
			row.FallbackPrefillTokPerSec = finitePositivePtr(rec.PromptTokensPerSecond)
		}
		results = append(results, row)
	}
	return results
}

func finitePositivePtr(val *float64) *float64 {
	if val == nil || math.IsNaN(*val) || math.IsInf(*val, 0) || *val <= 0 {
		return nil
	}
	v := round1(*val)
	return &v
}

func staticEngineKind(engine string) string {
	lower := strings.ToLower(strings.TrimSpace(engine))
	switch {
	case strings.Contains(lower, "strata"):
		return "polystrata"
	case strings.Contains(lower, "llama"):
		return "llama"
	default:
		return ""
	}
}

func newestDirLogMtime(dir string) int64 {
	var newest int64
	for _, name := range []string{"engine.log", "server.log"} {
		info, err := os.Lstat(filepath.Join(dir, name))
		if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
			continue
		}
		if mt := info.ModTime().UnixNano(); mt > newest {
			newest = mt
		}
	}
	return newest
}

func deploymentMatchesModel(dir, modelID, catalogID string) bool {
	depPath := filepath.Join(dir, "deployment.json")
	info, err := os.Lstat(depPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return true
	}
	raw, err := readBounded(depPath, staticMetricsDeploymentJSONMax)
	if err != nil {
		return false
	}
	var doc struct {
		ID      string `json:"id"`
		ModelID string `json:"model_id"`
		Quant   string `json:"quant"`
		Model   *struct {
			ID    string `json:"id"`
			Quant string `json:"quant"`
		} `json:"model"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return false
	}
	depID := strings.TrimSpace(doc.ModelID)
	if depID == "" {
		depID = strings.TrimSpace(doc.ID)
	}
	if depID == "" && doc.Model != nil {
		depID = strings.TrimSpace(doc.Model.ID)
	}
	if depID == "" {
		return true
	}
	if strings.EqualFold(depID, modelID) {
		return true
	}
	if strings.Contains(depID, ":") && strings.Contains(modelID, ":") {
		return false
	}
	if !strings.EqualFold(depID, catalogID) {
		return false
	}
	depQuant := strings.TrimSpace(doc.Quant)
	if depQuant == "" && doc.Model != nil {
		depQuant = strings.TrimSpace(doc.Model.Quant)
	}
	if depQuant != "" {
		if colon := strings.IndexByte(modelID, ':'); colon >= 0 {
			if modelQuant := strings.TrimSpace(modelID[colon+1:]); modelQuant != "" && !strings.EqualFold(depQuant, modelQuant) {
				return false
			}
		}
	}
	return true
}

func findFallbackDeployDirsByCatalog(deploymentsRoot, modelID, catalogID string, exclude []string) []string {
	if deploymentsRoot == "" || catalogID == "" {
		return nil
	}
	entries, err := os.ReadDir(deploymentsRoot)
	if err != nil {
		return nil
	}
	excludeSet := make(map[string]struct{}, len(exclude))
	for _, d := range exclude {
		excludeSet[d] = struct{}{}
	}
	pattern, err := regexp.Compile(`^` + regexp.QuoteMeta(catalogID) + `-\d+(?:-[A-Za-z0-9]+)?$`)
	if err != nil {
		return nil
	}
	type scoredDir struct {
		dir   string
		mtime int64
	}
	var matches []scoredDir
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasSuffix(strings.ToLower(name), ".rollback") || !pattern.MatchString(name) {
			continue
		}
		fullDir := filepath.Clean(filepath.Join(deploymentsRoot, name))
		if _, skip := excludeSet[fullDir]; skip {
			continue
		}
		if !deploymentMatchesModel(fullDir, modelID, catalogID) {
			continue
		}
		if mt := newestDirLogMtime(fullDir); mt > 0 {
			matches = append(matches, scoredDir{dir: fullDir, mtime: mt})
		}
	}
	sort.Slice(matches, func(i, j int) bool {
		if matches[i].mtime != matches[j].mtime {
			return matches[i].mtime > matches[j].mtime
		}
		return matches[i].dir > matches[j].dir
	})
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		out = append(out, m.dir)
	}
	return out
}

func readStaticStatsFromDeployDir(
	dir string,
	engineKind string,
	confirmedKeys map[string]struct{},
	probeKeys map[string]struct{},
) *StaticLogStats {
	enginePath := filepath.Join(dir, "engine.log")
	serverPath := filepath.Join(dir, "server.log")

	tryStrata := func() *StaticLogStats {
		engineSessions := readCachedRawSessions("strata_engine", enginePath, parseStrataEngineRawSessions)
		serverSessions := readCachedRawSessions("strata_server", serverPath, parseStrataServerRawSessions)
		if len(engineSessions) == 0 && len(serverSessions) == 0 {
			return nil
		}
		return buildStrataStatsFromSessions(engineSessions, serverSessions, staticMetricsWindow, confirmedKeys, probeKeys)
	}
	tryLlama := func() *StaticLogStats {
		sessions := readCachedRawSessions("llama_server", serverPath, parseLlamaServerRawSessions)
		if len(sessions) == 0 {
			return nil
		}
		return buildLlamaStatsFromSessions(sessions, staticMetricsWindow, confirmedKeys, probeKeys)
	}

	switch engineKind {
	case "polystrata":
		return tryStrata()
	case "llama":
		return tryLlama()
	default:
		var engineMtime, serverMtime int64
		if info, err := os.Lstat(enginePath); err == nil && info.Mode().IsRegular() && info.Size() > 0 {
			engineMtime = info.ModTime().UnixNano()
		}
		if info, err := os.Lstat(serverPath); err == nil && info.Mode().IsRegular() && info.Size() > 0 {
			serverMtime = info.ModTime().UnixNano()
		}
		if serverMtime > engineMtime {
			if stats := tryLlama(); stats != nil && len(stats.RecentRows) > 0 {
				return stats
			}
			return tryStrata()
		}
		if stats := tryStrata(); stats != nil && len(stats.RecentRows) > 0 {
			return stats
		}
		return tryLlama()
	}
}

func computeStaticStatsForRecord(
	rec diskModelRecord,
	deploymentsRoot string,
	state string,
	confirmedKeys map[string]struct{},
	probeKeys map[string]struct{},
) StaticLogStats {
	engineKind := staticEngineKind(rec.Engine)

	var activePIDDir string
	if expandedPID := expandHomePath(rec.PIDFile); expandedPID != "" && isSafeAbsolutePath(expandedPID) {
		activePIDDir = filepath.Dir(filepath.Clean(expandedPID))
	}

	var explicitDirs []string
	addExplicit := func(rawDir string) {
		expanded := expandHomePath(rawDir)
		if expanded == "" || !isSafeAbsolutePath(expanded) {
			return
		}
		clean := filepath.Clean(expanded)
		for _, existing := range explicitDirs {
			if existing == clean {
				return
			}
		}
		explicitDirs = append(explicitDirs, clean)
	}
	if activePIDDir != "" {
		addExplicit(activePIDDir)
	}
	addExplicit(rec.LastDeployDir)
	addExplicit(rec.DeployDir)

	// Loaded models with a valid active pid_file directory read ONLY that
	// directory so they never bleed stale metrics from previous deployments.
	if state == "loaded" && activePIDDir != "" {
		if stats := readStaticStatsFromDeployDir(activePIDDir, engineKind, confirmedKeys, probeKeys); stats != nil && len(stats.RecentRows) > 0 {
			return *stats
		}
	} else {
		// Preserve explicit priority order without mtime re-sorting:
		// pid_file dir -> last_deploy_dir -> plan.service.deploy_dir.
		for _, dir := range explicitDirs {
			if stats := readStaticStatsFromDeployDir(dir, engineKind, confirmedKeys, probeKeys); stats != nil && len(stats.RecentRows) > 0 {
				return *stats
			}
		}
		// Only fall back to restricted catalog directory scan when explicit dirs
		// yielded no log samples.
		for _, dir := range findFallbackDeployDirsByCatalog(deploymentsRoot, rec.ID, rec.CatalogID, explicitDirs) {
			if stats := readStaticStatsFromDeployDir(dir, engineKind, confirmedKeys, probeKeys); stats != nil && len(stats.RecentRows) > 0 {
				return *stats
			}
		}
	}

	source := "none"
	if finitePositivePtr(rec.TokensPerSecond) != nil || finitePositivePtr(rec.PromptTokensPerSecond) != nil {
		source = "library"
	}
	return StaticLogStats{
		Source:     source,
		RecentRows: []wire.LocalModelStaticMetricsLogRow{},
	}
}
