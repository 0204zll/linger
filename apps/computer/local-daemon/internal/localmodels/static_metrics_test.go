package localmodels

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseStrataEngineLogAndStartupVerifyFilter(t *testing.T) {
	logText := strings.Join([]string{
		"strata-poly: ready for requests (context 24576)",
		"strata serve: prompt 35 tokens = 0 reused + 35 read in 1000 ms (35.0 tok/s), 13 generated in 1000 ms (13.0 tok/s)",
		"strata serve: prompt 86 tokens = 0 reused + 86 read in 1000 ms (86.0 tok/s), 30 generated in 1000 ms (30.0 tok/s)",
		"strata serve: prompt 37 tokens = 0 reused + 37 read in 1000 ms (37.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 37 tokens = 36 reused + 1 read in 50 ms (20.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 653 tokens = 0 reused + 653 read in 3000 ms (217.7 tok/s), 1 generated in 1 ms (1000.0 tok/s)",
		"strata serve: prompt 50 tokens = 0 reused + 50 read in 500 ms (100.0 tok/s), 25 generated in 1000 ms (25.0 tok/s)",
		"strata serve: prompt 4200 tokens = 3000 reused + 1200 read in 4000 ms (300.0 tok/s), 120 generated in 4000 ms (30.0 tok/s)",
	}, "\n")

	confirmed := map[string]struct{}{"50:50:25": {}}
	stats := ParseStrataEngineLog(logText, 50, confirmed)
	if stats == nil {
		t.Fatal("expected parsed Strata stats, got nil")
	}
	if stats.Source != "engine.log" {
		t.Fatalf("Source = %q, want engine.log", stats.Source)
	}
	if stats.FilteredStartupProbesCount != 4 {
		t.Fatalf("FilteredStartupProbesCount = %d, want 4", stats.FilteredStartupProbesCount)
	}
	if len(stats.RecentRows) != 2 {
		t.Fatalf("len(RecentRows) = %d, want 2", len(stats.RecentRows))
	}
	if stats.RecentRows[0].GenTokens != 25 || stats.RecentRows[0].GenTokPerSec != 25.0 || stats.RecentRows[0].TtftMs == nil || *stats.RecentRows[0].TtftMs != 500 {
		t.Fatalf("unexpected row 0: %+v", stats.RecentRows[0])
	}
	if stats.RecentRows[1].GenTokens != 120 || stats.RecentRows[1].GenTokPerSec != 30.0 || stats.RecentRows[1].TtftMs == nil || *stats.RecentRows[1].TtftMs != 4000 {
		t.Fatalf("unexpected row 1: %+v", stats.RecentRows[1])
	}
}

func TestParseStrataEngineLogPreservesConfirmedShortChatBeforeWarmPair(t *testing.T) {
	logText := strings.Join([]string{
		"strata-poly: loaded in 1.2s",
		"strata serve: prompt 40 tokens = 0 reused + 40 read in 200 ms (200.0 tok/s), 20 generated in 1000 ms (20.0 tok/s)",
		"strata serve: prompt 37 tokens = 0 reused + 37 read in 1000 ms (37.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 37 tokens = 36 reused + 1 read in 50 ms (20.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
	}, "\n")

	stats := ParseStrataEngineLog(logText, 50, map[string]struct{}{"40:40:20": {}})
	if stats == nil {
		t.Fatal("expected parsed stats")
	}
	if stats.FilteredStartupProbesCount != 0 || len(stats.RecentRows) != 3 {
		t.Fatalf("got filtered=%d rows=%d, want 0 and 3", stats.FilteredStartupProbesCount, len(stats.RecentRows))
	}
}

func TestParseLlamaServerLogStats(t *testing.T) {
	logText := strings.Join([]string{
		"srv load_model: initializing slots",
		"slot release: task 1 | prompt eval time = 420.00 ms / 40 tokens (10.50 ms per token, 95.24 tokens per second)",
		"slot release: task 1 | eval time = 1600.00 ms / 64 tokens (25.00 ms per token, 40.00 tokens per second)",
		"slot release: task 2 | prompt eval time = 120.00 ms / 40 tokens (3.00 ms per token, 333.33 tokens per second)",
		"slot release: task 2 | eval time = 1600.00 ms / 64 tokens (25.00 ms per token, 40.00 tokens per second)",
		"slot release: task 3 | prompt eval time = 1500.00 ms / 512 tokens (2.93 ms per token, 341.33 tokens per second)",
		"slot release: task 3 | eval time = 2500.00 ms / 100 tokens (25.00 ms per token, 40.00 tokens per second)",
		"slot release: task 4 | prompt eval time = 500.00 ms / 250 tokens (2.00 ms per token, 500.00 tokens per second)",
		"slot release: task 4 | eval time = 2000.00 ms / 100 tokens (20.00 ms per token, 50.00 tokens per second)",
	}, "\n")

	stats := ParseLlamaServerLog(logText, 50, nil)
	if stats == nil {
		t.Fatal("expected llama server stats, got nil")
	}
	if stats.Source != "server.log" || stats.FilteredStartupProbesCount != 2 || len(stats.RecentRows) != 2 {
		t.Fatalf("got source=%q filtered=%d rows=%d", stats.Source, stats.FilteredStartupProbesCount, len(stats.RecentRows))
	}
	if stats.RecentRows[0].GenTokPerSec != 40.0 || stats.RecentRows[1].GenTokPerSec != 50.0 {
		t.Fatalf("unexpected decode speeds: %+v", stats.RecentRows)
	}
	if stats.RecentRows[0].TtftMs == nil || *stats.RecentRows[0].TtftMs != 1500 || stats.RecentRows[1].TtftMs == nil || *stats.RecentRows[1].TtftMs != 500 {
		t.Fatalf("unexpected unified TtftMs: %+v", stats.RecentRows)
	}
}

