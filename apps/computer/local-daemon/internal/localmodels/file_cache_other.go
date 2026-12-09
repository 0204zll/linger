//go:build !darwin && !freebsd && !netbsd && !openbsd && !linux

package localmodels

import "os"

func samePlatformStatInfo(a, b os.FileInfo) bool {
	_ = a
	_ = b
	return true
}
