//go:build !darwin && !linux

package runtimesetup

import (
	"os"
	"os/exec"
	"syscall"
)

func openPTY() (*os.File, *os.File, error) {
	return nil, nil, errPTYUnsupported
}

func startPTYCommand(*exec.Cmd, *os.File) error {
	return errPTYUnsupported
}

func signalPTYProcessGroup(*exec.Cmd, syscall.Signal) {}
