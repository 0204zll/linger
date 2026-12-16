//go:build !darwin && !linux && !windows

package webaccess

import "context"

func checkDesktopAvailable(_ []string) error {
	return ErrDesktopUnavailable
}

func openAndReadAnonymousWindow(_ context.Context, _, _, _, _ string, _ []string, _ bool) (windowSnapshot, error) {
	return windowSnapshot{}, ErrDesktopUnavailable
}

func openAndReadLoggedInWindow(_ context.Context, _, _ string, _ []string) (windowSnapshot, error) {
	return windowSnapshot{}, ErrDesktopUnavailable
}
