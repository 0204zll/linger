//go:build darwin || linux

package runtimesetup

import (
	"os"
	"os/exec"
	"syscall"
)

func startPTYCommand(cmd *exec.Cmd, slave *os.File) error {
	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid:  true,
		Setctty: true,
		Ctty:    0,
	}
	return cmd.Start()
}

func signalPTYProcessGroup(cmd *exec.Cmd, sig syscall.Signal) {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, sig)
}
