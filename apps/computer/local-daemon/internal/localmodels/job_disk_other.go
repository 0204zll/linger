//go:build !linux && !darwin && !windows

package localmodels

import (
	"errors"
	"os"
	"syscall"
)

func currentProcessUID() int {
	return os.Getuid()
}

func inspectOSProcessIdentity(pid int) (*diskProcessIdentity, bool) {
	if pid <= 1 {
		return nil, true
	}
	err := syscall.Kill(pid, 0)
	if errors.Is(err, syscall.ESRCH) {
		return nil, true
	}
	if err != nil {
		return nil, false
	}
	return &diskProcessIdentity{
		PID:  pid,
		UID:  os.Getuid(),
		PGID: pid,
	}, true
}
