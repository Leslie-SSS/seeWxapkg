package persistence

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
)

var ErrTaskNotFound = errors.New("task not found")

type memoryTaskRepo struct {
	mu    sync.RWMutex
	tasks map[string]*task.Task
}

func NewMemoryTaskRepo() task.Repository {
	return &memoryTaskRepo{
		tasks: make(map[string]*task.Task),
	}
}

func (r *memoryTaskRepo) Create(_ context.Context, t *task.Task) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.tasks[t.ID] = t.Clone()
	return nil
}

func (r *memoryTaskRepo) Update(_ context.Context, t *task.Task) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if current, ok := r.tasks[t.ID]; ok && current.Status.IsTerminal() && t.Status != current.Status {
		return task.ErrTerminalStatusRegression
	} else if ok {
		if err := task.AdvanceUpdatedAt(current, t); err != nil {
			return err
		}
	}
	r.tasks[t.ID] = t.Clone()
	return nil
}

func (r *memoryTaskRepo) UpdateIfVersion(_ context.Context, expected task.TaskVersion, next *task.Task) (bool, error) {
	if next == nil || !expected.Valid {
		return false, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	current, ok := r.tasks[next.ID]
	if !ok || current.Version() != expected {
		return false, nil
	}
	if current.Status.IsTerminal() && next.Status != current.Status {
		return false, task.ErrTerminalStatusRegression
	}
	if err := task.AdvanceUpdatedAt(current, next); err != nil {
		return false, err
	}
	r.tasks[next.ID] = next.Clone()
	return true, nil
}

func (r *memoryTaskRepo) Retry(_ context.Context, expected task.TaskVersion, next *task.Task) (bool, error) {
	if next == nil || !expected.Valid {
		return false, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	current, ok := r.tasks[next.ID]
	if !ok || current.Version() != expected || current.Status == task.TaskQueued || next.Status != task.TaskQueued {
		return false, nil
	}
	if err := task.AdvanceUpdatedAt(current, next); err != nil {
		return false, err
	}
	r.tasks[next.ID] = next.Clone()
	return true, nil
}

func (r *memoryTaskRepo) UpdateTerminalIfVersion(_ context.Context, expected task.TaskVersion, next *task.Task) (bool, error) {
	if next == nil || !expected.Valid {
		return false, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	current, ok := r.tasks[next.ID]
	if !ok || current.Version() != expected || !expected.Status.IsTerminal() || !next.Status.IsTerminal() {
		return false, nil
	}
	if !allowedTerminalCorrection(current.Status, next.Status) {
		return false, nil
	}
	if err := task.AdvanceUpdatedAt(current, next); err != nil {
		return false, err
	}
	r.tasks[next.ID] = next.Clone()
	return true, nil
}

func (r *memoryTaskRepo) UpdateWithVersion(_ context.Context, taskID string, expected task.TaskVersion, mutate func(*task.Task) error) (bool, error) {
	if !expected.Valid || mutate == nil {
		return false, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	current, ok := r.tasks[taskID]
	if !ok || current.Version() != expected {
		return false, nil
	}
	candidate := current.Clone()
	if err := mutate(candidate); err != nil {
		return false, err
	}
	if current.Status.IsTerminal() && candidate.Status != current.Status {
		return false, task.ErrTerminalStatusRegression
	}
	if err := task.AdvanceUpdatedAt(current, candidate); err != nil {
		return false, err
	}
	r.tasks[taskID] = candidate.Clone()
	return true, nil
}

func (r *memoryTaskRepo) Get(_ context.Context, id string) (*task.Task, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	current, ok := r.tasks[id]
	if !ok {
		return nil, ErrTaskNotFound
	}
	return current.Clone(), nil
}

func (r *memoryTaskRepo) deleteUpdatedBefore(before time.Time) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	removed := 0
	for id, current := range r.tasks {
		updatedAt := current.UpdatedAt
		if updatedAt.IsZero() {
			updatedAt = current.CreatedAt
		}
		if !updatedAt.IsZero() && updatedAt.Before(before) {
			delete(r.tasks, id)
			removed++
		}
	}
	return removed
}
