package localmodels

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// PiModelInstance identifies one continuous load. Its pointer stays stable
// across status refreshes, even when a disk fast path precedes the first one.
type PiModelInstance struct {
	id, piModel, endpoint string
}

func (l *Library) observePiModelLocked(id, piModel, endpoint string) {
	piModel = NormalizeLocalPiModel(piModel)
	endpoint = validatedLoopbackURL(endpoint)
	if !ValidModelID(id) || !strings.HasPrefix(piModel, localPiProviderPrefix) || endpoint == "" {
		delete(l.piInstances, id)
		return
	}
	next := PiModelInstance{id, piModel, endpoint}
	if current := l.piInstances[id]; current == nil || *current != next {
		l.piInstances[id] = &next
	}
}

// LoadedPiModel returns the library's current load identity, or nil for a
// selector outside the loaded local library.
func (l *Library) LoadedPiModel(piModel string) *PiModelInstance {
	piModel = NormalizeLocalPiModel(piModel)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.stoppingCount > 0 || (l.current != nil && !l.current.Available) {
		return nil
	}
	for id, instance := range l.piInstances {
		if instance.piModel == piModel && !l.isUnloadingLocked(id) && !l.isEngineRestartingLocked(id) {
			return instance
		}
	}
	return nil
}

type cacheSettings struct {
	Argv                []string `json:"argv"`
	Args                []string `json:"args"`
	ConversationDir     string   `json:"conversation_cache_dir"`
	ConversationDiskDir string   `json:"conversation_cache_disk_dir"`
}

type cachePlan struct {
	cacheSettings
	Model struct {
		ID      string `json:"id"`
		ModelID string `json:"model_id"`
		Quant   string `json:"quant"`
	} `json:"model"`
	Service struct {
		cacheSettings
		DeployDir   string            `json:"deploy_dir"`
		ConfigFiles map[string]string `json:"config_files"`
	} `json:"service"`
	Launch cacheSettings `json:"launch"`
}

func modelCachePlan(stateDir, id string) cachePlan {
	var record struct {
		ID   string    `json:"id"`
		Plan cachePlan `json:"plan"`
	}
	modelsDir := filepath.Join(stateDir, "library", "models")
	if !readCacheJSON(modelsDir, sanitizeModelFilename(id)+".json", &record) || record.ID != id {
		record.Plan = cachePlan{}
	}
	if len(record.Plan.Service.DeployDir) <= maxCachePathBytes && isSafeAbsolutePath(record.Plan.Service.DeployDir) {
		return record.Plan
	}
	// The runtime index omits the full plan but locates the deployment's key.
	record.Plan.Service.DeployDir = ""
	if realCacheDirectory(stateDir) {
		index, _ := readRuntimeIndex(stateDir)
		if rec, found := matchDiskModelByID(index.models, id); found && filepath.Base(rec.APIKeyFile) == "api-key" {
			record.Plan.Service.DeployDir = filepath.Dir(rec.APIKeyFile)
		}
	}
	return record.Plan
}

const (
	maxCachePathBytes = 4096
	strataCache       = "conversation-cache"
	llamaCache        = "slots"
	splashCache       = "splash-cache"
)

var cacheNameSeparator = regexp.MustCompile(`[^a-z0-9.-]+`)

func modelCacheRoots(base, id string, plan, installed cachePlan) []string {
	deploy := plan.Service.DeployDir
	roots := []string{deploy}
	if filepath.Base(filepath.Dir(deploy)) == "deployments" {
		base = filepath.Dir(filepath.Dir(deploy))
	}
	if isSafeAbsolutePath(base) {
		// Model-scoped caches use the deployment slug without its port.
		// The quant can be part of the library ID or stored separately in the plan.
		catalogID, _, _ := strings.Cut(id, ":")
		ids := []string{plan.Model.ID, installed.Model.ID, id, catalogID, plan.Model.ModelID, installed.Model.ModelID}
		for _, source := range []*cachePlan{&plan, &installed} {
			m := source.Model
			for _, modelID := range []string{m.ID, m.ModelID} {
				if modelID != "" && m.Quant != "" {
					ids = append(ids, modelID+"-"+m.Quant)
				}
			}
		}
		for _, id := range ids {
			name := strings.Trim(cacheNameSeparator.ReplaceAllString(strings.ToLower(id), "-"), ".-")
			if name != "" {
				roots = append(roots, filepath.Join(base, "caches", name))
			}
		}
	}
	return roots
}

