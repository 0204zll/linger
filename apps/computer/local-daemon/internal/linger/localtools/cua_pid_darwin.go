//go:build darwin

package localtools

import (
	"fmt"

	"golang.org/x/sys/unix"
)

// darwinPIDStart reads a process's kernel start timestamp directly via
// sysctl(kern.proc.pid) without forking /bin/ps, eliminating both subprocess
// latency and PID-reuse cache windows.
func darwinPIDStart(pid int) (string, bool) {
	if pid <= 0 {
		return "", false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil {
		return "", false
	}
	sec := kp.Proc.P_starttime.Sec
	usec := kp.Proc.P_starttime.Usec
	if sec == 0 && usec == 0 {
		return "", false
	}
	return fmt.Sprintf("%d.%06d", sec, usec), true
}
