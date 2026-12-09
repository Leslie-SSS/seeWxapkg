//go:build !windows

package storage

import (
	"os"
	"syscall"
)

func lockTaskWorkspaceFile(file *os.File) error {
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		if err == syscall.EWOULDBLOCK || err == syscall.EAGAIN {
			return ErrTaskWorkspaceBusy
		}
		return err
	}
	return nil
}

func unlockTaskWorkspaceFile(file *os.File) error {
	return syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
}
