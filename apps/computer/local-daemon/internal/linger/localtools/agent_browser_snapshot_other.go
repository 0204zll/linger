//go:build !windows

package localtools

func snapshotWindowsProcesses() ([]windowsProcessInfo, error) {
	return nil, nil
}