func TestReadHostVramBudgetStaticPriority(t *testing.T) {
	gib := uint64(1024 * 1024 * 1024)

	t.Run("discrete gpu wins over metal and ram", func(t *testing.T) {
		stateDir := t.TempDir()
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
			"ram": {"total_bytes": 68719476736},
			"gpus": [{"total_bytes": 25769803776}, {"total_bytes": 17179869184}],
			"metal": {"recommended_max_working_set_bytes": 12669870080}
		}`)
		got := ReadHostVramBudgetStatic(stateDir)
		if got.PoolKind != "gpu" || got.LimitBytes != 24*gib || got.TotalRamBytes != 64*gib {
			t.Fatalf("got %+v, want gpu 24GiB / 64GiB RAM", got)
		}
	})

	t.Run("apple silicon metal cap used when no discrete gpu", func(t *testing.T) {
		stateDir := t.TempDir()
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
			"ram": {"total_bytes": 17179869184},
			"gpus": [],
			"metal": {"recommended_max_working_set_bytes": 12669870080}
		}`)
		got := ReadHostVramBudgetStatic(stateDir)
		if got.PoolKind != "metal" || got.LimitBytes != 12669870080 || got.TotalRamBytes != 16*gib {
			t.Fatalf("got %+v, want metal cap / 16GiB RAM", got)
		}
	})

	t.Run("uma ram fallback when neither gpu nor metal reported", func(t *testing.T) {
		stateDir := t.TempDir()
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
			"ram": {"total_bytes": 34359738368},
			"gpus": []
		}`)
		got := ReadHostVramBudgetStatic(stateDir)
		if got.PoolKind != "uma" || got.LimitBytes != 32*gib || got.TotalRamBytes != 32*gib {
			t.Fatalf("got %+v, want uma 32GiB", got)
		}
	})
}

func TestReadStaticMetricsSelectsNewestDeployDirWhenIdle(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	baseDir := filepath.Join(root, "models")
	staleDir := filepath.Join(baseDir, "deployments", "qwen4-35b-a3b-18099")
	freshDir := filepath.Join(baseDir, "deployments", "qwen4-35b-a3b-18100")

	writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
		"ram": {"total_bytes": 17179869184},
		"metal": {"recommended_max_working_set_bytes": 12669870080}
	}`)
	staleLog := filepath.Join(staleDir, "engine.log")
	freshLog := filepath.Join(freshDir, "engine.log")
	writeTestFile(t, staleLog, "strata serve: prompt 500 tokens = 0 reused + 500 read in 1000 ms (500.0 tok/s), 50 generated in 5000 ms (10.0 tok/s)\n")
	writeTestFile(t, freshLog, "strata serve: prompt 1200 tokens = 200 reused + 1000 read in 2000 ms (500.0 tok/s), 100 generated in 4000 ms (25.0 tok/s)\n")

	oldTime := time.Now().Add(-2 * time.Hour)
	newTime := time.Now().Add(-1 * time.Minute)
	_ = os.Chtimes(staleLog, oldTime, oldTime)
	_ = os.Chtimes(freshLog, newTime, newTime)

	emptyPlanDir := filepath.Join(baseDir, "deployments", "qwen4-35b-a3b-18098")
	if err := os.MkdirAll(emptyPlanDir, 0o755); err != nil {
		t.Fatal(err)
	}
	modelRecord := `{
		"id": "qwen4-35b-a3b:IQ3_XXS",
		"catalog_id": "qwen4-35b-a3b",
		"state": "idle",
		"memory_bytes": 9000000000,
		"plan": {
			"model": {"id": "qwen4-35b-a3b", "display_name": "Qwen4 35B-A3B"},
			"launch": {"window": 24576, "vram_bytes": 8375186227, "unified_bytes": 8375186227},
			"service": {"deploy_dir": "` + filepath.ToSlash(emptyPlanDir) + `"}
		}
	}`
	writeTestFile(t, filepath.Join(stateDir, "library", "models", "qwen4.json"), modelRecord)

	snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
	if err != nil {
		t.Fatalf("ReadStaticMetricsFromDirs failed: %v", err)
	}
	if snap.VramBudget.PoolKind != "metal" || snap.VramBudget.LimitBytes != 12669870080 {
		t.Fatalf("unexpected VramBudget: %+v", snap.VramBudget)
	}
	if len(snap.Models) != 1 {
		t.Fatalf("len(Models) = %d, want 1", len(snap.Models))
	}
	m := snap.Models[0]
	if len(m.RecentRows) != 1 || m.RecentRows[0].GenTokPerSec != 25.0 {
		t.Fatalf("expected newest fallback deploy dir decode 25.0 tok/s (not stale 10.0), got %+v", m.RecentRows)
	}
	if m.VramBytes == nil || *m.VramBytes != 8375186227 {
		t.Fatalf("expected unified_bytes footprint 8375186227, got %v", m.VramBytes)
	}
	if m.ContextWindow == nil || *m.ContextWindow != 24576 {
		t.Fatalf("expected ContextWindow 24576, got %v", m.ContextWindow)
	}
}

