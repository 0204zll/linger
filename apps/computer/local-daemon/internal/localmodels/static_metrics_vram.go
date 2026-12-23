package localmodels

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const staticMetricsFactsMax = 256 * 1024

type rawLocalFactsGPU struct {
	Index      int    `json:"index"`
	UUID       string `json:"uuid"`
	Name       string `json:"name"`
	TotalBytes uint64 `json:"total_bytes"`
	Integrated bool   `json:"integrated"`
	MigMode    string `json:"mig_mode"`
}

type rawLocalFactsDoc struct {
	RAM *struct {
		TotalBytes uint64 `json:"total_bytes"`
	} `json:"ram"`
	GPUs     []rawLocalFactsGPU `json:"gpus"`
	CudaPool *struct {
		TotalBytes  uint64 `json:"total_bytes"`
		UsableBytes uint64 `json:"usable_bytes"`
		LimitBytes  uint64 `json:"limit_bytes"`
		Integrated  *bool  `json:"integrated"`
	} `json:"cuda_pool"`
	Metal *struct {
		RecommendedMaxWorkingSetBytes *uint64 `json:"recommended_max_working_set_bytes"`
		UnifiedMemory                 *bool   `json:"unified_memory"`
	} `json:"metal"`
}

func readLocalFactsDoc(stateDir string) *rawLocalFactsDoc {
	expanded := expandHomePath(stateDir)
	if expanded == "" {
		return nil
	}
	factsPath := filepath.Join(filepath.Clean(expanded), "facts", "local.json")
	info, err := os.Lstat(factsPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return nil
	}
	raw, err := readBounded(factsPath, staticMetricsFactsMax)
	if err != nil {
		return nil
	}
	var facts rawLocalFactsDoc
	if err := json.Unmarshal(raw, &facts); err != nil {
		return nil
	}
	return &facts
}

func normalizePoolKind(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "gpu", "cuda", "cuda_pool", "discrete":
		return "gpu"
	case "metal":
		return "metal"
	case "uma", "unified", "host", "cpu", "system":
		return "uma"
	default:
		return ""
	}
}

func isEligibleDiscreteGPU(gpu rawLocalFactsGPU) bool {
	if gpu.TotalBytes == 0 || gpu.Integrated {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(gpu.MigMode), "enabled") {
		return false
	}
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(gpu.UUID)), "metal-") {
		return false
	}
	return true
}

func cudaPoolBytes(facts *rawLocalFactsDoc) uint64 {
	if facts == nil || facts.CudaPool == nil {
		return 0
	}
	if facts.CudaPool.LimitBytes > 0 {
		return facts.CudaPool.LimitBytes
	}
	if facts.CudaPool.UsableBytes > 0 {
		return facts.CudaPool.UsableBytes
	}
	return facts.CudaPool.TotalBytes
}

func cudaPoolIsIntegrated(facts *rawLocalFactsDoc) bool {
	return facts != nil && facts.CudaPool != nil && facts.CudaPool.Integrated != nil && *facts.CudaPool.Integrated
}

func hasEligibleDiscreteGPU(facts *rawLocalFactsDoc) bool {
	if facts == nil {
		return false
	}
	for _, gpu := range facts.GPUs {
		if isEligibleDiscreteGPU(gpu) {
			return true
		}
	}
	return false
}

