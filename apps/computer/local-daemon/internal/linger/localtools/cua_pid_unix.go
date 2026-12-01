//go:build unix

package localtools

import (
	"errors"
	"runtime"
	"syscall"
)

// processMissing reports whether macOS confirms pid no longer exists (ESRCH).
// EPERM indicates a live process owned by another user and returns false so
// permission resolution fails closed.
func processMissing(pid int) bool {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return false
	}
	return errors.Is(syscall.Kill(pid, 0), syscall.ESRCH)
}
