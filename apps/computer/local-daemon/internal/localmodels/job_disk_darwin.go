//go:build darwin

package localmodels

import (
	"errors"
	"fmt"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

const darwinProcZombie = 5

func currentProcessUID() int {
	return os.Getuid()
}

// inspectOSProcessIdentity reads KERN_PROC_PID via sysctl to match
// localmodels/process_identity_darwin.py without spawning /bin/ps.
func inspectOSProcessIdentity(pid int) (*diskProcessIdentity, bool) {
	if pid <= 1 {
		return nil, true
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		if errors.Is(err, syscall.ESRCH) || errors.Is(err, syscall.ENOENT) {
			return nil, true
		}
		return nil, false
	}
	if kp == nil || int(kp.Proc.P_pid) != pid || kp.Proc.P_stat == darwinProcZombie {
		return nil, true
	}
	started := fmt.Sprintf("%d.%06d", kp.Proc.P_starttime.Sec, kp.Proc.P_starttime.Usec)
	return &diskProcessIdentity{
		PID:     pid,
		UID:     int(kp.Eproc.Ucred.Uid),
		PGID:    int(kp.Eproc.Pgid),
		Started: started,
	}, true
}
