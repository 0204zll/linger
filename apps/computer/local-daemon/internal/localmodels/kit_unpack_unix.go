//go:build !windows

package localmodels

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func openNewStagedFile(path string, mode os.FileMode) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, mode)
	if err != nil {
		return nil, err
	}
	// Enforce exact mode regardless of process umask.
	if err := file.Chmod(mode); err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}

func openNoFollowReadOnly(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}

func isOwnedSingleRegularFile(info os.FileInfo) bool {
	if info == nil || !info.Mode().IsRegular() {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false
	}
	return stat.Nlink == 1 && uint64(stat.Uid) == uint64(os.Getuid())
}

func setSourceFileMtimeNoFollow(path string, info os.FileInfo, mtime time.Time) error {
	file, err := openNoFollowReadOnly(path)
	if err != nil {
		return err
	}
	defer file.Close()
	openedInfo, err := file.Stat()
	if err != nil {
		return err
	}
	if !isOwnedSingleRegularFile(openedInfo) {
		return nil
	}
	return os.Chtimes(path, info.ModTime(), mtime)
}

// finalizeStagedKitPermissions enforces owner-writable POSIX permissions
// (0700 for directories and executables, 0600 for regular files) and restores
// .py source mtimes to match .pyc PEP 552 headers.
func finalizeStagedKitPermissions(kitDir, pythonRel, _ string) error {
	cleanPythonPath := ""
	if strings.TrimSpace(pythonRel) != "" {
		cleanPythonPath = filepath.Clean(filepath.Join(kitDir, filepath.FromSlash(pythonRel)))
	}
	var pycFiles []string
	err := filepath.WalkDir(kitDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.Type()&os.ModeSymlink != 0 {
			return errors.New("staged kit must not contain symlinks")
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || uint64(stat.Uid) != uint64(os.Getuid()) {
			return errors.New("staged kit entry is not owned by the current user")
		}
		if info.IsDir() {
			return os.Chmod(path, 0o700) //nolint:gosec // G302: directories require owner execute bit
		}
		if !info.Mode().IsRegular() || stat.Nlink != 1 {
			return errors.New("staged kit contains non-regular or hard-linked file")
		}
		mode := os.FileMode(0o600)
		if info.Mode().Perm()&0o111 != 0 || (cleanPythonPath != "" && filepath.Clean(path) == cleanPythonPath) {
			mode = 0o700
		}
		if err := os.Chmod(path, mode); err != nil {
			return err
		}
		if strings.HasSuffix(path, ".pyc") {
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
	return nil
}