func TestReadStaticMetricsReusesDiskDecodersForStringEnginePoolPostureAndSchemaValidation(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	baseDir := filepath.Join(root, "models")
	llamaDir := filepath.Join(baseDir, "deployments", "llama3-8b-18100")
	strataDir := filepath.Join(baseDir, "deployments", "gemma4-18101")

	writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
		"ram": {"total_bytes": 68719476736},
		"gpus": [{"index": 0, "uuid": "gpu-0", "total_bytes": 25769803776}]
	}`)
	writeTestFile(t, filepath.Join(llamaDir, "server.log"), strings.Join([]string{
		"slot release: task 1 | prompt eval time = 400.00 ms / 200 tokens (2.00 ms per token, 500.00 tokens per second)",
		"slot release: task 1 | eval time = 2000.00 ms / 100 tokens (20.00 ms per token, 50.00 tokens per second)",
	}, "\n")+"\n")
	writeTestFile(t, filepath.Join(strataDir, "engine.log"),
		"strata serve: prompt 1200 tokens = 200 reused + 1000 read in 2000 ms (500.0 tok/s), 100 generated in 4000 ms (25.0 tok/s)\n",
	)

	// P1-3: plan.engine as a JSON string ("llama.cpp" / "polystrata"),
	// plan.placement.pool, and load_posture.effective_posture.context_tokens.
	writeTestFile(t, filepath.Join(stateDir, "library", "models", "llama3.json"), `{
		"id": "llama3-8b:Q4_K_M",
		"catalog_id": "llama3-8b",
		"state": "idle",
		"plan": {
			"engine": "llama.cpp",
			"placement": {"pool": "gpu:0"},
			"launch": {"window": 8192, "vram_bytes": 6442450944},
			"service": {"deploy_dir": "`+filepath.ToSlash(llamaDir)+`"}
		},
		"load_posture": {"effective_posture": {"context_tokens": 32768}}
	}`)
	writeTestFile(t, filepath.Join(stateDir, "library", "models", "gemma4.json"), `{
		"id": "gemma4:Q4_K_M",
		"catalog_id": "gemma4",
		"state": "idle",
		"plan": {
			"engine": "polystrata",
			"placement": {"pool": "cpu"},
			"launch": {"window": 16384, "unified_bytes": 8589934592},
			"service": {"deploy_dir": "`+filepath.ToSlash(strataDir)+`"}
		}
	}`)
	// Incompatible runtime-index.json schema MUST be rejected cleanly so bogus
	// values never override library/models/*.json.
	writeTestFile(t, filepath.Join(stateDir, runtimeIndexFilename), `{
		"schema": "localmodels.runtime-index/v99",
		"models": [{
			"id": "llama3-8b:Q4_K_M",
			"footprint_bytes": 999,
			"pool_limit_bytes": 999
		}]
	}`)

	snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.Models) != 2 {
		t.Fatalf("string plan.engine must not drop models, got %d models: %+v", len(snap.Models), snap.Models)
	}
	byID := map[string]int{}
	for i, m := range snap.Models {
		byID[m.ID] = i
	}
	llama := snap.Models[byID["llama3-8b:Q4_K_M"]]
	if llama.LogSource != "server.log" || len(llama.RecentRows) != 1 || llama.RecentRows[0].GenTokPerSec != 50.0 {
		t.Fatalf("unexpected llama3 metrics: %+v", llama)
	}
	if llama.ContextWindow == nil || *llama.ContextWindow != 32768 {
		t.Fatalf("expected effective_posture.context_tokens=32768, got %v", llama.ContextWindow)
	}
	if llama.VramBytes == nil || *llama.VramBytes != 6442450944 || llama.VramPoolKind != "gpu" || llama.VramLimitBytes == nil || *llama.VramLimitBytes != 25769803776 {
		t.Fatalf("expected gpu:0 placement and rejected v99 runtime-index, got %+v", llama)
	}
	gemma := snap.Models[byID["gemma4:Q4_K_M"]]
	if gemma.LogSource != "engine.log" || len(gemma.RecentRows) != 1 || gemma.RecentRows[0].GenTokPerSec != 25.0 {
		t.Fatalf("unexpected gemma4 metrics: %+v", gemma)
	}
	if gemma.VramPoolKind != "uma" || gemma.VramLimitBytes == nil || *gemma.VramLimitBytes != 68719476736 {
		t.Fatalf("expected plan.placement.pool=cpu -> uma 64GiB, got %+v", gemma)
	}
}

func TestDeployDirPriorityFallbackIsolationAndEngineSelection(t *testing.T) {
	t.Run("loaded model reads only active pid_file dir and ignores newer sibling dirs", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		activeDir := filepath.Join(baseDir, "deployments", "qwen3-8b-18100")
		otherDir := filepath.Join(baseDir, "deployments", "qwen3-8b-18101")

		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{"ram":{"total_bytes":34359738368}}`)
		activeLog := filepath.Join(activeDir, "engine.log")
		otherLog := filepath.Join(otherDir, "engine.log")
		writeTestFile(t, activeLog, "strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 100 generated in 5000 ms (20.0 tok/s)\n")
		writeTestFile(t, otherLog, "strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 100 generated in 2000 ms (50.0 tok/s)\n")
		oldT := time.Now().Add(-30 * time.Minute)
		newT := time.Now().Add(-1 * time.Minute)
		_ = os.Chtimes(activeLog, oldT, oldT)
		_ = os.Chtimes(otherLog, newT, newT)

		pidFile := filepath.Join(activeDir, "engine.pid")
		writeTestFile(t, pidFile, "12345\n")
		writeTestFile(t, filepath.Join(stateDir, "library", "models", "qwen3.json"), `{
			"id": "qwen3-8b:Q4_K_M",
			"catalog_id": "qwen3-8b",
			"state": "loaded",
			"engine": "polystrata",
			"pid_file": "`+filepath.ToSlash(pidFile)+`",
			"last_deploy_dir": "`+filepath.ToSlash(otherDir)+`"
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if len(snap.Models) != 1 || len(snap.Models[0].RecentRows) != 1 || snap.Models[0].RecentRows[0].GenTokPerSec != 20.0 {
			t.Fatalf("loaded model must read active pid_file dir only (20.0), got %+v", snap.Models)
		}
	})

	t.Run("non-loaded model preserves explicit priority without mtime reorder", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		lastDir := filepath.Join(baseDir, "deployments", "qwen3-8b-18100")
		planDir := filepath.Join(baseDir, "deployments", "qwen3-8b-18101")

		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{"ram":{"total_bytes":34359738368}}`)
		lastLog := filepath.Join(lastDir, "engine.log")
		planLog := filepath.Join(planDir, "engine.log")
		writeTestFile(t, lastLog, "strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 100 generated in 4000 ms (25.0 tok/s)\n")
		writeTestFile(t, planLog, "strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 100 generated in 2000 ms (50.0 tok/s)\n")
		oldT := time.Now().Add(-30 * time.Minute)
		newT := time.Now().Add(-1 * time.Minute)
		_ = os.Chtimes(lastLog, oldT, oldT)
		_ = os.Chtimes(planLog, newT, newT)

		writeTestFile(t, filepath.Join(stateDir, "library", "models", "qwen3.json"), `{
			"id": "qwen3-8b:Q4_K_M",
			"catalog_id": "qwen3-8b",
			"state": "idle",
			"engine": "polystrata",
			"last_deploy_dir": "`+filepath.ToSlash(lastDir)+`",
			"plan": {"service": {"deploy_dir": "`+filepath.ToSlash(planDir)+`"}}
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if len(snap.Models) != 1 || len(snap.Models[0].RecentRows) != 1 || snap.Models[0].RecentRows[0].GenTokPerSec != 25.0 {
			t.Fatalf("last_deploy_dir must win over newer plan.service.deploy_dir (25.0), got %+v", snap.Models)
		}
	})

	t.Run("fallback rejects prefix collision, rollback dirs, and deployment.json quant mismatch", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		goodDir := filepath.Join(baseDir, "deployments", "qwen3-8b-18100")
		coderDir := filepath.Join(baseDir, "deployments", "qwen3-8b-coder-18101")
		rollbackDir := filepath.Join(baseDir, "deployments", "qwen3-8b-18102.rollback")
		wrongQuantDir := filepath.Join(baseDir, "deployments", "qwen3-8b-18103")

		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{"ram":{"total_bytes":34359738368}}`)
		writeTestFile(t, filepath.Join(goodDir, "deployment.json"), `{"model_id":"qwen3-8b:Q4_K_M"}`)
		writeTestFile(t, filepath.Join(wrongQuantDir, "deployment.json"), `{"model_id":"qwen3-8b:Q8_0"}`)

		goodLog := filepath.Join(goodDir, "engine.log")
		coderLog := filepath.Join(coderDir, "engine.log")
		rollbackLog := filepath.Join(rollbackDir, "engine.log")
		wrongQuantLog := filepath.Join(wrongQuantDir, "engine.log")

		writeTestFile(t, goodLog, "strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 100 generated in 4000 ms (25.0 tok/s)\n")
		writeTestFile(t, coderLog, "strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 100 generated in 1000 ms (100.0 tok/s)\n")
		writeTestFile(t, rollbackLog, "strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 100 generated in 1000 ms (100.0 tok/s)\n")
		writeTestFile(t, wrongQuantLog, "strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 100 generated in 1000 ms (100.0 tok/s)\n")

		oldT := time.Now().Add(-10 * time.Minute)
		newT := time.Now().Add(-10 * time.Second)
		_ = os.Chtimes(goodLog, oldT, oldT)
		_ = os.Chtimes(coderLog, newT, newT)
		_ = os.Chtimes(rollbackLog, newT, newT)
		_ = os.Chtimes(wrongQuantLog, newT, newT)

		writeTestFile(t, filepath.Join(stateDir, "library", "models", "qwen3.json"), `{
			"id": "qwen3-8b:Q4_K_M",
			"catalog_id": "qwen3-8b",
			"state": "idle",
			"engine": "polystrata"
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if len(snap.Models) != 1 || len(snap.Models[0].RecentRows) != 1 || snap.Models[0].RecentRows[0].GenTokPerSec != 25.0 {
			t.Fatalf("fallback must reject prefix collision, rollback, and wrong quant (want 25.0), got %+v", snap.Models)
		}
	})

	t.Run("llama.cpp engine reads server.log instead of stale engine.log", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		deployDir := filepath.Join(baseDir, "deployments", "llama3-8b-18100")

		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{"ram":{"total_bytes":34359738368}}`)
		writeTestFile(t, filepath.Join(deployDir, "engine.log"), "strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 100 generated in 10000 ms (10.0 tok/s)\n")
		writeTestFile(t, filepath.Join(deployDir, "server.log"), strings.Join([]string{
			"slot release: task 5 | prompt eval time = 500.00 ms / 400 tokens (1.25 ms per token, 800.00 tokens per second)",
			"slot release: task 5 | eval time = 2000.00 ms / 100 tokens (20.00 ms per token, 50.00 tokens per second)",
		}, "\n")+"\n")
		writeTestFile(t, filepath.Join(stateDir, "library", "models", "llama3.json"), `{
			"id": "llama3-8b:Q4_K_M",
			"catalog_id": "llama3-8b",
			"state": "idle",
			"engine": "llama.cpp",
			"last_deploy_dir": "`+filepath.ToSlash(deployDir)+`"
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if len(snap.Models) != 1 || snap.Models[0].LogSource != "server.log" || len(snap.Models[0].RecentRows) != 1 || snap.Models[0].RecentRows[0].GenTokPerSec != 50.0 {
			t.Fatalf("llama.cpp model must choose server.log (50.0), got %+v", snap.Models)
		}
	})
}

func TestParseStrataBatchedServerLogReconciliationAndP12Guards(t *testing.T) {
	t.Run("reconciles --batch GEN 1 without double-counting non-batched or stealing probes", func(t *testing.T) {
		engineLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"strata serve: prompt 653 tokens = 0 reused + 653 read in 2000 ms (326.5 tok/s), 1 generated in 1 ms (1000.0 tok/s)",
			"strata serve: prompt 1200 tokens = 0 reused + 1200 read in 2000 ms (600.0 tok/s), 80 generated in 4000 ms (20.0 tok/s)",
			"strata serve: prompt 4200 tokens = 3600 reused + 600 read in 1500 ms (400.0 tok/s), 1 generated in 2 ms (500.0 tok/s)",
			"strata serve: prompt 20199 tokens = 18399 reused + 1800 read in 3000 ms (600.0 tok/s), 1 generated in 2 ms (500.0 tok/s)",
		}, "\n") + "\n"

		serverLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"[strata] done: 80 tokens in 4.0 s (20.0 tok/s) (stop, cancel=False), expert cache 90.0% hit",
			"[strata] done: 95 tokens in 3.8 s (25.0 tok/s) (stop, cancel=False), expert cache 85.0% hit",
			"[strata] reading the prompt: 20,041 of 20,199 tokens, 1 s so far",
			"[strata] done: 68 tokens in 4.0 s (17.0 tok/s) (stop, cancel=False), expert cache 86.2% hit",
			"[strata] done: 0 tokens in 3 s (no speed) (cancel, cancel=True), expert cache 100.0% hit",
		}, "\n") + "\n"

		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 3 {
			t.Fatalf("expected 3 real turns, got %+v", stats)
		}
		if stats.RecentRows[0].GenTokens != 80 || stats.RecentRows[1].GenTokens != 95 || stats.RecentRows[2].GenTokens != 68 {
			t.Fatalf("unexpected gen token sequence: %+v", stats.RecentRows)
		}
		if stats.RecentRows[2].PromptTokens == nil || *stats.RecentRows[2].PromptTokens != 20199 || stats.RecentRows[2].ReadTokens != 1800 || stats.RecentRows[2].TtftMs == nil || *stats.RecentRows[2].TtftMs != 3000 {
			t.Fatalf("batched 20199-token turn lost engine.log prefill metadata: %+v", stats.RecentRows[2])
		}
	})

	t.Run("rotated engine.log never appends older unmatched server.log rows", func(t *testing.T) {
		// Simulate engine.log rotated so it only holds the 3 newest non-batched turns,
		// while server.log still holds 60 older turns (with 10.0 tok/s and no TTFT/prefill).
		var serverLines []string
		serverLines = append(serverLines, "strata-poly: ready for requests (context 32768)")
		for i := 0; i < 60; i++ {
			serverLines = append(serverLines, fmt.Sprintf("[strata] done: %d tokens in 5.0 s (10.0 tok/s) (stop, cancel=False)", 30+i))
		}
		serverLines = append(serverLines,
			"[strata] done: 111 tokens in 3.7 s (30.0 tok/s) (stop, cancel=False)",
			"[strata] done: 112 tokens in 3.7 s (30.0 tok/s) (stop, cancel=False)",
			"[strata] done: 113 tokens in 3.8 s (30.0 tok/s) (stop, cancel=False)",
		)
		engineLog := strings.Join([]string{
			"strata serve: prompt 2000 tokens = 1500 reused + 500 read in 1000 ms (500.0 tok/s), 111 generated in 3700 ms (30.0 tok/s)",
			"strata serve: prompt 2100 tokens = 1600 reused + 500 read in 1000 ms (500.0 tok/s), 112 generated in 3733 ms (30.0 tok/s)",
			"strata serve: prompt 2200 tokens = 1700 reused + 500 read in 1000 ms (500.0 tok/s), 113 generated in 3766 ms (30.0 tok/s)",
		}, "\n")

		stats := ParseStrataLogs(engineLog, strings.Join(serverLines, "\n"), 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 3 {
			t.Fatalf("must NOT append stale server.log history onto rotated engine.log (want 3 rows), got %+v", stats)
		}
		for _, r := range stats.RecentRows {
			if r.GenTokPerSec != 30.0 || r.TtftMs == nil || *r.TtftMs != 1000 || r.PrefillTokPerSec == nil || *r.PrefillTokPerSec != 500.0 {
				t.Fatalf("stale server.log polluted rotated engine.log row: %+v", r)
			}
		}
	})

	t.Run("interleaved concurrent reading-the-prompt lines mark prompt ambiguous instead of cross-binding", func(t *testing.T) {
		serverLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			// Request A starts reading 20,199 tokens, then Request B interleaves reading 8,400 tokens
			// before Request A finishes: must NOT attach 8,400 to Request A's completion!
			"[strata] reading the prompt: 10,000 of 20,199 tokens, 1 s so far",
			"[strata] reading the prompt: 4,000 of 8,400 tokens, 1 s so far",
			"[strata] done: 77 tokens in 3.0 s (25.6 tok/s) (stop, cancel=False)",
		}, "\n")
		sessions := parseStrataServerRawSessions(serverLog)
		if len(sessions) < 2 || len(sessions[1]) != 1 {
			t.Fatalf("expected 1 parsed server row, got %+v", sessions)
		}
		if sessions[1][0].hasPromptTokens {
			t.Fatalf("interleaved concurrent prompt readings must clear hasPromptTokens to avoid misattribution, got %+v", sessions[1][0])
		}
	})
}

func TestVramBudgetAndPerModelPoolPlacement(t *testing.T) {
	gib := uint64(1024 * 1024 * 1024)

	t.Run("excludes integrated and mig GPUs, honors cuda_pool, sums multi-GPU placement", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
			"ram": {"total_bytes": 137438953472},
			"cuda_pool": {"usable_bytes": 107374182400},
			"gpus": [
				{"index": 0, "uuid": "gpu-igpu", "total_bytes": 68719476736, "integrated": true},
				{"index": 1, "uuid": "gpu-mig", "total_bytes": 85899345920, "mig_mode": "enabled"},
				{"index": 2, "uuid": "gpu-d0", "total_bytes": 25769803776},
				{"index": 3, "uuid": "gpu-d1", "total_bytes": 25769803776}
			]
		}`)
		writeTestFile(t, filepath.Join(stateDir, "library", "models", "multi-gpu.json"), `{
			"id": "llama-70b:Q4_K_M",
			"catalog_id": "llama-70b",
			"state": "idle",
			"plan": {
				"placement": {"gpus": [{"index": 2, "uuid": "gpu-d0"}, {"index": 3, "uuid": "gpu-d1"}]},
				"launch": {"vram_bytes": 42949672960}
			}
		}`)
		writeTestFile(t, filepath.Join(stateDir, "library", "models", "pooled.json"), `{
			"id": "spark-120b:Q4_K_M",
			"catalog_id": "spark-120b",
			"state": "idle",
			"pool": "cuda_pool",
			"plan": {
				"placement": {"pooled": true},
				"launch": {"vram_bytes": 64424509440}
			}
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if snap.VramBudget.PoolKind != "gpu" || snap.VramBudget.LimitBytes != 100*gib {
			t.Fatalf("unexpected host VramBudget: %+v", snap.VramBudget)
		}
		byID := map[string]int{}
		for i, m := range snap.Models {
			byID[m.ID] = i
		}
		multi := snap.Models[byID["llama-70b:Q4_K_M"]]
		if multi.VramLimitBytes == nil || *multi.VramLimitBytes != 48*gib || multi.VramPoolKind != "gpu" {
			t.Fatalf("multi-GPU model must sum placed discrete GPUs to 48GiB, got limit=%v pool=%q", multi.VramLimitBytes, multi.VramPoolKind)
		}
		pooled := snap.Models[byID["spark-120b:Q4_K_M"]]
		if pooled.VramLimitBytes == nil || *pooled.VramLimitBytes != 100*gib || pooled.VramPoolKind != "gpu" {
			t.Fatalf("cuda_pool model must use 100GiB pool, got limit=%v pool=%q", pooled.VramLimitBytes, pooled.VramPoolKind)
		}
	})

	t.Run("apple silicon prefers unified_bytes and leaves null working set unset instead of 100pct RAM", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
			"ram": {"total_bytes": 17179869184},
			"gpus": [],
			"metal": {"recommended_max_working_set_bytes": null, "unified_memory": true}
		}`)
		writeTestFile(t, filepath.Join(stateDir, "library", "models", "spark.json"), `{
			"id": "spark-4b:Q4_K_M",
			"catalog_id": "spark-4b",
			"state": "idle",
			"pool": "unified",
			"memory_bytes": 7522370423,
			"plan": {
				"launch": {"vram_bytes": 5674582903, "unified_bytes": 7522370423}
			}
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if snap.VramBudget.PoolKind != "metal" || snap.VramBudget.LimitBytes != 0 {
			t.Fatalf("null Metal working set must not substitute 100%% RAM, got %+v", snap.VramBudget)
		}
		m := snap.Models[0]
		if m.VramBytes == nil || *m.VramBytes != 7522370423 {
			t.Fatalf("expected unified_bytes footprint 7522370423, got %v", m.VramBytes)
		}
		if m.VramLimitBytes != nil || m.VramPoolKind != "metal" {
			t.Fatalf("expected nil VramLimitBytes and poolKind=metal, got limit=%v pool=%q", m.VramLimitBytes, m.VramPoolKind)
		}
	})

	t.Run("forward-compatible runtime-index/v1 fields override legacy heuristics", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{"ram":{"total_bytes":17179869184}}`)
		writeTestFile(t, filepath.Join(stateDir, "library", "models", "m1.json"), `{
			"id": "m1:Q4_K_M",
			"catalog_id": "m1",
			"state": "idle",
			"plan": {"launch": {"vram_bytes": 4000000000}}
		}`)
		writeTestFile(t, filepath.Join(stateDir, runtimeIndexFilename), `{
			"schema": "localmodels.runtime-index/v1",
			"models": [{
				"id": "m1:Q4_K_M",
				"pool_kind": "metal",
				"pool_limit_bytes": 12884901888,
				"footprint_bytes": 6442450944
			}]
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		m := snap.Models[0]
		if m.VramBytes == nil || *m.VramBytes != 6442450944 {
			t.Fatalf("expected runtime-index footprint_bytes 6442450944, got %v", m.VramBytes)
		}
		if m.VramLimitBytes == nil || *m.VramLimitBytes != 12884901888 || m.VramPoolKind != "metal" {
			t.Fatalf("expected runtime-index pool limit/kind, got limit=%v pool=%q", m.VramLimitBytes, m.VramPoolKind)
		}
	})
}

func TestFilterStartupVerifyThinkingVisionConcurrencyProbeAndPerModelConfirmedKeys(t *testing.T) {
	logText := strings.Join([]string{
		"strata-poly: ready for requests (context 32768)",
		"strata serve: prompt 380 tokens = 0 reused + 380 read in 900 ms (422.2 tok/s), 160 generated in 4000 ms (40.0 tok/s)",
		"strata serve: prompt 37 tokens = 0 reused + 37 read in 500 ms (74.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 37 tokens = 36 reused + 1 read in 40 ms (25.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 1020 tokens = 0 reused + 1020 read in 1800 ms (566.7 tok/s), 32 generated in 1000 ms (32.0 tok/s)",
		"strata serve: prompt 1024 tokens = 0 reused + 1024 read in 1800 ms (568.9 tok/s), 32 generated in 1000 ms (32.0 tok/s)",
		"strata serve: prompt 1028 tokens = 0 reused + 1028 read in 1800 ms (571.1 tok/s), 32 generated in 1000 ms (32.0 tok/s)",
		"strata serve: prompt 4800 tokens = 4200 reused + 600 read in 1200 ms (500.0 tok/s), 120 generated in 4000 ms (30.0 tok/s)",
	}, "\n")

	stats := ParseStrataEngineLog(logText, 50, nil)
	if stats == nil || len(stats.RecentRows) != 1 || stats.FilteredStartupProbesCount != 6 {
		t.Fatalf("expected 6 startup/concurrency probes filtered and 1 real turn kept, got %+v", stats)
	}
	if stats.RecentRows[0].GenTokens != 120 {
		t.Fatalf("expected real 120-token turn kept, got %+v", stats.RecentRows)
	}

	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	baseDir := filepath.Join(root, "models")
	dirA := filepath.Join(baseDir, "deployments", "model-a-18100")
	dirB := filepath.Join(baseDir, "deployments", "model-b-18101")
	writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{"ram":{"total_bytes":34359738368}}`)

	probeLog := strings.Join([]string{
		"strata-poly: ready for requests (context 32768)",
		"strata serve: prompt 50 tokens = 0 reused + 50 read in 200 ms (250.0 tok/s), 25 generated in 1000 ms (25.0 tok/s)",
		"strata serve: prompt 37 tokens = 0 reused + 37 read in 500 ms (74.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 37 tokens = 36 reused + 1 read in 40 ms (25.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 3333 tokens = 0 reused + 3333 read in 3000 ms (1111.0 tok/s), 32 generated in 1000 ms (32.0 tok/s)",
	}, "\n") + "\n"
	writeTestFile(t, filepath.Join(dirA, "engine.log"), probeLog)
	writeTestFile(t, filepath.Join(dirB, "engine.log"), probeLog)
	writeTestFile(t, filepath.Join(stateDir, "library", "models", "a.json"), `{
		"id": "model-a:Q4_K_M", "catalog_id": "model-a", "state": "idle", "engine": "polystrata",
		"last_deploy_dir": "`+filepath.ToSlash(dirA)+`"
	}`)
	writeTestFile(t, filepath.Join(stateDir, "library", "models", "b.json"), `{
		"id": "model-b:Q4_K_M", "catalog_id": "model-b", "state": "idle", "engine": "polystrata",
		"last_deploy_dir": "`+filepath.ToSlash(dirB)+`"
	}`)

	recordConcurrencyProbeObservation("model-a:Q4_K_M", 3333, 32)
	recordConcurrencyProbeObservation("model-b:Q4_K_M", 3333, 32)
	defer func() {
		recordedConcurrencyProbesMu.Lock()
		delete(recordedConcurrencyProbes, "model-a:Q4_K_M")
		delete(recordedConcurrencyProbes, "model-b:Q4_K_M")
		recordedConcurrencyProbesMu.Unlock()
	}()

	snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, map[string][]string{
		"model-a:q4_k_m": {"50:50:25"},
	})
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]int{}
	for i, m := range snap.Models {
		byID[m.ID] = i
	}
	if len(snap.Models[byID["model-a:Q4_K_M"]].RecentRows) != 3 {
		t.Fatalf("model-a should keep confirmed row + halt verify scan and drop recorded probe 3333:32, got %+v", snap.Models[byID["model-a:Q4_K_M"]])
	}
	if len(snap.Models[byID["model-b:Q4_K_M"]].RecentRows) != 0 {
		t.Fatalf("model-b must not inherit model-a's confirmed key and must drop probe, got %+v", snap.Models[byID["model-b:Q4_K_M"]])
	}
}

