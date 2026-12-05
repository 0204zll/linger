package localmodels

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type testKitSigner struct {
	keyID string
	pub   ed25519.PublicKey
	priv  ed25519.PrivateKey
}

func newTestKitSigner(t *testing.T, keyID string, seedByte byte) testKitSigner {
	t.Helper()
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = seedByte
	}
	priv := ed25519.NewKeyFromSeed(seed)
	return testKitSigner{
		keyID: keyID,
		pub:   priv.Public().(ed25519.PublicKey),
		priv:  priv,
	}
}

func (s testKitSigner) publicKeys() map[string]ed25519.PublicKey {
	return map[string]ed25519.PublicKey{s.keyID: s.pub}
}

func (s testKitSigner) sign(raw []byte) string {
	return base64.StdEncoding.EncodeToString(ed25519.Sign(s.priv, raw))
}

func createFakeKitDir(t *testing.T, toolsRoot, shaHex, version, sourceCommit string) (kitDir, pythonPath, moduleDir, manifestSha256 string) {
	t.Helper()
	kitDir = filepath.Join(toolsRoot, shaHex)
	pythonRel := "python/bin/python3"
	if runtime.GOOS == "windows" {
		pythonRel = "python/python.exe"
	}
	moduleRel := "modules"
	pythonPath = filepath.Join(kitDir, filepath.FromSlash(pythonRel))
	moduleDir = filepath.Join(kitDir, filepath.FromSlash(moduleRel))
	if err := os.MkdirAll(filepath.Dir(pythonPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(moduleDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pythonPath, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	pkgJSON := map[string]string{"name": "@simplex/localmodels", "version": version}
	pkgBytes, err := json.Marshal(pkgJSON)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(kitDir, "package.json"), pkgBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	target := CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	toolManifest := map[string]any{
		"schemaVersion": 1,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  sourceCommit,
		"python":        pythonRel,
		"moduleDir":     moduleRel,
		"assets": map[string]string{
			pythonRel: strings.Repeat("a", 64),
		},
	}
	toolJSONBytes, err := json.Marshal(toolManifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(kitDir, "tool.json"), toolJSONBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(toolJSONBytes)
	manifestSha256 = hex.EncodeToString(sum[:])
	return kitDir, pythonPath, moduleDir, manifestSha256
}

func buildSignedTestManifest(t *testing.T, signer testKitSigner, channel, version, shaHex, sourceCommit, manifestSha256, minLinger string) ([]byte, string) {
	t.Helper()
	npmVer, ok := ToNpmSemver(version)
	if !ok {
		t.Fatalf("invalid test version %q", version)
	}
	target := CurrentKitTarget()
	doc := map[string]any{
		"schema":       2,
		"keyId":        signer.keyID,
		"channel":      channel,
		"sequence":     115,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      version,
		"npmVersion":   npmVer,
		"sourceCommit": sourceCommit,
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": minLinger,
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.2.2",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{
				"speechSidecar": 1,
				"ttsSidecar":    1,
			},
		},
		"capabilities": map[string]string{
			"library": "2.1",
			"speech":  "1.1",
			"tts":     "1.0",
		},
		"rollout": map[string]any{
			"percent": 100,
			"salt":    version,
		},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290",
			"codex":  "0.170.0",
			"pi":     "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282",
			"codex":  "0.166.0",
			"pi":     "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://downloads.example.com/kits/" + version + "/" + target + ".tgz",
				"sha256":         shaHex,
				"bytes":          102400,
				"sourceCommit":   sourceCommit,
				"manifestSha256": manifestSha256,
			},
		},
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return raw, signer.sign(raw)
}

func TestActiveKitWriteReadAndTamperRejection(t *testing.T) {
	signer := newTestKitSigner(t, "test-active-key", 0x33)
	toolsRoot := filepath.Join(t.TempDir(), "tools", "localmodels")
	if err := os.MkdirAll(toolsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	shaHex := strings.Repeat("b", 64)
	commit := strings.Repeat("a", 40)
	kitDir, pyPath, modDir, manifestSha := createFakeKitDir(t, toolsRoot, shaHex, "0.1.0-dev.115", commit)
	raw, sig := buildSignedTestManifest(t, signer, KitChannelNext, "0.1.0.dev115", shaHex, commit, manifestSha, "0.2.2")

	record := ActiveKitRecord{
		Schema:      ActiveKitRecordSchema,
		ManifestRaw: string(raw),
		Signature:   sig,
		Target:      CurrentKitTarget(),
		KitDir:      kitDir,
		UpdatedAt:   "2026-12-06T01:02:03Z",
	}
	if err := WriteActiveKitRecord(toolsRoot, record); err != nil {
		t.Fatalf("WriteActiveKitRecord failed: %v", err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(ActiveKitFilePath(toolsRoot))
		if err != nil {
			t.Fatal(err)
		}
		if mode := info.Mode().Perm(); mode != 0o600 {
			t.Fatalf("active.json mode = %04o, want 0600", mode)
		}
	}

	verified, err := ReadVerifiedActiveKit(toolsRoot, VerifyKitManifestOptions{
		PublicKeys:    signer.publicKeys(),
		LingerVersion: "0.2.5",
		DaemonVersion: "0.2.5",
	})
	if err != nil {
		t.Fatalf("ReadVerifiedActiveKit failed: %v", err)
	}
	if verified.Python != pyPath || verified.ModuleDirectory != modDir || verified.Manifest.Version != "0.1.0.dev115" {
		t.Fatalf("unexpected verified active kit: %+v", verified)
	}

	// Path traversal rejected on WriteActiveKitRecord.
	badRec := record
	badRec.KitDir = filepath.Join(toolsRoot, "..", shaHex)
	if err := WriteActiveKitRecord(toolsRoot, badRec); err == nil {
		t.Fatal("expected WriteActiveKitRecord to reject traversal kitDir")
	}

	// Tampered tool.json fails closed.
	if err := os.WriteFile(filepath.Join(kitDir, "tool.json"), []byte(`{"tampered":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadVerifiedActiveKit(toolsRoot, VerifyKitManifestOptions{PublicKeys: signer.publicKeys()}); err == nil {
		t.Fatal("expected ReadVerifiedActiveKit to reject tampered tool.json")
	}
}

func TestActiveKitSymlinkRejection(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	signer := newTestKitSigner(t, "test-symlink-key", 0x44)
	base := t.TempDir()
	toolsRoot := filepath.Join(base, "tools", "localmodels")
	outsideRoot := filepath.Join(base, "outside")
	if err := os.MkdirAll(toolsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	shaHex := strings.Repeat("d", 64)
	commit := strings.Repeat("c", 40)
	realOutside, _, _, manifestSha := createFakeKitDir(t, outsideRoot, shaHex, "0.1.0-dev.115", commit)
	symlinkKitDir := filepath.Join(toolsRoot, shaHex)
	if err := os.Symlink(realOutside, symlinkKitDir); err != nil {
		t.Fatal(err)
	}
	raw, sig := buildSignedTestManifest(t, signer, KitChannelNext, "0.1.0.dev115", shaHex, commit, manifestSha, "0.2.2")
	if err := WriteActiveKitRecord(toolsRoot, ActiveKitRecord{
		Schema:      ActiveKitRecordSchema,
		ManifestRaw: string(raw),
		Signature:   sig,
		Target:      CurrentKitTarget(),
		KitDir:      symlinkKitDir,
		UpdatedAt:   "2026-12-06T01:02:03Z",
	}); err != nil {
		t.Fatalf("WriteActiveKitRecord failed: %v", err)
	}
	if _, err := ReadVerifiedActiveKit(toolsRoot, VerifyKitManifestOptions{PublicKeys: signer.publicKeys()}); err == nil {
		t.Fatal("expected symlinked kitDir to be rejected")
	}
}

func TestResolveEffectiveKitPrecedenceAndRetirement(t *testing.T) {
	signer := newTestKitSigner(t, "test-precedence-key", 0x55)
	base := t.TempDir()
	toolsRoot := filepath.Join(base, "tools", "localmodels")
	stateDir := filepath.Join(base, "runtime", "localmodels", "state")
	modelsDir := filepath.Join(base, "runtime", "localmodels", "models")
	if err := os.MkdirAll(toolsRoot, 0o700); err != nil {
		t.Fatal(err)
	}

	commitOld := strings.Repeat("1", 40)
	commitNew := strings.Repeat("2", 40)
	bundledSha := strings.Repeat("3", 64)
	activeSha := strings.Repeat("4", 64)

	_, bundledPy, bundledMod, _ := createFakeKitDir(t, toolsRoot, bundledSha, "0.1.0-dev.112", commitOld)
	activeDir, activePy, activeMod, activeManifestSha := createFakeKitDir(t, toolsRoot, activeSha, "0.1.0-dev.115", commitNew)
	raw, sig := buildSignedTestManifest(t, signer, KitChannelNext, "0.1.0.dev115", activeSha, commitNew, activeManifestSha, "0.2.2")
	if err := WriteActiveKitRecord(toolsRoot, ActiveKitRecord{
		Schema:      ActiveKitRecordSchema,
		ManifestRaw: string(raw),
		Signature:   sig,
		Target:      CurrentKitTarget(),
		KitDir:      activeDir,
		UpdatedAt:   "2026-12-06T01:02:03Z",
	}); err != nil {
		t.Fatal(err)
	}

	bundledTool := &Tool{
		Python:          bundledPy,
		ModuleDirectory: bundledMod,
		StateDirectory:  stateDir,
		BaseDirectory:   modelsDir,
	}

	// 1. Active newer than bundled -> select active, preserve state/base dirs.
	res := ResolveEffectiveKit(toolsRoot, bundledTool, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    signer.publicKeys(),
			LingerVersion: "0.2.5",
			DaemonVersion: "0.2.5",
		},
		RetireStale: true,
	})
	if res.Origin != KitOriginActive || res.Tool == nil || res.Tool.Python != activePy || res.Tool.ModuleDirectory != activeMod {
		t.Fatalf("expected active kit selection, got %+v", res)
	}
	if res.Tool.StateDirectory != stateDir || res.Tool.BaseDirectory != modelsDir {
		t.Fatalf("state/base dirs not preserved: %+v", res.Tool)
	}

	// 2. Already-reconciled computer.json pointing to activeDir must NOT self-retire!
	reconciledTool := &Tool{
		Python:          activePy,
		ModuleDirectory: activeMod,
		StateDirectory:  stateDir,
		BaseDirectory:   modelsDir,
	}
	resSame := ResolveEffectiveKit(toolsRoot, reconciledTool, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    signer.publicKeys(),
			LingerVersion: "0.2.5",
			DaemonVersion: "0.2.5",
		},
		RetireStale: true,
	})
	if resSame.Origin != KitOriginActive || resSame.RetiredStale {
		t.Fatalf("already-reconciled active kit falsely retired: %+v", resSame)
	}
	if _, err := os.Stat(ActiveKitFilePath(toolsRoot)); err != nil {
		t.Fatalf("active.json was deleted unexpectedly: %v", err)
	}

	// 3. Incompatible active kit (Linger below minLingerVersion) -> retire and fall back.
	resIncompat := ResolveEffectiveKit(toolsRoot, bundledTool, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    signer.publicKeys(),
			LingerVersion: "0.2.0",
			DaemonVersion: "0.2.5",
		},
		RetireStale: true,
	})
	if resIncompat.Origin != KitOriginBundled || !resIncompat.RetiredStale || resIncompat.Reason != "active_incompatible" {
		t.Fatalf("expected incompatible retirement, got %+v", resIncompat)
	}
	if _, err := os.Stat(ActiveKitFilePath(toolsRoot)); !os.IsNotExist(err) {
		t.Fatalf("expected active.json to be retired on incompatibility")
	}

	// 4. Shell upgrade overtake (bundled >= active) -> retire when RetireStale=true.
	if err := WriteActiveKitRecord(toolsRoot, ActiveKitRecord{
		Schema:      ActiveKitRecordSchema,
		ManifestRaw: string(raw),
		Signature:   sig,
		Target:      CurrentKitTarget(),
		KitDir:      activeDir,
		UpdatedAt:   "2026-12-06T01:02:03Z",
	}); err != nil {
		t.Fatal(err)
	}
	newerBundledSha := strings.Repeat("5", 64)
	_, newerPy, newerMod, _ := createFakeKitDir(t, toolsRoot, newerBundledSha, "0.1.0-dev.120", commitNew)
	newerBundledTool := &Tool{
		Python:          newerPy,
		ModuleDirectory: newerMod,
		StateDirectory:  stateDir,
		BaseDirectory:   modelsDir,
	}
	resOvertake := ResolveEffectiveKit(toolsRoot, newerBundledTool, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    signer.publicKeys(),
			LingerVersion: "0.2.5",
			DaemonVersion: "0.2.5",
		},
		RetireStale: true,
	})
	if resOvertake.Origin != KitOriginBundled || !resOvertake.RetiredStale || resOvertake.Reason != "bundled_overtook_active" {
		t.Fatalf("expected bundled overtake retirement, got %+v", resOvertake)
	}
	if _, err := os.Stat(ActiveKitFilePath(toolsRoot)); !os.IsNotExist(err) {
		t.Fatalf("expected active.json to be deleted on bundled overtake")
	}
}

func TestRejectedKitsStoreAndPruneUnusedKitDirs(t *testing.T) {
	base := t.TempDir()
	toolsRoot := filepath.Join(base, "tools", "localmodels")
	stateDir := filepath.Join(base, "runtime", "localmodels", "state")
	modelsBaseDir := filepath.Join(base, "runtime", "localmodels", "models")
	toolsDataDir := filepath.Join(base, "runtime", "localmodels", "tools")
	if err := os.MkdirAll(toolsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(stateDir, "library", "models"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(modelsBaseDir, "frontends", "speech-sv"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(toolsDataDir, "frontends", "speech"), 0o700); err != nil {
		t.Fatal(err)
	}

	// Rejected kit CRUD + deduplication.
	shaA := strings.Repeat("a", 64)
	shaB := strings.Repeat("b", 64)
	if err := RecordRejectedKit(toolsRoot, RejectedKitEntry{
		Version: "0.1.0.dev115",
		SHA256:  shaA,
		Reason:  "probe_failed",
	}); err != nil {
		t.Fatalf("RecordRejectedKit failed: %v", err)
	}
	if !IsKitRejected(toolsRoot, "0.1.0.dev115", shaA) {
		t.Fatal("expected recorded kit to be rejected")
	}
	if IsKitRejected(toolsRoot, "0.1.0.dev115", shaB) {
		t.Fatal("unexpected rejection for unrecorded sha")
	}
	if err := RecordRejectedKit(toolsRoot, RejectedKitEntry{
		Version: "0.1.0.dev115",
		SHA256:  shaA,
		Reason:  "probe_failed_again",
	}); err != nil {
		t.Fatal(err)
	}
	rec, err := ReadRejectedKits(toolsRoot)
	if err != nil || len(rec.Entries) != 1 || rec.Entries[0].Reason != "probe_failed_again" {
		t.Fatalf("unexpected rejected kits record: %+v err=%v", rec, err)
	}
	if err := ClearRejectedKit(toolsRoot, "0.1.0.dev115", shaA); err != nil {
		t.Fatal(err)
	}
	if IsKitRejected(toolsRoot, "0.1.0.dev115", shaA) {
		t.Fatal("expected kit rejection to be cleared")
	}

	// Kit GC: create 6 kit directories:
	// - activeSha: explicitly kept
	// - liveRefSha: referenced by pyvenv.cfg under toolsDataDir
	// - frontendVenvSha: referenced by <baseDir>/frontends/speech-sv/pyvenv.cfg
	// - modelRefSha: referenced by a model deployment JSON under stateDir/library/models
	// - staleOldSha, staleMidSha: oldest unreferenced (MUST be deleted)
	commit := strings.Repeat("9", 40)
	activeSha := strings.Repeat("1", 64)
	liveRefSha := strings.Repeat("2", 64)
	modelRefSha := strings.Repeat("3", 64)
	staleOldSha := strings.Repeat("4", 64)
	staleMidSha := strings.Repeat("5", 64)
	frontendVenvSha := strings.Repeat("6", 64)

	activeDir, _, _, _ := createFakeKitDir(t, toolsRoot, activeSha, "0.1.0-dev.115", commit)
	liveDir, _, _, _ := createFakeKitDir(t, toolsRoot, liveRefSha, "0.1.0-dev.114", commit)
	modelDir, _, _, _ := createFakeKitDir(t, toolsRoot, modelRefSha, "0.1.0-dev.113", commit)
	frontendDir, _, _, _ := createFakeKitDir(t, toolsRoot, frontendVenvSha, "0.1.0-dev.112", commit)
	staleOldDir, _, _, _ := createFakeKitDir(t, toolsRoot, staleOldSha, "0.1.0-dev.110", commit)
	staleMidDir, _, _, _ := createFakeKitDir(t, toolsRoot, staleMidSha, "0.1.0-dev.111", commit)

	now := time.Now()
	_ = os.Chtimes(staleOldDir, now.Add(-6*time.Hour), now.Add(-6*time.Hour))
	_ = os.Chtimes(staleMidDir, now.Add(-5*time.Hour), now.Add(-5*time.Hour))
	_ = os.Chtimes(frontendDir, now.Add(-4*time.Hour), now.Add(-4*time.Hour))
	_ = os.Chtimes(modelDir, now.Add(-3*time.Hour), now.Add(-3*time.Hour))
	_ = os.Chtimes(liveDir, now.Add(-2*time.Hour), now.Add(-2*time.Hour))
	_ = os.Chtimes(activeDir, now.Add(-1*time.Hour), now.Add(-1*time.Hour))

	if err := os.WriteFile(filepath.Join(modelsBaseDir, "frontends", "speech-sv", "pyvenv.cfg"), []byte("home = "+frontendDir+"/python/bin\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(toolsDataDir, "frontends", "speech", "pyvenv.cfg"), []byte("home = "+liveDir+"/python/bin\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "library", "models", "qwen.json"), []byte(`{"python":"`+filepath.ToSlash(modelDir)+`/python/bin/python3"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// Seal staleOldDir read-only on Unix to verify GC removes sealed kit dirs cleanly.
	if runtime.GOOS != "windows" {
		_ = os.Chmod(staleOldDir, 0o500)
	}

	pruneRes, err := PruneUnusedKitDirs(toolsRoot, PruneKitDirsOptions{
		KeepDirs:       []string{activeDir},
		StateDirectory: stateDir,
		ToolsDataDir:   toolsDataDir,
		MinRetained:    2,
	})
	if err != nil {
		t.Fatalf("PruneUnusedKitDirs failed: %v", err)
	}
	if len(pruneRes.Removed) != 2 {
		t.Fatalf("expected 2 stale kits removed, got removed=%v kept=%v", pruneRes.Removed, pruneRes.Kept)
	}
	for _, protected := range []string{activeDir, liveDir, modelDir, frontendDir} {
		if _, err := os.Stat(protected); err != nil {
			t.Fatalf("protected kit dir %s was deleted: %v", protected, err)
		}
	}
	for _, stale := range []string{staleOldDir, staleMidDir} {
		if _, err := os.Stat(stale); !os.IsNotExist(err) {
			t.Fatalf("expected stale kit dir %s to be deleted", stale)
		}
	}
}
