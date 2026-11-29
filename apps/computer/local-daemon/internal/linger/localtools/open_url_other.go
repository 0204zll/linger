//go:build !windows

package localtools

import "errors"

func launchWindowsURL(string) error {
	return errors.New("Windows open_url is only available on Windows")
}
