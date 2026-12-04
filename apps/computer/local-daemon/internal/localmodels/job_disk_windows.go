//go:build windows

package localmodels

import (
	"errors"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/winprocess"
	"golang.org/x/sys/windows"
)

func currentProcessUID() int {
	// Matches localmodels/process_identity.py on Windows (0 for current user).
	return 0
}

func inspectOSProcessIdentity(pid int) (*diskProcessIdentity, bool) {
	if pid <= 1 {
		return nil, true
	}
	ident, err := winprocess.Inspect(pid)
	if err != nil {
		return nil, false
	}
	if ident == nil {
		return nil, true
	}
	return &diskProcessIdentity{
		PID:     ident.PID,
		UID:     0,
		PGID:    ident.ProcessGroupID,
		Started: strings.TrimPrefix(ident.StartTime, "windows:"),
	}, true
}

func isTransientFileReadError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION) ||
		errors.Is(err, windows.ERROR_ACCESS_DENIED)
}