func TestReadFileTailDiscardsPartialFirstLine(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "server.log")

	prefix := strings.Repeat("info: padding line for tail offset check 0123456789\n", 11000)
	straddle := "slot release: task 99 | prompt eval time = 999.00 ms / 50 tokens (19.98 ms per token, 50.05 tokens per second)\n"
	tailValid := strings.Join([]string{
		"slot release: task 100 | prompt eval time = 400.00 ms / 200 tokens (2.00 ms per token, 500.00 tokens per second)",
		"slot release: task 100 | eval time = 2000.00 ms / 80 tokens (25.00 ms per token, 40.00 tokens per second)",
	}, "\n") + "\n"

	desiredTailAfterStraddle := staticMetricsLogTailBytes - 40
	fillerCount := (desiredTailAfterStraddle - len(tailValid)) / 50
	middleFiller := strings.Repeat("debug: benign status line 0123456789abcdefghijklm\n", fillerCount)
	writeTestFile(t, logPath, prefix+straddle+middleFiller+tailValid)

	tail, _, _, ok := readFileTailBounded(logPath, staticMetricsLogTailBytes)
	if !ok {
		t.Fatal("readFileTailBounded returned ok=false")
	}
	if strings.HasPrefix(tail, "eval time") || strings.Contains(tail, "task 99") {
		t.Fatalf("expected truncated first line to be discarded, got prefix %q", tail[:min(80, len(tail))])
	}
	stats := ParseLlamaServerLog(tail, 50, nil)
	if stats == nil || len(stats.RecentRows) != 1 || stats.RecentRows[0].GenTokens != 80 {
		t.Fatalf("expected only task 100 parsed after discarding partial first line, got %+v", stats)
	}
}

