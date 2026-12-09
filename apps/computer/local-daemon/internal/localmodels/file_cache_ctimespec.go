//go:build darwin || freebsd || netbsd

package localmodels

import (
	"os"
	"syscall"
)

func samePlatformStatInfo(a, b os.FileInfo) bool {
	sa, okA := a.Sys().(*syscall.Stat_t)
	sb, okB := b.Sys().(*syscall.Stat_t)
	if !okA || !okB || sa == nil || sb == nil {
		return false
	}
	return sa.Uid == sb.Uid &&
		sa.Gid == sb.Gid &&
		sa.Nlink == sb.Nlink &&
		sa.Ctimespec == sb.Ctimespec
}
