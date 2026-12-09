package persistence

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
)

func TestStartRetentionJanitorRemovesExpiredMemoryRecords(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	repo := NewMemoryTaskRepo()
	now := time.Now()
	expired := &task.Task{ID: "expired", CreatedAt: now.Add(-2 * time.Hour), UpdatedAt: now.Add(-2 * time.Hour)}
	active := &task.Task{ID: "active", CreatedAt: now, UpdatedAt: now}
	for _, current := range []*task.Task{expired, active} {
		if err := repo.Create(ctx, current); err != nil {
			t.Fatal(err)
		}
	}
	StartRetentionJanitor(ctx, repo, 1)
	if _, err := repo.Get(ctx, expired.ID); !errors.Is(err, ErrTaskNotFound) {
		t.Fatalf("expired task remains: %v", err)
	}
	if _, err := repo.Get(ctx, active.ID); err != nil {
		t.Fatalf("active task removed: %v", err)
	}
}
