//go:build windows

package localtools

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32                      = windows.NewLazySystemDLL("kernel32.dll")
	procGetApplicationUserModelID = kernel32.NewProc("GetApplicationUserModelId")
	procIsWindowVisible           = user32.NewProc("IsWindowVisible")
	procIsWindowEnabled           = user32.NewProc("IsWindowEnabled")
	procGetWindow                 = user32.NewProc("GetWindow")
	procGetWindowRect             = user32.NewProc("GetWindowRect")
	procEnumChildWindows          = user32.NewProc("EnumChildWindows")
	procGetDlgItem                = user32.NewProc("GetDlgItem")
	procPostMessageW              = user32.NewProc("PostMessageW")
)

const (
	gwHWNDPrev  = 3
	gwOwner     = 4
	wmCommand   = 0x0111
	win32IDOK   = 1
	maxPrevWalk = 24
)

type win32Rect struct {
	left   int32
	top    int32
	right  int32
	bottom int32
}

func win32GetWindowRect(hwnd uintptr) (win32Rect, bool) {
	if hwnd == 0 {
		return win32Rect{}, false
	}
	var r win32Rect
	ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	if ok == 0 {
		return win32Rect{}, false
	}
	return r, true
}

func win32RectsIntersect(a, b win32Rect) bool {
	return max(a.left, b.left) < min(a.right, b.right) &&
		max(a.top, b.top) < min(a.bottom, b.bottom)
}

type winProcCacheKey struct {
	pid        uint32
	createTime uint64
}

type winProcCacheEntry struct {
	exeBase string
	aumid   string
}

var (
	winProcCacheMu sync.Mutex
	winProcCache   = map[winProcCacheKey]winProcCacheEntry{}
)

const maxWinProcCacheEntries = 512

// winChildSearch reuses one EnumChildWindows callback across the process
// lifetime because the Go Windows runtime retains every NewCallback slot.
var winChildSearch struct {
	sync.Mutex
	parentPID        uint32
	hostedPID        uint32
	hostedHwnd       uintptr
	xamlChildHwnd    uintptr
	sawCoreWindowHit bool
}

var winChildSearchCallback = sync.OnceValue(func() uintptr {
	return windows.NewCallback(func(childHwnd, _ uintptr) uintptr {
		var childPID uint32
		procGetWindowThreadProcessID.Call(childHwnd, uintptr(unsafe.Pointer(&childPID)))
		cls := win32ClassName(childHwnd)
		if childPID != 0 && childPID != winChildSearch.parentPID {
			isCore := cls == "Windows.UI.Core.CoreWindow"
			if winChildSearch.hostedPID == 0 || (isCore && !winChildSearch.sawCoreWindowHit) {
				winChildSearch.hostedPID = childPID
				winChildSearch.hostedHwnd = childHwnd
				if isCore {
					winChildSearch.sawCoreWindowHit = true
				}
			}
		}
		if childPID != 0 && childPID == winChildSearch.parentPID && isWindowsXamlIslandChildClass(cls, winChildSearch.xamlChildHwnd != 0) {
			winChildSearch.xamlChildHwnd = childHwnd
		}
		return 1
	})
})

func win32ClassName(hwnd uintptr) string {
	if hwnd == 0 {
		return ""
	}
	var buf [128]uint16
	n, _, _ := procGetClassName.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	clamped := min(int(n), len(buf))
	return windows.UTF16ToString(buf[:clamped])
}

