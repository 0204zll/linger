package localmodels

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestDownloadSourcePreferenceSurvivesRedetectAndRejectsSymlinks(t *testing.T) {
	root := t.TempDir()
	state := filepath.Join(root, "runtime", "localmodels", "state")
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	regionPath := InstallerRegionFile(state)
	legacyPath := LegacyRuntimeRegionFile(state)
	localmodelsRegionPath := filepath.Join(state, "region.json")
	localmodelsSentinel := `{"schema":"simplex.region/v1","region":"global","resolved_at":"2026-01-01T00:00:00Z","method":"probe","network_fingerprint":"direct"}`
	if err := os.WriteFile(localmodelsRegionPath, []byte(localmodelsSentinel), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := SetDownloadSourcePreference(nil, regionPath, legacyPath, "cn")
	if err != nil {
		t.Fatal(err)
	}
	if got.Preference != "cn" || got.Method != "user" || got.EnvForced || got.EffectiveRegion != "cn" {
		t.Fatalf("set state = %+v", got)
	}
	raw, err := os.ReadFile(regionPath)
	if err != nil {
		t.Fatal(err)
	}
	var saved map[string]any
	if err := json.Unmarshal(raw, &saved); err != nil || saved["schema"] != installerRegionSchema || saved["method"] != "user" || saved["region"] != "cn" {
		t.Fatalf("region file = %s (%v)", raw, err)
	}
	again, err := RedetectDownloadSource(nil, regionPath, legacyPath)
	if err != nil || again.Method != "user" {
		t.Fatalf("redetect user = %+v %v", again, err)
	}
	cleared, err := SetDownloadSourcePreference(nil, regionPath, legacyPath, "auto")
	if err != nil || cleared.Preference != "auto" || cleared.EffectiveRegion != "" {
		t.Fatalf("auto = %+v %v", cleared, err)
	}
	if _, err := os.Stat(regionPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("auto left region.json: %v", err)
	}
	// $LOCALMODELS_STATE/region.json is exclusively owned by localmodels and never mutated.
	gotLocalmodels, err := os.ReadFile(localmodelsRegionPath)
	if err != nil || string(gotLocalmodels) != localmodelsSentinel {
		t.Fatalf("localmodels private region.json mutated: %q err=%v", string(gotLocalmodels), err)
	}

	outside := filepath.Join(root, "outside.json")
	if err := os.WriteFile(outside, []byte(`{"schema":"simplex.region/v1","region":"global","resolved_at":"2026-01-01T00:00:00Z","method":"user"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, regionPath); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if got := ReadDownloadSourceState(nil, regionPath, legacyPath, time.Now().UTC()); got.EffectiveRegion != "" || got.Preference != "auto" {
		t.Fatalf("symlink state = %+v", got)
	}
	if _, err := SetDownloadSourcePreference(map[string]string{"SIMPLEX_REGION": "global"}, regionPath, legacyPath, "cn"); !errors.Is(err, ErrDownloadSourceEnvForced) {
		t.Fatalf("env forced err = %v", err)
	}
}

func TestReadDownloadSourceStateUsesTheValidatedProbeRegion(t *testing.T) {
	root := t.TempDir()
	regionPath := filepath.Join(root, "region.json")
	resolved := time.Now().UTC().Format(time.RFC3339Nano)
	raw := `{"schema":"simplex.region/v1","region":"cn","resolved_at":"` + resolved + `","method":"probe"}`
	if err := os.WriteFile(regionPath, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	got := ReadDownloadSourceState(nil, regionPath, "", time.Now().UTC())
	if got.Preference != "auto" || got.EffectiveRegion != "cn" || got.Method != "probe" {
		t.Fatalf("probe state = %+v", got)
	}
}

func TestSetDownloadSourcePreferenceRewritesALooseRegionFile(t *testing.T) {
	root := t.TempDir()
	state := filepath.Join(root, "runtime", "localmodels", "state")
	if err := os.MkdirAll(state, 0o755); err != nil {
		t.Fatal(err)
	}
	regionPath := InstallerRegionFile(state)
	if err := os.MkdirAll(filepath.Dir(regionPath), 0o755); err != nil {
		t.Fatal(err)
	}
	raw := []byte("{\"schema\":\"simplex.region/v1\",\"region\":\"global\",\"resolved_at\":\"2026-01-01T00:00:00Z\",\"method\":\"probe\"}\n")
	if err := os.WriteFile(regionPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := SetDownloadSourcePreference(nil, regionPath, LegacyRuntimeRegionFile(state), "cn")
	if err != nil {
		t.Fatal(err)
	}
	if got.Preference != "cn" || got.Method != "user" || got.EffectiveRegion != "cn" {
		t.Fatalf("rewritten state = %+v", got)
	}
	info, err := os.Stat(regionPath)
	if err != nil {
		t.Fatal(err)
	}
	// Windows reports a synthetic mode; the DACL check lives in privatefs.
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		t.Fatalf("permissions = %o", info.Mode().Perm())
	}
}

func TestReadDownloadSourceStateLegacyConvergenceAndProxyReuse(t *testing.T) {
	now := time.Now().UTC()
	resolved := now.Format(time.RFC3339Nano)
	proxyEnv := map[string]string{"HTTPS_PROXY": "http://user:pass@127.0.0.1:7890"}

	writeJSON := func(t *testing.T, path string, payload map[string]any) {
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

	t.Run("legacy method:user outranks fresh installer probe and auto clears both files", func(t *testing.T) {
		root := t.TempDir()
		state := filepath.Join(root, "runtime", "localmodels", "state")
		installerPath := InstallerRegionFile(state)
		legacyPath := LegacyRuntimeRegionFile(state)
		localmodelsPath := filepath.Join(state, "region.json")

		writeJSON(t, installerPath, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "global",
			"resolved_at": resolved,
			"method":      "probe",
		})
		writeJSON(t, legacyPath, map[string]any{
			"schema":      legacyRegionSchema,
			"region":      "cn",
			"resolved_at": now.Add(-72 * time.Hour).Format(time.RFC3339Nano),
			"method":      "user",
		})
		writeJSON(t, localmodelsPath, map[string]any{
			"schema":      legacyRegionSchema,
			"region":      "global",
			"resolved_at": resolved,
			"method":      "probe",
		})

		got := ReadDownloadSourceState(nil, installerPath, legacyPath, now)
		if got.Preference != "cn" || got.EffectiveRegion != "cn" || got.Method != "user" {
			t.Fatalf("legacy user state = %+v, want cn/user", got)
		}

		cleared, err := SetDownloadSourcePreference(nil, installerPath, legacyPath, "auto")
		if err != nil || cleared.Preference != "auto" || cleared.EffectiveRegion != "" {
			t.Fatalf("cleared state = %+v err=%v", cleared, err)
		}
		if _, err := os.Stat(installerPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected installer region.json removed: %v", err)
		}
		if _, err := os.Stat(legacyPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected legacy runtime/region.json removed: %v", err)
		}
		if _, err := os.Stat(localmodelsPath); err != nil {
			t.Fatalf("expected localmodels private region.json untouched: %v", err)
		}
	})

	t.Run("legacy non-user records are ignored", func(t *testing.T) {
		root := t.TempDir()
		state := filepath.Join(root, "runtime", "localmodels", "state")
		installerPath := InstallerRegionFile(state)
		legacyPath := LegacyRuntimeRegionFile(state)
		writeJSON(t, legacyPath, map[string]any{
			"schema":      legacyRegionSchema,
			"region":      "cn",
			"resolved_at": resolved,
			"method":      "probe",
		})
		got := ReadDownloadSourceState(nil, installerPath, legacyPath, now)
		if got.Preference != "auto" || got.EffectiveRegion != "" || got.Method != "" {
			t.Fatalf("legacy probe state = %+v, want empty auto", got)
		}
	})

	t.Run("installer probe/fallback cache is reused across daemon proxy env and schema skew", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "region.json")
		writeJSON(t, path, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "cn",
			"resolved_at": resolved,
			"method":      "probe",
		})
		if got := ReadDownloadSourceState(nil, path, "", now); got.EffectiveRegion != "cn" || got.Method != "probe" {
			t.Fatalf("direct probe state = %+v, want cn/probe", got)
		}
		// Desktop injects system/login-shell HTTPS_PROXY into the daemon while the
		// installer writes installer/region.json without HTTPS_PROXY; the daemon
		// must still reuse the fresh cn probe.
		if got := ReadDownloadSourceState(proxyEnv, path, "", now); got.EffectiveRegion != "cn" || got.Method != "probe" {
			t.Fatalf("daemon proxied probe state = %+v, want cn/probe", got)
		}

		// Older simplex.region/v1 schema stays readable.
		writeJSON(t, path, map[string]any{
			"schema":      legacyRegionSchema,
			"region":      "cn",
			"resolved_at": resolved,
			"method":      "probe",
		})
		if got := ReadDownloadSourceState(proxyEnv, path, "", now); got.EffectiveRegion != "cn" || got.Method != "probe" {
			t.Fatalf("legacy schema probe state = %+v, want cn/probe", got)
		}

		// Extra unknown future fields are tolerated on read.
		writeJSON(t, path, map[string]any{
			"schema":         installerRegionSchema,
			"region":         "global",
			"resolved_at":    resolved,
			"method":         "fallback",
			"future_v2_meta": map[string]any{"nested": true},
		})
		if got := ReadDownloadSourceState(proxyEnv, path, "", now); got.EffectiveRegion != "global" || got.Method != "fallback" {
			t.Fatalf("future-field fallback state = %+v, want global/fallback", got)
		}
		if got := ReadDownloadSourceState(nil, path, "", now); got.EffectiveRegion != "global" || got.Method != "fallback" {
			t.Fatalf("direct fallback state = %+v, want global/fallback", got)
		}

		// User preference and env override remain authoritative under proxy env.
		writeJSON(t, path, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "cn",
			"resolved_at": now.Add(-48 * time.Hour).Format(time.RFC3339Nano),
			"method":      "user",
		})
		if got := ReadDownloadSourceState(proxyEnv, path, "", now); got.EffectiveRegion != "cn" || got.Preference != "cn" || got.Method != "user" {
			t.Fatalf("user under proxy = %+v, want cn/user", got)
		}
		envForced := map[string]string{"SIMPLEX_REGION": "global", "HTTPS_PROXY": "http://127.0.0.1:7890"}
		if got := ReadDownloadSourceState(envForced, path, "", now); got.EffectiveRegion != "global" || !got.EnvForced || got.Method != "env" {
			t.Fatalf("env forced under proxy = %+v, want global/env", got)
		}
	})

	t.Run("set cn/global removes legacy runtime/region.json and redetect leaves localmodels region.json untouched", func(t *testing.T) {
		root := t.TempDir()
		state := filepath.Join(root, "runtime", "localmodels", "state")
		installerPath := InstallerRegionFile(state)
		legacyPath := LegacyRuntimeRegionFile(state)
		localmodelsPath := filepath.Join(state, "region.json")

		writeJSON(t, legacyPath, map[string]any{
			"schema":      legacyRegionSchema,
			"region":      "global",
			"resolved_at": resolved,
			"method":      "user",
		})
		writeJSON(t, localmodelsPath, map[string]any{
			"schema":      legacyRegionSchema,
			"region":      "cn",
			"resolved_at": resolved,
			"method":      "probe",
		})
		if _, err := SetDownloadSourcePreference(nil, installerPath, legacyPath, "cn"); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(legacyPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected legacy runtime/region.json removed on set: %v", err)
		}
		if _, err := SetDownloadSourcePreference(nil, installerPath, legacyPath, "auto"); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, installerPath, map[string]any{
			"schema":      installerRegionSchema,
			"region":      "cn",
			"resolved_at": resolved,
			"method":      "probe",
		})
		if _, err := RedetectDownloadSource(nil, installerPath, legacyPath); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(installerPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected installer probe removed on redetect: %v", err)
		}
		if _, err := os.Stat(localmodelsPath); err != nil {
			t.Fatalf("expected localmodels private region.json untouched on redetect: %v", err)
		}
	})
}
