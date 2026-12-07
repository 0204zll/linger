package localmodels

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
)

const (
	maxEngineFamiliesBytes  = 256 << 10
	maxEngineLockBytes      = 2 << 20
	maxCatalogManifestBytes = 8 << 20
)

var (
	kitEngineGitHubSourcePattern = regexp.MustCompile(`^https://github\.com/([^/]+/[^/]+)/`)

	kitEngineFamilyByRepo = map[string]string{
		"ggml-org/llama.cpp":        "llama.cpp",
		"unslothai/llama.cpp":       "llama.cpp-mix",
		"prismml-eng/llama.cpp":     "llama.cpp-prism",
		"simplexai-labs/polystrata": "polystrata",
		"niko1221/strata":           "strata",
		"ggml-org/whisper.cpp":      "whisper.cpp",
		"nyosegawa/speech.cpp":      "speech.cpp",
	}

	kitEngineVersionStripPrefixes = []string{
		"strata-poly-",
		"strata-",
		"whisper-",
		"speechcpp-",
	}
)

type engineFamiliesDoc struct {
	Families map[string]engineFamilySpec `json:"families"`
}

type engineFamilySpec struct {
	ActiveTag  string `json:"active_tag"`
	Lock       string `json:"lock"`
	SourceRepo string `json:"source_repo"`
}

type engineLockBuildDoc struct {
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
}

type engineLockDoc struct {
	Tag    string               `json:"tag"`
	Source string               `json:"source"`
	Builds []engineLockBuildDoc `json:"builds"`
}

type engineCatalogDoc struct {
	Models []struct {
		Runtime string `json:"runtime"`
		Engine  string `json:"engine"`
	} `json:"models"`
	Components []struct {
		Engine string `json:"engine"`
	} `json:"components"`
}

// EnginesFromDisk reads the installed kit's per-engine version map from local
// kit metadata under <ModuleDirectory>/localmodels in pure Go without spawning
// Python. It prefers engine-families.json when present and falls back to
// catalog.json plus engines*.json locks for older bundled kits.
func (t *Tool) EnginesFromDisk(target string) map[string]string {
	if t == nil {
		return nil
	}
	modDir := strings.TrimSpace(t.ModuleDirectory)
	if modDir == "" {
		return nil
	}
	resolvedTarget := strings.TrimSpace(target)
	if resolvedTarget == "" {
		resolvedTarget = CurrentKitTarget()
	}
	locksDir := filepath.Join(filepath.Clean(modDir), "localmodels")
	if engines := readEnginesFromFamilies(locksDir, resolvedTarget); len(engines) > 0 {
		return engines
	}
	return readEnginesFromCatalogLocks(locksDir, resolvedTarget)
}

func readRegularBoundedJSON(path string, limit int64, dst any) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	raw, err := readBounded(path, limit)
	if err != nil {
		return false
	}
	return json.Unmarshal(raw, dst) == nil
}

