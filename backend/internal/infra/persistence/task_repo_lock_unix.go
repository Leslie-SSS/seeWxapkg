//go:build !windows

package persistence

import (
	"os"
	"path/filepath"
	"syscall"
)

func lockTaskStateScrub(baseDir string) (func(), error) {
	lockPath := filepath.Join(baseDir, ".task-state.scrub.lock")
	file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		_ = file.Close()
		return nil, err
	}
	return func() {
		_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
		_ = file.Close()
	}, nil
}
