package persistence

import "github.com/keepbuild/seewxapkg/internal/domain/task"

func allowedTerminalCorrection(current, next task.TaskStatus) bool {
	if current == task.TaskFailed {
		return next == task.TaskFailed
	}
	return next == current || next == task.TaskFailed
}
