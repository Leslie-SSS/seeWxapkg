//go:build windows

package persistence

import (
	"context"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

func lockTaskStateScrub(baseDir string) (func(), error) {
	return lockWindowsFile(filepath.Join(baseDir, ".task-state.scrub.lock"))
}

func lockTaskFile(taskPath string) (func(), error) {
	return lockWindowsFileContext(context.Background(), taskLockPath(taskPath))
}

func lockTaskFileContext(ctx context.Context, taskPath string) (func(), error) {
	return lockWindowsFileContext(ctx, taskLockPath(taskPath))
}

func lockWindowsFile(path string) (func(), error) {
	return lockWindowsFileContext(context.Background(), path)
}

func lockWindowsFileContext(ctx context.Context, path string) (func(), error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	var overlapped *windows.Overlapped
	for {
		candidate := &windows.Overlapped{}
		err := windows.LockFileEx(windows.Handle(file.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, candidate)
		if err == nil {
			overlapped = candidate
			break
		}
		if err != windows.ERROR_LOCK_VIOLATION {
			_ = file.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			_ = file.Close()
			return nil, ctx.Err()
		case <-ticker.C:
		}
	}
	return func() {
		_ = windows.UnlockFileEx(windows.Handle(file.Fd()), 0, 1, 0, overlapped)
		_ = file.Close()
	}, nil
}
