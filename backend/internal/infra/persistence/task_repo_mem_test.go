package persistence

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
)

func TestMemoryTaskRepoTerminalStateIsMonotonicExceptExplicitRetry(t *testing.T) {
	ctx := context.Background()
	repo := NewMemoryTaskRepo()
	current := &task.Task{ID: "memory-terminal", Status: task.TaskCompleted, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repo.Create(ctx, current); err != nil {
		t.Fatal(err)
	}
	regression := current.Clone()
	regression.Status = task.TaskPackaging
	if err := repo.Update(ctx, regression); !errors.Is(err, task.ErrTerminalStatusRegression) {
		t.Fatalf("terminal update error=%v, want regression rejection", err)
	}
	if updated, err := repo.UpdateIfVersion(ctx, current.Version(), regression); updated || !errors.Is(err, task.ErrTerminalStatusRegression) {
		t.Fatalf("terminal CAS updated=%v err=%v, want regression rejection", updated, err)
	}
	retry := current.Clone()
	retry.Status = task.TaskQueued
	if updated, err := repo.Retry(ctx, current.Version(), retry); err != nil || !updated {
		t.Fatalf("explicit retry updated=%v err=%v", updated, err)
	}
}

func TestMemoryTaskRepoDeletesExpiredMetadata(t *testing.T) {
	repo := NewMemoryTaskRepo().(*memoryTaskRepo)
	now := time.Now()
	for _, current := range []*task.Task{
		{ID: "expired", CreatedAt: now.Add(-48 * time.Hour), UpdatedAt: now.Add(-48 * time.Hour)},
		{ID: "active", CreatedAt: now, UpdatedAt: now},
	} {
		if err := repo.Create(context.Background(), current); err != nil {
			t.Fatal(err)
		}
	}
	if removed := repo.deleteUpdatedBefore(now.Add(-24 * time.Hour)); removed != 1 {
		t.Fatalf("removed %d tasks, want 1", removed)
	}
	if _, err := repo.Get(context.Background(), "expired"); !errors.Is(err, ErrTaskNotFound) {
		t.Fatalf("expired metadata remains: %v", err)
	}
	if _, err := repo.Get(context.Background(), "active"); err != nil {
		t.Fatalf("active metadata was removed: %v", err)
	}
}
