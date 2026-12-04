//go:build !windows

package main

// platformEntry handles the Windows-only helper subcommands; elsewhere every
// argument list is a Daemon launch.
func platformEntry([]string) (bool, error) { return false, nil }

// protectDesktopDirectories strips inherited Windows ACLs from Desktop-written
// config and credential directories; POSIX relies on owner-only mode bits.
func protectDesktopDirectories(string, string) error { return nil }