func isSafeLocalLockFileName(name string) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return false
	}
	if strings.ContainsAny(trimmed, `/\`) || strings.Contains(trimmed, "..") {
		return false
	}
	return filepath.Base(trimmed) == trimmed && strings.HasSuffix(trimmed, ".json")
}

func stripEngineVersion(tag string) string {
	cleaned := strings.TrimSpace(tag)
	for _, prefix := range kitEngineVersionStripPrefixes {
		if strings.HasPrefix(cleaned, prefix) {
			cleaned = strings.TrimPrefix(cleaned, prefix)
			break
		}
	}
	if len(cleaned) > 1 && cleaned[0] == 'v' && cleaned[1] >= '0' && cleaned[1] <= '9' {
		cleaned = cleaned[1:]
	}
	return cleaned
}

func knownEngineFamilyFromRepo(repo string) string {
	trimmed := strings.ToLower(strings.TrimSpace(repo))
	if trimmed == "" {
		return ""
	}
	return kitEngineFamilyByRepo[trimmed]
}

func repoFromLock(lock engineLockDoc) string {
	match := kitEngineGitHubSourcePattern.FindStringSubmatch(strings.TrimSpace(lock.Source))
	if len(match) < 2 {
		return ""
	}
	return match[1]
}

func engineFamilyFromRepo(repo string) string {
	trimmed := strings.ToLower(strings.TrimSpace(repo))
	if trimmed == "" {
		return ""
	}
	if mapped, ok := kitEngineFamilyByRepo[trimmed]; ok {
		return mapped
	}
	if idx := strings.LastIndex(trimmed, "/"); idx >= 0 && idx+1 < len(trimmed) {
		return trimmed[idx+1:]
	}
	return trimmed
}

func engineFamilyFromLock(lock engineLockDoc) string {
	return engineFamilyFromRepo(repoFromLock(lock))
}

func engineLockSupportsTarget(builds []engineLockBuildDoc, target string) bool {
	if target == "" {
		return true
	}
	hasPlatform := false
	for _, b := range builds {
		platform := strings.TrimSpace(b.Platform)
		arch := strings.TrimSpace(b.Arch)
		if platform == "" || arch == "" {
			continue
		}
		hasPlatform = true
		if platform+"-"+arch == target {
			return true
		}
	}
	return !hasPlatform
}

func readEnginesFromFamilies(locksDir, target string) map[string]string {
	var doc engineFamiliesDoc
	if !readRegularBoundedJSON(filepath.Join(locksDir, "engine-families.json"), maxEngineFamiliesBytes, &doc) {
		return nil
	}
	if len(doc.Families) == 0 {
		return nil
	}
	names := make([]string, 0, len(doc.Families))
	for name := range doc.Families {
		names = append(names, name)
	}
	sort.Strings(names)

	out := make(map[string]string, len(names))
	for _, name := range names {
		spec := doc.Families[name]
		lockName := strings.TrimSpace(spec.Lock)
		if !isSafeLocalLockFileName(lockName) {
			continue
		}
		var lock engineLockDoc
		if !readRegularBoundedJSON(filepath.Join(locksDir, lockName), maxEngineLockBytes, &lock) {
			continue
		}
		if !engineLockSupportsTarget(lock.Builds, target) {
			continue
		}
		version := stripEngineVersion(lock.Tag)
		if version == "" {
			continue
		}
		family := knownEngineFamilyFromRepo(spec.SourceRepo)
		if family == "" {
			family = knownEngineFamilyFromRepo(repoFromLock(lock))
		}
		if family == "" {
			family = strings.TrimSpace(name)
		}
		if family == "" {
			family = engineFamilyFromRepo(spec.SourceRepo)
		}
		if family == "" {
			family = engineFamilyFromLock(lock)
		}
		if family == "" {
			continue
		}
		out[family] = version
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

type engineTagCandidate struct {
	isDefault bool
	tag       string
	version   string
}

func readEnginesFromCatalogLocks(locksDir, target string) map[string]string {
	var defaultLock engineLockDoc
	if !readRegularBoundedJSON(filepath.Join(locksDir, "engines.json"), maxEngineLockBytes, &defaultLock) {
		return nil
	}
	defaultTag := strings.TrimSpace(defaultLock.Tag)
	if defaultTag == "" {
		return nil
	}
	var catalog engineCatalogDoc
	if !readRegularBoundedJSON(filepath.Join(locksDir, "catalog.json"), maxCatalogManifestBytes, &catalog) {
		return nil
	}

	tagSet := map[string]struct{}{defaultTag: {}}
	for _, model := range catalog.Models {
		runtimeName := strings.TrimSpace(model.Runtime)
		if runtimeName == "" || runtimeName == "llama.cpp" {
			tag := strings.TrimSpace(model.Engine)
			if tag == "" {
				tag = defaultTag
			}
			tagSet[tag] = struct{}{}
		}
	}
	for _, comp := range catalog.Components {
		if tag := strings.TrimSpace(comp.Engine); tag != "" {
			tagSet[tag] = struct{}{}
		}
	}

	tags := make([]string, 0, len(tagSet))
	for tag := range tagSet {
		tags = append(tags, tag)
	}
	sort.Strings(tags)

	byFamily := make(map[string][]engineTagCandidate)
	for _, tag := range tags {
		var lock engineLockDoc
		isDefault := tag == defaultTag
		if isDefault {
			lock = defaultLock
		} else {
			lockName := "engines-" + tag + ".json"
			if !isSafeLocalLockFileName(lockName) {
				continue
			}
			if !readRegularBoundedJSON(filepath.Join(locksDir, lockName), maxEngineLockBytes, &lock) {
				continue
			}
		}
		family := engineFamilyFromLock(lock)
		if family == "" || !engineLockSupportsTarget(lock.Builds, target) {
			continue
		}
		version := stripEngineVersion(lock.Tag)
		if version == "" {
			continue
		}
		byFamily[family] = append(byFamily[family], engineTagCandidate{
			isDefault: isDefault,
			tag:       strings.TrimSpace(lock.Tag),
			version:   version,
		})
	}

	if len(byFamily) == 0 {
		return nil
	}
	out := make(map[string]string, len(byFamily))
	for family, candidates := range byFamily {
		slices.SortFunc(candidates, func(a, b engineTagCandidate) int {
			if a.isDefault != b.isDefault {
				if a.isDefault {
					return 1
				}
				return -1
			}
			return compareNaturalEngineTag(a.tag, b.tag)
		})
		out[family] = candidates[len(candidates)-1].version
	}
	return out
}

// compareNaturalEngineTag compares engine tags such as "b12977" vs "b12973" or
// "strata-0.1.59.1" vs "strata-0.1.100" by comparing contiguous ASCII digit
// runs numerically.
func compareNaturalEngineTag(a, b string) int {
	i, j := 0, 0
	for i < len(a) && j < len(b) {
		da := a[i] >= '0' && a[i] <= '9'
		db := b[j] >= '0' && b[j] <= '9'
		if da && db {
			iEnd := i
			for iEnd < len(a) && a[iEnd] >= '0' && a[iEnd] <= '9' {
				iEnd++
			}
			jEnd := j
			for jEnd < len(b) && b[jEnd] >= '0' && b[jEnd] <= '9' {
				jEnd++
			}
			na, errA := strconv.ParseUint(a[i:iEnd], 10, 64)
			nb, errB := strconv.ParseUint(b[j:jEnd], 10, 64)
			if errA == nil && errB == nil && na != nb {
				if na < nb {
					return -1
				}
				return 1
			}
			if a[i:iEnd] != b[j:jEnd] {
				if a[i:iEnd] < b[j:jEnd] {
					return -1
				}
				return 1
			}
			i = iEnd
			j = jEnd
			continue
		}
		if a[i] != b[j] {
			if a[i] < b[j] {
				return -1
			}
			return 1
		}
		i++
		j++
	}
	switch {
	case len(a) < len(b):
		return -1
	case len(a) > len(b):
		return 1
	default:
		return 0
	}
}