func TestParseLlamaServerLogConcurrentSlotsAnsiAndHighSpeed(t *testing.T) {
	logText := strings.Join([]string{
		"\x1b[32mslot release: task 10 | prompt eval time = 200.00 ms / 1800 tokens (0.11 ms per token, 9000.00 tokens per second)\x1b[0m\r",
		"slot release: task 11 | eval time = 100.00 ms / 62 tokens (1.61 ms per token, 620.00 tokens per second)\r",
		"\x1b[36mslot release: task 10 | eval time = 200.00 ms / 120 tokens (1.67 ms per token, 600.00 tokens per second)\x1b[0m\r",
	}, "\n")

	stats := ParseLlamaServerLog(logText, 50, nil)
	if stats == nil || len(stats.RecentRows) != 2 {
		t.Fatalf("expected 2 high-speed samples (>400 decode / >5000 prefill), got %+v", stats)
	}
	if stats.RecentRows[0].GenTokens != 62 || stats.RecentRows[0].PromptTokens != nil || stats.RecentRows[0].GenTokPerSec != 620.0 {
		t.Fatalf("task 11 must not borrow task 10 prompt and must keep 620 tok/s: %+v", stats.RecentRows[0])
	}
	if stats.RecentRows[1].GenTokens != 120 || stats.RecentRows[1].PromptTokens == nil || *stats.RecentRows[1].PromptTokens != 1800 {
		t.Fatalf("task 10 prompt mismatch: %+v", stats.RecentRows[1])
	}
	if stats.RecentRows[1].PrefillTokPerSec == nil || *stats.RecentRows[1].PrefillTokPerSec != 9000.0 {
		t.Fatalf("high-speed prefill 9000 tok/s dropped or altered: %+v", stats.RecentRows[1])
	}
}