func resolveHostVramBudgetFromFacts(facts *rawLocalFactsDoc) wire.LocalModelStaticMetricsVramBudget {
	budget := wire.LocalModelStaticMetricsVramBudget{PoolKind: "uma"}
	if facts == nil {
		return budget
	}
	if facts.RAM != nil && facts.RAM.TotalBytes > 0 {
		budget.TotalRamBytes = facts.RAM.TotalBytes
	}
	var discreteMax uint64
	for _, gpu := range facts.GPUs {
		if isEligibleDiscreteGPU(gpu) && gpu.TotalBytes > discreteMax {
			discreteMax = gpu.TotalBytes
		}
	}
	cp := cudaPoolBytes(facts)
	cpIntegrated := cudaPoolIsIntegrated(facts)
	if discreteMax > 0 {
		// On hybrid discrete + integrated hosts, never let an integrated
		// cuda_pool inflate the discrete GPU capacity budget.
		limit := discreteMax
		if cp > 0 && !cpIntegrated && cp > limit {
			limit = cp
		}
		budget.LimitBytes = limit
		budget.PoolKind = "gpu"
		return budget
	}
	// NVIDIA UMA (e.g. DGX Spark / Jetson): integrated cuda_pool with no
	// discrete GPU reports UMA capacity rather than discrete GPU VRAM.
	// On MIG-only hosts (discreteMax == 0 && !cpIntegrated), do not let
	// cuda_pool masquerade as a discrete GPU budget.
	if cp > 0 && cpIntegrated {
		budget.LimitBytes = cp
		budget.PoolKind = "uma"
		return budget
	}
	if facts.Metal != nil {
		budget.PoolKind = "metal"
		if facts.Metal.RecommendedMaxWorkingSetBytes != nil && *facts.Metal.RecommendedMaxWorkingSetBytes > 0 {
			budget.LimitBytes = *facts.Metal.RecommendedMaxWorkingSetBytes
		}
		// Leave LimitBytes=0 when recommended_max_working_set_bytes is null
		// rather than fabricating 100% total system RAM as a GPU cap.
		return budget
	}
	budget.LimitBytes = budget.TotalRamBytes
	budget.PoolKind = "uma"
	return budget
}

// ReadHostVramBudgetStatic reads the static VRAM capacity denominator from
// <stateDir>/facts/local.json, excluding integrated and MIG-enabled GPUs,
// honoring NVIDIA cuda_pool, and keeping Metal LimitBytes=0 when
// recommended_max_working_set_bytes is null.
func ReadHostVramBudgetStatic(stateDir string) wire.LocalModelStaticMetricsVramBudget {
	return resolveHostVramBudgetFromFacts(readLocalFactsDoc(stateDir))
}

func isUnifiedOrMetalModel(rec diskModelRecord, facts *rawLocalFactsDoc) bool {
	switch strings.ToLower(strings.TrimSpace(rec.Pool)) {
	case "metal", "unified", "uma", "host", "cpu", "system":
		return true
	case "cuda", "gpu":
		return false
	case "cuda_pool":
		return cudaPoolIsIntegrated(facts)
	}
	if strings.EqualFold(strings.TrimSpace(rec.PlacementID), "host") {
		return true
	}
	for _, gpu := range rec.PlacementGPUs {
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(gpu.UUID)), "metal-") {
			return true
		}
	}
	if facts != nil && facts.Metal != nil {
		for _, gpu := range facts.GPUs {
			if isEligibleDiscreteGPU(gpu) {
				return false
			}
		}
		return true
	}
	return false
}

// resolveModelVramFootprint aligns with localmodels' memory_pools.memory_bytes:
// forward-compatible runtime-index.json footprint_bytes first, then
// unified_bytes -> memory_bytes -> vram_bytes on unified/Metal/UMA pools, and
// vram_bytes -> unified_bytes -> memory_bytes on discrete GPU pools.
func resolveModelVramFootprint(rec diskModelRecord, facts *rawLocalFactsDoc) uint64 {
	if rec.FootprintBytes > 0 {
		return rec.FootprintBytes
	}
	if isUnifiedOrMetalModel(rec, facts) {
		if rec.UnifiedBytes > 0 {
			return rec.UnifiedBytes
		}
		if rec.MemoryBytes > 0 {
			return rec.MemoryBytes
		}
		return rec.VramBytes
	}
	if rec.VramBytes > 0 {
		return rec.VramBytes
	}
	if rec.UnifiedBytes > 0 {
		return rec.UnifiedBytes
	}
	return rec.MemoryBytes
}

