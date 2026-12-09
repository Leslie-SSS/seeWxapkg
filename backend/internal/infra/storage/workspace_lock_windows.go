//go:build windows

package storage

import (
	"os"

	"golang.org/x/sys/windows"
)

func lockTaskWorkspaceFile(file *os.File) error {
	overlapped := &windows.Overlapped{}
	if err := windows.LockFileEx(windows.Handle(file.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, overlapped); err != nil {
		if err == windows.ERROR_LOCK_VIOLATION {
			return ErrTaskWorkspaceBusy
		}
		return err
	}
	return nil
}

func unlockTaskWorkspaceFile(file *os.File) error {
	return windows.UnlockFileEx(windows.Handle(file.Fd()), 0, 1, 0, &windows.Overlapped{})
}