func windowsProcessIdentity(pid uint32) (exeBase, aumid string) {
	if pid == 0 {
		return "", ""
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil || handle == 0 {
		return "", ""
	}
	defer windows.CloseHandle(handle)

	var creation, exit, kernel, user windows.Filetime
	hasTime := windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user) == nil
	var key winProcCacheKey
	if hasTime {
		key = winProcCacheKey{
			pid:        pid,
			createTime: uint64(creation.HighDateTime)<<32 | uint64(creation.LowDateTime),
		}
		winProcCacheMu.Lock()
		if cached, ok := winProcCache[key]; ok {
			winProcCacheMu.Unlock()
			return cached.exeBase, cached.aumid
		}
		winProcCacheMu.Unlock()
	}

	var exeBuf [1024]uint16
	exeLen := uint32(len(exeBuf))
	if windows.QueryFullProcessImageName(handle, 0, &exeBuf[0], &exeLen) == nil && exeLen > 0 {
		clamped := min(int(exeLen), len(exeBuf))
		full := windows.UTF16ToString(exeBuf[:clamped])
		exeBase = filepath.Base(full)
	}

	if procGetApplicationUserModelID.Find() == nil {
		var aumidBuf [256]uint16
		aumidLen := uint32(len(aumidBuf))
		if rc, _, _ := procGetApplicationUserModelID.Call(uintptr(handle), uintptr(unsafe.Pointer(&aumidLen)), uintptr(unsafe.Pointer(&aumidBuf[0]))); rc == 0 && aumidLen > 0 {
			clamped := min(int(aumidLen), len(aumidBuf))
			aumid = strings.TrimRight(windows.UTF16ToString(aumidBuf[:clamped]), "\x00")
		}
	}

	if hasTime && (exeBase != "" || aumid != "") {
		winProcCacheMu.Lock()
		if len(winProcCache) >= maxWinProcCacheEntries {
			clear(winProcCache)
		}
		winProcCache[key] = winProcCacheEntry{exeBase: exeBase, aumid: aumid}
		winProcCacheMu.Unlock()
	}
	return exeBase, aumid
}

func windowsProcessExeBaseOS(pid int64) string {
	if pid <= 0 {
		return ""
	}
	exeBase, _ := windowsProcessIdentity(uint32(pid))
	return exeBase
}

func windowsInspectWindowOS(pid, windowID int64) windowsWindowIdentity {
	if windowID <= 0 {
		return windowsWindowIdentity{}
	}
	hwnd := uintptr(windowID)
	valid, _, _ := procIsWindow.Call(hwnd)
	if valid == 0 {
		return windowsWindowIdentity{}
	}
	vis, _, _ := procIsWindowVisible.Call(hwnd)
	visible := vis != 0
	iconic, _, _ := procIsIconic.Call(hwnd)
	minimized := iconic != 0

	var winPID uint32
	procGetWindowThreadProcessID.Call(hwnd, uintptr(unsafe.Pointer(&winPID)))
	if winPID == 0 && pid > 0 {
		winPID = uint32(pid)
	}
	className := win32ClassName(hwnd)
	ownerHwnd, _, _ := procGetWindow.Call(hwnd, gwOwner)
	exeBase, aumid := windowsProcessIdentity(winPID)

	winChildSearch.Lock()
	winChildSearch.parentPID = winPID
	winChildSearch.hostedPID = 0
	winChildSearch.hostedHwnd = 0
	winChildSearch.xamlChildHwnd = 0
	winChildSearch.sawCoreWindowHit = false
	procEnumChildWindows.Call(hwnd, winChildSearchCallback(), 0)
	hostedPID := winChildSearch.hostedPID
	hostedHwnd := winChildSearch.hostedHwnd
	xamlChildHwnd := winChildSearch.xamlChildHwnd
	winChildSearch.Unlock()

	// On Windows 11 24H2+, UWP CoreWindow instances under ApplicationFrameHost
	// can sit out-of-band as a top-level HWND positioned immediately above their
	// ApplicationFrameWindow in Z-order rather than as a Win32 child window.
	if className == "ApplicationFrameWindow" && isApplicationFrameHostName(exeBase) && hostedPID == 0 {
		frameRect, hasFrameRect := win32GetWindowRect(hwnd)
		cur := hwnd
		for range maxPrevWalk {
			next, _, _ := procGetWindow.Call(cur, gwHWNDPrev)
			if next == 0 {
				break
			}
			cur = next
			curCls := win32ClassName(cur)
			if curCls == "ApplicationFrameWindow" {
				break
			}
			var curPID uint32
			procGetWindowThreadProcessID.Call(cur, uintptr(unsafe.Pointer(&curPID)))
			curVisRaw, _, _ := procIsWindowVisible.Call(cur)
			curVis := curVisRaw != 0
			if curCls == "Windows.UI.Core.CoreWindow" && curPID != 0 && curPID != winPID {
				curRect, hasCurRect := win32GetWindowRect(cur)
				visCompatible := (!visible || curVis || minimized) && (visible || !curVis)
				if visCompatible && hasFrameRect && hasCurRect && win32RectsIntersect(frameRect, curRect) {
					hostedPID = curPID
					hostedHwnd = cur
					break
				}
				continue
			}
			if curVis && !isTransientWindowsPopupClass(curCls) && !isWindowsShellBackgroundClass(curCls) {
				break
			}
		}
	}

	var hostedExe, hostedAUMID string
	if hostedPID != 0 {
		hostedExe, hostedAUMID = windowsProcessIdentity(hostedPID)
	}

	return windowsWindowIdentity{
		Exists:            true,
		Visible:           visible,
		Minimized:         minimized,
		PID:               int64(winPID),
		ClassName:         className,
		OwnerWindowID:     int64(ownerHwnd),
		ExeBase:           exeBase,
		AUMID:             aumid,
		HostedPID:         int64(hostedPID),
		HostedWindowID:    int64(hostedHwnd),
		HostedExeBase:     hostedExe,
		HostedAUMID:       hostedAUMID,
		XamlChildWindowID: int64(xamlChildHwnd),
	}
}