func TestParseStrataEngineLogVariants(t *testing.T) {
	logText := strings.Join([]string{
		"strata serve: session 3: prompt 2048 tokens = 1500 reused + 548 read in 420.5 ms (1303.2 tok/s), 88 generated in 1400.2 ms (62.8 tok/s)",
		"strata serve: session 4: prompt 1600 tokens = 1000 reused + 120 of 600 read in 150.5 ms (797.3 tok/s), 44 generated in 800.4 ms (55.0 tok/s)",
	}, "\n")
	stats := ParseStrataEngineLog(logText, 50, nil)
	if stats == nil || len(stats.RecentRows) != 2 {
		t.Fatalf("expected 2 parsed variant rows, got %+v", stats)
	}
	if stats.RecentRows[0].ReadTokens != 548 || stats.RecentRows[1].ReadTokens != 120 {
		t.Fatalf("unexpected read tokens for variants: %+v", stats.RecentRows)
	}
}

func TestStaticLogCacheRawSessionsAndTildeExpansion(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "engine.log")
	writeTestFile(t, logPath, strings.Join([]string{
		"strata-poly: ready for requests (context 32768)",
		"strata serve: prompt 40 tokens = 0 reused + 40 read in 200 ms (200.0 tok/s), 20 generated in 1000 ms (20.0 tok/s)",
		"strata serve: prompt 37 tokens = 0 reused + 37 read in 500 ms (74.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 37 tokens = 36 reused + 1 read in 40 ms (25.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
	}, "\n")+"\n")

	s1 := readStaticStatsFromDeployDir(dir, "polystrata", nil, nil)
	if s1 != nil && len(s1.RecentRows) != 0 {
		t.Fatalf("expected nil/0 samples without confirmed keys, got %+v", s1)
	}
	staticLogCacheMu.Lock()
	_, cachedRaw := staticLogCache["strata_engine::"+logPath]
	staticLogCacheMu.Unlock()
	if !cachedRaw {
		t.Fatalf("expected raw parsed sessions cached under filePath-only key")
	}
	s2 := readStaticStatsFromDeployDir(dir, "polystrata", map[string]struct{}{"40:40:20": {}}, nil)
	if s2 == nil || len(s2.RecentRows) != 3 {
		t.Fatalf("expected 3 samples from raw cached sessions when confirmed key added, got %+v", s2)
	}

	home, err := os.UserHomeDir()
	if err == nil && home != "" {
		expanded := expandHomePath("~/models/deployments/qwen")
		want := filepath.Join(home, "models/deployments/qwen")
		if expanded != want || !isSafeAbsolutePath(expanded) {
			t.Fatalf("expandHomePath = %q, want %q", expanded, want)
		}
	}
}