func resolveModelVramLimit(
	rec diskModelRecord,
	facts *rawLocalFactsDoc,
	hostBudget wire.LocalModelStaticMetricsVramBudget,
) (limitBytes uint64, poolKind string) {
	// Forward-compatible: consume explicit pool limit/kind from runtime-index.json if present.
	if rec.PoolLimitBytes > 0 {
		pk := normalizePoolKind(rec.PoolKind)
		if pk == "" {
			pk = normalizePoolKind(rec.Pool)
		}
		if pk == "" {
			pk = hostBudget.PoolKind
		}
		return rec.PoolLimitBytes, pk
	}

	poolLower := strings.ToLower(strings.TrimSpace(rec.Pool))

	// Explicit host system/CPU placement always uses host RAM as UMA, even on
	// machines with discrete GPUs or Apple Silicon Metal.
	if poolLower == "system" || poolLower == "cpu" {
		if facts != nil && facts.RAM != nil && facts.RAM.TotalBytes > 0 {
			return facts.RAM.TotalBytes, "uma"
		}
		return 0, "uma"
	}

	// NVIDIA UMA / pooled CUDA memory (e.g., DGX Spark). Integrated cuda_pool
	// is classified as "uma"; non-integrated cuda_pool requires an eligible
	// discrete GPU so MIG-only machines are not reported as discrete "gpu".
	if facts != nil {
		cp := cudaPoolBytes(facts)
		cpIntegrated := cudaPoolIsIntegrated(facts)
		if cp > 0 {
			if cpIntegrated && (poolLower == "cuda_pool" || poolLower == "unified" || poolLower == "uma" || rec.PlacementPooled) && facts.Metal == nil {
				return cp, "uma"
			}
			if !cpIntegrated && hasEligibleDiscreteGPU(facts) && (poolLower == "cuda_pool" || rec.PlacementPooled) {
				return cp, "gpu"
			}
		}
	}

	// Explicit single- or multi-GPU placement in plan.placement.gpus.
	if facts != nil && len(rec.PlacementGPUs) > 0 {
		eligibleByIndex := map[int]rawLocalFactsGPU{}
		eligibleByUUID := map[string]rawLocalFactsGPU{}
		for _, gpu := range facts.GPUs {
			if !isEligibleDiscreteGPU(gpu) {
				continue
			}
			eligibleByIndex[gpu.Index] = gpu
			if uuid := strings.ToLower(strings.TrimSpace(gpu.UUID)); uuid != "" {
				eligibleByUUID[uuid] = gpu
			}
		}
		var sum uint64
		matchedDiscrete := 0
		seenIdx := map[int]struct{}{}
		hasMetalPlacement := false
		for _, placed := range rec.PlacementGPUs {
			uuid := strings.ToLower(strings.TrimSpace(placed.UUID))
			if strings.HasPrefix(uuid, "metal-") {
				hasMetalPlacement = true
				continue
			}
			gpu, ok := eligibleByUUID[uuid]
			if !ok {
				gpu, ok = eligibleByIndex[placed.Index]
			}
			if ok {
				if _, dup := seenIdx[gpu.Index]; !dup {
					seenIdx[gpu.Index] = struct{}{}
					sum += gpu.TotalBytes
					matchedDiscrete++
				}
			}
		}
		if matchedDiscrete > 0 && sum > 0 {
			return sum, "gpu"
		}
		if hasMetalPlacement && facts.Metal != nil {
			if facts.Metal.RecommendedMaxWorkingSetBytes != nil && *facts.Metal.RecommendedMaxWorkingSetBytes > 0 {
				return *facts.Metal.RecommendedMaxWorkingSetBytes, "metal"
			}
			return 0, "metal"
		}
	}

	// Indexed GPU pool such as "gpu:0" or "cuda:1".
	if facts != nil && (strings.HasPrefix(poolLower, "gpu:") || strings.HasPrefix(poolLower, "cuda:")) {
		if gpuIdx, err := strconv.Atoi(poolLower[strings.IndexByte(poolLower, ':')+1:]); err == nil {
			for _, gpu := range facts.GPUs {
				if gpu.Index == gpuIdx && isEligibleDiscreteGPU(gpu) {
					return gpu.TotalBytes, "gpu"
				}
			}
		}
	}

	// Apple Silicon Metal / unified pool.
	if facts != nil && facts.Metal != nil && (poolLower == "metal" || poolLower == "unified" || poolLower == "host" || poolLower == "uma" || poolLower == "") {
		if facts.Metal.RecommendedMaxWorkingSetBytes != nil && *facts.Metal.RecommendedMaxWorkingSetBytes > 0 {
			return *facts.Metal.RecommendedMaxWorkingSetBytes, "metal"
		}
		return 0, "metal"
	}

	// Non-Metal CPU / system / UMA pool.
	if poolLower == "system" || poolLower == "cpu" || poolLower == "uma" || poolLower == "host" || poolLower == "unified" {
		if facts != nil && facts.RAM != nil && facts.RAM.TotalBytes > 0 {
			return facts.RAM.TotalBytes, "uma"
		}
	}

	return hostBudget.LimitBytes, hostBudget.PoolKind
}