// HasConversationCache checks only this model's records and cache directories.
// A cache may span several conversations, so any saved conversation suffices.
func (l *Library) HasConversationCache(ctx context.Context, instance *PiModelInstance) bool {
	tool := l.currentTool()
	if instance == nil || tool == nil || ctx.Err() != nil {
		return false
	}
	plan := modelCachePlan(tool.StateDirectory, instance.id)
	deploy := plan.Service.DeployDir
	var installed cachePlan
	if !readCacheJSON(deploy, "plan.json", &installed) {
		installed = cachePlan{}
	}

	seen := make(map[[2]string]bool)
	check := func(kind, path string) bool {
		if path == "" || len(path) > maxCachePathBytes || len(seen) >= 32 || ctx.Err() != nil {
			return false
		}
		if deploy != "" {
			if suffix, ok := strings.CutPrefix(path, "{deploy_dir}"); ok {
				path = deploy + suffix
			} else if !filepath.IsAbs(path) && filepath.IsLocal(path) {
				path = deploy + string(filepath.Separator) + path
			}
		}
		key := [2]string{kind, path}
		if !isSafeAbsolutePath(path) || seen[key] {
			return false
		}
		seen[key] = true
		return hasCacheFile(ctx, path, kind, kind == llamaCache)
	}
	for _, root := range modelCacheRoots(tool.BaseDirectory, instance.id, plan, installed) {
		for _, kind := range []string{strataCache, llamaCache, splashCache} {
			if root != "" && check(kind, filepath.Join(root, kind)) {
				return true
			}
		}
	}
	var settings []cacheSettings
	for _, source := range []*cachePlan{&plan, &installed} {
		settings = append(settings, source.cacheSettings, source.Service.cacheSettings, source.Launch)
		for path, body := range source.Service.ConfigFiles {
			var profile cacheSettings
			name := filepath.Base(path)
			if (name == "strata-profile.json" || name == "strata-profile.resolved.json") && json.Unmarshal([]byte(body), &profile) == nil {
				settings = append(settings, profile)
			}
		}
	}
	for _, name := range []string{"strata-profile.resolved.json", "strata-profile.json", "deployment.json"} {
		var profile cacheSettings
		if readCacheJSON(deploy, name, &profile) {
			settings = append(settings, profile)
		}
	}
	for _, cfg := range settings {
		if cfg.hasCache(check) {
			return true
		}
	}
	return false
}

func (cfg cacheSettings) hasCache(check func(kind, path string) bool) bool {
	if check(strataCache, cfg.ConversationDiskDir) || check(strataCache, cfg.ConversationDir) {
		return true
	}
	for _, args := range [][]string{cfg.Argv, cfg.Args} {
		for i, arg := range args {
			flag, value, inline := strings.Cut(arg, "=")
			if !inline && i+1 < len(args) {
				value = args[i+1]
			}
			var kind string
			switch flag {
			case "--slot-save-path":
				kind = llamaCache
			case "--cache-dir":
				kind = splashCache
			case "--conversation-cache-dir", "--conversation-cache-disk-dir":
				kind = strataCache
			default:
				continue
			}
			if check(kind, value) {
				return true
			}
		}
	}
	return false
}

func readCacheJSON(dir, name string, dst any) bool {
	if !realCacheDirectory(dir) {
		return false
	}
	raw, err := readRegularBounded(filepath.Join(dir, name), maxDeployRecordBytes)
	return err == nil && json.Unmarshal(raw, dst) == nil
}

// Explicit cache paths may be outside the deployment. Reject links in their
// parents too, including links into static prompt pin directories.
func realCacheDirectory(dir string) bool {
	if len(dir) > maxCachePathBytes || !isSafeAbsolutePath(dir) || filepath.Dir(dir) == dir {
		return false
	}
	for path := filepath.Clean(dir); path != filepath.Dir(path); path = filepath.Dir(path) {
		if runtime.GOOS == "darwin" && (path == "/var" || path == "/tmp") {
			break // macOS aliases for the system temporary directories
		}
		switch strings.ToLower(filepath.Base(path)) {
		case ".pins", "pin-dir", "shared-prefix", "prefixes":
			return false
		}
		if info, err := os.Lstat(path); err != nil || !info.IsDir() {
			return false
		}
	}
	return true
}

func hasCacheFile(ctx context.Context, dir, kind string, allowSubdirs bool) bool {
	if !realCacheDirectory(dir) {
		return false
	}
	file, err := openNoFollowReadOnly(dir)
	if err != nil {
		return false
	}
	defer file.Close()
	entries, _ := file.ReadDir(1024)
	subdirs := 0
	for _, entry := range entries {
		if ctx.Err() != nil {
			return false
		}
		name := entry.Name()
		if entry.Type()&os.ModeSymlink != 0 || strings.Contains(name, ".tmp") || strings.Contains(name, ".part") ||
			(strings.HasPrefix(name, "prefix") && strings.HasSuffix(name, ".bin")) {
			continue
		}
		if entry.IsDir() {
			if allowSubdirs && subdirs < 32 {
				subdirs++
				if hasCacheFile(ctx, filepath.Join(dir, name), kind, false) {
					return true
				}
			}
			continue
		}
		switch kind {
		case strataCache:
			if !strings.HasSuffix(name, ".bcs") && !(strings.HasPrefix(name, "conv-") && strings.HasSuffix(name, ".bin")) {
				continue
			}
		case llamaCache:
			if !strings.HasSuffix(name, ".bin") {
				continue
			}
		}
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() && info.Size() > 0 {
			return true
		}
	}
	return false
}
