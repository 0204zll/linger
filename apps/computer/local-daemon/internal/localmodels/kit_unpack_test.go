package localmodels

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type tarFixtureEntry struct {
	Name     string
	Typeflag byte
	Mode     int64
	Body     []byte
	Linkname string
	Size     *int64
}

func writeTarGzFixture(t *testing.T, path string, entries []tarFixtureEntry) (shaHex string, size int64) {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, entry := range entries {
		typeflag := entry.Typeflag
		if typeflag == 0 {
			typeflag = tar.TypeReg
		}
		mode := entry.Mode
		if mode == 0 {
			if typeflag == tar.TypeDir {
				mode = 0o755
			} else {
				mode = 0o644
			}
		}
		entrySize := int64(len(entry.Body))
		if entry.Size != nil {
			entrySize = *entry.Size
		}
		hdr := &tar.Header{
			Name:     entry.Name,
			Typeflag: typeflag,
			Mode:     mode,
			Size:     entrySize,
			Linkname: entry.Linkname,
			ModTime:  time.Unix(1_700_000_000, 0),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("write tar header %s: %v", entry.Name, err)
		}
		if len(entry.Body) > 0 && (typeflag == tar.TypeReg || typeflag == tar.TypeRegA) {
			if _, err := tw.Write(entry.Body); err != nil {
				t.Fatalf("write tar body %s: %v", entry.Name, err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}
	data := buf.Bytes()
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("write archive %s: %v", path, err)
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), int64(len(data))
}

func buildPEP552Pyc(mtime uint32, sourceSize uint32) []byte {
	out := make([]byte, 24)
	// Magic bytes (CPython 3.12 style), flags=0 (timestamp-based), mtime, size.
	binary.LittleEndian.PutUint32(out[0:4], 0x0a0dcb00)
	binary.LittleEndian.PutUint32(out[4:8], 0)
	binary.LittleEndian.PutUint32(out[8:12], mtime)
	binary.LittleEndian.PutUint32(out[12:16], sourceSize)
	copy(out[16:], []byte("bytecode"))
	return out
}

func sha256HexBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func TestUnpackAndVerifyKitArchivePermissionsAndBytecodeMtime(t *testing.T) {
	toolsRoot := filepath.Join(t.TempDir(), "tools", "localmodels")
	target := CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	commit := strings.Repeat("c", 40)

	pythonRel := "python/bin/python3"
	if runtime.GOOS == "windows" {
		pythonRel = "python/python.exe"
	}
	pyBody := []byte("#!/bin/sh\necho ok\n")
	srcPy := []byte("VALUE = 42\n")
	wantMtime := uint32(1_710_000_123)
	pycBody := buildPEP552Pyc(wantMtime, uint32(len(srcPy)))
	pkgJSON := []byte(`{"name":"@simplexai/localmodels","version":"0.1.0-dev.120"}`)

	toolManifest := map[string]any{
		"schemaVersion": 1,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  commit,
		"python":        pythonRel,
		"moduleDir":     "modules",
		"assets": map[string]string{
			pythonRel:                       sha256HexBytes(pyBody),
			"modules/localmodels/sample.py": sha256HexBytes(srcPy),
			"modules/localmodels/__pycache__/sample.cpython-312.pyc": sha256HexBytes(pycBody),
		},
	}
	toolJSON, err := json.Marshal(toolManifest)
	if err != nil {
		t.Fatal(err)
	}
	manifestSHA := sha256HexBytes(toolJSON)
	bootstrap := fmt.Sprintf("%s  tool.json\n%s  %s\n%s  modules/localmodels/sample.py\n",
		manifestSHA, sha256HexBytes(pyBody), pythonRel, sha256HexBytes(srcPy))

	archivePath := filepath.Join(t.TempDir(), "kit.tgz")
	archiveSHA, archiveSize := writeTarGzFixture(t, archivePath, []tarFixtureEntry{
		{Name: "package/", Typeflag: tar.TypeDir, Mode: 0o755},
		{Name: "package/tool.json", Body: toolJSON, Mode: 0o644},
		{Name: "package/bootstrap.sha256", Body: []byte(bootstrap), Mode: 0o644},
		{Name: "package/package.json", Body: pkgJSON, Mode: 0o644},
		{Name: "package/" + pythonRel, Body: pyBody, Mode: 0o755},
		{Name: "package/modules/localmodels/sample.py", Body: srcPy, Mode: 0o644},
		{Name: "package/modules/localmodels/__pycache__/sample.cpython-312.pyc", Body: pycBody, Mode: 0o644},
	})

	kit := KitManifestTarget{
		URL:            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev120/" + target + ".tgz",
		SHA256:         archiveSHA,
		Bytes:          archiveSize,
		SourceCommit:   commit,
		ManifestSHA256: manifestSHA,
	}

	res, err := unpackAndVerifyKitArchive(context.Background(), archivePath, toolsRoot, target, kit, "")
	if err != nil {
		t.Fatalf("unpackAndVerifyKitArchive: %v", err)
	}
	if res.KitDir != filepath.Join(toolsRoot, archiveSHA) {
		t.Fatalf("KitDir = %q, want %q", res.KitDir, filepath.Join(toolsRoot, archiveSHA))
	}

	// Verify PEP 552 .pyc source mtime alignment.
	samplePath := filepath.Join(res.KitDir, "modules", "localmodels", "sample.py")
	sampleInfo, err := os.Lstat(samplePath)
	if err != nil {
		t.Fatalf("stat sample.py: %v", err)
	}
	if sampleInfo.ModTime().Unix() != int64(wantMtime) {
		t.Fatalf("sample.py mtime = %d, want %d (matching .pyc PEP 552 header)", sampleInfo.ModTime().Unix(), wantMtime)
	}

	// Verify owner-writable 0700/0600 POSIX permissions.
	if runtime.GOOS != "windows" {
		dirInfo, err := os.Lstat(res.KitDir)
		if err != nil {
			t.Fatal(err)
		}
		if dirInfo.Mode().Perm() != 0o700 {
			t.Fatalf("kit dir perm = %o, want 0700", dirInfo.Mode().Perm())
		}
		pyInfo, err := os.Lstat(res.Python)
		if err != nil {
			t.Fatal(err)
		}
		if pyInfo.Mode().Perm() != 0o700 {
			t.Fatalf("python perm = %o, want 0700", pyInfo.Mode().Perm())
		}
		if sampleInfo.Mode().Perm() != 0o600 {
			t.Fatalf("regular file perm = %o, want 0600", sampleInfo.Mode().Perm())
		}
	}

	// Verify existing unpacked kit passes full reuse verification.
	reused, err := verifyExistingKitDir(context.Background(), toolsRoot, target, kit)
	if err != nil {
		t.Fatalf("verifyExistingKitDir: %v", err)
	}
	if reused.Python != res.Python || reused.ModuleDirectory != res.ModuleDirectory {
		t.Fatalf("reused mismatch: %+v vs %+v", reused, res)
	}

	// Verify staging unpack dir was cleaned up.
	unpackDir := filepath.Join(toolsRoot, kitStagingDirName, archiveSHA+".unpack")
	if _, err := os.Stat(unpackDir); !os.IsNotExist(err) {
		t.Fatalf("expected staging unpack dir to be removed, stat err=%v", err)
	}
}

func TestUnpackKitArchiveRejectsUnsafeEntriesAndTampering(t *testing.T) {
	target := CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	commit := strings.Repeat("d", 40)
	pythonRel := "python/bin/python3"
	if runtime.GOOS == "windows" {
		pythonRel = "python/python.exe"
	}
	pyBody := []byte("#!/bin/sh\n")
	validToolJSON, _ := json.Marshal(map[string]any{
		"schemaVersion": 1,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  commit,
		"python":        pythonRel,
		"moduleDir":     "modules",
		"assets":        map[string]string{pythonRel: sha256HexBytes(pyBody)},
	})
	validManifestSHA := sha256HexBytes(validToolJSON)

	tests := []struct {
		name        string
		entries     []tarFixtureEntry
		manifestSHA string
	}{
		{
			name: "path traversal",
			entries: []tarFixtureEntry{
				{Name: "../escape.txt", Body: []byte("bad")},
			},
			manifestSHA: validManifestSHA,
		},
		{
			name: "nested path traversal",
			entries: []tarFixtureEntry{
				{Name: "package/../../escape.txt", Body: []byte("bad")},
			},
			manifestSHA: validManifestSHA,
		},
		{
			name: "absolute path",
			entries: []tarFixtureEntry{
				{Name: "/tmp/evil", Body: []byte("bad")},
			},
			manifestSHA: validManifestSHA,
		},
		{
			name: "symlink entry",
			entries: []tarFixtureEntry{
				{Name: "package/link", Typeflag: tar.TypeSymlink, Linkname: "/etc/passwd"},
			},
			manifestSHA: validManifestSHA,
		},
		{
			name: "hardlink entry",
			entries: []tarFixtureEntry{
				{Name: "package/hard", Typeflag: tar.TypeLink, Linkname: "package/tool.json"},
			},
			manifestSHA: validManifestSHA,
		},
		{
			name: "fifo entry",
			entries: []tarFixtureEntry{
				{Name: "package/pipe", Typeflag: tar.TypeFifo},
			},
			manifestSHA: validManifestSHA,
		},
		{
			name: "windows reserved filename",
			entries: []tarFixtureEntry{
				{Name: "package/modules/CON.txt", Body: []byte("bad")},
			},
			manifestSHA: validManifestSHA,
		},
		{
			name: "bad manifestSha256",
			entries: []tarFixtureEntry{
				{Name: "package/tool.json", Body: validToolJSON},
				{Name: "package/" + pythonRel, Body: pyBody, Mode: 0o755},
				{Name: "package/modules/", Typeflag: tar.TypeDir},
			},
			manifestSHA: strings.Repeat("0", 64),
		},
		{
			name: "tampered asset checksum",
			entries: []tarFixtureEntry{
				{Name: "package/tool.json", Body: validToolJSON},
				{Name: "package/" + pythonRel, Body: []byte("#!/bin/sh\necho tampered\n"), Mode: 0o755},
				{Name: "package/modules/", Typeflag: tar.TypeDir},
			},
			manifestSHA: validManifestSHA,
		},
		{
			name: "tampered bootstrap.sha256",
			entries: []tarFixtureEntry{
				{Name: "package/tool.json", Body: validToolJSON},
				{Name: "package/bootstrap.sha256", Body: []byte(strings.Repeat("f", 64) + "  tool.json\n")},
				{Name: "package/" + pythonRel, Body: pyBody, Mode: 0o755},
				{Name: "package/modules/", Typeflag: tar.TypeDir},
			},
			manifestSHA: validManifestSHA,
		},
		{
			name: "duplicate file entry",
			entries: []tarFixtureEntry{
				{Name: "package/tool.json", Body: validToolJSON},
				{Name: "package/tool.json", Body: validToolJSON},
			},
			manifestSHA: validManifestSHA,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			toolsRoot := filepath.Join(t.TempDir(), "tools", "localmodels")
			archivePath := filepath.Join(t.TempDir(), "bad.tgz")
			archiveSHA, archiveSize := writeTarGzFixture(t, archivePath, tc.entries)
			kit := KitManifestTarget{
				URL:            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev120/" + target + ".tgz",
				SHA256:         archiveSHA,
				Bytes:          archiveSize,
				SourceCommit:   commit,
				ManifestSHA256: tc.manifestSHA,
			}
			if _, err := unpackAndVerifyKitArchive(context.Background(), archivePath, toolsRoot, target, kit, ""); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
			if _, err := os.Stat(filepath.Join(toolsRoot, archiveSHA)); !os.IsNotExist(err) {
				t.Fatalf("failed unpack published kit dir %s", archiveSHA)
			}
			if _, err := os.Stat(filepath.Join(toolsRoot, kitStagingDirName, archiveSHA+".unpack")); !os.IsNotExist(err) {
				t.Fatalf("failed unpack left staging dir behind")
			}
		})
	}
}