func TestStaticMetricsClipsOversizedCatalogIdAndPiModel(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	baseDir := filepath.Join(root, "models")
	longCatalog := strings.Repeat("c", 200)
	longPiModel := "localmodels-lib-" + strings.Repeat("p", 260) + "/model"
	writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{"ram":{"total_bytes":17179869184}}`)
	writeTestFile(t, filepath.Join(stateDir, "library", "models", "long.json"), `{
		"id": "m-long:Q4_K_M",
		"catalog_id": "`+longCatalog+`",
		"state": "idle",
		"registration": {"pi_model": "`+longPiModel+`"}
	}`)

	snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.Models) != 1 {
		t.Fatalf("len(Models) = %d, want 1", len(snap.Models))
	}
	if len([]rune(snap.Models[0].CatalogID)) > 160 {
		t.Fatalf("CatalogID rune length = %d, exceeds 160", len([]rune(snap.Models[0].CatalogID)))
	}
	if len([]rune(snap.Models[0].PiModel)) > 240 {
		t.Fatalf("PiModel rune length = %d, exceeds 240", len([]rune(snap.Models[0].PiModel)))
	}
}

func TestParseStrataLogsNonBatchedVerifyDoesNotStealLaterBatchedDone(t *testing.T) {
	engineLog := strings.Join([]string{
		"strata-poly: ready for requests (context 32768)",
		"strata serve: prompt 18 tokens = 0 reused + 18 read in 120 ms (150.0 tok/s), 12 generated in 400 ms (30.0 tok/s)",
		"strata serve: prompt 37 tokens = 0 reused + 37 read in 200 ms (185.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 37 tokens = 36 reused + 1 read in 40 ms (25.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
		"strata serve: prompt 20199 tokens = 0 reused + 20199 read in 4800 ms (4208.1 tok/s), 1 generated in 50 ms (20.0 tok/s)",
	}, "\n")

	t.Run("prompted server.log completion for 20199 is never stolen by earlier gen=64 verify", func(t *testing.T) {
		serverLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"[strata] reading the prompt: 20,199 of 20,199 tokens",
			"[strata] done: 64 tokens in 3.81 s (16.8 tok/s) (cancel=false)",
		}, "\n")
		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 1 {
			t.Fatalf("expected 1 reconciled user row, got %+v", stats)
		}
		row := stats.RecentRows[0]
		if row.PromptTokens == nil || *row.PromptTokens != 20199 || row.GenTokens != 64 || row.GenTokPerSec != 16.8 {
			t.Fatalf("expected prompt=20199 gen=64 16.8 tok/s, got %+v", row)
		}
	})

	t.Run("promptless server.log completions align monotonically without verify stealing later batched turn", func(t *testing.T) {
		serverLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"[strata] done: 12 tokens in 0.40 s (30.0 tok/s) (cancel=false)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (cancel=false)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (cancel=false)",
			"[strata] done: 64 tokens in 3.81 s (16.8 tok/s) (cancel=false)",
		}, "\n")
		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 1 {
			t.Fatalf("expected 1 reconciled user row, got %+v", stats)
		}
		row := stats.RecentRows[0]
		if row.PromptTokens == nil || *row.PromptTokens != 20199 || row.GenTokens != 64 || row.GenTokPerSec != 16.8 {
			t.Fatalf("expected prompt=20199 gen=64 16.8 tok/s (not verify 32.0), got %+v", row)
		}
	})
}

func TestParseStrataLogsPrefillOnlyWarmupDoesNotStealCachedTurnDone(t *testing.T) {
	t.Run("trailing prefill_only warm-up blocks ambiguous Pass 2 mis-binding", func(t *testing.T) {
		engineLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"strata serve: prompt 5000 tokens = 4990 reused + 10 read in 180 ms (55.6 tok/s), 1 generated in 50 ms (20.0 tok/s)",
			"strata serve: prompt 1200 tokens = 0 reused + 1200 read in 900 ms (1333.3 tok/s), 1 generated in 40 ms (25.0 tok/s)",
		}, "\n")
		serverLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"[strata] done: 80 tokens in 3.20 s (25.0 tok/s) (cancel=false)",
		}, "\n")
		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats != nil && len(stats.RecentRows) != 0 {
			t.Fatalf("prefill_only warm-up must not be bound onto earlier cached turn completion, got %+v", stats.RecentRows)
		}
	})

	t.Run("startup prefill probe in verify prefix is excluded so subsequent cached user turn still pairs", func(t *testing.T) {
		engineLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"strata serve: prompt 37 tokens = 0 reused + 37 read in 200 ms (185.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 37 tokens = 36 reused + 1 read in 40 ms (25.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 512 tokens = 0 reused + 512 read in 400 ms (1280.0 tok/s), 1 generated in 30 ms (33.3 tok/s)",
			"strata serve: prompt 5000 tokens = 4990 reused + 10 read in 180 ms (55.6 tok/s), 1 generated in 50 ms (20.0 tok/s)",
		}, "\n")
		serverLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"[strata] reading the prompt: 37 of 37 tokens",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (cancel=false)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (cancel=false)",
			"[strata] done: 80 tokens in 3.20 s (25.0 tok/s) (cancel=false)",
		}, "\n")
		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 1 {
			t.Fatalf("expected 1 cached user row after startup prefill probe, got %+v", stats)
		}
		row := stats.RecentRows[0]
		if row.PromptTokens == nil || *row.PromptTokens != 5000 || row.GenTokens != 80 || row.GenTokPerSec != 25.0 {
			t.Fatalf("expected prompt=5000 gen=80 25.0 tok/s, got %+v", row)
		}
	})
}

func TestVramSystemPoolMigOnlyHybridAndNvidiaUma(t *testing.T) {
	gib := uint64(1024 * 1024 * 1024)

	t.Run("system CPU pool model on discrete GPU host uses host RAM as uma", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
			"ram": {"total_bytes": 68719476736},
			"gpus": [{"index": 0, "uuid": "gpu-d0", "total_bytes": 25769803776}]
		}`)
		writeTestFile(t, filepath.Join(stateDir, "library", "models", "cpu-model.json"), `{
			"id": "qwen-cpu:Q4_K_M",
			"catalog_id": "qwen-cpu",
			"state": "idle",
			"pool": "system",
			"memory_bytes": 8589934592,
			"plan": {
				"launch": {"vram_bytes": 1073741824, "unified_bytes": 8589934592}
			}
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if snap.VramBudget.PoolKind != "gpu" || snap.VramBudget.LimitBytes != 24*gib {
			t.Fatalf("unexpected host VramBudget: %+v", snap.VramBudget)
		}
		m := snap.Models[0]
		if m.VramPoolKind != "uma" || m.VramLimitBytes == nil || *m.VramLimitBytes != 64*gib {
			t.Fatalf("system pool model must use 64GiB host RAM + uma, got limit=%v pool=%q", m.VramLimitBytes, m.VramPoolKind)
		}
		if m.VramBytes == nil || *m.VramBytes != 8*gib {
			t.Fatalf("system pool model must prefer unified_bytes (8GiB), got %v", m.VramBytes)
		}
	})

	t.Run("MIG-only host is not overridden by cuda_pool as discrete gpu", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
			"ram": {"total_bytes": 137438953472},
			"cuda_pool": {"total_bytes": 85899345920, "integrated": false},
			"gpus": [{"index": 0, "uuid": "gpu-mig", "total_bytes": 85899345920, "mig_mode": "enabled"}]
		}`)
		writeTestFile(t, filepath.Join(stateDir, "library", "models", "mig-model.json"), `{
			"id": "llama-8b:Q4_K_M",
			"catalog_id": "llama-8b",
			"state": "idle",
			"pool": "cuda_pool"
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if snap.VramBudget.PoolKind != "uma" || snap.VramBudget.LimitBytes != 128*gib {
			t.Fatalf("MIG-only host must fall back to host RAM uma (not gpu), got %+v", snap.VramBudget)
		}
		if snap.Models[0].VramPoolKind != "uma" || snap.Models[0].VramLimitBytes == nil || *snap.Models[0].VramLimitBytes != 128*gib {
			t.Fatalf("MIG-only cuda_pool model must not report discrete gpu, got limit=%v pool=%q", snap.Models[0].VramLimitBytes, snap.Models[0].VramPoolKind)
		}
	})

	t.Run("hybrid discrete GPU plus integrated cuda_pool keeps discrete budget without inflation", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
			"ram": {"total_bytes": 137438953472},
			"cuda_pool": {"total_bytes": 107374182400, "integrated": true},
			"gpus": [
				{"index": 0, "uuid": "gpu-igpu", "total_bytes": 107374182400, "integrated": true},
				{"index": 1, "uuid": "gpu-d0", "total_bytes": 25769803776}
			]
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if snap.VramBudget.PoolKind != "gpu" || snap.VramBudget.LimitBytes != 24*gib {
			t.Fatalf("hybrid host budget must stay discrete 24GiB gpu, got %+v", snap.VramBudget)
		}
	})

	t.Run("NVIDIA UMA host with integrated cuda_pool and unified model reports cuda_pool bytes as uma", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		writeTestFile(t, filepath.Join(stateDir, "facts", "local.json"), `{
			"ram": {"total_bytes": 137438953472},
			"cuda_pool": {"usable_bytes": 107374182400, "integrated": true},
			"gpus": [
				{"index": 0, "uuid": "gpu-spark", "total_bytes": 107374182400, "integrated": true}
			]
		}`)
		writeTestFile(t, filepath.Join(stateDir, "library", "models", "spark-uma.json"), `{
			"id": "spark-70b:Q4_K_M",
			"catalog_id": "spark-70b",
			"state": "idle",
			"pool": "unified",
			"plan": {
				"launch": {"unified_bytes": 53687091200}
			}
		}`)

		snap, err := ReadStaticMetricsFromDirs(context.Background(), stateDir, baseDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if snap.VramBudget.PoolKind != "uma" || snap.VramBudget.LimitBytes != 100*gib {
			t.Fatalf("NVIDIA UMA host budget must be 100GiB uma, got %+v", snap.VramBudget)
		}
		m := snap.Models[0]
		if m.VramPoolKind != "uma" || m.VramLimitBytes == nil || *m.VramLimitBytes != 100*gib {
			t.Fatalf("NVIDIA UMA unified model must use 100GiB uma, got limit=%v pool=%q", m.VramLimitBytes, m.VramPoolKind)
		}
	})
}

func TestParseStrataLogsMultiRestartRealBootLinesAndNonStartupOneTokenDone(t *testing.T) {
	t.Run("splits multi-restart server.log on real starting-engine and ready lines without cross-boot bleed", func(t *testing.T) {
		engineLog := strings.Join([]string{
			"strata-poly: loaded in 1.2s",
			"strata-poly: ready for requests (context 32768)",
			"strata serve: prompt 37 tokens = 0 reused + 37 read in 200 ms (185.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 37 tokens = 36 reused + 1 read in 40 ms (25.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 4000 tokens = 3800 reused + 200 read in 250 ms (800.0 tok/s), 1 generated in 30 ms (33.3 tok/s)",
			"strata-poly: loaded in 1.1s",
			"strata-poly: ready for requests (context 32768)",
			"strata serve: prompt 37 tokens = 0 reused + 37 read in 190 ms (194.7 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 37 tokens = 36 reused + 1 read in 35 ms (28.6 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 20199 tokens = 19000 reused + 1199 read in 1100 ms (1090.0 tok/s), 1 generated in 40 ms (25.0 tok/s)",
			"strata serve: prompt 9000 tokens = 8900 reused + 100 read in 120 ms (833.3 tok/s), 1 generated in 35 ms (28.6 tok/s)",
		}, "\n")
		// Real Strata server.log has consecutive `[strata] starting the engine:` and
		// `ready: http://...` lines per boot, plus unprogress-prefixed `reading the prompt:`.
		serverLog := strings.Join([]string{
			"[strata] starting the engine: /opt/strata/strata-poly --batch",
			"ready: http://127.0.0.1:41234/v1 (model=qwen35)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] done: 70 tokens in 3.50 s (20.0 tok/s) (stop, cancel=False)",
			"[strata] starting the engine: /opt/strata/strata-poly --batch",
			"ready: http://127.0.0.1:41235/v1 (model=qwen35)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] reading the prompt: 20,199 tokens, 1 s so far",
			"[strata] done: 88 tokens in 4.00 s (22.0 tok/s) (stop, cancel=False)",
			"[strata] done: 55 tokens in 2.20 s (25.0 tok/s) (stop, cancel=False)",
		}, "\n")

		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 3 {
			t.Fatalf("expected 3 real turns across 2 boots, got %+v", stats)
		}
		if stats.RecentRows[0].GenTokens != 70 || stats.RecentRows[0].GenTokPerSec != 20.0 {
			t.Fatalf("boot 1 turn mismatch: %+v", stats.RecentRows[0])
		}
		if stats.RecentRows[1].PromptTokens == nil || *stats.RecentRows[1].PromptTokens != 20199 || stats.RecentRows[1].GenTokens != 88 || stats.RecentRows[1].GenTokPerSec != 22.0 {
			t.Fatalf("boot 2 prompted turn (no 'X of' prefix) mismatch: %+v", stats.RecentRows[1])
		}
		if stats.RecentRows[2].PromptTokens == nil || *stats.RecentRows[2].PromptTokens != 9000 || stats.RecentRows[2].GenTokens != 55 || stats.RecentRows[2].GenTokPerSec != 25.0 {
			t.Fatalf("boot 2 promptless turn mismatch: %+v", stats.RecentRows[2])
		}
	})

	t.Run("retains done: 1 tokens during reconciliation so non-startup max_tokens=1 never drops sibling batched turns", func(t *testing.T) {
		engineLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"strata serve: prompt 4000 tokens = 3950 reused + 50 read in 120 ms (416.7 tok/s), 1 generated in 30 ms (33.3 tok/s)",
			"strata serve: prompt 6000 tokens = 0 reused + 6000 read in 1500 ms (4000.0 tok/s), 1 generated in 10 ms (100.0 tok/s)",
			"strata serve: prompt 7000 tokens = 6950 reused + 50 read in 110 ms (454.5 tok/s), 1 generated in 30 ms (33.3 tok/s)",
		}, "\n")
		serverLog := strings.Join([]string{
			"[strata] starting the engine: /opt/strata/strata-poly --batch",
			"ready: http://127.0.0.1:41234/v1",
			"[strata] done: 80 tokens in 3.20 s (25.0 tok/s) (stop, cancel=False)",
			"[strata] done: 1 tokens in 0.00 s (no speed) (length, cancel=False)",
			"[strata] done: 95 tokens in 3.80 s (25.0 tok/s) (stop, cancel=False)",
		}, "\n")

		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 2 {
			t.Fatalf("expected 2 real batched user turns (1-token probe consumed & filtered), got %+v", stats)
		}
		if stats.RecentRows[0].PromptTokens == nil || *stats.RecentRows[0].PromptTokens != 4000 || stats.RecentRows[0].GenTokens != 80 {
			t.Fatalf("first user turn mismatch: %+v", stats.RecentRows[0])
		}
		if stats.RecentRows[1].PromptTokens == nil || *stats.RecentRows[1].PromptTokens != 7000 || stats.RecentRows[1].GenTokens != 95 {
			t.Fatalf("second user turn mismatch: %+v", stats.RecentRows[1])
		}
	})
}

