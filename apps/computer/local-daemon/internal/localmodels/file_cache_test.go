package localmodels

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestStatValidatedFileCacheRejectsStaleGenAndUnixHardlinks(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.json")
	if err := os.WriteFile(path, []byte(`{"v":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}

	var cache statValidatedFileCache[string]
	genBefore := cache.snapshotGen()
	cache.invalidate(path)
	cache.setIfGen(path, info, "stale-v1", genBefore)
	if got, ok := cache.get(path, info); ok {
		t.Fatalf("stale writeback after invalidate succeeded with %q, want miss", got)
	}

	genCurrent := cache.snapshotGen()
	cache.setIfGen(path, info, "fresh-v1", genCurrent)
	if got, ok := cache.get(path, info); !ok || got != "fresh-v1" {
		t.Fatalf("get after setIfGen = (%q, %v), want (fresh-v1, true)", got, ok)
	}

	if runtime.GOOS != "windows" {
		// Adding a hard link changes Nlink and Ctim without changing Size/Mode/ModTime/inode.
		linkPath := filepath.Join(dir, "hardlink.json")
		if err := os.Link(path, linkPath); err != nil {
			t.Fatalf("os.Link: %v", err)
		}
		linkedInfo, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		if got, ok := cache.get(path, linkedInfo); ok {
			t.Fatalf("hardlink metadata change hit cache with %q, want miss", got)
		}
	}
}
