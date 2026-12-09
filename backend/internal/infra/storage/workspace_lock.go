package storage

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

var ErrTaskWorkspaceBusy = errors.New("task workspace is owned by another worker")

const workspaceLockShards = 1024

// LockTaskWorkspace serializes filesystem side effects for tasks sharing a shard.
func LockTaskWorkspace(ctx context.Context, base, taskID string) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if taskID == "" || taskID == "." || taskID == ".." || filepath.Base(taskID) != taskID {
		return nil, os.ErrInvalid
	}
	if err := os.MkdirAll(base, 0700); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(base, ".worker-locks"), 0700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(taskWorkspaceLockPath(base, taskID), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		err = lockTaskWorkspaceFile(file)
		if err == nil {
			break
		}
		if !errors.Is(err, ErrTaskWorkspaceBusy) {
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
		_ = unlockTaskWorkspaceFile(file)
		_ = file.Close()
	}, nil
}

func TryLockTaskWorkspace(base, taskID string) (func(), error) {
	if taskID == "" || taskID == "." || taskID == ".." || filepath.Base(taskID) != taskID {
		return nil, os.ErrInvalid
	}
	if err := os.MkdirAll(filepath.Join(base, ".worker-locks"), 0700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(taskWorkspaceLockPath(base, taskID), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := lockTaskWorkspaceFile(file); err != nil {
		_ = file.Close()
		return nil, err
	}
	return func() {
		_ = unlockTaskWorkspaceFile(file)
		_ = file.Close()
	}, nil
}

func taskWorkspaceLockPath(base, taskID string) string {
	digest := sha256.Sum256([]byte(taskID))
	shard := uint16(digest[0])<<8 | uint16(digest[1])
	return filepath.Join(base, ".worker-locks", fmt.Sprintf("shard-%04d.lock", shard%workspaceLockShards))
}