func windowsPostDialogOKOS(pid, windowID int64) bool {
	if pid <= 0 || windowID <= 0 {
		return false
	}
	hwnd := uintptr(windowID)
	if valid, _, _ := procIsWindow.Call(hwnd); valid == 0 {
		return false
	}
	var actualPID uint32
	procGetWindowThreadProcessID.Call(hwnd, uintptr(unsafe.Pointer(&actualPID)))
	if actualPID == 0 || int64(actualPID) != pid {
		return false
	}
	if enabled, _, _ := procIsWindowEnabled.Call(hwnd); enabled == 0 {
		return false
	}
	if win32ClassName(hwnd) != "#32770" {
		return false
	}
	btnHwnd, _, _ := procGetDlgItem.Call(hwnd, win32IDOK)
	if btnHwnd == 0 {
		return false
	}
	if btnEnabled, _, _ := procIsWindowEnabled.Call(btnHwnd); btnEnabled == 0 {
		return false
	}
	posted, _, _ := procPostMessageW.Call(hwnd, wmCommand, uintptr(win32IDOK), btnHwnd)
	return posted != 0
}

func windowsSystemDirectoryOS() string {
	dir, err := windows.GetSystemWindowsDirectory()
	if err != nil || strings.TrimSpace(dir) == "" {
		return `C:\Windows`
	}
	return strings.TrimSpace(dir)
}

func windowsForegroundWindowOS() (int, int64, error) {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return 0, 0, nil
	}
	var pid uint32
	procGetWindowThreadProcessID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	return int(pid), int64(hwnd), nil
}

func windowsForegroundPIDOS() (int, error) {
	pid, _, err := windowsForegroundWindowOS()
	return pid, err
}

func windowsIsLingerHostPIDOS(pid int) bool {
	if pid <= 0 {
		return false
	}
	if pid == os.Getpid() || pid == os.Getppid() {
		return true
	}
	// Desktop flavors ship as Linger.exe, Linger Canary.exe, Linger Beta.exe.
	exe := strings.ToLower(strings.TrimSpace(windowsProcessExeBaseOS(int64(pid))))
	return strings.HasPrefix(exe, "linger") && strings.HasSuffix(exe, ".exe")
}
