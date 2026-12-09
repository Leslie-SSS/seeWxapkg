package task

import (
	"context"
	"errors"
	"math"
	"time"
)

var ErrTerminalStatusRegression = errors.New("terminal task status cannot regress to a non-terminal status")
var ErrTaskVersionExhausted = errors.New("task update timestamp exhausted")

type Repository interface {
	Create(ctx context.Context, t *Task) error
	Update(ctx context.Context, t *Task) error
	UpdateIfVersion(ctx context.Context, expected TaskVersion, next *Task) (bool, error)
	UpdateTerminalIfVersion(ctx context.Context, expected TaskVersion, next *Task) (bool, error)
	UpdateWithVersion(ctx context.Context, taskID string, expected TaskVersion, mutate func(*Task) error) (bool, error)
	Retry(ctx context.Context, expected TaskVersion, next *Task) (bool, error)
	Get(ctx context.Context, id string) (*Task, error)
}

type TaskVersion struct {
	Status         TaskStatus
	UpdatedAtNanos int64
	Valid          bool
}

func (t *Task) Version() TaskVersion {
	nanos, ok := representableUnixNano(t.versionTime())
	return TaskVersion{
		Status:         t.Status,
		UpdatedAtNanos: nanos,
		Valid:          ok,
	}
}

func AdvanceUpdatedAt(previous, next *Task) error {
	if previous == nil || next == nil {
		return nil
	}
	previousNanos, ok := representableUnixNano(previous.versionTime())
	if !ok {
		return ErrTaskVersionExhausted
	}
	nextNanos, ok := representableUnixNano(next.versionTime())
	if !ok {
		return ErrTaskVersionExhausted
	}
	if nextNanos <= previousNanos {
		if previousNanos == math.MaxInt64 {
			return ErrTaskVersionExhausted
		}
		next.UpdatedAt = time.Unix(0, previousNanos+1).UTC()
	}
	return nil
}

func (t *Task) versionTime() time.Time {
	if t.UpdatedAt.IsZero() {
		return t.CreatedAt
	}
	return t.UpdatedAt
}

func representableUnixNano(value time.Time) (int64, bool) {
	minimum := time.Unix(0, math.MinInt64)
	maximum := time.Unix(0, math.MaxInt64)
	if value.Before(minimum) || value.After(maximum) {
		return 0, false
	}
	return value.UnixNano(), true
}
