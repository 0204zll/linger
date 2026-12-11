//go:build darwin

package runtimesetup

import (
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

func openPTY() (*os.File, *os.File, error) {
	masterFD, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("open /dev/ptmx: %w", err)
	}
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(masterFD), uintptr(unix.TIOCPTYGRANT), 0); errno != 0 {
		_ = unix.Close(masterFD)
		return nil, nil, fmt.Errorf("TIOCPTYGRANT: %w", errno)
	}
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(masterFD), uintptr(unix.TIOCPTYUNLK), 0); errno != 0 {
		_ = unix.Close(masterFD)
		return nil, nil, fmt.Errorf("TIOCPTYUNLK: %w", errno)
	}
	var nameBuf [128]byte
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(masterFD), uintptr(unix.TIOCPTYGNAME), uintptr(unsafe.Pointer(&nameBuf[0]))); errno != 0 { //nolint:gosec // G103: TIOCPTYGNAME writes a NUL-terminated slave device path into this fixed 128-byte stack buffer
		_ = unix.Close(masterFD)
		return nil, nil, fmt.Errorf("TIOCPTYGNAME: %w", errno)
	}
	slaveName := unix.ByteSliceToString(nameBuf[:])
	slaveFD, err := unix.Open(slaveName, unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if err != nil {
		_ = unix.Close(masterFD)
		return nil, nil, fmt.Errorf("open slave pty %s: %w", slaveName, err)
	}
	_ = unix.IoctlSetWinsize(slaveFD, unix.TIOCSWINSZ, &unix.Winsize{Row: 60, Col: 200})
	return os.NewFile(uintptr(masterFD), "/dev/ptmx"), os.NewFile(uintptr(slaveFD), slaveName), nil
}
