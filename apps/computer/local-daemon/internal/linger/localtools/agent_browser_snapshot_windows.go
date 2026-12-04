//go:build windows

package localtools

import "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/winprocess"

func snapshotWindowsProcesses() ([]windowsProcessInfo, error) {
	snapshot, err := winprocess.Snapshot(false)
	if err != nil {
		return nil, err
	}
	if snapshot == nil {
		return nil, nil
	}
	processes := make([]windowsProcessInfo, 0, len(snapshot.Processes))
	for _, entry := range snapshot.Processes {
		processes = append(processes, windowsProcessInfo{
			PID:     entry.PID,
			Name:    entry.Name,
			Command: entry.Command,
		})
	}
	return processes, nil
}
