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
	regionPath := RegionFile(state)
	got, err := SetDownloadSourcePreference(nil, regionPath, "cn")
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
	if err := json.Unmarshal(raw, &saved); err != nil || saved["method"] != "user" || saved["region"] != "cn" {
		t.Fatalf("region file = %s (%v)", raw, err)
	}
	again, err := RedetectDownloadSource(nil, regionPath)
	if err != nil || again.Method != "user" {
		t.Fatalf("redetect user = %+v %v", again, err)
	}
	cleared, err := SetDownloadSourcePreference(nil, regionPath, "auto")
	if err != nil || cleared.Preference != "auto" || cleared.EffectiveRegion != "" {
		t.Fatalf("auto = %+v %v", cleared, err)
	}
	if _, err := os.Stat(regionPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("auto left region.json: %v", err)
	}
	outside := filepath.Join(root, "outside.json")
	if err := os.WriteFile(outside, []byte(`{"schema":"simplex.region/v1","region":"global","resolved_at":"2026-01-01T00:00:00Z","method":"user"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, regionPath); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if got := ReadDownloadSourceState(nil, regionPath, time.Now().UTC()); got.EffectiveRegion != "" || got.Preference != "auto" {
		t.Fatalf("symlink state = %+v", got)
	}
	if _, err := SetDownloadSourcePreference(map[string]string{"SIMPLEX_REGION": "global"}, regionPath, "cn"); !errors.Is(err, ErrDownloadSourceEnvForced) {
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
	got := ReadDownloadSourceState(nil, regionPath, time.Now().UTC())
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
	regionPath := RegionFile(state)
	raw := []byte("{\"schema\":\"simplex.region/v1\",\"region\":\"global\",\"resolved_at\":\"2026-01-01T00:00:00Z\",\"method\":\"probe\"}\n")
	if err := os.WriteFile(regionPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := SetDownloadSourcePreference(nil, regionPath, "cn")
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
