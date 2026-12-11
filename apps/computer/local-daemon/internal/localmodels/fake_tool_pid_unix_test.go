//go:build unix

package localmodels

import (
	"errors"
	"syscall"
)

func fakePIDAliveFallback(pid int) (alive, known bool) {
	if pid <= 1 {
		return false, true
	}
	err := syscall.Kill(pid, 0)
	if err == nil || errors.Is(err, syscall.EPERM) {
		return true, true
	}
	if errors.Is(err, syscall.ESRCH) {
		return false, true
	}
	return false, false
}
