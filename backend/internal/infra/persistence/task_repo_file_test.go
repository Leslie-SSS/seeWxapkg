package persistence

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
	"github.com/keepbuild/seewxapkg/internal/infra/storage"
)

func newTestFileTaskRepo(t *testing.T, baseDir string) task.Repository {
	t.Helper()
	repo, err := NewFileTaskRepo(baseDir)
	if err != nil {
		t.Fatal(err)
	}
	return repo
}

func TestFileTaskRepoCASPreventsTerminalRegressionAcrossInstances(t *testing.T) {
	baseDir := t.TempDir()
	repoA := newTestFileTaskRepo(t, baseDir)
	repoB := newTestFileTaskRepo(t, baseDir)
	ctx := context.Background()
	initial := &task.Task{ID: "task-terminal-cas", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repoA.Create(ctx, initial); err != nil {
		t.Fatal(err)
	}
	staleA, err := repoA.Get(ctx, initial.ID)
	if err != nil {
		t.Fatal(err)
	}
	staleB, err := repoB.Get(ctx, initial.ID)
	if err != nil {
		t.Fatal(err)
	}
	staleVersion := staleB.Version()
	terminal := staleA.Clone()
	terminal.Status = task.TaskCompleted
	if updated, err := repoA.UpdateIfVersion(ctx, staleA.Version(), terminal); err != nil || !updated {
		t.Fatalf("terminal CAS updated=%v err=%v", updated, err)
	}
	staleB.Status = task.TaskPackaging
	if updated, err := repoB.UpdateIfVersion(ctx, staleVersion, staleB); updated || !errors.Is(err, task.ErrTerminalStatusRegression) {
		t.Fatalf("stale CAS updated=%v err=%v, want terminal-regression rejection", updated, err)
	}
	if err := repoB.Update(ctx, staleB); !errors.Is(err, task.ErrTerminalStatusRegression) {
		t.Fatalf("unconditional stale update error=%v, want terminal-regression rejection", err)
	}
	current, err := repoA.Get(ctx, initial.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.Status != task.TaskCompleted {
		t.Fatalf("persisted status regressed to %q", current.Status)
	}
}

func TestFileTaskRepoRetryCASAllowsOnlyTerminalToQueued(t *testing.T) {
	baseDir := t.TempDir()
	repo := newTestFileTaskRepo(t, baseDir)
	ctx := context.Background()
	current := &task.Task{ID: "task-retry-cas", Status: task.TaskFailed, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repo.Create(ctx, current); err != nil {
		t.Fatal(err)
	}
	retry := current.Clone()
	retry.Status = task.TaskQueued
	wrongVersion := current.Version()
	wrongVersion.Status = task.TaskCompleted
	if updated, err := repo.Retry(ctx, wrongVersion, retry); err != nil || updated {
		t.Fatalf("retry with wrong expected state updated=%v err=%v", updated, err)
	}
	if updated, err := repo.Retry(ctx, current.Version(), retry); err != nil || !updated {
		t.Fatalf("valid terminal retry updated=%v err=%v", updated, err)
	}
	loaded, err := repo.Get(ctx, current.ID)
	if err != nil || loaded.Status != task.TaskQueued {
		t.Fatalf("retry state = %v, err=%v", loaded, err)
	}
	if updated, err := repo.Retry(ctx, current.Version(), retry); err != nil || updated {
		t.Fatalf("replayed retry updated=%v err=%v, want stale conflict", updated, err)
	}
}

func TestFileTaskRepoVersionCASRejectsABAStatusAfterRetry(t *testing.T) {
	baseDir := t.TempDir()
	repoA := newTestFileTaskRepo(t, baseDir)
	repoB := newTestFileTaskRepo(t, baseDir)
	ctx := context.Background()
	initial := &task.Task{ID: "task-version-aba", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repoA.Create(ctx, initial); err != nil {
		t.Fatal(err)
	}
	stale, err := repoB.Get(ctx, initial.ID)
	if err != nil {
		t.Fatal(err)
	}
	oldVersion := stale.Version()
	terminal := stale.Clone()
	terminal.Status = task.TaskCompleted
	if updated, err := repoA.UpdateIfVersion(ctx, oldVersion, terminal); err != nil || !updated {
		t.Fatalf("terminal update updated=%v err=%v", updated, err)
	}
	retry := terminal.Clone()
	retry.Status = task.TaskQueued
	if updated, err := repoA.Retry(ctx, terminal.Version(), retry); err != nil || !updated {
		t.Fatalf("retry updated=%v err=%v", updated, err)
	}
	stale.Status = task.TaskClassifying
	if updated, err := repoB.UpdateIfVersion(ctx, oldVersion, stale); err != nil || updated {
		t.Fatalf("ABA stale writer updated=%v err=%v, want version conflict", updated, err)
	}
	current, err := repoA.Get(ctx, initial.ID)
	if err != nil || current.Status != task.TaskQueued || current.UpdatedAt.UnixNano() <= oldVersion.UpdatedAtNanos {
		t.Fatalf("retry state changed by stale writer: task=%#v err=%v", current, err)
	}
}

func TestTaskRepositoryVersionCASAllowsExactlyOneConcurrentWriter(t *testing.T) {
	for _, repoKind := range []string{"memory", "file"} {
		t.Run(repoKind, func(t *testing.T) {
			ctx := context.Background()
			baseDir := t.TempDir()
			var repositories []task.Repository
			if repoKind == "memory" {
				shared := NewMemoryTaskRepo()
				repositories = []task.Repository{shared, shared}
			} else {
				repositories = []task.Repository{
					newTestFileTaskRepo(t, baseDir),
					newTestFileTaskRepo(t, baseDir),
				}
			}
			initial := &task.Task{ID: "task-cas-race", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
			if err := repositories[0].Create(ctx, initial); err != nil {
				t.Fatal(err)
			}
			version := initial.Version()
			start := make(chan struct{})
			results := make(chan error, 2)
			for index, repository := range repositories {
				go func(index int, repository task.Repository) {
					<-start
					candidate := initial.Clone()
					candidate.Status = []task.TaskStatus{task.TaskClassifying, task.TaskDecrypting}[index]
					candidate.CurrentMessage = fmt.Sprintf("writer-%d", index)
					updated, err := repository.UpdateIfVersion(ctx, version, candidate)
					if err != nil {
						results <- err
						return
					}
					if updated {
						results <- nil
					} else {
						results <- errCASLost
					}
				}(index, repository)
			}
			close(start)
			first, second := <-results, <-results
			wins := 0
			for _, result := range []error{first, second} {
				if result == nil {
					wins++
				} else if !errors.Is(result, errCASLost) {
					t.Fatalf("CAS writer failed unexpectedly: %v", result)
				}
			}
			if wins != 1 {
				t.Fatalf("CAS winner count=%d, want exactly one (results %v, %v)", wins, first, second)
			}
		})
	}
}

var errCASLost = errors.New("CAS version already advanced")

func TestFileTaskRepoRetryClaimsNonQueuedCheckpointOnlyOnce(t *testing.T) {
	baseDir := t.TempDir()
	repoA := newTestFileTaskRepo(t, baseDir)
	repoB := newTestFileTaskRepo(t, baseDir)
	ctx := context.Background()
	current := &task.Task{ID: "task-retry-claim", Status: task.TaskRecoveringJS, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repoA.Create(ctx, current); err != nil {
		t.Fatal(err)
	}
	workerA, err := repoA.Get(ctx, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	workerB, err := repoB.Get(ctx, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	workerA.Status = task.TaskQueued
	workerA.UpdatedAt = time.Now().Add(time.Second)
	if updated, err := repoA.Retry(ctx, current.Version(), workerA); err != nil || !updated {
		t.Fatalf("checkpoint retry claim updated=%v err=%v", updated, err)
	}
	workerB.Status = task.TaskQueued
	if updated, err := repoB.Retry(ctx, workerB.Version(), workerB); err != nil || updated {
		t.Fatalf("stale duplicate retry claim updated=%v err=%v", updated, err)
	}
	persisted, err := repoA.Get(ctx, current.ID)
	if err != nil || persisted.UpdatedAt.UnixNano() != workerA.UpdatedAt.UnixNano() {
		t.Fatalf("persisted retry claimant changed: task=%#v err=%v", persisted, err)
	}
}

func TestUpdateWithVersionSkipsMutationForStaleWriter(t *testing.T) {
	for _, kind := range []string{"memory", "file"} {
		t.Run(kind, func(t *testing.T) {
			ctx := context.Background()
			var repo task.Repository
			if kind == "memory" {
				repo = NewMemoryTaskRepo()
			} else {
				repo = newTestFileTaskRepo(t, t.TempDir())
			}
			initial := &task.Task{ID: "task-transaction", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
			if err := repo.Create(ctx, initial); err != nil {
				t.Fatal(err)
			}
			staleVersion := initial.Version()
			newer := initial.Clone()
			newer.Status = task.TaskCompleted
			if updated, err := repo.UpdateIfVersion(ctx, staleVersion, newer); err != nil || !updated {
				t.Fatalf("install winner updated=%v err=%v", updated, err)
			}
			mutated := false
			updated, err := repo.UpdateWithVersion(ctx, initial.ID, staleVersion, func(*task.Task) error {
				mutated = true
				return nil
			})
			if err != nil || updated || mutated {
				t.Fatalf("stale transaction updated=%v mutated=%v err=%v", updated, mutated, err)
			}
		})
	}
}

func TestUpdateWithVersionDoesNotPersistWhenMutationFails(t *testing.T) {
	ctx := context.Background()
	repo := NewMemoryTaskRepo()
	initial := &task.Task{ID: "task-transaction-error", Status: task.TaskPackaging, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repo.Create(ctx, initial); err != nil {
		t.Fatal(err)
	}
	updateErr := errors.New("side effect failed")
	updated, err := repo.UpdateWithVersion(ctx, initial.ID, initial.Version(), func(candidate *task.Task) error {
		candidate.Status = task.TaskCompleted
		return updateErr
	})
	if updated || !errors.Is(err, updateErr) {
		t.Fatalf("transaction updated=%v err=%v", updated, err)
	}
	current, err := repo.Get(ctx, initial.ID)
	if err != nil || current.Status != task.TaskPackaging {
		t.Fatalf("failed transaction changed repository task: %#v err=%v", current, err)
	}
}

func TestFileTaskRepoGetWaitsForVersionedMutation(t *testing.T) {
	baseDir := t.TempDir()
	repoA := newTestFileTaskRepo(t, baseDir)
	repoB := newTestFileTaskRepo(t, baseDir)
	ctx := context.Background()
	initial := &task.Task{ID: "task-transaction-read", Status: task.TaskPackaging, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repoA.Create(ctx, initial); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	transactionDone := make(chan error, 1)
	go func() {
		_, err := repoA.UpdateWithVersion(ctx, initial.ID, initial.Version(), func(candidate *task.Task) error {
			close(started)
			<-release
			candidate.Status = task.TaskCompleted
			return nil
		})
		transactionDone <- err
	}()
	<-started
	readDone := make(chan *task.Task, 1)
	go func() {
		current, _ := repoB.Get(ctx, initial.ID)
		readDone <- current
	}()
	select {
	case current := <-readDone:
		t.Fatalf("read escaped active transaction and saw intermediate state %q", current.Status)
	case <-time.After(25 * time.Millisecond):
	}
	close(release)
	if err := <-transactionDone; err != nil {
		t.Fatal(err)
	}
	if current := <-readDone; current == nil || current.Status != task.TaskCompleted {
		t.Fatalf("read after transaction = %#v, want completed", current)
	}
}

func TestFileTaskRepoMissingLookupsUseBoundedLockFiles(t *testing.T) {
	baseDir := t.TempDir()
	repo := newTestFileTaskRepo(t, baseDir)
	for index := range 512 {
		if _, err := repo.Get(context.Background(), fmt.Sprintf("missing-task-%d", index)); !errors.Is(err, ErrTaskNotFound) {
			t.Fatalf("missing task %d: got %v", index, err)
		}
	}
	entries, err := os.ReadDir(baseDir)
	if err != nil {
		t.Fatal(err)
	}
	locks := 0
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".task-lock-") {
			locks++
		}
		if strings.HasSuffix(entry.Name(), ".json.lock") {
			t.Fatalf("per-task lock file leaked: %s", entry.Name())
		}
	}
	if locks > 64 {
		t.Fatalf("missing lookups created %d locks; want at most 64", locks)
	}
}

func TestFileTaskRepoGetSeesExternalUpdates(t *testing.T) {
	baseDir := t.TempDir()
	repoA := newTestFileTaskRepo(t, baseDir)
	repoB := newTestFileTaskRepo(t, baseDir)

	now := time.Now()
	current := &task.Task{
		ID:        "task-1",
		Status:    task.TaskQueued,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if err := repoA.Create(context.Background(), current); err != nil {
		t.Fatalf("Create returned error: %v", err)
	}

	loaded, err := repoB.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatalf("Get returned error: %v", err)
	}
	if loaded.Status != task.TaskQueued {
		t.Fatalf("expected queued, got %s", loaded.Status)
	}

	current.Status = task.TaskCompleted
	current.UpdatedAt = time.Now()
	if err := repoA.Update(context.Background(), current); err != nil {
		t.Fatalf("Update returned error: %v", err)
	}

	reloaded, err := repoB.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatalf("Get returned error: %v", err)
	}
	if reloaded.Status != task.TaskCompleted {
		t.Fatalf("expected completed after external update, got %s", reloaded.Status)
	}
}

func TestFileTaskRepoRejectsInvalidTaskID(t *testing.T) {
	repo := newTestFileTaskRepo(t, t.TempDir())
	for _, id := range []string{"", "../escape", "nested/task", ".."} {
		if err := repo.Create(context.Background(), &task.Task{ID: id}); err == nil {
			t.Fatalf("expected task id %q to be rejected", id)
		}
		if _, err := repo.Get(context.Background(), id); err == nil {
			t.Fatalf("expected Get to reject task id %q", id)
		}
	}
}

func TestFileTaskRepoScrubsLegacySensitiveFieldsOnStartup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not expose Unix permission bits")
	}
	baseDir := t.TempDir()
	path := filepath.Join(baseDir, "11111111-1111-4111-8111-111111111111.json")
	legacy := []byte(`{
  "id": "11111111-1111-4111-8111-111111111111",
  "status": "completed",
  "requestedOptions": {
    "appId": "wx0123456789abcdef",
    "originalFileName": "private.wxapkg",
    "originalFileSize": 123,
    "beautify": true
  },
	"stages": [{"metrics": {
		"fileCount": 2,
		"zipPath": "/data/output/private.zip",
		"reportPath": "/data/tasks/private/report.json",
		"workspacePath": "/data/tasks/private"
	}}],
  "nested": {"APP_ID": "another-secret"}
}`)
	if err := os.WriteFile(path, legacy, 0644); err != nil {
		t.Fatal(err)
	}
	taskRoot := filepath.Join(filepath.Dir(baseDir), "11111111-1111-4111-8111-111111111111")
	for _, privatePath := range []string{
		filepath.Join(taskRoot, "input", "input.wxapkg"),
		filepath.Join(taskRoot, "fallback", "input.wxapkg"),
		filepath.Join(taskRoot, "result", "raw", "app.js"),
		filepath.Join(taskRoot, "result", "src", "app.js"),
	} {
		if err := os.MkdirAll(filepath.Dir(privatePath), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(privatePath, []byte("private"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := NewFileTaskRepo(baseDir); err != nil {
		t.Fatal(err)
	}
	cleaned, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{
		"wx0123456789abcdef", "another-secret", "private.wxapkg", "appId", "APP_ID",
		"originalFileName", "originalFileSize", "zipPath", "reportPath", "workspacePath",
		"/data/output/private.zip", "/data/tasks/private",
	} {
		if strings.Contains(string(cleaned), forbidden) {
			t.Fatalf("legacy sensitive value or key remained after startup scrub: %q", forbidden)
		}
	}
	if !strings.Contains(string(cleaned), `"beautify": true`) {
		t.Fatal("non-sensitive task state was removed")
	}
	if !strings.Contains(string(cleaned), `"fileCount": 2`) {
		t.Fatal("non-sensitive stage metric was removed")
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != 0600 {
		t.Fatalf("scrubbed task state mode = %o, want 600", got)
	}
	for _, removed := range []string{
		filepath.Join(taskRoot, "input"),
		filepath.Join(taskRoot, "fallback"),
		filepath.Join(taskRoot, "result", "raw"),
	} {
		if _, err := os.Stat(removed); !os.IsNotExist(err) {
			t.Fatalf("legacy private duplicate was retained: %s: %v", removed, err)
		}
	}
	artifact := filepath.Join(taskRoot, "result", "src", "app.js")
	artifactInfo, err := os.Stat(artifact)
	if err != nil {
		t.Fatal(err)
	}
	if got := artifactInfo.Mode().Perm(); got != 0600 {
		t.Fatalf("legacy artifact mode = %o, want 600", got)
	}
}

func TestFileTaskRepoSerializesConcurrentStartupScrubs(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not provide the Unix startup scrub lock")
	}

	baseDir := t.TempDir()
	id := "11111111-1111-4111-8111-111111111111"
	statePath := filepath.Join(baseDir, id+".json")
	if err := os.WriteFile(statePath, []byte(`{"status":"completed"}`), 0644); err != nil {
		t.Fatal(err)
	}
	taskRoot := filepath.Join(filepath.Dir(baseDir), id)
	for _, privatePath := range []string{
		filepath.Join(taskRoot, "input", "input.wxapkg"),
		filepath.Join(taskRoot, "fallback", "input.wxapkg"),
		filepath.Join(taskRoot, "result", "raw", "app.js"),
		filepath.Join(taskRoot, "result", "src", "app.js"),
	} {
		if err := os.MkdirAll(filepath.Dir(privatePath), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(privatePath, []byte("private"), 0644); err != nil {
			t.Fatal(err)
		}
	}

	const repoCount = 8
	start := make(chan struct{})
	errors := make(chan error, repoCount)
	var group sync.WaitGroup
	group.Add(repoCount)
	for i := 0; i < repoCount; i++ {
		go func() {
			defer group.Done()
			<-start
			_, err := NewFileTaskRepo(baseDir)
			errors <- err
		}()
	}
	close(start)
	group.Wait()
	close(errors)
	for err := range errors {
		if err != nil {
			t.Fatalf("concurrent startup scrub failed: %v", err)
		}
	}
}

func TestStartupScrubWaitsForConcurrentTaskReset(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not provide the same task lock semantics")
	}
	baseDir := t.TempDir()
	id := "11111111-1111-4111-8111-111111111111"
	statePath := filepath.Join(baseDir, id+".json")
	legacy := []byte(`{"id":"` + id + `","status":"partial","progress":10,"appId":"wx0123456789abcdef"}`)
	if err := os.WriteFile(statePath, legacy, 0644); err != nil {
		t.Fatal(err)
	}
	unlock, err := lockTaskFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		close(started)
		_, err := NewFileTaskRepo(baseDir)
		done <- err
	}()
	<-started
	time.Sleep(75 * time.Millisecond)
	updated := []byte(`{"id":"` + id + `","status":"completed","progress":100,"appId":"wx0123456789abcdef"}`)
	if err := writeFileAtomic(statePath, updated, 0600); err != nil {
		unlock()
		t.Fatal(err)
	}
	unlock()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"status": "completed"`) || !strings.Contains(string(data), `"progress": 100`) {
		t.Fatalf("startup scrub overwrote newer task reset: %s", data)
	}
	if strings.Contains(string(data), "wx0123456789abcdef") {
		t.Fatalf("startup scrub skipped sensitive fields after waiting: %s", data)
	}
}

func TestStartupScrubSkipsTerminalTreeCleanupWhileWorkspaceOwned(t *testing.T) {
	baseDir := t.TempDir()
	id := "55555555-5555-4555-8555-555555555555"
	statePath := filepath.Join(baseDir, id+".json")
	legacy := `{"id":"` + id + `","status":"completed","appId":"wx0123456789abcdef","stages":[{"metrics":{"workspacePath":"/data/tasks/private","zipPath":"/data/private.zip"}}],"diagnostics":[{"metadata":{"reportPath":"/data/tasks/private/report.json"}}]}`
	if err := os.WriteFile(statePath, []byte(legacy), 0644); err != nil {
		t.Fatal(err)
	}
	privateFile := filepath.Join(filepath.Dir(baseDir), id, "input", "input.wxapkg")
	if err := os.MkdirAll(filepath.Dir(privateFile), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(privateFile, []byte("private"), 0644); err != nil {
		t.Fatal(err)
	}
	release, err := storage.LockTaskWorkspace(context.Background(), filepath.Dir(baseDir), id)
	if err != nil {
		t.Fatal(err)
	}
	released := false
	defer func() {
		if !released {
			release()
		}
	}()
	if _, err := NewFileTaskRepo(baseDir); err != nil {
		t.Fatalf("startup scrub failed while workspace was owned: %v", err)
	}
	if _, err := os.Stat(privateFile); err != nil {
		t.Fatalf("startup scrub removed an active workspace: %v", err)
	}
	data, err := os.ReadFile(statePath)
	for _, secret := range []string{"wx0123456789abcdef", "/data/tasks/private", "/data/private.zip", "/data/tasks/private/report.json"} {
		if err != nil || strings.Contains(string(data), secret) {
			t.Fatalf("busy workspace scrub retained %q: %q err=%v", secret, data, err)
		}
	}
	release()
	released = true
	if _, err := NewFileTaskRepo(baseDir); err != nil {
		t.Fatalf("startup scrub failed after workspace release: %v", err)
	}
	data, err = os.ReadFile(statePath)
	if err != nil || strings.Contains(string(data), "wx0123456789abcdef") {
		t.Fatalf("released workspace scrub did not sanitize state: %q err=%v", data, err)
	}
	if _, err := os.Stat(privateFile); !os.IsNotExist(err) {
		t.Fatalf("released workspace scrub did not clean terminal tree: %v", err)
	}
}

func TestActiveLegacyTaskFieldsDisappearOnNextRepositoryWrite(t *testing.T) {
	baseDir := t.TempDir()
	id := "66666666-6666-4666-8666-666666666666"
	now := time.Now().UTC().Format(time.RFC3339Nano)
	statePath := filepath.Join(baseDir, id+".json")
	legacy := []byte(`{"id":"` + id + `","status":"completed","progress":100,"createdAt":"` + now + `","updatedAt":"` + now + `","appId":"wx0123456789abcdef"}`)
	if err := os.WriteFile(statePath, legacy, 0644); err != nil {
		t.Fatal(err)
	}
	release, err := storage.LockTaskWorkspace(context.Background(), filepath.Dir(baseDir), id)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	repo, err := NewFileTaskRepo(baseDir)
	if err != nil {
		t.Fatal(err)
	}
	current, err := repo.Get(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	current.CurrentMessage = "rewritten"
	if err := repo.Update(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(statePath)
	if err != nil || strings.Contains(string(data), "wx0123456789abcdef") {
		t.Fatalf("normal task write retained legacy sensitive field: %q err=%v", data, err)
	}
}

func TestFileTaskRepoGetHonorsContextWhileTaskLockIsHeld(t *testing.T) {
	baseDir := t.TempDir()
	repo := newTestFileTaskRepo(t, baseDir)
	id := "44444444-4444-4444-8444-444444444444"
	now := time.Now()
	if err := repo.Create(context.Background(), &task.Task{ID: id, Status: task.TaskQueued, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	unlock, err := lockTaskFile(filepath.Join(baseDir, id+".json"))
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 75*time.Millisecond)
	defer cancel()
	if _, err := repo.Get(ctx, id); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Get error = %v, want context.DeadlineExceeded", err)
	}
}

func TestFileTaskRepoAtomicConcurrentUpdates(t *testing.T) {
	baseDir := t.TempDir()
	repoA := newTestFileTaskRepo(t, baseDir)
	repoB := newTestFileTaskRepo(t, baseDir)
	repoReader := newTestFileTaskRepo(t, baseDir)
	ctx := context.Background()
	initial := &task.Task{ID: "task-atomic", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repoA.Create(ctx, initial); err != nil {
		t.Fatalf("Create returned error: %v", err)
	}

	var writers sync.WaitGroup
	errorsCh := make(chan error, 3)
	for _, repo := range []task.Repository{repoA, repoB} {
		writers.Add(1)
		go func(repo task.Repository) {
			defer writers.Done()
			for i := 0; i < 100; i++ {
				current := initial.Clone()
				current.Progress = i
				current.UpdatedAt = time.Now()
				if err := repo.Update(ctx, current); err != nil {
					errorsCh <- err
					return
				}
			}
		}(repo)
	}
	done := make(chan struct{})
	go func() {
		writers.Wait()
		close(done)
	}()

	for {
		select {
		case err := <-errorsCh:
			t.Fatalf("concurrent update failed: %v", err)
		case <-done:
			select {
			case err := <-errorsCh:
				t.Fatalf("concurrent update failed: %v", err)
			default:
			}
			entries, err := filepath.Glob(filepath.Join(baseDir, ".task-*.tmp"))
			if err != nil || len(entries) != 0 {
				t.Fatalf("temporary files were not cleaned: %v err=%v", entries, err)
			}
			if _, err := os.Stat(filepath.Join(baseDir, initial.ID+".json")); err != nil {
				t.Fatalf("final task file missing: %v", err)
			}
			return
		default:
			if _, err := repoReader.Get(ctx, initial.ID); err != nil {
				t.Fatalf("reader observed a partial update: %v", err)
			}
		}
	}
}
