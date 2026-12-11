//go:build windows

package localmodels

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func openNewStagedFile(path string, mode os.FileMode) (*os.File, error) {
	return os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
}

func openNoFollowReadOnly(path string) (*os.File, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("symlinked kit path is forbidden")
	}
	return os.Open(path)
}

func isOwnedSingleRegularFile(info os.FileInfo) bool {
	return info != nil && info.Mode().IsRegular()
}

func setSourceFileMtimeNoFollow(path string, info os.FileInfo, mtime time.Time) error {
	cur, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if cur.Mode()&os.ModeSymlink != 0 || !cur.Mode().IsRegular() {
		return nil
	}
	return os.Chtimes(path, info.ModTime(), mtime)
}

// finalizeStagedKitPermissions protects the staged kit directory with
// owner-only Windows ACLs via privatefs and aligns .py source mtimes with .pyc
// PEP 552 headers.
func finalizeStagedKitPermissions(kitDir, _, manifestName string) error {
	if err := privatefs.EnsureDir(kitDir); err != nil {
		return err
	}
	if failure := privatefs.ValidateOrRepair(kitDir, "directory", true); failure != nil {
		return fmt.Errorf("protect staged kit directory: %s (stage=%s)", failure.Code, failure.Stage)
	}
	var pycFiles []string
	err := filepath.WalkDir(kitDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.Type()&os.ModeSymlink != 0 {
			return errors.New("staged kit must not contain symlinks")
		}
		if !d.IsDir() && strings.HasSuffix(path, ".pyc") {
			pycFiles = append(pycFiles, path)
		}
		return nil
	})
	if err != nil {
		return err
	}
	for _, pyc := range pycFiles {
		if err := preserveKitBytecodeFile(pyc); err != nil {
			return err
		}
	}
	if manifestName == "" {
		manifestName = "tool.json"
	}
	if err := privatefs.ProtectFile(filepath.Join(kitDir, manifestName)); err != nil {
		return err
	}
	return nil
}
