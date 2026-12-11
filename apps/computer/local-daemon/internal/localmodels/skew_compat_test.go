package localmodels

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestLocalmodelsSkewCompatibility encodes the 2x2 version-skew contract gate
// across every read-only disk fast path and CLI status decoder at the
// linger <-> localmodels boundary:
//   - minimal older payloads omitting optional fields still decode cleanly;
//   - newer payloads adding unknown fields or extensible enums degrade safely;
//   - unknown future schema versions degrade cleanly so callers fall back.
func TestLocalmodelsSkewCompatibility(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)

	writeFile := func(t *testing.T, path string, payload any) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("runtime-index.json", func(t *testing.T) {
		cases := []struct {
			name      string
			payload   map[string]any
			wantOK    bool
			wantCount int
		}{
			{
				name: "old minimal payload without sidecars or optional model fields",
				payload: map[string]any{
					"schema": runtimeIndexSchemaV1,
					"models": []map[string]any{
						{
							"id":       "qwen3-4b:Q4_K_M",
							"state":    "loaded",
							"base_url": "http://127.0.0.1:18080/v1",
						},
					},
				},
				wantOK:    true,
				wantCount: 1,
			},
			{
				name: "new payload with unknown extra top-level, model, and sidecar fields",
				payload: map[string]any{
					"schema":         runtimeIndexSchemaV1,
					"future_version": 2,
					"region_hint":    map[string]any{"region": "cn", "method": "probe"},
					"models": []map[string]any{
						{
							"id":             "qwen3-4b:Q4_K_M",
							"state":          "loaded",
							"base_url":       "http://127.0.0.1:18080/v1",
							"health_url":     "http://127.0.0.1:18080/health",
							"future_metrics": map[string]any{"kv_hit_rate": 0.92},
						},
					},
					"sidecars": map[string]any{
						"speech": map[string]any{
							"state":          "running",
							"base_url":       "http://127.0.0.1:18081",
							"future_feature": true,
						},
						"future_sidecar": map[string]any{"state": "running"},
					},
				},
				wantOK:    true,
				wantCount: 1,
			},
			{
				name: "unknown future schema falls back cleanly",
				payload: map[string]any{
					"schema": "localmodels.runtime-index/v2",
					"models": []map[string]any{},
				},
				wantOK: false,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				stateDir := t.TempDir()
				writeFile(t, filepath.Join(stateDir, runtimeIndexFilename), tc.payload)
				idx, ok := readRuntimeIndex(stateDir)
				if ok != tc.wantOK {
					t.Fatalf("readRuntimeIndex ok = %v, want %v", ok, tc.wantOK)
				}
				if ok && len(idx.models) != tc.wantCount {
					t.Fatalf("models = %d, want %d", len(idx.models), tc.wantCount)
				}
			})
		}
	})

	t.Run("library/models/*.json", func(t *testing.T) {
		stateDir := t.TempDir()
		writeFile(t, filepath.Join(stateDir, "library", "models", "old-minimal.json"), map[string]any{
			"id":    "qwen3-4b:Q4_K_M",
			"state": "idle",
		})
		writeFile(t, filepath.Join(stateDir, "library", "models", "new-extra.json"), map[string]any{
			"id":                 "gemma3-4b:Q4_K_M",
			"state":              "loaded",
			"future_mirror_info": map[string]any{"source": "modelscope"},
			"endpoint": map[string]any{
				"base_url":      "http://127.0.0.1:18082/v1",
				"future_scheme": "h2c",
			},
		})
		res := scanLibraryModelFiles(stateDir)
		if !res.dirExists || len(res.records) != 2 {
			t.Fatalf("scanLibraryModelFiles = %+v, want 2 records", res)
		}
	})

	t.Run("jobs/*.json library and sidecar skew", func(t *testing.T) {
		selfPID := os.Getpid()
		selfIdent := currentTestProcessIdentity(t)

		// Old minimal library job (missing source) -> active with empty Source.
		stateDir := t.TempDir()
		writeDiskJobFiles(t, stateDir, "library", "qwen3-4b:Q4_K_M", map[string]any{
			"schema":           libraryJobSchema,
			"kind":             "download",
			"model":            "qwen3-4b:Q4_K_M",
			"phase":            "download",
			"done":             100,
			"total":            1000,
			"bytes_per_second": 50,
			"pid":              selfPID,
		}, selfPID, selfIdent)
		job, st := readDiskLibraryJob(stateDir, "qwen3-4b:Q4_K_M")
		if st != diskJobActive || job.Source != "" {
			t.Fatalf("old minimal library job = state=%v job=%+v", st, job)
		}

		// New library job with source + unknown extra fields -> active with source parsed.
		writeDiskJobFiles(t, stateDir, "library", "qwen3-4b:Q4_K_M", map[string]any{
			"schema":           libraryJobSchema,
			"kind":             "download",
			"model":            "qwen3-4b:Q4_K_M",
			"phase":            "download",
			"done":             250,
			"total":            1000,
			"bytes_per_second": 75,
			"source":           "modelscope",
			"mirror_region":    "cn",
			"future_nested":    map[string]any{"probe_ms": 42},
			"pid":              selfPID,
		}, selfPID, selfIdent)
		job, st = readDiskLibraryJob(stateDir, "qwen3-4b:Q4_K_M")
		if st != diskJobActive || job.Source != "modelscope" {
			t.Fatalf("new extra library job = state=%v job=%+v", st, job)
		}

		// Unknown future library job schema -> diskJobUnavailable (triggers Python Refresh).
		writeDiskJobFiles(t, stateDir, "library", "qwen3-4b:Q4_K_M", map[string]any{
			"schema": "localmodels.library-job/v2",
			"kind":   "download",
			"model":  "qwen3-4b:Q4_K_M",
			"pid":    selfPID,
		}, selfPID, selfIdent)
		if _, st := readDiskLibraryJob(stateDir, "qwen3-4b:Q4_K_M"); st != diskJobUnavailable {
			t.Fatalf("future library job schema state = %v, want diskJobUnavailable", st)
		}

		// Old minimal sidecar job (missing source & connections) -> active.
		writeDiskJobFiles(t, stateDir, sidecarKindSpeech, "sensevoice-small", map[string]any{
			"schema":      speechJobSchema,
			"model":       "sensevoice-small",
			"done_bytes":  50,
			"total_bytes": 500,
			"pid":         selfPID,
		}, selfPID, selfIdent)
		sJob, sSt := readDiskSidecarJob(stateDir, sidecarKindSpeech, "sensevoice-small")
		if sSt != diskJobActive || sJob.Source != "" || sJob.Connections != nil {
			t.Fatalf("old minimal sidecar job = state=%v job=%+v", sSt, sJob)
		}

		// New sidecar job with unknown extra fields -> active.
		writeDiskJobFiles(t, stateDir, sidecarKindTts, "kokoro-v1", map[string]any{
			"schema":         ttsJobSchema,
			"kind":           "download",
			"model":          "kokoro-v1",
			"step":           "download",
			"done_bytes":     120,
			"total_bytes":    500,
			"source":         "huggingface",
			"future_counter": 99,
			"pid":            selfPID,
		}, selfPID, selfIdent)
		tJob, tSt := readDiskSidecarJob(stateDir, sidecarKindTts, "kokoro-v1")
		if tSt != diskJobActive || tJob.Source != "huggingface" {
			t.Fatalf("new extra sidecar job = state=%v job=%+v", tSt, tJob)
		}

		// Unknown future sidecar job schema -> diskJobUnavailable.
		writeDiskJobFiles(t, stateDir, sidecarKindTts, "kokoro-v1", map[string]any{
			"schema": "localmodels.tts-job/v2",
			"model":  "kokoro-v1",
			"pid":    selfPID,
		}, selfPID, selfIdent)
		if _, st := readDiskSidecarJob(stateDir, sidecarKindTts, "kokoro-v1"); st != diskJobUnavailable {
			t.Fatalf("future sidecar job schema state = %v, want diskJobUnavailable", st)
		}
	})

	t.Run("sidecar runtime.json skew", func(t *testing.T) {
		// Minimal old runtime.json (omits key_file and running).
		oldState := t.TempDir()
		writeFile(t, filepath.Join(oldState, sidecarKindSpeech, "runtime.json"), map[string]any{
			"state":    "running",
			"base_url": "http://127.0.0.1:18100",
		})
		ep, err := discoverSidecarEndpoint(oldState, sidecarKindSpeech)
		if err != nil || ep.BaseURL != "http://127.0.0.1:18100" {
			t.Fatalf("old minimal sidecar runtime.json = %+v err=%v", ep, err)
		}

		// Newer runtime.json with extra unknown fields.
		newState := t.TempDir()
		writeFile(t, filepath.Join(newState, sidecarKindTts, "runtime.json"), map[string]any{
			"running":        true,
			"state":          "running",
			"base_url":       "http://127.0.0.1:18101",
			"future_backend": "metal-v2",
			"future_metrics": map[string]any{"latency_ms": 12},
		})
		ep, err = discoverSidecarEndpoint(newState, sidecarKindTts)
		if err != nil || ep.BaseURL != "http://127.0.0.1:18101" {
			t.Fatalf("new extra sidecar runtime.json = %+v err=%v", ep, err)
		}
	})

	t.Run("CLI status payloads (library, speech, tts)", func(t *testing.T) {
		// Library status: old minimal + new extra fields & unknown extensible enums.
		libCases := []struct {
			name string
			doc  map[string]any
		}{
			{
				name: "old minimal library-status/v1",
				doc: map[string]any{
					"schema": statusSchema,
					"host":   map[string]any{"platform": "darwin", "arch": "arm64"},
					"pools":  []map[string]any{{"id": "system", "total_bytes": 16 << 30, "used_bytes": 4 << 30}},
					"models": []map[string]any{{
						"id":     "qwen3-4b:Q4_K_M",
						"name":   "Qwen3 4B",
						"family": "qwen",
						"fit":    "system",
						"state":  "idle",
						"pool":   "system",
					}},
				},
			},
			{
				name: "new library-status/v1 with extra fields and unknown extensible enums",
				doc: map[string]any{
					"schema":       statusSchema,
					"tool_version": "0.2.0",
					"observed_at":  now.Format(time.RFC3339Nano),
					"future_meta":  map[string]any{"region_cache": "private"},
					"host": map[string]any{
						"platform":       "linux",
						"arch":           "amd64",
						"future_hw_flag": true,
					},
					"pools": []map[string]any{{
						"id":          "system",
						"total_bytes": 32 << 30,
						"used_bytes":  8 << 30,
						"future_tier": "ddr5",
					}},
					"models": []map[string]any{{
						"id":           "future-model-7b:Q4",
						"name":         "Future Model 7B",
						"family":       "brand_new_family",
						"architecture": "hybrid_future",
						"capabilities": []string{"coding", "brand_new_cap"},
						"fit":          "system",
						"state":        "warming_v2",
						"compat_state": "loading",
						"pool":         "system",
						"future_field": map[string]any{"score": 99},
					}},
				},
			},
		}
		for _, tc := range libCases {
			t.Run(tc.name, func(t *testing.T) {
				raw, err := json.Marshal(tc.doc)
				if err != nil {
					t.Fatal(err)
				}
				snap, err := mapStatus(raw, now)
				if err != nil || !snap.Available || len(snap.Models) != 1 {
					t.Fatalf("mapStatus(%s) = %+v err=%v", tc.name, snap, err)
				}
			})
		}

		// Speech status: old minimal + new extra fields.
		for _, tc := range []struct {
			name string
			doc  map[string]any
		}{
			{
				name: "old minimal speech-status/v1",
				doc: map[string]any{
					"schema": speechStatusSchema,
					"models": []map[string]any{{"id": "sensevoice-small", "engine": "sherpa-onnx", "state": "idle"}},
				},
			},
			{
				name: "new extra speech-status/v1",
				doc: map[string]any{
					"schema":      speechStatusSchema,
					"future_flag": true,
					"models": []map[string]any{{
						"id":           "next-asr",
						"engine":       "next-asr-engine",
						"state":        "prewarming_v2",
						"compat_state": "loading",
						"future_prop":  "ignored",
					}},
				},
			},
		} {
			raw, err := json.Marshal(tc.doc)
			if err != nil {
				t.Fatal(err)
			}
			snap, _, _, err := mapSpeechStatus(string(raw), now)
			if err != nil || !snap.Available || len(snap.Models) != 1 {
				t.Fatalf("mapSpeechStatus(%s) = %+v err=%v", tc.name, snap, err)
			}
		}

		// TTS status: old minimal + new extra fields.
		for _, tc := range []struct {
			name string
			doc  map[string]any
		}{
			{
				name: "old minimal tts-status/v1",
				doc: map[string]any{
					"schema": ttsStatusSchema,
					"models": []map[string]any{{"id": "kokoro-v1", "engine": "kokoro", "state": "idle"}},
				},
			},
			{
				name: "new extra tts-status/v1",
				doc: map[string]any{
					"schema":       ttsStatusSchema,
					"future_field": "ignored",
					"models": []map[string]any{{
						"id":          "kokoro-v2",
						"engine":      "kokoro",
						"state":       "idle",
						"future_meta": map[string]any{"sample_rate": 48000},
					}},
				},
			},
		} {
			raw, err := json.Marshal(tc.doc)
			if err != nil {
				t.Fatal(err)
			}
			snap, _, _, err := mapTtsStatus(string(raw), now)
			if err != nil || !snap.Available || len(snap.Models) != 1 {
				t.Fatalf("mapTtsStatus(%s) = %+v err=%v", tc.name, snap, err)
			}
		}
	})

	t.Run("tool.json skew", func(t *testing.T) {
		// Minimal old tool.json (omits capabilities and compatibility).
		oldDir := t.TempDir()
		oldManifest := filepath.Join(oldDir, "tool.json")
		writeFile(t, oldManifest, map[string]any{
			"version": "0.1.0.dev113",
		})
		doc, ok := readToolManifest(oldManifest)
		if !ok || doc.Version != "0.1.0.dev113" {
			t.Fatalf("old minimal tool.json = %+v ok=%v", doc, ok)
		}

		// New tool.json with map capabilities + unknown extra fields.
		newDir := t.TempDir()
		newManifest := filepath.Join(newDir, "tool.json")
		writeFile(t, newManifest, map[string]any{
			"version":       "0.2.0",
			"future_schema": 2,
			"capabilities": map[string]any{
				"library":      "2.1",
				"speech":       "1.1",
				"future_addon": "3.0",
			},
			"compatibility": map[string]any{
				"cliContract": "3.2",
				"futureNote":  "ignored",
			},
		})
		tool := &Tool{ModuleDirectory: filepath.Join(newDir, "modules")}
		if supported, known := tool.HasCapabilityFromDisk("speech"); !known || !supported {
			t.Fatalf("new tool.json HasCapabilityFromDisk(speech) = (%v, %v), want (true, true)", supported, known)
		}
	})
}
