//go:build unix

package app

import (
	"os"
	"path/filepath"
	"syscall"
)

func privateTakeoverSocket(socket string) bool {
	if !filepath.IsAbs(socket) || filepath.Clean(socket) != socket {
		return false
	}
	private := func(path string, kind os.FileMode) bool {
		info, err := os.Lstat(path)
		if err != nil || info.Mode().Type() != kind || info.Mode().Perm()&0077 != 0 {
			return false
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		return ok && int(stat.Uid) == os.Geteuid() && (kind != os.ModeDir || info.Mode().Perm() == 0700)
	}
	return private(filepath.Dir(socket), os.ModeDir) && private(socket, os.ModeSocket)
}
