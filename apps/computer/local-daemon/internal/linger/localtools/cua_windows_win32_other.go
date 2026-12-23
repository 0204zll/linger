//go:build !windows

package localtools

func windowsProcessExeBaseOS(pid int64) string {
	return ""
}

func windowsInspectWindowOS(pid, windowID int64) windowsWindowIdentity {
	return windowsWindowIdentity{
		Exists:  windowID > 0,
		Visible: windowID > 0,
		PID:     pid,
	}
}

func windowsPostDialogOKOS(pid, windowID int64) bool {
	return false
}

func windowsSystemDirectoryOS() string {
	return `C:\Windows`
}

func windowsForegroundWindowOS() (int, int64, error) {
	return 0, 0, nil
}

func windowsForegroundPIDOS() (int, error) {
	return 0, nil
}

func windowsIsLingerHostPIDOS(pid int) bool {
	return false
}
