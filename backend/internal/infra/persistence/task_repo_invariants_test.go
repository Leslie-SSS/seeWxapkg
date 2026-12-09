package persistence

import (
	"context"
	"errors"
	"math"
	"path/filepath"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
)

func TestTransactionalUpdateCannotRegressTerminalState(t *testing.T) {
	for _, repoKind := range []string{"memory", "file"} {
		t.Run(repoKind, func(t *testing.T) {
			ctx := context.Background()
			var repo task.Repository
			if repoKind == "memory" {
				repo = NewMemoryTaskRepo()
			} else {
				repo = newTestFileTaskRepo(t, filepath.Join(t.TempDir(), "task-state"))
			}
			current := &task.Task{ID: "terminal-transaction", Status: task.TaskCompleted, CreatedAt: time.Now(), UpdatedAt: time.Now()}
			if err := repo.Create(ctx, current); err != nil {
				t.Fatal(err)
			}
			updated, err := repo.UpdateWithVersion(ctx, current.ID, current.Version(), func(candidate *task.Task) error {
				candidate.Status = task.TaskPackaging
				return nil
			})
			if updated || !errors.Is(err, task.ErrTerminalStatusRegression) {
				t.Fatalf("terminal regression updated=%v err=%v", updated, err)
			}
			persisted, err := repo.Get(ctx, current.ID)
			if err != nil || persisted.Status != task.TaskCompleted {
				t.Fatalf("persisted regression: task=%#v err=%v", persisted, err)
			}
		})
	}
}

func TestTerminalCorrectionCannotUpgradeFailure(t *testing.T) {
	for _, repoKind := range []string{"memory", "file"} {
		t.Run(repoKind, func(t *testing.T) {
			ctx := context.Background()
			var repo task.Repository
			if repoKind == "memory" {
				repo = NewMemoryTaskRepo()
			} else {
				repo = newTestFileTaskRepo(t, filepath.Join(t.TempDir(), "task-state"))
			}
			current := &task.Task{ID: "terminal-correction", Status: task.TaskFailed, CreatedAt: time.Now(), UpdatedAt: time.Now()}
			if err := repo.Create(ctx, current); err != nil {
				t.Fatal(err)
			}
			upgraded := current.Clone()
			upgraded.Status = task.TaskCompleted
			if updated, err := repo.UpdateTerminalIfVersion(ctx, current.Version(), upgraded); err != nil || updated {
				t.Fatalf("failed-to-completed correction updated=%v err=%v", updated, err)
			}
			downgraded := &task.Task{ID: "terminal-downgrade", Status: task.TaskCompleted, CreatedAt: time.Now(), UpdatedAt: time.Now()}
			if err := repo.Create(ctx, downgraded); err != nil {
				t.Fatal(err)
			}
			failed := downgraded.Clone()
			failed.Status = task.TaskFailed
			if updated, err := repo.UpdateTerminalIfVersion(ctx, downgraded.Version(), failed); err != nil || !updated {
				t.Fatalf("completed-to-failed correction updated=%v err=%v", updated, err)
			}
		})
	}
}

func TestGenericUpdatesCannotChangeTerminalState(t *testing.T) {
	for _, repoKind := range []string{"memory", "file"} {
		t.Run(repoKind, func(t *testing.T) {
			ctx := context.Background()
			var repo task.Repository
			if repoKind == "memory" {
				repo = NewMemoryTaskRepo()
			} else {
				repo = newTestFileTaskRepo(t, filepath.Join(t.TempDir(), "task-state"))
			}
			current := &task.Task{ID: "terminal-generic-update", Status: task.TaskCompleted, CreatedAt: time.Now(), UpdatedAt: time.Now()}
			if err := repo.Create(ctx, current); err != nil {
				t.Fatal(err)
			}
			changed := current.Clone()
			changed.Status = task.TaskFailed
			if err := repo.Update(ctx, changed); !errors.Is(err, task.ErrTerminalStatusRegression) {
				t.Fatalf("unconditional update error=%v", err)
			}
			if updated, err := repo.UpdateIfVersion(ctx, current.Version(), changed); updated || !errors.Is(err, task.ErrTerminalStatusRegression) {
				t.Fatalf("versioned update updated=%v err=%v", updated, err)
			}
			persisted, err := repo.Get(ctx, current.ID)
			if err != nil || persisted.Status != task.TaskCompleted {
				t.Fatalf("generic update changed terminal state: task=%#v err=%v", persisted, err)
			}
		})
	}
}

func TestRepositoriesRejectVersionExhaustionWithoutWriting(t *testing.T) {
	for _, repoKind := range []string{"memory", "file"} {
		t.Run(repoKind, func(t *testing.T) {
			ctx := context.Background()
			var repo task.Repository
			if repoKind == "memory" {
				repo = NewMemoryTaskRepo()
			} else {
				repo = newTestFileTaskRepo(t, filepath.Join(t.TempDir(), "task-state"))
			}
			current := &task.Task{
				ID:        "version-exhausted",
				Status:    task.TaskQueued,
				CreatedAt: time.Unix(0, math.MaxInt64).UTC(),
				UpdatedAt: time.Unix(0, math.MaxInt64).UTC(),
			}
			if err := repo.Create(ctx, current); err != nil {
				t.Fatal(err)
			}
			next := current.Clone()
			next.Status = task.TaskClassifying
			if err := repo.Update(ctx, next); !errors.Is(err, task.ErrTaskVersionExhausted) {
				t.Fatalf("update error=%v", err)
			}
			if updated, err := repo.UpdateIfVersion(ctx, current.Version(), next); updated || !errors.Is(err, task.ErrTaskVersionExhausted) {
				t.Fatalf("versioned update updated=%v err=%v", updated, err)
			}
			persisted, err := repo.Get(ctx, current.ID)
			if err != nil || persisted.Status != task.TaskQueued || persisted.Version() != current.Version() {
				t.Fatalf("failed update mutated state: task=%#v err=%v", persisted, err)
			}
		})
	}
}