func TestParseStrataLogsStartupPrefillProbeStage3Pairing(t *testing.T) {
	t.Run("promptless startup probe done 1 token with cached turns and trailing prefill_only warm-up blocks ambiguous bracket", func(t *testing.T) {
		engineLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"strata serve: prompt 37 tokens = 0 reused + 37 read in 200 ms (185.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 37 tokens = 36 reused + 1 read in 40 ms (25.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 512 tokens = 0 reused + 512 read in 400 ms (1280.0 tok/s), 1 generated in 10 ms (100.0 tok/s)",
			"strata serve: prompt 5000 tokens = 4950 reused + 50 read in 180 ms (277.8 tok/s), 1 generated in 30 ms (33.3 tok/s)",
			"strata serve: prompt 6000 tokens = 5950 reused + 50 read in 190 ms (263.2 tok/s), 1 generated in 30 ms (33.3 tok/s)",
			"strata serve: prompt 1200 tokens = 0 reused + 1200 read in 800 ms (1500.0 tok/s), 1 generated in 10 ms (100.0 tok/s)",
			"strata serve: prompt 20199 tokens = 0 reused + 20199 read in 3500 ms (5771.1 tok/s), 1 generated in 30 ms (33.3 tok/s)",
		}, "\n")
		serverLog := strings.Join([]string{
			"[strata] starting the engine: /opt/strata/strata-poly --batch",
			"ready: http://127.0.0.1:41234/v1",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] done: 1 token in 0.00 s (no speed) (length, cancel=False)",
			"[strata] done: 80 tokens in 3.20 s (25.0 tok/s) (stop, cancel=False)",
			"[strata] done: 95 tokens in 4.75 s (20.0 tok/s) (stop, cancel=False)",
			"[strata] reading the prompt: 20,199 of 20,199 tokens, 2 s so far",
			"[strata] done: 64 tokens in 4.00 s (16.0 tok/s) (stop, cancel=False)",
		}, "\n")

		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 1 {
			t.Fatalf("ambiguous bracket with trailing prefill_only warm-up must not shift cached turns or promote warm-up (want only anchored 20199 turn), got %+v", stats)
		}
		row := stats.RecentRows[0]
		if row.PromptTokens == nil || *row.PromptTokens != 20199 || row.GenTokens != 64 || row.GenTokPerSec != 16.0 {
			t.Fatalf("anchored user turn mismatch: %+v", row)
		}
	})

	t.Run("promptless startup probe done 1 token with normal cached user turns reconciles accurately", func(t *testing.T) {
		engineLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"strata serve: prompt 37 tokens = 0 reused + 37 read in 200 ms (185.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 37 tokens = 36 reused + 1 read in 40 ms (25.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 512 tokens = 0 reused + 512 read in 400 ms (1280.0 tok/s), 1 generated in 10 ms (100.0 tok/s)",
			"strata serve: prompt 5000 tokens = 4950 reused + 50 read in 180 ms (277.8 tok/s), 1 generated in 30 ms (33.3 tok/s)",
			"strata serve: prompt 6000 tokens = 5950 reused + 50 read in 190 ms (263.2 tok/s), 1 generated in 30 ms (33.3 tok/s)",
		}, "\n")
		serverLog := strings.Join([]string{
			"[strata] starting the engine: /opt/strata/strata-poly --batch",
			"ready: http://127.0.0.1:41234/v1",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] done: 1 token in 0.00 s (no speed) (length, cancel=False)",
			"[strata] done: 80 tokens in 3.20 s (25.0 tok/s) (stop, cancel=False)",
			"[strata] done: 95 tokens in 4.75 s (20.0 tok/s) (stop, cancel=False)",
		}, "\n")

		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 2 {
			t.Fatalf("expected 2 reconciled cached user turns, got %+v", stats)
		}
		if stats.RecentRows[0].PromptTokens == nil || *stats.RecentRows[0].PromptTokens != 5000 || stats.RecentRows[0].GenTokens != 80 || stats.RecentRows[0].GenTokPerSec != 25.0 {
			t.Fatalf("first cached user turn mismatch: %+v", stats.RecentRows[0])
		}
		if stats.RecentRows[1].PromptTokens == nil || *stats.RecentRows[1].PromptTokens != 6000 || stats.RecentRows[1].GenTokens != 95 || stats.RecentRows[1].GenTokPerSec != 20.0 {
			t.Fatalf("second cached user turn mismatch: %+v", stats.RecentRows[1])
		}
	})

	t.Run("startup probe without server done entry does not consume first cached user turn", func(t *testing.T) {
		engineLog := strings.Join([]string{
			"strata-poly: ready for requests (context 32768)",
			"strata serve: prompt 37 tokens = 0 reused + 37 read in 200 ms (185.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 37 tokens = 36 reused + 1 read in 40 ms (25.0 tok/s), 64 generated in 2000 ms (32.0 tok/s)",
			"strata serve: prompt 512 tokens = 0 reused + 512 read in 400 ms (1280.0 tok/s), 1 generated in 10 ms (100.0 tok/s)",
			"strata serve: prompt 5000 tokens = 4950 reused + 50 read in 180 ms (277.8 tok/s), 1 generated in 30 ms (33.3 tok/s)",
			"strata serve: prompt 6000 tokens = 5950 reused + 50 read in 190 ms (263.2 tok/s), 1 generated in 30 ms (33.3 tok/s)",
		}, "\n")
		serverLog := strings.Join([]string{
			"[strata] starting the engine: /opt/strata/strata-poly --batch",
			"ready: http://127.0.0.1:41234/v1",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] done: 64 tokens in 2.00 s (32.0 tok/s) (length, cancel=False)",
			"[strata] done: 80 tokens in 3.20 s (25.0 tok/s) (stop, cancel=False)",
			"[strata] done: 95 tokens in 4.75 s (20.0 tok/s) (stop, cancel=False)",
		}, "\n")

		stats := ParseStrataLogs(engineLog, serverLog, 50, nil, nil)
		if stats == nil || len(stats.RecentRows) != 2 {
			t.Fatalf("expected 2 cached user turns when startup probe has no done entry, got %+v", stats)
		}
		if stats.RecentRows[0].PromptTokens == nil || *stats.RecentRows[0].PromptTokens != 5000 || stats.RecentRows[0].GenTokens != 80 || stats.RecentRows[0].GenTokPerSec != 25.0 {
			t.Fatalf("first cached user turn mismatch: %+v", stats.RecentRows[0])
		}
		if stats.RecentRows[1].PromptTokens == nil || *stats.RecentRows[1].PromptTokens != 6000 || stats.RecentRows[1].GenTokens != 95 || stats.RecentRows[1].GenTokPerSec != 20.0 {
			t.Fatalf("second cached user turn mismatch: %+v", stats.RecentRows[1])
		}
	})
}

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}
