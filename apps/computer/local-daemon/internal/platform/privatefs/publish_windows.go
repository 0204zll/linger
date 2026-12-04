package privatefs

import (
	"errors"
	"os"
	"time"

	"golang.org/x/sys/windows"
)

var (
	renameFile        = os.Rename
	replaceRetryDelay = []time.Duration{
		20 * time.Millisecond,
		40 * time.Millisecond,
		80 * time.Millisecond,
		120 * time.Millisecond,
		200 * time.Millisecond,
	}
)

func publishExclusive(source, destination string) error {
	srcPath, err := win32LocalExtendedPath(source)
	if err != nil {
		return err
	}
	dstPath, err := win32LocalExtendedPath(destination)
	if err != nil {
		return err
	}
	from, err := windows.UTF16PtrFromString(srcPath)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(dstPath)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(from, to, windows.MOVEFILE_WRITE_THROUGH)
}

// ReplaceFile atomically moves source onto destination, retrying briefly when
// antivirus scanners or concurrent readers hold a transient sharing lock.
func ReplaceFile(source, destination string) error {
	var err error
	for attempt := 0; ; attempt++ {
		err = renameFile(source, destination)
		if err == nil {
			return nil
		}
		if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return err
		}
		if attempt >= len(replaceRetryDelay) {
			return err
		}
		time.Sleep(replaceRetryDelay[attempt])
	}
}
