package persistence

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
)

func FuzzMemoryTaskRepoPreservesTerminalMonotonicity(f *testing.F) {
	f.Add([]byte{0, 13, 1, 2, 4, 0})
	f.Add([]byte{2, 15, 3, 15, 1, 1, 0, 0})
	f.Add([]byte{1, 14, 0, 15, 4, 15})
	f.Fuzz(func(t *testing.T, operations []byte) {
		if len(operations) > 256 {
			operations = operations[:256]
		}
		for _, repoKind := range []string{"memory", "file"} {
			t.Run(repoKind, func(t *testing.T) {
				ctx := context.Background()
				var repo task.Repository
				if repoKind == "memory" {
					repo = NewMemoryTaskRepo()
				} else {
					repo = newTestFileTaskRepo(t, filepath.Join(t.TempDir(), "state"))
				}
				current := &task.Task{ID: "fuzz", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
				if err := repo.Create(ctx, current); err != nil {
					t.Fatal(err)
				}
				for index := 0; index+1 < len(operations); index += 2 {
					loaded, err := repo.Get(ctx, current.ID)
					if err != nil {
						t.Fatal(err)
					}
					target := task.AllTaskStatuses[int(operations[index+1])%len(task.AllTaskStatuses)].Status
					next := loaded.Clone()
					next.Status = target
					op := int(operations[index]) % 5
					updated := false
					switch op {
					case 0:
						err = repo.Update(ctx, next)
						updated = err == nil
					case 1:
						updated, err = repo.UpdateIfVersion(ctx, loaded.Version(), next)
					case 2:
						updated, err = repo.Retry(ctx, loaded.Version(), next)
					case 3:
						updated, err = repo.UpdateTerminalIfVersion(ctx, loaded.Version(), next)
					case 4:
						updated, err = repo.UpdateWithVersion(ctx, loaded.ID, loaded.Version(), func(candidate *task.Task) error {
							candidate.Status = target
							return nil
						})
					}
					if err != nil && !errors.Is(err, task.ErrTerminalStatusRegression) {
						t.Fatalf("op=%d error=%v", op, err)
					}
					if !updated {
						continue
					}
					stored, err := repo.Get(ctx, loaded.ID)
					if err != nil {
						t.Fatal(err)
					}
					if stored.UpdatedAt.UnixNano() <= loaded.UpdatedAt.UnixNano() {
						t.Fatalf("op=%d did not advance version time: before=%d after=%d",
							op, loaded.UpdatedAt.UnixNano(), stored.UpdatedAt.UnixNano())
					}
					allowedCorrection := op == 3 && stored.Status == task.TaskFailed
					if op != 2 && loaded.Status.IsTerminal() && stored.Status != loaded.Status && !allowedCorrection {
						t.Fatalf("op=%d changed terminal %s to %s", op, loaded.Status, stored.Status)
					}
					if op != 2 && loaded.Status == task.TaskFailed && stored.Status != task.TaskFailed {
						t.Fatalf("op=%d upgraded failed to %s", op, stored.Status)
					}
				}
			})
		}
	})
}
