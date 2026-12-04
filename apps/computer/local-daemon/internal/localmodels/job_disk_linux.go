//go:build linux

package localmodels

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
)

func currentProcessUID() int {
	return os.Getuid()
}

// inspectOSProcessIdentity reads /proc/<pid>/stat and /proc/<pid>/status to
// match localmodels/process_identity_linux.py without spawning subprocesses.
// It returns (nil, true) when pid does not exist or is a zombie, and (nil, false)
// when /proc could not be inspected.
func inspectOSProcessIdentity(pid int) (*diskProcessIdentity, bool) {
	if pid <= 1 {
		return nil, true
	}
	statBytes, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
			return nil, true
		}
		return nil, false
	}
	statusBytes, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
			return nil, true
		}
		return nil, false
	}
	statText := string(statBytes)
	end := strings.LastIndexByte(statText, ')')
	if end < 0 {
		return nil, false
	}
	fields := strings.Fields(statText[end+1:])
	if len(fields) <= 19 {
		return nil, false
	}
	if fields[0] == "Z" {
		return nil, true
	}
	pgid, err := strconv.Atoi(fields[2])
	if err != nil {
		return nil, false
	}
	started := fields[19]
	if _, err := strconv.ParseUint(started, 10, 64); err != nil {
		return nil, false
	}
	euid, ok := parseLinuxStatusEUID(string(statusBytes))
	if !ok {
		return nil, false
	}
	return &diskProcessIdentity{
		PID:     pid,
		UID:     euid,
		PGID:    pgid,
		Started: started,
	}, true
}

func parseLinuxStatusEUID(statusText string) (int, bool) {
	for _, line := range strings.Split(statusText, "\n") {
		if !strings.HasPrefix(line, "Uid:") {
			continue
		}
		parts := strings.Fields(line)
		if len(parts) != 5 {
			return 0, false
		}
		euid, err := strconv.Atoi(parts[2])
		if err != nil {
			return 0, false
		}
		return euid, true
	}
	return 0, false
}
